# flight-radar-starter

A small self-hosted site that tracks flight prices for the routes you choose. Fork it and point it at your own trip.

- **Web server** (`server.js`): plain Node, no dependencies. Serves the pages and a small JSON API.
- **One-way page** (`/`): best flights, price calendar, route × week heatmap, shared favourites, warnings for tight connections and airport changes. Portuguese and English.
- **Round-trip page** (`/roundtrip.html`): compares arrival airports by price and driving time, for 1 adult. Portuguese only.
- **Collector** (`collector/`): a script that asks a flight API for prices and sends them to the server. Run it once a day.

The example routes go from western Germany and its neighbours to southern Brazil.

## Run it locally

You need Node 18 or newer. There is nothing to install.

```bash
UPDATE_SECRET=dev-secret node server.js
```

Open http://localhost:3000. The pages are empty until prices arrive. To fetch some, get a key from [SerpApi](https://serpapi.com) (check their site for current free limits), then in a second terminal:

```bash
UPDATE_SECRET=dev-secret SERPAPI_KEY=your_key MAX_SEARCHES=2 node collector/collect.js
```

In PowerShell, set variables first: `$env:UPDATE_SECRET='dev-secret'; node server.js`.

`.env.example` lists every setting. It is documentation: the scripts read real environment variables and do not load a `.env` file.

## Make it yours

| What | Where |
|---|---|
| Routes to search | `ORIGINS` and `DESTS` environment variables on the collector |
| Airports shown on the one-way page | `ORIGINS` and `DESTS` in `public/index.html` |
| City names for new airports | `CITY` in `collector/collect.js` |
| Number of travellers | `ADULTS` / `INFANTS` on the collector, **and** `PAX` in `public/index.html` |
| Round-trip page: dates, airports, driving times | `TRIP`, `YEARS`, `AP` and `ORIG` in `public/roundtrip.html` |
| Airport codes accepted by the sweep inbox | `ALLOWED_CODES` in `server.js` |
| A different flight API | add an adapter next to `collector/serpapi.js` that returns the same shape |

A Duffel adapter is included (`PROVIDER=duffel`).

## Deploy

Any host that runs Node works. On [Railway](https://railway.com):

1. Create a service from your fork. Set `UPDATE_SECRET` to a long random value and `DATA_DIR=/data`.
2. Attach a volume at `/data`. Without it, prices are lost on every deploy.
3. Add a second service from the same repo with root directory `collector`. Its `railway.json` runs it daily. Set `TARGET_URL` (your site's address), the same `UPDATE_SECRET`, and `SERPAPI_KEY`.

Keep secrets in the host's variables, never in git.

## Good to know

- **The round-trip page has no automatic collector.** You have to send it data yourself. See [docs/API.md](docs/API.md).
- **Some endpoints are open.** Anyone who can reach the site can change favourites and fill the staging inboxes. Staged data is only shown after a commit with the secret. Add your own login if that matters to you.
- **Prices are a snapshot.** Always confirm price, baggage and connections with the seller before buying.

## License

MIT, see [LICENSE](LICENSE).
