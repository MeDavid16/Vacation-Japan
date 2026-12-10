# Super Vacation Planner

## Start the planner

Install Node.js 24 LTS. Unzip this package, open a terminal in the extracted folder, and run `node server.mjs`. Open `http://localhost:3000` in your browser. The server uses Node's built-in SQLite and needs no package install.

The included `index.html` also opens directly for the original local trip tools and example fare searches. Run the server to use translation, accounts, and shared notes.

## Accounts and notes

Create an account with a username and a password of at least 10 characters. Travel Notes and saved translations follow your account on the same server. Trip plans, itineraries, and settings are stored in this browser under your signed-in profile. Existing guest trips can be exported and imported using Settings.

Private notes are visible to you and any usernames you add. Public notes are visible to everyone who can access this planner. Open a note or select **Copy link** to share it. Removing a recipient removes their access to the private note. Phrasebook entries are visible only to their owner.

The server creates `data/planner.sqlite` for accounts, sessions, and notes. Set `PLANNER_DATA_FILE` to a location on a persistent disk if you deploy the app. Preserve that database when updating or backing up the app. For a shared deployment, serve the app over HTTPS and set `PLANNER_SECURE_COOKIE=1` when the server is behind an HTTPS proxy. The preview runs with owner-only access at the hosting layer.

## Translate and save phrases

Choose English, Chinese (Simplified or Traditional), Japanese, Korean, or Spanish. **Auto-detect** identifies the input language. Select **Save phrase** to keep both versions in your private phrasebook. Audio uses the voices installed on your device.

Translation sends the submitted text to Google. By default the planner uses the public Google Translate endpoint. Deployments can set `GOOGLE_TRANSLATE_API_KEY` to use the documented Google Cloud Translation API.

## Live airfare

In **Vacation Deals**, open **Connect live fares** and enter a [SerpApi key](https://serpapi.com/manage-api-key). A trusted private deployment can set `SERPAPI_API_KEY` on the server. Each route and cabin uses a separate Google Flights provider search.

**Scan deals** checks the selected airport pair for nonstop Economy, Business, and First Class fares. **Deep rescan** checks up to four airport pairs with up to two stops each way. Under **Deep scan options**, enter alternate airport codes to override suggested nearby airports.

When the provider supplies a typical range for the route and cabin, the planner shows the difference from its midpoint. Round-trip fares show outbound routing. Confirm the return flight, cabin on every leg, and final price before booking.
