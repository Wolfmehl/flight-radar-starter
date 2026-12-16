// Duffel flight-search provider adapter.
// Reference implementation for the server-side collector. Given one round-trip
// search, returns offers already normalized into this project's Leg/sample shape,
// so swapping providers only means writing another file with the same output.
//
// Docs: https://duffel.com/docs/api/offer-requests/create-offer-request-with-offers
// Node 18+ (global fetch). No dependencies.

const BASE = 'https://api.duffel.com';

// Airports inside Brazil → a layover there is "domestic" (intl:false).
const BRAZIL = new Set(['GRU','CGH','VCP','GIG','SDU','BSB','CWB','JOI','NVT','FLN','POA','CNF','SSA','REC','FOR','IGU','MGF','LDB']);
const isBrazil = code => BRAZIL.has(code);

// ISO-8601 duration ("PT17H5M", "P1DT2H") → seconds.
function parseIsoDuration(s) {
  const m = /P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/.exec(s || '');
  if (!m) return 0;
  return (+(m[1]||0))*86400 + (+(m[2]||0))*3600 + (+(m[3]||0))*60;
}

function normSegment(s) {
  const mc = s.marketing_carrier || s.operating_carrier || {};
  const num = s.marketing_carrier_flight_number || s.operating_carrier_flight_number || '';
  return {
    from: s.origin && s.origin.iata_code,
    to: s.destination && s.destination.iata_code,
    fromCity: (s.origin && (s.origin.city_name || s.origin.name)) || '',
    toCity: (s.destination && (s.destination.city_name || s.destination.name)) || '',
    carrier: mc.iata_code || '',
    carrierName: mc.name || '',
    flightNo: (mc.iata_code || '') + (num || ''),
    depIso: (s.departing_at || '').slice(0, 16),  // "YYYY-MM-DDTHH:MM"
    arrIso: (s.arriving_at || '').slice(0, 16),
  };
}

function normSlice(sl) {
  const segs = (sl.segments || []).map(normSegment);
  const layovers = [];
  for (let i = 0; i < segs.length - 1; i++) {
    const sec = Math.max(0, Math.round((new Date(segs[i+1].depIso) - new Date(segs[i].arrIso)) / 1000));
    layovers.push({
      at: segs[i].to,
      city: segs[i].toCity || segs[i].to,
      sec,
      intl: !isBrazil(segs[i].to),
      airportChange: segs[i].to !== segs[i+1].from,
    });
  }
  const first = segs[0] || {}, last = segs[segs.length - 1] || {};
  return {
    stops: Math.max(0, segs.length - 1),
    route: [first.from, ...segs.map(s => s.to)].filter(Boolean),
    depIso: first.depIso,
    arrIso: last.arrIso,
    durSec: parseIsoDuration(sl.duration),
    segs,
    layovers,
  };
}

function normalizeOffer(o) {
  const slices = o.slices || [];
  if (!slices.length) return null;
  return {
    price: Math.round(parseFloat(o.total_amount)),
    currency: o.total_currency,
    out: normSlice(slices[0]),
    in: slices[1] ? normSlice(slices[1]) : null, // null for one-way searches
    bookingUrl: null, // Duffel is book-via-API; no public deep link — collector fills a Google Flights link instead
  };
}

/**
 * Search one round trip. Returns normalized offers (cheapest first).
 * @param {{origin,dest,departDate,returnDate,token,adults?,infants?,timeoutMs?}} p
 */
async function duffelSearch({ origin, dest, departDate, returnDate, token, adults = 2, infants = 1, timeoutMs = 25000 }) {
  const passengers = [];
  for (let i = 0; i < adults; i++) passengers.push({ type: 'adult' });
  for (let i = 0; i < infants; i++) passengers.push({ type: 'infant_without_seat' });

  const body = {
    data: {
      // returnDate omitted → one-way (single slice)
      slices: [
        { origin, destination: dest, departure_date: departDate },
        ...(returnDate ? [{ origin: dest, destination: origin, departure_date: returnDate }] : []),
      ],
      passengers,
      cabin_class: 'economy',
    },
  };

  const ctrl = AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await fetch(BASE + '/air/offer_requests?return_offers=true', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Duffel-Version': 'v2',
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify(body),
    signal: ctrl,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error('Duffel HTTP ' + res.status + ' ' + txt.slice(0, 300));
  }
  const json = await res.json();
  const offers = (json && json.data && json.data.offers) || [];
  return offers.map(normalizeOffer).filter(Boolean).sort((a, b) => a.price - b.price);
}

module.exports = { duffelSearch, isBrazil, parseIsoDuration };
