import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, setGlobalProxyFromEnv } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorkspaceApi } from "./workspace-api.mjs";

const cabins = { economy: ["1", "Economy"], business: ["3", "Business"], first: ["4", "First"] };
const currencies = new Set(["USD", "CAD", "EUR", "GBP", "AUD", "JPY"]);
const airportPattern = /^[A-Z]{3}$/;
const keyPattern = /^[A-Za-z0-9_-]{24,200}$/;
const providerUrl = "https://serpapi.com/search.json";
const artifacts = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/download", ["super-vacation-planner.zip", "application/zip", "super-vacation-planner.zip"]],
]);

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validSearch(search) {
  if (!search || typeof search !== "object") return false;
  const { origin, destination, depart, return: returnDate, adults, currency, routes, deep } = search;
  const earliest = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  if (!isDate(depart) || !isDate(returnDate) || depart < earliest || returnDate < depart) return false;
  if (!Number.isInteger(adults) || adults < 1 || adults > 9 || !currencies.has(currency)) return false;
  if (typeof deep !== "boolean" || !Array.isArray(routes) || routes.length < 1 || routes.length > (deep ? 4 : 1)) return false;
  if (!routes.every(route => Array.isArray(route) && route.length === 2 && route[0] !== route[1] && route.every(code => typeof code === "string" && airportPattern.test(code)))) return false;
  if (routes[0][0] !== origin || routes[0][1] !== destination) return false;
  const routeKeys = new Set(routes.map(pair => pair.join("-")));
  const origins = new Set(routes.map(pair => pair[0]));
  const destinations = new Set(routes.map(pair => pair[1]));
  return routeKeys.size === routes.length && origins.size <= 2 && destinations.size <= 2;
}

function googleFlightsLink(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://www.google.com" && parsed.pathname.startsWith("/travel/flights") ? parsed.href : null;
  } catch {
    return null;
  }
}

function typicalRange(data) {
  const range = data.price_insights?.typical_price_range;
  return Array.isArray(range) && range.length === 2 && range.every(value => Number.isFinite(value) && value > 0) && range[0] <= range[1] ? range : null;
}

function acceptCabin(segments, cabin) {
  const expected = cabins[cabin][1];
  return segments.every(segment => segment.travel_class === expected || (cabin === "first" && segment.travel_class === "First Class"));
}

function parseOffers(data, cabin, [origin, destination], deep) {
  const range = typicalRange(data);
  const link = googleFlightsLink(data.search_metadata?.google_flights_url);
  const lists = [data.best_flights, data.other_flights].filter(Array.isArray);
  const seen = new Set();
  return lists.flat().flatMap(offer => {
    const segments = offer?.flights;
    if (!Array.isArray(segments) || segments.length < 1 || segments.length > (deep ? 3 : 1)) return [];
    if (!segments.every(segment => segment && typeof segment === "object") || !acceptCabin(segments, cabin)) return [];
    if (!Number.isFinite(offer.price) || offer.price <= 0 || (offer.type && offer.type !== "Round trip")) return [];
    const airports = [segments[0].departure_airport?.id, ...segments.map(segment => segment.arrival_airport?.id)];
    if (airports[0] !== origin || airports.at(-1) !== destination || !airports.every(code => typeof code === "string" && airportPattern.test(code))) return [];
    if (!segments.every((segment, index) => segment.departure_airport?.id === airports[index])) return [];
    const airlines = [...new Set(segments.map(segment => segment.airline).filter(name => typeof name === "string" && name.trim()))];
    const signature = JSON.stringify([offer.price, airports, segments.map(segment => [segment.flight_number, segment.departure_airport?.time])]);
    if (seen.has(signature)) return [];
    seen.add(signature);
    return [{ cabin, airports, airline: airlines.join(" / ") || "Airline unavailable", price: offer.price, duration: Number.isInteger(offer.total_duration) && offer.total_duration > 0 ? offer.total_duration : null, range, link }];
  });
}

class ProviderError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function searchProvider(fetcher, key, search, route, cabin, signal) {
  const url = new URL(providerUrl);
  url.search = new URLSearchParams({
    engine: "google_flights", api_key: key, type: "1", hl: "en",
    departure_id: route[0], arrival_id: route[1],
    outbound_date: search.depart, return_date: search.return,
    adults: String(search.adults), currency: search.currency,
    travel_class: cabins[cabin][0], stops: search.deep ? "3" : "1", no_cache: "true",
  });
  if (search.deep) {
    url.searchParams.set("deep_search", "true");
    url.searchParams.set("show_hidden", "true");
  }
  const response = await fetcher(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]) });
  if (response.status === 401 || response.status === 403) throw new ProviderError("key");
  if (response.status === 429) throw new ProviderError("quota");
  const data = await response.json();
  if (typeof data.error === "string") {
    if (/invalid.api.key|unauthorized|api.key.*(?:invalid|incorrect|not found)/i.test(data.error)) throw new ProviderError("key");
    if (/limit|quota|run out of searches/i.test(data.error)) throw new ProviderError("quota");
    if (/no (?:flights|results)|hasn.t returned any results/i.test(data.error)) return [];
    throw new ProviderError("provider");
  }
  if (!response.ok || data.search_metadata?.status === "Error") throw new ProviderError("provider");
  return parseOffers(data, cabin, route, search.deep);
}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

async function readBody(request, limit = 4096) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function scan(request, response, apiKey, fetcher) {
  if (request.headers["sec-fetch-site"] === "cross-site" || !request.headers["content-type"]?.startsWith("application/json")) {
    return json(response, 415, { error: "Send the scan from the planner." });
  }
  const body = await readBody(request).catch(() => null);
  if (!validSearch(body)) return json(response, 400, { error: "Check your dates, airport codes, and traveler count." });
  const key = body.key || apiKey;
  if (typeof key !== "string" || !keyPattern.test(key)) {
    return json(response, 400, { error: "Enter a valid SerpApi key to scan live fares." });
  }
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const jobs = body.routes.flatMap(route => Object.keys(cabins).map(cabin => ({ route, cabin })));
  const outcomes = await Promise.allSettled(jobs.map(({ route, cabin }) => searchProvider(fetcher, key, body, route, cabin, controller.signal)));
  if (response.destroyed) return;
  const failures = outcomes.flatMap((outcome, index) => outcome.status === "rejected" ? [{ cabin: jobs[index].cabin, code: outcome.reason?.code }] : []);
  if (failures.length === jobs.length) {
    if (failures.every(failure => failure.code === "key")) return json(response, 401, { error: "SerpApi rejected the API key. Check the key and try again." });
    if (failures.every(failure => failure.code === "quota")) return json(response, 429, { error: "SerpApi's search limit was reached. Check your account quota and try again." });
    return json(response, 502, { error: "Google Flights fare data was unavailable. Try again or search directly on Google." });
  }
  const offers = outcomes.flatMap(outcome => outcome.status === "fulfilled" ? outcome.value : []);
  return json(response, 200, { offers, failed: failures.length, failedCabins: [...new Set(failures.map(failure => failure.cabin))] });
}

async function readTravelData(url, response, fetcher) {
  const route = url.pathname.slice("/api/travel-data/".length);
  let upstream;
  if (route === "rate/USD/JPY") {
    upstream = new URL("https://api.frankfurter.dev/v2/rate/USD/JPY");
    const date = url.searchParams.get("date");
    if (date && !isDate(date)) return json(response, 400, { error: "Invalid exchange-rate date." });
    if (date) upstream.searchParams.set("date", date);
  } else if (route === "rates") {
    const { from, to, group } = Object.fromEntries(url.searchParams);
    if (!isDate(from) || !isDate(to) || to < from || (group && !["week", "month"].includes(group))) {
      return json(response, 400, { error: "Invalid exchange-rate period." });
    }
    upstream = new URL("https://api.frankfurter.dev/v2/rates");
    upstream.search = new URLSearchParams({ base: "USD", quotes: "JPY", from, to, ...(group ? { group } : {}) });
  } else if (route === "weather") {
    const latitude = url.searchParams.get("latitude");
    const longitude = url.searchParams.get("longitude");
    if (!latitude || !longitude || !Number.isFinite(Number(latitude)) || !Number.isFinite(Number(longitude)) || Math.abs(Number(latitude)) > 90 || Math.abs(Number(longitude)) > 180) {
      return json(response, 400, { error: "Invalid forecast location." });
    }
    upstream = new URL("https://api.open-meteo.com/v1/forecast");
    upstream.search = new URLSearchParams({
      latitude, longitude, timezone: "Asia/Tokyo", forecast_days: "7", wind_speed_unit: "kmh",
      current: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,is_day",
      hourly: "temperature_2m,precipitation_probability,weather_code,uv_index",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max",
    });
  } else return json(response, 404, { error: "Travel data unavailable." });

  try {
    const upstreamResponse = await fetcher(upstream, { signal: AbortSignal.timeout(8000) });
    if (!upstreamResponse.ok) return json(response, 502, { error: "The travel data provider is temporarily unavailable." });
    return json(response, 200, await upstreamResponse.json());
  } catch {
    return json(response, 502, { error: "The travel data provider is temporarily unavailable." });
  }
}

export function createPlannerServer({
  apiKey = process.env.SERPAPI_API_KEY ?? "",
  cloudKey = process.env.GOOGLE_TRANSLATE_API_KEY ?? "",
  dataFile = process.env.PLANNER_DATA_FILE || fileURLToPath(new URL("./data/planner.sqlite", import.meta.url)),
  fetcher = fetch,
} = {}) {
  const workspaceApi = createWorkspaceApi({ dataFile, fetcher, cloudKey, json, readBody });
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (await workspaceApi.handle(url, request, response)) return;
      if (pathname.startsWith("/api/travel-data/") && request.method === "GET") return await readTravelData(url, response, fetcher);
      if (pathname === "/api/deals/status" && request.method === "GET") {
        const bundle = new URL("./super-vacation-planner.zip", import.meta.url);
        const downloadable = await stat(bundle).then(() => true, () => false);
        return json(response, 200, { available: true, configured: keyPattern.test(apiKey), downloadable });
      }
      if (pathname === "/api/deals" && request.method === "POST") return await scan(request, response, apiKey, fetcher);
      const artifact = artifacts.get(pathname);
      if (!artifact || !["GET", "HEAD"].includes(request.method)) return json(response, 404, { error: "Page not found." });
      const [name, mimeType, downloadName] = artifact;
      const file = new URL(name, import.meta.url);
      const info = await stat(file).catch(() => null);
      if (!info) return json(response, 404, { error: "File unavailable." });
      response.writeHead(200, {
        "Content-Type": mimeType, "Content-Length": info.size, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff",
        ...(downloadName ? { "Content-Disposition": `attachment; filename="${downloadName}"` } : {}),
      });
      if (request.method === "HEAD") { response.end(); return; }
      createReadStream(file).on("error", () => response.destroy()).pipe(response);
    } catch {
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: "The planner could not complete this request." });
      else response.destroy();
    }
  });
  server.once("close", workspaceApi.close);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy) setGlobalProxyFromEnv();
  const port = Number(process.env.PORT || 3000);
  createPlannerServer().listen(port, "0.0.0.0", () => console.log(`Super Vacation Planner listening on port ${port}`));
}
