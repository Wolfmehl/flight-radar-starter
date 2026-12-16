# flight-radar-starter

Find flights by talking to [Claude Code](https://claude.com/claude-code). Describe your trip, and Claude searches, compares prices, recommends a flight and shows everything on a local page.

No API key, no account with a flight service, nothing to install besides Claude Code and Node.

## Start

1. Install [Claude Code](https://claude.com/claude-code) and [Node.js](https://nodejs.org) 18 or newer.
2. Get the project:
   ```bash
   git clone https://github.com/Wolfmehl/flight-radar-starter.git
   cd flight-radar-starter
   claude
   ```
   In the Claude desktop app, open the folder in the Code tab instead.
3. Write what you need, in any language:

   > Find flights for 2 adults from Düsseldorf or Cologne to Lisbon, leaving 10–12 February and back by the 20th. I work until 2 pm on the 10th.

Claude asks for anything that's missing, runs the search and opens the page. Later you can write "check the prices again", "what if we leave a day earlier?" or "only flights without a change of airport".

## Where prices come from

1. **Kiwi.com**, through its public flight search for AI assistants. This always works.
2. **Google Flights**, if Claude can use a browser: [Claude in Chrome](https://claude.com/chrome), or the browser built into the desktop app. This step is optional but worth it. In our test the same flight cost €965 there and €1,109 on Kiwi.com.

If Google shows a "not a robot" check, Claude stops and leaves it to you.

## Good to know

- **Claude doesn't book.** It gives you the link, and you buy.
- **Prices change quickly.** Check price, baggage and connections with the seller before paying. The cheapest fares usually exclude checked baggage.
- **Self-made connections are off by default.** Connections on separate tickets only show up if you ask for them. Out and back can still be two bookings with different airlines.
- **Your trip stays on your computer.** `trip.json` and the results are ignored by git. Route, dates and number of travellers do go to the flight sites and to Claude.

## What's inside

| File | Purpose |
|---|---|
| `.claude/skills/find-flights/` | Tells Claude how to run a search from start to finish |
| `search/flights.js` | The search tool. `node search/flights.js help` lists the commands |
| `search/google-extract.js` | Reads a Google Flights page in the browser |
| `site/index.html` | Results page in English, German and Portuguese |
| `trip.example.json` | Every setting a trip can have |

To change how it works or looks, ask Claude in this folder.

The first version, with a server and a daily collector that needs an API key, is under the tag `api-key-version`.

## License

MIT, see [LICENSE](LICENSE).
