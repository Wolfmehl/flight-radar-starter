// Zero-dependency Node server (no npm install needed) — serves the static
// frontend, a public /api/prices endpoint, and a secret-protected
// /api/update-prices endpoint that the daily price-check job posts to.
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const PORT = process.env.PORT || 3000;
const UPDATE_SECRET = process.env.UPDATE_SECRET || '';
// Point DATA_DIR at a Railway volume mount (e.g. /data) if you attach one,
// so price updates survive container restarts/redeploys. Defaults to a
// local folder baked into the deploy, which still works fine day-to-day
// since we update via POST rather than redeploying.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROUTE_DATA_PATH = path.join(DATA_DIR, 'routeData.json');
const META_PATH = path.join(DATA_DIR, 'meta.json');
const STARS_PATH = path.join(DATA_DIR, 'stars.json');
const ROUNDTRIP_PATH = path.join(DATA_DIR, 'roundtrip.json');
const ROUNDTRIP_INBOX_PATH = path.join(DATA_DIR, 'roundtrip-inbox.json');
const ROUNDTRIP_RETS_PATH = path.join(DATA_DIR, 'roundtrip-rets-inbox.json');
const STAR_ID = /^[A-Z]{3}-[A-Z]{3}\|\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?\|(oneway|roundtrip)$/;

// One-way edition: drop departure dates already in the past, so stored data
// only ever covers "today onward".
function pruneDeparted(routeData) {
    const today = new Date().toISOString().slice(0, 10);
    for (const R of Object.values(routeData)) {
          for (const v of Object.values((R && R.variants) || {})) {
                  for (const day of Object.keys((v && v.days) || {})) if (day < today) delete v.days[day];
          }
    }
    return routeData;
}

function readJSON(p, fallback) {
    try {
          return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
          return fallback;
    }
}

function writeJSON(p, obj) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}

if (!fs.existsSync(META_PATH)) {
    writeJSON(META_PATH, { lastUpdated: null, mode: 'oneway' });
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

function sendJSON(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

function serveStatic(req, res, pathname) {
    let filePath = pathname === '/' ? '/index.html' : pathname;
    filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, filePath);
    if (!fullPath.startsWith(PUBLIC_DIR)) {
          res.writeHead(403);
          return res.end('Forbidden');
    }
    fs.readFile(fullPath, (err, data) => {
          if (err) {
                  res.writeHead(404, { 'Content-Type': 'text/plain' });
                  return res.end('Not found');
          }
          const ext = path.extname(fullPath);
          res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
          res.end(data);
    });
}

function readBody(req, cb) {
    let chunks = [];
    let size = 0;
    req.on('data', (c) => {
          size += c.length;
          if (size > 2 * 1024 * 1024) { req.destroy(); return; } // 2MB cap
               chunks.push(c);
    });
    req.on('end', () => {
          try {
                  const raw = Buffer.concat(chunks).toString('utf8');
                  cb(null, raw ? JSON.parse(raw) : {});
          } catch (e) {
                  cb(e);
          }
    });
}

// Merge an incoming {routeKey: route} map into current route data (shared by
// /api/update-prices and /api/sweep-commit).
function mergeInto(current, incoming) {
                                                 for (const [routeKey, routeUpdate] of Object.entries(incoming)) {
                                                           if (!current[routeKey]) {
                                                                       current[routeKey] = { origin: routeUpdate.origin, oCode: routeUpdate.oCode, dest: routeUpdate.dest, dCode: routeUpdate.dCode, variants: {} };
                                                           }
                                                           const cur = current[routeKey];
                                                           cur.origin = routeUpdate.origin || cur.origin;
                                                           cur.oCode = routeUpdate.oCode || cur.oCode;
                                                           cur.dest = routeUpdate.dest || cur.dest;
                                                           cur.dCode = routeUpdate.dCode || cur.dCode;
                                                           cur.variants = cur.variants || {};
                                                           const incomingVariants = routeUpdate.variants || {};
                                                           for (const variantKey of ['noBag', 'withBag']) {
                                                                       const incomingDays = (incomingVariants[variantKey] && incomingVariants[variantKey].days) || {};
                                                                       if (Object.keys(incomingDays).length === 0) continue;
                                                                       cur.variants[variantKey] = cur.variants[variantKey] || { days: {} };
                                                                       cur.variants[variantKey].days = cur.variants[variantKey].days || {};
                                                                       // Day keys are ISO dates (YYYY-MM-DD). Each sample has a kind
                                                                       // ('oneway' | 'roundtrip'; missing = 'oneway'). A fresh search of a
                                                                       // kind replaces that kind's options for the date and keeps the other's.
                                                                       const kindOf = x => (x && x.kind) || 'oneway';
                                                                       for (const [day, dayUpdate] of Object.entries(incomingDays)) {
                                                                                     if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !dayUpdate) continue;
                                                                                     const incomingSamples = (dayUpdate.samples || []).filter(x => x && typeof x.price === 'number' && x.out);
                                                                                     const checked = Object.assign({}, dayUpdate.checkedAt ? { oneway: dayUpdate.checkedAt } : {}, dayUpdate.checked || {});
                                                                                     for (const s of incomingSamples) if (!checked[kindOf(s)]) checked[kindOf(s)] = new Date().toISOString();
                                                                                     const prev = cur.variants[variantKey].days[day] || {};
                                                                                     const prevChecked = Object.assign({}, prev.checkedAt ? { oneway: prev.checkedAt } : {}, prev.checked || {});
                                                                                     const kept = (prev.samples || []).filter(x => !checked[kindOf(x)]);
                                                                                     cur.variants[variantKey].days[day] = { samples: kept.concat(incomingSamples), checked: Object.assign(prevChecked, checked) };
                                                                       }
                                                           }
                                                 }
    return current;
}

// Sweep inbox: a browser tab running a Google Flights sweep can POST results here
// WITHOUT the update secret. Submissions are only staged on disk (never shown);
// they go live only when /api/sweep-commit is called with the secret.
const INBOX_DIR = path.join(DATA_DIR, 'inbox');
const INBOX_ORIGINS = new Set(['https://www.google.com']);
const ALLOWED_CODES = /^(DUS|CGN|FRA|AMS|BRU|LUX|CDG|EIN|JOI|NVT|FLN|CWB|GRU)$/;
function cors(req, res) {
    const o = req.headers.origin;
    if (o && INBOX_ORIGINS.has(o)) {
          res.setHeader('Access-Control-Allow-Origin', o);
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'content-type');
    }
}

const server = http.createServer((req, res) => {
    const { pathname } = url.parse(req.url);

                                   if (pathname === '/healthz') {
                                         res.writeHead(200, { 'Content-Type': 'text/plain' });
                                         return res.end('ok');
                                   }

                                   if (pathname === '/api/prices' && req.method === 'GET') {
                                         const routeData = pruneDeparted(readJSON(ROUTE_DATA_PATH, {}));
                                         const meta = readJSON(META_PATH, { lastUpdated: null, mode: 'oneway' });
                                         return sendJSON(res, 200, { routeData, meta });
                                   }

                                   // Round-trip page (/roundtrip.html): a browser sweep tab
                                   // stages its whole result set at /api/roundtrip-inbox (no secret, CORS google.com,
                                   // never shown), and /api/roundtrip-commit (secret) publishes it to /api/roundtrip.
                                   if (pathname === '/api/roundtrip' && req.method === 'GET') {
                                         return sendJSON(res, 200, readJSON(ROUNDTRIP_PATH, { searches: [], picks: [] }));
                                   }
                                   if (pathname === '/api/roundtrip-inbox' && req.method === 'OPTIONS') {
                                         cors(req, res); res.writeHead(204); return res.end();
                                   }
                                   if (pathname === '/api/roundtrip-inbox' && req.method === 'POST') {
                                         cors(req, res);
                                         return readBody(req, (err, body) => {
                                                 if (err || !body || !Array.isArray(body.searches)) return sendJSON(res, 400, { error: 'searches[] required' });
                                                 writeJSON(ROUNDTRIP_INBOX_PATH, { searches: body.searches.slice(0, 400), progress: body.progress || null, stagedAt: new Date().toISOString() });
                                                 return sendJSON(res, 200, { ok: true, searches: body.searches.length });
                                         });
                                   }
                                   // Return-flight schedules per search ("FRA 12-24/01-18" -> origin -> rows), staged the same way.
                                   if (pathname === '/api/roundtrip-rets' && req.method === 'OPTIONS') {
                                         cors(req, res); res.writeHead(204); return res.end();
                                   }
                                   if (pathname === '/api/roundtrip-rets' && req.method === 'POST') {
                                         cors(req, res);
                                         return readBody(req, (err, body) => {
                                                 if (err || !body || typeof body.rets !== 'object' || Array.isArray(body.rets)) return sendJSON(res, 400, { error: 'rets{} required' });
                                                 const prev = readJSON(ROUNDTRIP_RETS_PATH, {});
                                                 const merged = Object.assign(prev, body.rets);
                                                 writeJSON(ROUNDTRIP_RETS_PATH, merged);
                                                 return sendJSON(res, 200, { ok: true, staged: Object.keys(merged).length });
                                         });
                                   }
                                   if (pathname === '/api/roundtrip-commit' && req.method === 'POST') {
                                         const secret = req.headers['x-update-secret'] || '';
                                         if (!UPDATE_SECRET || secret !== UPDATE_SECRET) return sendJSON(res, 401, { error: 'unauthorized' });
                                         return readBody(req, (err, body) => {
                                                 if (err) return sendJSON(res, 400, { error: 'invalid JSON body' });
                                                 const cur = readJSON(ROUNDTRIP_PATH, { searches: [], picks: [] });
                                                 const staged = readJSON(ROUNDTRIP_INBOX_PATH, null);
                                                 if (staged) {
                                                         cur.searches = staged.searches; cur.progress = staged.progress; fs.unlinkSync(ROUNDTRIP_INBOX_PATH);
                                                         // Price history: cheapest fare per arrival airport at each publish.
                                                         const best = {};
                                                         for (const s of cur.searches || []) { const ap = String(s.k || '').split(' ')[0]; const r = (s.rows || [])[0]; if (r && (!best[ap] || r[0] < best[ap])) best[ap] = r[0]; }
                                                         cur.history = (cur.history || []).concat([{ t: new Date().toISOString(), best }]).slice(-300);
                                                 }
                                                 const stagedRets = readJSON(ROUNDTRIP_RETS_PATH, null);
                                                 if (stagedRets) { cur.rets = Object.assign(cur.rets || {}, stagedRets); fs.unlinkSync(ROUNDTRIP_RETS_PATH); }
                                                 if (body && Array.isArray(body.picks)) cur.picks = body.picks;
                                                 if (body && body.meta) cur.meta = body.meta;
                                                 cur.updatedAt = new Date().toISOString();
                                                 writeJSON(ROUNDTRIP_PATH, cur);
                                                 return sendJSON(res, 200, { ok: true, searches: cur.searches.length, picks: (cur.picks || []).length });
                                         });
                                   }

                                   // Shared shortlist ("starred" flights), visible to everyone using the site.
                                   // A star id is "ORG-DST|depIso-or-date|kind", so it survives price refreshes.
                                   if (pathname === '/api/stars' && req.method === 'GET') {
                                         return sendJSON(res, 200, { stars: readJSON(STARS_PATH, []) });
                                   }
                                   if (pathname === '/api/stars' && req.method === 'POST') {
                                         return readBody(req, (err, body) => {
                                                 const id = body && body.id;
                                                 if (err || typeof id !== 'string' || !STAR_ID.test(id)) return sendJSON(res, 400, { error: 'invalid star id' });
                                                 const today = new Date().toISOString().slice(0, 10);
                                                 let stars = readJSON(STARS_PATH, []).filter(s => typeof s === 'string' && s.split('|')[1].slice(0, 10) >= today);
                                                 stars = stars.filter(s => s !== id);
                                                 if (body.on) stars.push(id);
                                                 if (stars.length > 300) return sendJSON(res, 400, { error: 'too many stars' });
                                                 writeJSON(STARS_PATH, stars);
                                                 return sendJSON(res, 200, { ok: true, stars });
                                         });
                                   }

                                   if (pathname === '/api/sweep-inbox' && req.method === 'OPTIONS') {
                                         cors(req, res); res.writeHead(204); return res.end();
                                   }
                                   if (pathname === '/api/sweep-inbox' && req.method === 'POST') {
                                         cors(req, res);
                                         return readBody(req, (err, body) => {
                                                 if (err || !body || typeof body.routeData !== 'object') return sendJSON(res, 400, { error: 'routeData object required' });
                                                 const keys = Object.keys(body.routeData);
                                                 if (!keys.length || keys.some(k => { const [a, b] = k.split('-'); return !ALLOWED_CODES.test(a || '') || !ALLOWED_CODES.test(b || ''); }))
                                                         return sendJSON(res, 400, { error: 'unexpected route keys' });
                                                 fs.mkdirSync(INBOX_DIR, { recursive: true });
                                                 const files = fs.readdirSync(INBOX_DIR).sort();
                                                 while (files.length >= 40) fs.unlinkSync(path.join(INBOX_DIR, files.shift())); // cap staging
                                                 const id = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
                                                 writeJSON(path.join(INBOX_DIR, id + '.json'), { routeData: body.routeData });
                                                 return sendJSON(res, 200, { ok: true, staged: id, routes: keys.length });
                                         });
                                   }
                                   if (pathname === '/api/sweep-commit' && req.method === 'POST') {
                                         const secret = req.headers['x-update-secret'] || '';
                                         if (!UPDATE_SECRET || secret !== UPDATE_SECRET) return sendJSON(res, 401, { error: 'unauthorized' });
                                         fs.mkdirSync(INBOX_DIR, { recursive: true });
                                         const files = fs.readdirSync(INBOX_DIR).sort();
                                         const current = readJSON(ROUTE_DATA_PATH, {});
                                         let n = 0;
                                         for (const f of files) {
                                                 const b = readJSON(path.join(INBOX_DIR, f), null);
                                                 if (b && b.routeData) { mergeInto(current, b.routeData); n++; }
                                                 fs.unlinkSync(path.join(INBOX_DIR, f));
                                         }
                                         pruneDeparted(current);
                                         writeJSON(ROUTE_DATA_PATH, current);
                                         writeJSON(META_PATH, { lastUpdated: new Date().toISOString(), mode: 'oneway' });
                                         return sendJSON(res, 200, { ok: true, committed: n, routes: Object.keys(current).length });
                                   }

                                   if (pathname === '/api/update-prices' && req.method === 'POST') {
                                         const secret = req.headers['x-update-secret'] || '';
                                         if (!UPDATE_SECRET || secret !== UPDATE_SECRET) {
                                                 return sendJSON(res, 401, { error: 'unauthorized' });
                                         }
                                         return readBody(req, (err, body) => {
                                                 if (err) return sendJSON(res, 400, { error: 'invalid JSON body' });
                                                 const incoming = body && body.routeData;
                                                 if (!incoming || typeof incoming !== 'object') {
                                                           return sendJSON(res, 400, { error: 'routeData object required' });
                                                 }
                                                               // Pass replace:true to wipe existing data first (e.g. when switching price source).
                                                               const current = body.replace === true ? {} : readJSON(ROUTE_DATA_PATH, {});
                                                 mergeInto(current, incoming);
                                                 pruneDeparted(current);
                                                 writeJSON(ROUTE_DATA_PATH, current);
                                                 writeJSON(META_PATH, { lastUpdated: body.checkedAt || new Date().toISOString(), mode: 'oneway' });
                                                 return sendJSON(res, 200, { ok: true, routes: Object.keys(current).length });
                                         });
                                   }

                                   if (pathname === '/api/delete-routes' && req.method === 'POST') {
                                         const secret = req.headers['x-update-secret'] || '';
                                         if (!UPDATE_SECRET || secret !== UPDATE_SECRET) {
                                                 return sendJSON(res, 401, { error: 'unauthorized' });
                                         }
                                         return readBody(req, (err, body) => {
                                                 if (err) return sendJSON(res, 400, { error: 'invalid JSON body' });
                                                 // Drop routes by exact key (routes:["FRA-GRU",...]) and/or by
                                                 // destination code (dests:["GRU"] removes every *-GRU route).
                                                 const routes = Array.isArray(body.routes) ? body.routes : [];
                                                 const dests = Array.isArray(body.dests) ? body.dests : [];
                                                 if (!routes.length && !dests.length) {
                                                           return sendJSON(res, 400, { error: 'routes[] or dests[] required' });
                                                 }
                                                 const current = readJSON(ROUTE_DATA_PATH, {});
                                                 const removed = [];
                                                 for (const key of Object.keys(current)) {
                                                           const R = current[key];
                                                           if (routes.includes(key) || (R && dests.includes(R.dCode))) {
                                                                       delete current[key];
                                                                       removed.push(key);
                                                           }
                                                 }
                                                 writeJSON(ROUTE_DATA_PATH, current);
                                                 writeJSON(META_PATH, { lastUpdated: new Date().toISOString(), mode: 'oneway' });
                                                 return sendJSON(res, 200, { ok: true, removed, routes: Object.keys(current).length });
                                         });
                                   }

                                   if (req.method === 'GET') {
                                         return serveStatic(req, res, pathname);
                                   }

                                   res.writeHead(404);
    res.end('Not found');
});

server.listen(PORT, () => {
    console.log(`Flight deal finder listening on port ${PORT}`);
});
