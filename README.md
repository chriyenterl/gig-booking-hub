# GIG Booking Hub

Classes and appointments for a studio, gym or salon — like Rezerv, on free tools.

- **Customers** book on your booking page (`book.html#<your booking link>`): the class timetable with spots
  left and a waitlist, appointments with free times, and their own booking page to cancel or add it to their calendar.
- **The team** runs the day in the staff app (`index.html`): today's classes and check-ins, the calendar, bookings,
  customers and their passes, reminders by WhatsApp, and reports.
- **Owners** also change the setup (classes and services, coaches, hours and rules, packages, the booking page and its
  photos, WhatsApp messages) and who can sign in.

Try it without signing in: open `index.html?demo` (staff app) or `book.html?demo#demo` (booking page). The demo is a
sample studio saved only in your own browser.

## Signing in

- **Owners** sign in with their email and password. On a brand-new server, the first person to open the staff app
  sets up the owner account.
- **The team** joins with the join link (Team sign-ins → Copy join link): they pick their name and a 6-digit
  passcode, and an owner approves them. Forgot a passcode? An owner makes a new one (Team sign-ins → New passcode).
- Anyone can change their own passcode or password with the key button next to their name.

## How it's built

- A static website (GitHub Pages) — no build step. Preact + htm from a CDN, plain ES modules.
- A Cloudflare Worker in `server/` with D1 (the data) and R2 (the booking page's photos). Free plan.
- The booking rules live once in `js/booking/engine.js`. The server and the in-browser demo both run them.
- Booking alerts on the team's phones use Web Push (no outside service).
- Photos are shrunk in the browser (to about 200 KB) before they're uploaded; a replaced photo is deleted.

| File | What it is |
|---|---|
| `index.html`, `js/booking/app*.js` | the staff app |
| `book.html`, `js/booking/book.js` | the customers' booking page |
| `js/booking/engine.js`, `rules.js` | the booking rules (spots, waitlist, free times, passes, who may do what) |
| `js/booking/server.js` | talks to the server; `demo-backend.js` + `memory-store.js` run the demo in the browser |
| `config.js` | the only settings file: name, WhatsApp country code, logo, server address |
| `server/worker.js`, `server/wrangler.toml` | the server |
| `server/tests/` | server tests (`sh server/tests/run.sh`) |

## Setting it up from scratch

1. Install [wrangler](https://developers.cloudflare.com/workers/wrangler/) and sign in: `npx wrangler login`.
2. Make the database and the photo storage:
   ```bash
   npx wrangler d1 create gig-booking
   npx wrangler r2 bucket create gig-booking-files
   ```
   Paste the database id it prints into `server/wrangler.toml` (`database_id`).
3. Deploy the server from the `server` folder: `npx wrangler deploy`. It prints the server's address.
4. Paste that address into `config.js` → `API_URL`.
5. Publish the website (e.g. GitHub Pages from the main branch), open `index.html` and set up the owner account.

## Tests

```bash
sh server/tests/run.sh
```

Runs the server on your computer with its own empty database and checks sign-ins, the join link, bookings,
the waitlist, appointments, passes, photos, and two people booking the last spot at once.

Demo photographs come from Wikimedia Commons (credited on the demo page) and appear only in the demo.
