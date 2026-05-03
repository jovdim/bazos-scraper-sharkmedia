# Bazos Scraper — Multi-Instance

Parallel scraper for sluzby.bazos.sk/remesla/ that runs multiple verified sessions simultaneously.

## Architecture

- **coordinator.js** — launches discoverer + workers, monitors, generates final report
- **discoverer.js** — browses category pages, fills the shared queue with URLs (no reveals)
- **worker.js** — picks URLs from queue, reveals phone numbers (1 worker per session)
- **shared-state.js** — file-locked shared data (queue, leads, known phones)

## Setup

```bash
npm install
npx playwright install chromium
```

Create `sessions.json` with verified Slovak phone sessions:

```json
[
  {
    "id": "session-1",
    "phone": "0901234567",
    "bankAccount": "Peter SLSP",
    "cookies": [ ... ],
    "stats": { "revealsUsed": 0, "rateLimitHit": false, "lastUsed": null }
  }
]
```

Get cookies by logging into bazos.sk in a regular browser, verifying your phone, then copying `bid` and `bkod` from DevTools → Application → Cookies.

## Usage

Run the full parallel scraper:
```bash
npm start
```

Output:
- `shared/leads.json` — all scraped leads
- `shared/leads.csv` — spreadsheet export
- `shared/queue.json` — processing queue state
- `logs/` — per-instance logs

## How duplicates are handled

1. **URL-level:** queue tracks pending/processing/done URLs
2. **Phone-level:** `known_phones.json` prevents revealing same seller twice
3. **Snippet scanning:** discoverer filters listings where description contains a known phone — no worker visit needed

## Rate limit handling

When a worker hits the limit, it saves stats and exits cleanly. Coordinator generates a report showing reveals per session and per bank account for analysis.
