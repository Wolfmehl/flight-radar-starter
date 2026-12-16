#!/usr/bin/env node
// Flight search for Claude Code. No API key, no packages: needs only Node 18+.
// Run `node search/flights.js help` for the commands.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TRIP = path.join(ROOT, 'trip.json');
const OUT = path.join(ROOT, 'site', 'results.js');
const KIWI = 'https://mcp.kiwi.com'; // Kiwi.com's public flight search for AI assistants
const PAUSE_MS = 3000;               // faster requests come back as "Something went wrong."

const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = msg => { console.error('Error: ' + msg); process.exit(1); };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
const days = r => Array.from({ length: daysBetween(r.from, r.to) + 1 }, (_, i) => addDays(r.from, i));

/* ---------------------------- trip and results ---------------------------- */
function readTrip() {
  if (!fs.existsSync(TRIP)) die('trip.json is missing. Copy trip.example.json and fill it in.');
  let t;
  try { t = JSON.parse(fs.readFileSync(TRIP, 'utf8')); } catch (e) { die('trip.json is not valid JSON: ' + e.message); }
  for (const k of ['from', 'to']) {
    if (!Array.isArray(t[k]) || !t[k].length || t[k].some(c => !/^[A-Z]{3}$/.test(c))) die(`trip.json "${k}" must list airport codes, e.g. ["FRA","AMS"]`);
  }
  for (const k of ['depart', 'return']) {
    if (k === 'return' && !t.return) continue;
    const r = t[k];
    if (!r || !DATE.test(r.from) || !DATE.test(r.to) || r.from > r.to) die(`trip.json "${k}" needs "from" and "to" dates (YYYY-MM-DD), earliest first`);
  }
  const times = [t.return && t.return.arriveBy].concat(typeof t.depart.notBefore === 'object' ? Object.values(t.depart.notBefore || {}) : t.depart.notBefore).filter(Boolean);
  if (times.some(x => !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(x))) die('"notBefore" and "arriveBy" need a date and time, e.g. 2027-02-10T16:00');
  if (t.depart.to < new Date().toISOString().slice(0, 10)) die('the departure dates in trip.json are in the past');
  if (t.return && t.return.to < t.depart.from) die('the return dates are before the departure dates');
  return Object.assign({ adults: 1, children: 0, infants: 0, currency: 'EUR', maxStops: 2, separateTickets: false, driveMinutes: {} }, t);
}
// Results belong to one trip: searching for another one starts from scratch.
const tripKey = t => JSON.stringify([t.from, t.to, t.depart, t.return || null, t.adults, t.children, t.infants, t.currency]);
function readResults(trip) {
  const empty = { trip, flights: [], picks: [], history: [], updatedAt: null };
  if (!fs.existsSync(OUT)) return empty;
  const m = fs.readFileSync(OUT, 'utf8').match(/^window\.RESULTS = ([\s\S]*);\s*$/);
  const r = m ? JSON.parse(m[1]) : empty;
  return tripKey(r.trip) === tripKey(trip) ? Object.assign(r, { trip }) : empty;
}
function save(r, priced = true) {
  r.flights = r.flights.filter(f => fits(f, r.trip)).sort((a, b) => a.price - b.price || a.out.minutes - b.out.minutes);
  r.picks = r.picks.filter(p => r.flights.some(f => f.id === p.id));
  if (priced) r.updatedAt = new Date().toISOString();
  const best = r.flights[0] ? r.flights[0].price : null;
  if (priced && best != null) r.history = r.history.concat({ t: r.updatedAt, best }).slice(-200);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, 'window.RESULTS = ' + JSON.stringify(r, null, 1) + ';\n');
}
const first = l => l.route[0], last = l => l.route[l.route.length - 1];
const notBefore = (t, airport) => (typeof t.depart.notBefore === 'string' ? t.depart.notBefore : (t.depart.notBefore || {})[airport]) || '';
// Kiwi.com also returns airports near the requested one (Weeze for Düsseldorf).
const otherAirports = (f, t) => [first(f.out), ...(f.back ? [last(f.back)] : [])].filter(c => !t.from.includes(c))
  .concat([last(f.out), ...(f.back ? [first(f.back)] : [])].filter(c => !t.to.includes(c)));
function fits(f, t) {
  if (otherAirports(f, t).length) return false;
  const inRange = (iso, r) => iso.slice(0, 10) >= r.from && iso.slice(0, 10) <= r.to;
  if (!inRange(f.out.departs, t.depart)) return false;
  if (f.out.departs < notBefore(t, first(f.out))) return false;
  if (f.out.stops > t.maxStops) return false;
  if (!t.return) return true;
  if (f.back && f.back.stops > t.maxStops) return false;
  if (!inRange(f.back ? f.back.departs : f.returnDate, t.return)) return false;
  return !(t.return.arriveBy && f.back && f.back.arrives > t.return.arriveBy);
}
const idOf = f => [f.source[0], f.out.route[0], f.out.route[f.out.route.length - 1], f.out.departs.slice(5, 16).replace(/\D/g, ''), f.out.minutes,
  f.back ? f.back.departs.slice(5, 16).replace(/\D/g, '') + '-' + f.back.minutes : (f.returnDate || '').slice(5).replace(/\D/g, '')].filter(Boolean).join('-');

/* ------------------------------- Kiwi.com -------------------------------- */
async function kiwi() {
  let session, n = 0;
  const rpc = async (method, params, reply = true) => {
    const res = await fetch(KIWI, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: Object.assign({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, session ? { 'mcp-session-id': session } : {}),
      body: JSON.stringify(Object.assign({ jsonrpc: '2.0', method, params }, reply ? { id: ++n } : {})),
    });
    session = res.headers.get('mcp-session-id') || session;
    const text = await res.text();
    if (!res.ok) throw new Error('Kiwi.com answered ' + res.status);
    if (!reply) return null;
    const json = JSON.parse(text.trimStart().startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).join(''));
    if (json.error) throw new Error(json.error.message);
    return json.result;
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flight-radar-starter', version: '2.0' } });
  await rpc('notifications/initialized', {}, false);
  return async args => {
    let why;
    for (const backoff of [0, 5000, 10000, 20000]) {
      if (backoff) await sleep(backoff);
      try {
        const r = await rpc('tools/call', { name: 'search-flight', arguments: args });
        const d = r.structuredContent || JSON.parse(r.content[0].text);
        if (!r.isError && !d.error) return d.itineraries || [];
        why = d.error || 'search failed';
      } catch (e) { why = e.message; }
    }
    throw new Error(why);
  };
}
function kiwiLeg(l) {
  const s = l.segments;
  return {
    route: [s[0].from, ...s.map(x => x.to)], departs: l.departureTime.slice(0, 16), arrives: l.arrivalTime.slice(0, 16),
    minutes: Math.round(l.durationSeconds / 60), stops: l.stops, airline: [...new Set(s.map(x => x.carrierName))].join(', '),
    layovers: s.slice(1).map((x, i) => ({ city: x.fromCity, minutes: Math.round((Date.parse(x.departureTime + 'Z') - Date.parse(s[i].arrivalTime + 'Z')) / 6e4), change: x.from !== s[i].to })),
  };
}
async function search(limit) {
  const trip = readTrip(), res = readResults(trip);
  const dmy = iso => iso.split('-').reverse().join('/');
  // One request per route and departure day; whole date ranges if that is too many.
  const pairs = trip.from.flatMap(a => trip.to.map(b => [a, b]));
  let jobs = pairs.flatMap(p => days(trip.depart).map(d => [...p, d, d]));
  if (jobs.length > limit) jobs = pairs.map(p => [...p, trip.depart.from, trip.depart.to]);
  if (jobs.length > limit) die(`${jobs.length} routes is more than the limit of ${limit}. Use fewer airports, or raise it with --max.`);
  console.log(`${jobs.length} searches, about ${Math.max(1, Math.round(jobs.length * 5 / 60))} min`);
  const ask = await kiwi(), found = [], ignored = {};
  let failed = 0;
  for (const [i, [a, b, d1, d2]] of jobs.entries()) {
    if (i) await sleep(PAUSE_MS);
    const args = {
      flyFrom: a, flyTo: b, departureDate: dmy(d1), adults: trip.adults, children: trip.children, infants: trip.infants,
      currency: trip.currency, max_sector_stopovers: trip.maxStops, allow_self_transfer: !!trip.separateTickets,
    };
    if (d2 !== d1) args.departureDateTo = dmy(d2);
    if (trip.return) {
      const first = trip.return.from < d1 ? d1 : trip.return.from;
      args.returnDate = dmy(first);
      if (trip.return.to > first) args.returnDateTo = dmy(trip.return.to);
    }
    const nb = notBefore(trip, a);
    if (d1 === d2 && nb.slice(0, 10) === d1) args.dtime_from = +nb.slice(11, 13);
    const name = `${a}-${b} ${d1}${d2 !== d1 ? '..' + d2 : ''}`;
    try {
      const toFlight = x => {
        const f = { source: 'kiwi', price: Math.ceil(x.price), out: kiwiLeg(x.outbound), link: x.bookingUrl, checkedAt: new Date().toISOString() };
        if (x.baggage) f.bags = { cabin: x.baggage.cabinBag, checked: x.baggage.checkedBag };
        if (x.inbound) f.back = kiwiLeg(x.inbound);
        return Object.assign({ id: idOf(f) }, f);
      };
      let all = (await ask(args)).map(toFlight);
      // Answers stop at 15 flights. If many of them don't fit, ask again in another order.
      if (all.length >= 15 && all.filter(f => fits(f, trip)).length < 8) {
        await sleep(PAUSE_MS);
        all = all.concat((await ask(Object.assign({}, args, { sort: 'duration' }))).map(toFlight));
      }
      for (const c of new Set(all.flatMap(f => otherAirports(f, trip)))) ignored[c] = true;
      const list = all.filter((f, i) => fits(f, trip) && all.findIndex(g => g.id === f.id) === i).sort((x, y) => x.price - y.price);
      found.push(...list);
      console.log(`  ${name}: ${list.length ? list.length + ' flights, from ' + list[0].price + ' ' + trip.currency : 'nothing that fits'}`);
    } catch (e) { failed++; console.log(`  ${name}: FAILED (${e.message})`); }
  }
  if (failed === jobs.length) die('every search failed, so the old results were kept. Try again in a few minutes.');
  // A complete run replaces the old Kiwi fares; after failures, keep them.
  const byId = new Map((failed ? res.flights : res.flights.filter(f => f.source !== 'kiwi')).map(f => [f.id, f]));
  const fresh = new Map();
  for (const f of found) if (!fresh.has(f.id) || fresh.get(f.id).price > f.price) fresh.set(f.id, f);
  for (const [id, f] of fresh) byId.set(id, f);
  res.flights = [...byId.values()];
  save(res);
  if (Object.keys(ignored).length) console.log(`Ignored flights using nearby airports: ${Object.keys(ignored).join(', ')}. To include one, add it to trip.json.`);
  if (failed) console.log(`${failed} of ${jobs.length} searches failed. Run the search again to fill the gaps.`);
  list(10);
}

/* ------------------------------ Google Flights ---------------------------- */
function googleUrl(t, from, to, out, back) {
  const B = (...x) => Buffer.concat(x.map(y => Buffer.from(y)));
  const ap = (tag, c) => B([tag, 7, 8, 1, 0x12, 3], c);
  const leg = (d, os, ds) => { const i = B([0x12, 10], d, ...os.map(c => ap(0x6a, c)), ...ds.map(c => ap(0x72, c))); return B([0x1a, i.length], i); };
  const legs = [leg(out, from, to)].concat(back ? [leg(back, to, from)] : []);
  const pax = [].concat(Array(t.adults).fill(1), Array(t.children).fill(2), Array(t.infants).fill(3)).flatMap(p => [0x40, p]);
  const tfs = B([8, 0x1c, 0x10, 2], ...legs, pax, [0x48, 1, 0x70, 1, 0x82, 1, 0x0b, 8], Buffer.alloc(9, 0xff), [1, 0x98, 1, back ? 1 : 2]).toString('base64url');
  return `https://www.google.com/travel/flights/search?tfs=${tfs}&hl=en&curr=${t.currency}`;
}
function links(n) {
  const t = readTrip(), r = readResults(t), seen = new Set(), out = [];
  const add = (a, b, d, e) => { const k = [a, b, d, e].join(); if (!seen.has(k) && out.length < n) { seen.add(k); out.push([a, b, d, e]); } };
  // Cheapest date per route first, then the next cheapest dates.
  const key = f => [f.out.route[0], f.out.route[f.out.route.length - 1], f.out.departs.slice(0, 10), t.return ? (f.back ? f.back.departs.slice(0, 10) : f.returnDate) : ''];
  const routes = new Set();
  for (const f of r.flights) { const k = key(f), pair = k[0] + k[1]; if (t.from.includes(k[0]) && t.to.includes(k[1]) && !routes.has(pair)) { routes.add(pair); add(...k); } }
  for (const a of t.from) for (const b of t.to) if (!routes.has(a + b)) add(a, b, t.depart.from, t.return ? t.return.from : '');
  for (const f of r.flights) { const k = key(f); if (t.from.includes(k[0]) && t.to.includes(k[1])) add(...k); }
  for (const [a, b, d, e] of out) console.log(`${a}-${b} ${d}${e ? ' / ' + e : ''}\n${googleUrl(t, [a], [b], d, e)}\n`);
}
// Lines from google-extract.js, under a "# YYYY-MM-DD" heading with the return date (round trips).
function add(file) {
  if (!file || !fs.existsSync(file)) die('give the file with the copied lines, e.g. add google.txt');
  const t = readTrip(), r = readResults(t);
  let back = '', added = 0, skipped = 0;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) { back = (line.match(/\d{4}-\d{2}-\d{2}/) || [''])[0]; continue; }
    const [price, route, departs, arrives, minutes, airline, lays] = line.split('|');
    if (!/^\d+$/.test(price) || !/^[A-Z]{3}-[A-Z]{3}$/.test(route || '') || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(departs || '')) { skipped++; continue; }
    if (t.return && !back) die('for a round trip, put the return date above the lines: # 2027-02-24');
    const [a, b] = route.split('-');
    const layovers = (lays || '').split(';').filter(Boolean).map(l => { const p = l.split(':'); return { city: p[0], minutes: +p[1], change: p[2] === 'change' }; });
    const f = { source: 'google', price: +price, out: { route: [a, b], departs, arrives, minutes: +minutes, stops: layovers.length, airline, layovers },
      link: googleUrl(t, [a], [b], departs.slice(0, 10), back), checkedAt: new Date().toISOString() };
    if (t.return) f.returnDate = back;
    f.id = idOf(f);
    if (!fits(f, t)) { skipped++; continue; }
    r.flights = r.flights.filter(x => x.id !== f.id).concat(f);
    added++;
  }
  if (added) save(r);
  console.log(`${added} Google fares added, ${skipped} skipped (unreadable or outside the trip's limits).`);
  if (added) list(10);
}

/* -------------------------------- output --------------------------------- */
const hm = m => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
function legText(l) {
  const lay = l.layovers.map(x => `${x.city} ${hm(x.minutes)}${x.change ? ' CHANGE OF AIRPORT' : ''}`).join(', ');
  return `${first(l)}-${last(l)} ${l.departs.replace('T', ' ')} -> ${l.arrives.replace('T', ' ')} (${hm(l.minutes)}, ${l.stops ? 'via ' + lay : 'direct'}) ${l.airline}`;
}
function list(n) {
  const r = readResults(readTrip());
  if (!r.flights.length) return console.log('No flights saved for this trip.');
  console.log(`\n${r.flights.length} flights saved. Cheapest ${Math.min(n, r.flights.length)}:`);
  for (const f of r.flights.slice(0, n)) {
    console.log(`\n[${f.id}] ${f.price} ${r.trip.currency}  ${f.out.route.join('-')}  (${f.source})\n  out:  ${legText(f.out)}`);
    if (f.back) console.log(`  back: ${legText(f.back)}`); else if (f.returnDate) console.log(`  back: ${f.returnDate}, times on Google Flights`);
    if (f.bags) console.log(`  bags: ${f.bags.cabin} cabin, ${f.bags.checked} checked included (whole group)`);
    if (f.source === 'kiwi') console.log(`  link: ${f.link}`);
  }
}
function pick(id, note) {
  const r = readResults(readTrip());
  if (!r.flights.some(f => f.id === id)) die(`no saved flight has the id ${id}. See: node search/flights.js list`);
  r.picks = r.picks.filter(p => p.id !== id).concat({ id, note: note || '' });
  save(r, false);
  console.log('Pick saved.');
}

const HELP = `node search/flights.js <command>

  search [--max 60]   search Kiwi.com for trip.json and save the results
  links [8]           Google Flights links for the most promising routes and dates
  add <file>          add fares read from Google Flights (see google-extract.js)
  list [15]           print the cheapest saved flights
  pick <id> "note"    recommend a flight on the page, with a reason
  unpick              remove all recommendations

Results go to site/results.js. Open site/index.html to see them.`;

(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  const num = (v, d) => (v === undefined ? d : /^\d+$/.test(v) && +v > 0 ? +v : die('expected a number, got ' + v));
  if (cmd === 'search') await search(a === '--max' ? num(b, 60) : 60);
  else if (cmd === 'links') links(num(a, 8));
  else if (cmd === 'add') add(a);
  else if (cmd === 'list') list(num(a, 15));
  else if (cmd === 'pick') pick(a, b);
  else if (cmd === 'unpick') { const r = readResults(readTrip()); r.picks = []; save(r, false); console.log('Picks removed.'); }
  else { console.log(HELP); if (cmd && cmd !== 'help') process.exitCode = 1; }
})().catch(e => die(e.message));
