// SerpAPI Google Flights provider adapter.
// Reference implementation matching collector/duffel.js: given one round-trip
// search, returns offers already normalized into this project's Leg/sample
// shape, so collect.js can swap providers with a single import.
//
// Uses SerpAPI's Google Flights engine: https://serpapi.com/google-flights-api
// Google Flights round trips are TWO requests:
//   1. outbound options — each carries a `departure_token` and the TOTAL price
//   2. resend with that token → inbound options + the confirmed total
// So one fully-detailed round trip costs ~2 SerpAPI searches. The free tier is
// ~100 searches/month, so budget with MAX_SEARCHES + FRESH_HOURS (see .env.example).
//
// Node 18+ (global fetch). No dependencies.

const BASE = 'https://serpapi.com/search.json';

// Airports inside Brazil → a layover there is "domestic" (intl:false).
const BRAZIL = new Set(['GRU','CGH','VCP','GIG','SDU','BSB','CWB','JOI','NVT','FLN','POA','CNF','SSA','REC','FOR','IGU','MGF','LDB']);
const isBrazil = code => BRAZIL.has(code);

// "2026-10-15 08:45" (local, no tz) → "2026-10-15T08:45"
const toIso = t => (t || '').trim().replace(' ', 'T').slice(0, 16);
const min2sec = m => Math.max(0, Math.round((+m || 0) * 60));

function normSegment(f) {
  const dep = f.departure_airport || {}, arr = f.arrival_airport || {};
  const num = (f.flight_number || '').trim();
  const code = num.split(/\s+/)[0] || '';   // "LH 507" → "LH"
  return {
    from: dep.id || '',
    to: arr.id || '',
    fromCity: dep.name || dep.id || '',      // SerpAPI gives airport name, not city
    toCity: arr.name || arr.id || '',
    carrier: code,
    carrierName: f.airline || '',
    flightNo: num,
    depIso: toIso(dep.time),
    arrIso: toIso(arr.time),
  };
}

// Build a Leg from a SerpAPI flight result (flights[] + layovers[] + total_duration).
function normLeg(result) {
  const segs = (result.flights || []).map(normSegment);
  const serpLay = result.layovers || [];
  const layovers = [];
  for (let i = 0; i < segs.length - 1; i++) {
    const L = serpLay[i] || {};
    // Prefer SerpAPI's layover duration (minutes); fall back to the local-time
    // gap (safe here — a layover is at one airport, so both sides share a tz).
    const sec = L.duration != null
      ? min2sec(L.duration)
      : Math.max(0, Math.round((new Date(segs[i + 1].depIso) - new Date(segs[i].arrIso)) / 1000));
    layovers.push({
      at: segs[i].to,
      city: L.name || segs[i].toCity || segs[i].to,
      sec,
      intl: !isBrazil(segs[i].to),
      airportChange: segs[i].to !== segs[i + 1].from,
    });
  }
  const first = segs[0] || {}, last = segs[segs.length - 1] || {};
  return {
    stops: Math.max(0, segs.length - 1),
    route: [first.from, ...segs.map(s => s.to)].filter(Boolean),
    depIso: first.depIso || '',
    arrIso: last.arrIso || '',
    durSec: min2sec(result.total_duration),
    segs,
    layovers,
  };
}

async function serpGet(params, timeoutMs) {
  const qs = new URLSearchParams(params).toString();
  const ctrl = AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await fetch(BASE + '?' + qs, { signal: ctrl });
  const json = await res.json().catch(() => ({}));
  // "No results" is a valid answer (e.g. no flights left that day), not a
  // failure — return it as empty so the cell is marked checked and not re-spent.
  if (res.ok && /hasn't returned any results/i.test(String(json.error || ''))) {
    return { best_flights: [], other_flights: [] };
  }
  if (!res.ok || json.error) {
    throw new Error('SerpAPI HTTP ' + res.status + ' ' + String(json.error || '').slice(0, 200));
  }
  return json;
}

function sortByPrice(list) {
  return (list || [])
    .filter(f => Array.isArray(f.flights) && f.flights.length)
    .sort((a, b) => (a.price || Infinity) - (b.price || Infinity));
}

/**
 * Search one round trip (or one way, when returnDate is omitted) via SerpAPI Google Flights. Returns normalized offers
 * (cheapest first) in the shared {price,currency,out,in,bookingUrl} shape.
 *
 * Cost: 1 request for the outbound list + 1 request per stored option to fetch
 * its inbound leg. `options` (and SERPAPI_MAX_OPTIONS, default 1) caps that.
 * Set SERPAPI_FETCH_RETURN=0 to skip the inbound fetch (1 request/search, but
 * the inbound itinerary is left as a minimal placeholder).
 *
 * @param {{origin,dest,departDate,returnDate,token,adults?,infants?,currency?,options?,timeoutMs?}} p
 */
async function serpapiSearch({ origin, dest, departDate, returnDate, token,
  adults = 2, infants = 1, currency = 'EUR', options, timeoutMs = 25000,
  fetchReturn = process.env.SERPAPI_FETCH_RETURN !== '0' }) {
  const optCap = Math.max(1, Math.min(
    options || 1, parseInt(process.env.SERPAPI_MAX_OPTIONS || '1', 10)));

  const common = {
    engine: 'google_flights',
    departure_id: origin,
    arrival_id: dest,
    outbound_date: departDate,
    ...(returnDate ? { return_date: returnDate } : {}),
    type: returnDate ? '1' : '2',   // 1 = round trip, 2 = one way
    travel_class: '1',    // 1 = economy
    adults: String(adults),
    infants_on_lap: String(infants),
    currency,             // ask Google for EUR directly → no conversion needed
    hl: 'en',
    gl: process.env.SERPAPI_GL || 'de',
    api_key: token,
  };

  const first = await serpGet(common, timeoutMs);
  const outbound = sortByPrice([...(first.best_flights || []), ...(first.other_flights || [])]);
  if (!outbound.length) return [];

  const offers = [];
  if (!returnDate || !fetchReturn) {
    // One way — or a round trip whose return leg we don't need (only the
    // outbound will be flown): the first request already has the outbound
    // itinerary + the TOTAL ticket price, so 1 request per search and several
    // options cost nothing extra.
    for (const o of outbound.slice(0, Math.max(1, options || 1))) {
      offers.push({ price: Math.round(o.price), currency, out: normLeg(o), in: null, bookingUrl: null });
    }
    return offers;
  }
  for (const o of outbound.slice(0, optCap)) {
    let inLeg = null;
    if (fetchReturn && o.departure_token) {
      try {
        const second = await serpGet({ ...common, departure_token: o.departure_token }, timeoutMs);
        const ret = sortByPrice([...(second.best_flights || []), ...(second.other_flights || [])])[0];
        if (ret) inLeg = normLeg(ret);
      } catch (e) { /* keep the outbound + price even if the return fetch fails */ }
    }
    if (!inLeg) {
      // Minimal placeholder so the frontend's inbound section still renders.
      inLeg = { stops: 0, route: [], depIso: returnDate + 'T00:00', arrIso: '', durSec: 0, segs: [], layovers: [] };
    }
    offers.push({
      price: Math.round(o.price),
      currency,
      out: normLeg(o),
      in: inLeg,
      bookingUrl: null,   // no per-offer deep link → collector fills a Google Flights link
    });
  }
  return offers;
}

module.exports = { serpapiSearch, isBrazil, normLeg, parseIsoTime: toIso };
