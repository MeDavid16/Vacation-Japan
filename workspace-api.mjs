import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const sessionCookie = "svp_session";
const sessionSeconds = 14 * 24 * 60 * 60;
const usernamePattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.-]{2,31}$/u;
const idPattern = /^[a-f0-9-]{36}$/;
const languageCodes = new Set(["en", "zh-CN", "zh-TW", "ja", "ko", "es"]);
const noteColumns = "n.id, n.title, n.body, n.visibility, n.kind, n.revision, n.created_at, n.updated_at, n.author_id, a.username AS author";

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function database(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      author_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('private', 'public')),
      kind TEXT NOT NULL CHECK (kind IN ('note', 'phrase')),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_author ON notes(author_id, updated_at);
    CREATE INDEX IF NOT EXISTS notes_public ON notes(visibility, updated_at);
    CREATE TABLE IF NOT EXISTS note_recipients (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      PRIMARY KEY (note_id, account_id)
    );
    CREATE INDEX IF NOT EXISTS recipient_notes ON note_recipients(account_id, note_id);
  `);
  return db;
}

function normalName(value) {
  return typeof value === "string" ? value.normalize("NFKC").trim() : "";
}

function sessionToken(request) {
  const cookies = (request.headers.cookie ?? "").split(";");
  const part = cookies.map(cookie => cookie.trim()).find(cookie => cookie.startsWith(`${sessionCookie}=`));
  const token = part?.slice(sessionCookie.length + 1) ?? "";
  return /^[a-f0-9]{64}$/.test(token) ? hashToken(token) : "";
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function setCookie(request, response, token, age) {
  const secure = request.socket.encrypted || (process.env.PLANNER_SECURE_COOKIE === "1") || request.headers["x-forwarded-proto"]?.split(",")[0].trim() === "https";
  response.setHeader("Set-Cookie", `${sessionCookie}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`);
}

async function passwordHash(password, salt) {
  return Buffer.from(await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
}

function withTransaction(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function rateLimiter() {
  const entries = new Map();
  let lastClean = 0;
  return (key, limit, interval) => {
    const now = Date.now();
    if (now - lastClean > 60_000) {
      for (const [entryKey, entry] of entries) if (entry.expires <= now) entries.delete(entryKey);
      lastClean = now;
    }
    let entry = entries.get(key);
    if (!entry || entry.expires <= now) {
      entry = { count: 0, expires: now + interval };
      entries.set(key, entry);
    }
    if (entry.count >= limit) throw new RequestError(429, "Too many requests. Wait a few minutes and try again.");
    entry.count += 1;
  };
}

function noteInput(body, owner, db) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const text = typeof body?.body === "string" ? body.body.trim() : "";
  const visibility = body?.visibility;
  const kind = body?.kind ?? "note";
  const usernames = body?.recipients ?? [];
  if (!title || title.length > 100 || !text || text.length > 4000) {
    throw new RequestError(400, "Enter a title of up to 100 characters and a note of up to 4,000 characters.");
  }
  if (!["public", "private"].includes(visibility) || !["note", "phrase"].includes(kind) || !Array.isArray(usernames) || usernames.length > 10) {
    throw new RequestError(400, "Choose a visibility and enter up to 10 recipient usernames.");
  }
  if (kind === "phrase" && (visibility !== "private" || usernames.length)) {
    throw new RequestError(400, "Phrasebook entries are private to you.");
  }
  if (visibility === "public" && usernames.length) throw new RequestError(400, "Public notes are already visible to everyone.");
  const lookup = db.prepare("SELECT id FROM accounts WHERE name_key = ?");
  const recipients = new Set();
  for (const name of usernames) {
    const username = normalName(name);
    if (!usernamePattern.test(username)) throw new RequestError(400, "Enter each recipient's exact username.");
    const account = lookup.get(username.toLowerCase());
    if (!account || account.id === owner.id) throw new RequestError(400, `Choose another account for “${username}”.`);
    recipients.add(account.id);
  }
  return { title, text, visibility, kind, recipients };
}

function translationSource(code) {
  if (typeof code !== "string" || !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(code)) return null;
  return code === "zh" ? "zh-CN" : code;
}

async function translate(body, fetcher, cloudKey) {
  const { source, target } = body ?? {};
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 1200 || !(source === "auto" || languageCodes.has(source)) || !languageCodes.has(target)) {
    throw new RequestError(400, "Enter up to 1,200 characters and select the languages.");
  }
  if (source === target) return { text, detected: source };
  try {
    const signal = AbortSignal.timeout(12_000);
    if (cloudKey) {
      const url = new URL("https://translation.googleapis.com/language/translate/v2");
      const response = await fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": cloudKey },
        body: JSON.stringify({ q: text, target, format: "text", ...(source === "auto" ? {} : { source }) }),
        signal,
      });
      if (!response.ok) throw new Error("Provider returned an error");
      const result = (await response.json()).data?.translations?.[0];
      if (!result?.translatedText) throw new Error("Missing translation");
      return { text: result.translatedText, detected: translationSource(source === "auto" ? result.detectedSourceLanguage : source) };
    }
    const params = new URLSearchParams({ client: "gtx", sl: source, tl: target, dt: "t", q: text });
    const response = await fetcher("https://translate.googleapis.com/translate_a/single", { method: "POST", body: params, signal });
    if (!response.ok) throw new Error("Provider returned an error");
    const data = await response.json();
    const translated = data[0]?.map(part => typeof part?.[0] === "string" ? part[0] : "").join("");
    if (!translated) throw new Error("Missing translation");
    return { text: translated, detected: translationSource(source === "auto" ? data[2] : source) };
  } catch {
    throw new RequestError(502, "Google Translate is temporarily unavailable. Try again in a moment.");
  }
}

export function createWorkspaceApi({ dataFile, fetcher, cloudKey, json, readBody }) {
  const db = database(dataFile);
  const checkRate = rateLimiter();
  const accountByName = db.prepare("SELECT id, username, salt, password_hash FROM accounts WHERE name_key = ?");
  const currentAccount = db.prepare(`
    SELECT a.id, a.username FROM accounts a JOIN sessions s ON s.account_id = a.id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const revoke = db.prepare("DELETE FROM sessions WHERE token_hash = ?");

  function signIn(request, response, account) {
    const token = randomBytes(32).toString("hex");
    withTransaction(db, () => {
      revoke.run(sessionToken(request));
      db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
      db.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)").run(hashToken(token), account.id, Date.now() + sessionSeconds * 1000);
    });
    setCookie(request, response, token, sessionSeconds);
  }

  async function accountRequest(path, body, request, response, ip) {
    if (path === "/api/account/signout") {
      revoke.run(sessionToken(request));
      setCookie(request, response, "", 0);
      return json(response, 200, { user: null });
    }
    const username = normalName(body?.username);
    const key = username.toLowerCase();
    const password = typeof body?.password === "string" ? body.password : "";
    checkRate(`auth:${ip}`, 45, 600_000);
    if (!usernamePattern.test(username) || password.length > 128 || !password) {
      throw new RequestError(400, "Use a username of 3–32 letters or numbers and enter your password.");
    }
    checkRate(`auth:${ip}:${key}`, 10, 600_000);
    let account;
    if (path.endsWith("/signup")) {
      if (password.length < 10) throw new RequestError(400, "Choose a password with at least 10 characters.");
      if (accountByName.get(key)) throw new RequestError(409, "That username is taken. Choose another.");
      const salt = randomBytes(16).toString("hex");
      const hash = await passwordHash(password, salt);
      account = { id: randomUUID(), username };
      const inserted = db.prepare("INSERT INTO accounts (id, username, name_key, salt, password_hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING").run(account.id, username, key, salt, hash.toString("hex"));
      if (!inserted.changes) throw new RequestError(409, "That username is taken. Choose another.");
    } else {
      const match = accountByName.get(key);
      const hash = await passwordHash(password, match?.salt ?? "svp-constant-timing-salt");
      const stored = match ? Buffer.from(match.password_hash, "hex") : Buffer.alloc(64);
      if (!timingSafeEqual(hash, stored) || !match) throw new RequestError(401, "The username or password is incorrect.");
      account = { id: match.id, username: match.username };
    }
    signIn(request, response, account);
    return json(response, path.endsWith("/signup") ? 201 : 200, { user: account });
  }

  function presentNote(note, user) {
    const owned = note.author_id === user?.id;
    const recipients = owned ? db.prepare(`
      SELECT a.username FROM note_recipients r JOIN accounts a ON a.id = r.account_id
      WHERE r.note_id = ? ORDER BY a.name_key
    `).all(note.id).map(row => row.username) : [];
    return {
      id: note.id, title: note.title, body: note.body, author: note.author,
      visibility: note.visibility, kind: note.kind, revision: note.revision, owned,
      createdAt: note.created_at, updatedAt: note.updated_at, ...(owned ? { recipients } : {}),
    };
  }

  function accessibleNote(id, user) {
    return db.prepare(`
      SELECT ${noteColumns} FROM notes n JOIN accounts a ON a.id = n.author_id
      WHERE n.id = ? AND (n.visibility = 'public' OR n.author_id = ?
        OR EXISTS (SELECT 1 FROM note_recipients r WHERE r.note_id = n.id AND r.account_id = ?))
    `).get(id, user?.id ?? "", user?.id ?? "");
  }

  function listNotes(url, response, user) {
    const scope = url.searchParams.get("scope") ?? "public";
    const where = {
      public: ["n.visibility = 'public'"],
      mine: ["n.author_id = ? AND n.kind = 'note'", user?.id],
      shared: ["EXISTS (SELECT 1 FROM note_recipients r WHERE r.note_id = n.id AND r.account_id = ?)", user?.id],
      phrasebook: ["n.author_id = ? AND n.kind = 'phrase'", user?.id],
    };
    if (!Object.hasOwn(where, scope)) throw new RequestError(400, "Choose a notes section.");
    if (scope !== "public" && !user) throw new RequestError(401, "Sign in to see your notes.");
    const offset = Number(url.searchParams.get("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError(400, "Invalid notes page.");
    const search = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const [filter, ...bindings] = where[scope];
    const notes = db.prepare(`
      SELECT ${noteColumns} FROM notes n JOIN accounts a ON a.id = n.author_id
      WHERE ${filter} AND (instr(lower(n.title), lower(?)) > 0 OR instr(lower(n.body), lower(?)) > 0 OR instr(lower(a.username), lower(?)) > 0)
      ORDER BY n.updated_at DESC, n.id DESC LIMIT 25 OFFSET ?
    `).all(...bindings, search, search, search, offset);
    return json(response, 200, { notes: notes.slice(0, 24).map(note => presentNote(note, user)), more: notes.length > 24 });
  }

  function writeNote(id, method, body, response, user) {
    if (!user) throw new RequestError(401, "Sign in to save notes.");
    const existing = id ? accessibleNote(id, user) : null;
    if (id && existing?.author_id !== user.id) throw new RequestError(404, "This note is unavailable.");
    if (id && body?.revision !== existing.revision) throw new RequestError(409, "This note changed. Reload the list before editing it again.");
    if (method === "DELETE") {
      const removed = db.prepare("DELETE FROM notes WHERE id = ? AND author_id = ? AND revision = ?").run(id, user.id, body.revision);
      if (!removed.changes) throw new RequestError(409, "This note changed. Reload the list and try again.");
      return json(response, 200, { deleted: true });
    }
    const requested = noteInput(body, user, db);
    if (existing && existing.kind !== requested.kind) throw new RequestError(400, "This note's type cannot be changed.");
    const noteId = id ?? randomUUID();
    const now = Date.now();
    withTransaction(db, () => {
      if (id) {
        const update = db.prepare(`
          UPDATE notes SET title = ?, body = ?, visibility = ?, updated_at = ?, revision = revision + 1
          WHERE id = ? AND author_id = ? AND revision = ?
        `).run(requested.title, requested.text, requested.visibility, now, id, user.id, body.revision);
        if (!update.changes) throw new RequestError(409, "This note changed. Reload the list before editing it again.");
        db.prepare("DELETE FROM note_recipients WHERE note_id = ?").run(noteId);
      } else {
        db.prepare("INSERT INTO notes (id, author_id, title, body, visibility, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(noteId, user.id, requested.title, requested.text, requested.visibility, requested.kind, now, now);
      }
      const share = db.prepare("INSERT INTO note_recipients (note_id, account_id) VALUES (?, ?)");
      for (const recipient of requested.recipients) share.run(noteId, recipient);
    });
    return json(response, id ? 200 : 201, { note: presentNote(accessibleNote(noteId, user), user) });
  }

  return {
    close: () => db.close(),
    async handle(url, request, response) {
      const path = url.pathname;
      if (!/^\/api\/(?:account(?:\/\w+)?|notes(?:\/[^/]+)?|translate)$/.test(path)) return false;
      const method = request.method;
      const ip = request.socket.remoteAddress ?? "local";
      try {
        const user = currentAccount.get(sessionToken(request), Date.now()) ?? null;
        if (method === "GET" && path === "/api/account") {
          json(response, 200, { available: true, user });
          return true;
        }
        if (method === "GET" && path === "/api/notes") {
          listNotes(url, response, user);
          return true;
        }
        const id = path.startsWith("/api/notes/") ? path.slice("/api/notes/".length) : null;
        if (id && !idPattern.test(id)) throw new RequestError(404, "This note is unavailable.");
        if (id && method === "GET") {
          const note = accessibleNote(id, user);
          if (!note) throw new RequestError(404, "This note is unavailable.");
          json(response, 200, { note: presentNote(note, user) });
          return true;
        }
        const accountWrite = ["/api/account/signup", "/api/account/signin", "/api/account/signout"].includes(path) && method === "POST";
        const noteWrite = (path === "/api/notes" && method === "POST") || (id && ["PATCH", "DELETE"].includes(method));
        const translation = path === "/api/translate" && method === "POST";
        if (!accountWrite && !noteWrite && !translation) throw new RequestError(405, "This action is unavailable.");
        if (request.headers["sec-fetch-site"] && !["same-origin", "none"].includes(request.headers["sec-fetch-site"])) {
          throw new RequestError(403, "Open the planner to send this request.");
        }
        if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
          throw new RequestError(415, "Send a JSON request from the planner.");
        }
        const body = await readBody(request, noteWrite ? 28_000 : 10_000).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError(400, "The request was too large or invalid.");
        if (accountWrite) await accountRequest(path, body, request, response, ip);
        else if (noteWrite) writeNote(id, method, body, response, user);
        else {
          checkRate(`translate:${user?.id ?? ip}`, 35, 60_000);
          json(response, 200, await translate(body, fetcher, cloudKey));
        }
      } catch (error) {
        if (error instanceof RequestError) json(response, error.status, { error: error.message });
        else throw error;
      }
      return true;
    },
  };
}
