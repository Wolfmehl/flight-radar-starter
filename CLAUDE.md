# flight-radar-starter

Flight search that runs inside Claude Code. For anything about finding flights, use the `find-flights` skill.

- `search/flights.js`: the search tool (Node 18+, no dependencies, no API key)
- `search/google-extract.js`: reads a Google Flights page inside the browser
- `site/index.html`: results page, opens without a server. Texts are in `T` in English, German and Portuguese
- `trip.json` and `site/results.js`: the user's trip and results. Both are ignored by git because they are personal. Don't commit them

Keep it dependency-free and keep the pauses between requests.
