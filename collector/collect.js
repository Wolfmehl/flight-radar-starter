#!/usr/bin/env node
// Server-side daily ONE-WAY price collector. Fetches one-way fares Europe →
// Brazil from a flight API (SerpAPI Google Flights by default) and POSTs them
// to the site's /api/update-prices endpoint.
//
// Designed to run as a Railway CRON SERVICE:  node collector/collect.js
// (a separate service from the web app; it talks to the app over HTTPS, so it
//  does not need the app's volume). Runs on its own once deployed.
//
// The departure window always starts TODAY (UTC) and rolls forward WINDOW_DAYS,
// so the site keeps tracking "from today on" without any edits.
//
// Config is entirely via env vars (see .env.example). Node 18+, zero deps.

// Provider adapters share one signature: search({origin,dest,departDate,returnDate?,token,...})
// → normalized [{price,currency,out,in,bookingUrl}] cheapest first. Omitting
// returnDate makes it a one-way search. Swap provider via PROVIDER.
const PROVIDER = (process.env.PROVIDER || 'serpapi').toLowerCase();
const search = PROVIDER === 'duffel'
  ? require('./duffel').duffelSearch
  : require('./serpapi').serpapiSearch;
const TOKEN_ENV = PROVIDER === 'duffel' ? 'DUFFEL_API_TOKEN' : 'SERPAPI_KEY';

const today = () => new Date().toISOString().slice(0, 10);
const cfg = {
  provider: PROVIDER,
  adults: parseInt(process.env.ADULTS || '1', 10),
  infants: parseInt(process.env.INFANTS || '0', 10),          // infants on lap
  targetUrl: (process.env.TARGET_URL || 'http://localhost:3000').replace(/\/$/, ''),
  secret: process.env.UPDATE_SECRET,
  token: process.env[TOKEN_ENV],
  currencyToEur: parseFloat(process.env.CURRENCY_TO_EUR || '1'), // used only if the provider returns non-EUR
  origins: (process.env.ORIGINS || 'FRA,LUX,BRU,CGN,DUS,AMS').split(',').map(s => s.trim()).filter(Boolean),
  dests: (process.env.DESTS || 'FLN,NVT,JOI,CWB').split(',').map(s => s.trim()).filter(Boolean),
  windowStart: process.env.WINDOW_START || today(),
  windowDays: parseInt(process.env.WINDOW_DAYS || '90', 10),  // how far ahead of WINDOW_START to look
  nearDays: parseInt(process.env.NEAR_DAYS || '21', 10),      // dense zone: the next N days...
  nearStep: parseInt(process.env.NEAR_STEP_DAYS || '1', 10),  // ...sampled every Nth day (1 = every day)
  step: parseInt(process.env.DATE_STEP_DAYS || '7', 10),      // after the dense zone: every Nth day
  // Ticket types to compare. "roundtrip" = buy a return ticket but only fly the
  // outbound (sometimes cheaper than one way); its return date is RETURN_AFTER_DAYS later.
  kinds: (process.env.TRIP_TYPES || 'oneway,roundtrip').split(',').map(s => s.trim()).filter(k => k === 'oneway' || k === 'roundtrip'),
  returnAfter: parseInt(process.env.RETURN_AFTER_DAYS || '14', 10),
  maxOptions: parseInt(process.env.MAX_OPTIONS || '3', 10),   // options stored per search (free on SerpAPI one-way)
  freshHours: parseInt(process.env.FRESH_HOURS || '20', 10),  // skip cells refreshed more recently
  delayMs: parseInt(process.env.DELAY_MS || '350', 10),       // politeness delay between API calls
  maxSearches: parseInt(process.env.MAX_SEARCHES || '2', 10), // hard cap per run (1 SerpAPI call per one-way search)
};
if (cfg.windowStart < today()) cfg.windowStart = today(); // never search the past

const CITY = {
  FRA:{pt:'Frankfurt',en:'Frankfurt'}, LUX:{pt:'Luxemburgo',en:'Luxembourg'},
  BRU:{pt:'Bruxelas',en:'Brussels'}, CGN:{pt:'Colônia',en:'Cologne'},
  DUS:{pt:'Düsseldorf',en:'Düsseldorf'}, AMS:{pt:'Amsterdã',en:'Amsterdam'},
  CDG:{pt:'Paris',en:'Paris'},
  GRU:{pt:'São Paulo',en:'São Paulo'}, CWB:{pt:'Curitiba',en:'Curitiba'},
  JOI:{pt:'Joinville',en:'Joinville'}, NVT:{pt:'Navegantes',en:'Navegantes'},
  FLN:{pt:'Florianópolis',en:'Florianópolis'},
};
const city = c => CITY[c] || { pt: c, en: c };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = d => d.toISOString().slice(0, 10);
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d; }
const toEur = (price, cur) => (cur && cur !== 'EUR') ? Math.round(price * cfg.currencyToEur) : price;
const gflights = (o, d, dep, ret) =>
  'https://www.google.com/travel/flights?q=' + encodeURIComponent(ret
    ? `Flights to ${city(d).en} from ${city(o).en} on ${dep} through ${ret}`
    : `One way flights to ${city(d).en} from ${city(o).en} on ${dep}`);

// Last check time per (route|departure date|kind), so we skip cells refreshed
// within FRESH_HOURS and search the stalest first.
async function getFreshness() {
  try {
    const r = await fetch(cfg.targetUrl + '/api/prices');
    const d = await r.json();
    const map = {};
    for (const [k, R] of Object.entries(d.routeData || {})) {
      for (const [day, o] of Object.entries((R.variants && R.variants.noBag && R.variants.noBag.days) || {})) {
        const checked = Object.assign({}, o && o.checkedAt ? { oneway: o.checkedAt } : {}, (o && o.checked) || {});
        for (const [kind, at] of Object.entries(checked)) map[k + '|' + day + '|' + kind] = at;
      }
    }
    return map;
  } catch (e) { return {}; }
}

async function postRoute(routeKey, R) {
  const body = { checkedAt: new Date().toISOString(), routeData: { [routeKey]: R } };
  const r = await fetch(cfg.targetUrl + '/api/update-prices', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-update-secret': cfg.secret },
    body: JSON.stringify(body),
  });
  const txt = await r.text().catch(() => '');
  console.log(`  POST ${routeKey} -> ${r.status} ${txt.slice(0, 80)}`);
}

async function main() {
  if (!cfg.token) { console.error(`FATAL: ${TOKEN_ENV} not set`); process.exit(1); }
  if (!cfg.secret) { console.error('FATAL: UPDATE_SECRET not set'); process.exit(1); }

  // Dense zone (every NEAR_STEP_DAYS for the next NEAR_DAYS), then every DATE_STEP_DAYS.
  const dates = [];
  const nearEnd = fmt(addDays(cfg.windowStart, cfg.nearDays));
  const last = fmt(addDays(cfg.windowStart, cfg.windowDays));
  for (let d = new Date(cfg.windowStart + 'T00:00:00Z'); fmt(d) <= last;) {
    dates.push(fmt(d));
    d.setUTCDate(d.getUTCDate() + (fmt(d) < nearEnd ? cfg.nearStep : cfg.step));
  }
  const fresh = await getFreshness();
  const now = Date.now();

  // Every (route, date, ticket type) cell. Never-checked first, then nearest
  // departure, then stalest — so the next weeks fill in first and a small
  // MAX_SEARCHES cap still sweeps the whole grid over successive runs.
  const cells = [];
  for (const dep of dates) for (const o of cfg.origins) for (const dst of cfg.dests) for (const kind of cfg.kinds) {
    const key = `${o}-${dst}`, at = fresh[key + '|' + dep + '|' + kind];
    if (at && (now - new Date(at)) / 3600000 < cfg.freshHours) continue;
    cells.push({ o, dst, key, dep, kind, at: at || '' });
  }
  cells.sort((a, b) => (a.at ? 1 : 0) - (b.at ? 1 : 0) || a.dep.localeCompare(b.dep) || a.at.localeCompare(b.at));

  console.log(`Collector start [${cfg.provider}] ${cfg.kinds.join('+')}: ${cfg.origins.length}x${cfg.dests.length} routes, ` +
    `${dates.length} dates ${dates[0]}..${dates[dates.length - 1]}, ${cells.length} stale cells, cap ${cfg.maxSearches}`);

  const byRoute = {};
  let searches = 0, cheapest = { price: Infinity };
  for (const c of cells.slice(0, cfg.maxSearches)) {
    const ret = c.kind === 'roundtrip' ? fmt(addDays(c.dep, cfg.returnAfter)) : null;
    try {
      const offers = await search({ origin: c.o, dest: c.dst, departDate: c.dep, returnDate: ret || undefined,
        adults: cfg.adults, infants: cfg.infants, fetchReturn: false, token: cfg.token, currency: 'EUR', options: cfg.maxOptions });
      searches++;
      const checkedAt = new Date().toISOString();
      const samples = offers.slice(0, cfg.maxOptions).map(of => ({
        kind: c.kind, tripDays: ret ? cfg.returnAfter : 0, ...(ret ? { returnDate: ret } : {}),
        price: toEur(of.price, of.currency),
        bookingUrl: of.bookingUrl || gflights(c.o, c.dst, c.dep, ret),
        checkedAt, out: of.out,
      }));
      // An empty result is still recorded so the cell counts as checked and we
      // don't spend quota on it again within FRESH_HOURS.
      const R = byRoute[c.key] || (byRoute[c.key] = { origin: city(c.o), oCode: c.o, dest: city(c.dst), dCode: c.dst, variants: { noBag: { days: {} } } });
      const day = R.variants.noBag.days[c.dep] || (R.variants.noBag.days[c.dep] = { samples: [], checked: {} });
      day.samples.push(...samples);
      day.checked[c.kind] = checkedAt;
      for (const s of samples) if (s.price < cheapest.price) cheapest = { price: s.price, key: c.key, dep: c.dep, kind: c.kind };
      console.log(`  ${c.key} ${c.dep} ${c.kind}: ${samples.length ? samples.map(s => '€' + s.price).join(', ') : 'no flights'}`);
    } catch (e) {
      console.log(`  search fail ${c.key} ${c.dep} ${c.kind}: ${String(e).slice(0, 160)}`);
    }
    await sleep(cfg.delayMs);
  }

  for (const [key, R] of Object.entries(byRoute)) await postRoute(key, R);

  console.log(`Done. searches=${searches} routesPosted=${Object.keys(byRoute).length}` +
    (cheapest.price < Infinity ? ` cheapest=€${cheapest.price} ${cheapest.key} ${cheapest.dep} ${cheapest.kind}` : ''));
}

main().catch(e => { console.error('Collector crashed:', e); process.exit(1); });
