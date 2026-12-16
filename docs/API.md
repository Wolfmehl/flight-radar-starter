# API and data format

Endpoints marked 🔒 need the header `x-update-secret: <UPDATE_SECRET>`.

| Endpoint | Purpose |
|---|---|
| `GET /healthz` | Health check |
| `GET /api/prices` | One-way data: `{ routeData, meta }` |
| `POST /api/update-prices` 🔒 | Merge `{ routeData }`. `replace: true` clears old data first |
| `POST /api/delete-routes` 🔒 | Remove `{ routes: ["FRA-JOI"] }` and/or `{ dests: ["GRU"] }` |
| `GET` / `POST /api/stars` | Shared favourites. POST `{ id, on }` |
| `POST /api/sweep-inbox` | Stage one-way data without publishing it |
| `POST /api/sweep-commit` 🔒 | Publish everything staged in the sweep inbox |
| `GET /api/roundtrip` | Round-trip data |
| `POST /api/roundtrip-inbox` | Stage `{ searches }`, replacing what was staged before |
| `POST /api/roundtrip-rets` | Stage `{ rets }`, the return flight times |
| `POST /api/roundtrip-commit` 🔒 | Publish staged round-trip data. May also set `{ picks }` |

## One-way data

```
routeData["FRA-JOI"] = {
  origin: { pt, en }, oCode, dest: { pt, en }, dCode,
  variants: { noBag: { days: { "2027-01-15": { samples: [Sample], checked: { oneway: iso } } } } }
}
Sample = { kind: "oneway" | "roundtrip", price, returnDate?, bookingUrl, checkedAt, out: Leg, sellers? }
Leg    = { stops, route: ["FRA","GRU","JOI"], depIso, arrIso, durSec,
           segs: [{ from, to, carrierName, flightNo, depIso, arrIso }],
           layovers: [{ at, city, sec, intl, airportChange? }] }
```

- `price` is the total in EUR for all travellers.
- A new post replaces the options of that `kind` for that date. Past dates are removed.

## Round-trip data

```
searches = [{ k: "AMS 12-24/01-10", rows: [Row, ...] }]        // arrival airport, outbound/return MM-DD
Row      = [price, "FLN-AMS", "D24 6:40 PM", "D25 3:00 PM", hours, stops, "São 3h", airline, train]
rets     = { "AMS 12-24/01-10": { "FLN": [Row, ...] } }        // return flights, cheapest is shown
picks    = [{ tag: "best", label, route, price, where, out: { when, detail }, ret: { when, detail }, sellers, note, gf }]
```

- Rows must be sorted by price. `D` means December and `J` means January.
- Layovers are separated by `, `. Add ` CHG` to mark an airport change: `"São 4.1h CHG"`.

Publish example:

```bash
curl -X POST localhost:3000/api/roundtrip-inbox -H 'content-type: application/json' \
  -d '{"searches":[{"k":"AMS 12-24/01-10","rows":[[900,"FLN-AMS","D24 6:40 PM","D25 3:00 PM",16.3,1,"São 3h","LATAM",false]]}]}'
curl -X POST localhost:3000/api/roundtrip-commit -H 'x-update-secret: dev-secret' -H 'content-type: application/json' -d '{}'
```
