# Command Reference

All commands run from the scraper directory. Open terminal here first.

## Daily Use

### Start the scraper
```
npm start
```
Launches the coordinator, dashboard, and starts scraping. Auto-restarts dashboard if it crashes.

Dashboard opens at: **http://localhost:3000**

### Stop the scraper
Press `Ctrl+C` in the terminal. It saves progress cleanly.

### View the dashboard (without scraping)
```
npm run dashboard
```
Just starts the web UI to look at existing leads. Useful when scraper is stopped.

---

## Managing Sessions

### Add a new verified session
```
npm run add-session
```
Will ask for: name, phone, bank, bid, bkod. Saves to sessions.json.

### View current sessions
Open `sessions.json` in any text editor, or look at the dashboard table.

### Remove a session
Open `sessions.json`, delete the session entry manually, save.

---

## Maintenance

### Run tests
```
npm test
```
27 tests. All should pass.

### Install dependencies (first time setup)
```
npm install
npx playwright install chromium
```

### Update code from git
```
git pull
```
Does not affect leads or sessions (they're gitignored).

### Push changes to git
```
git add .
git commit -m "your message"
git push
```

---

## Files You Care About

| File | What it is |
|------|-----------|
| `sessions.json` | Your verified phone accounts (do not share — keep private) |
| `network.json` | WiFi auto-switch config (optional) |
| `shared/leads.json` | All collected leads |
| `shared/leads.csv` | Spreadsheet export (for Excel/Google Sheets) |
| `shared/queue.json` | Internal tracking of visited URLs |
| `logs/` | Per-session logs (rotated daily) |

---

## Troubleshooting

**"Sessions.json has no sessions"**
- Run `npm run add-session` to add at least one verified session.

**Excel says "leads.csv is locked"**
- Close Excel first, or download a fresh copy via the dashboard's "Download Current CSV" button.

**Scraper seems stuck**
- Check the dashboard. If status is RUNNING but no progress → check terminal for errors.
- Ctrl+C and restart: `npm start`.

**"Rate limited" on a session**
- That session hit the daily limit. It'll rotate to the next one automatically.
- In the dashboard: that session's Status column shows RATE LIMITED.
- Next cycle (10+ min later) it'll try again with a fresh IP — might reset.

**Dashboard not showing at localhost:3000**
- Check if another program is using port 3000. Close it, restart scraper.
- Or change PORT in dashboard.js.

**Browser windows left open after crash**
- On next `npm start`, coordinator auto-kills orphans from last run.
- Or kill them manually in Task Manager.
