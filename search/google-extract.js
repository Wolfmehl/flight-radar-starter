// Paste into the browser's JavaScript tool on a Google Flights results page.
// Returns one line per flight, for `node search/flights.js add`:
//   price|FROM-TO|departs|arrives|minutes|airline|City:minutes[:change];City:minutes
await (async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const found = () => [...document.querySelectorAll('li')].filter(li => li.querySelector('[aria-label^="From "]'));
  if (/\/sorry\/|consent\./.test(location.href)) return 'STOP: Google shows a check or consent page. Ask the user to handle it.';
  for (let i = 0; i < 40 && !found().length; i++) await wait(500);
  const tab = [...document.querySelectorAll('[role="tab"]')].find(e => /Cheapest/.test(e.innerText));
  if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); await wait(4000); }
  const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const now = new Date();
  const stamp = (time, day) => {
    const t = time.match(/(\d+):(\d+)\s*([AP])M/), d = day.match(/(\w+) (\d+)$/), m = M.indexOf(d[1]);
    const year = now.getFullYear() + (m < now.getMonth() ? 1 : 0), p = n => String(n).padStart(2, '0');
    return `${year}-${p(m + 1)}-${p(+d[2])}T${p(+t[1] % 12 + (t[3] === 'P' ? 12 : 0))}:${t[2]}`;
  };
  const mins = s => (+(s.match(/(\d+) hr/) || [0, 0])[1]) * 60 + (+(s.match(/(\d+) min/) || [0, 0])[1]);
  const seen = new Set(), out = [];
  for (const li of found()) {
    const a = li.querySelector('[aria-label^="From "]').getAttribute('aria-label').replace(/[  ]/g, ' ');
    const price = a.match(/^From ([\d,]+) /), air = a.match(/flight with (.+?)\./);
    const t = a.match(/Leaves .+? at (\d+:\d+ [AP]M) on \w+, (\w+ \d+) and arrives at .+? at (\d+:\d+ [AP]M) on \w+, (\w+ \d+)/);
    const dur = a.match(/Total duration ([^.]+)\./), route = li.innerText.match(/\b([A-Z]{3})\s*[–-]\s*([A-Z]{3})\b/);
    if (!price || !t || !dur || !route) continue;
    const lays = [...a.matchAll(/is a ((?:\d+ hr ?)?(?:\d+ min)?) (?:overnight )?layover (?:at .+? )?in ([^.]+)\.( Transfer here)?/g)]
      .map(l => `${l[2]}:${mins(l[1])}${l[3] ? ':change' : ''}`).join(';');
    const line = [price[1].replace(/,/g, ''), route[1] + '-' + route[2], stamp(t[1], t[2]), stamp(t[3], t[4]), mins(dur[1]), air ? air[1].replace(/\|/g, '/') : '', lays].join('|');
    if (!seen.has(line)) { seen.add(line); out.push(line); }
  }
  return out.sort((x, y) => parseInt(x) - parseInt(y)).slice(0, 8).join('\n') || 'No flights found on this page.';
})()
