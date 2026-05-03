const { spawn, exec } = require("child_process");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { queueStats, readShared, safeWriteFile } = require("./shared-state");

const SESSIONS_FILE = path.join(__dirname, "sessions.json");
const NETWORK_CONFIG_FILE = path.join(__dirname, "network.json");
const SHARED_DIR = path.join(__dirname, "shared");
const LOGS_DIR = path.join(__dirname, "logs");
const IP_CHECK_TIMEOUT_MS = 11 * 60 * 1000; // 11 min — enough to catch next rotation on either phone
const IP_CHECK_INTERVAL_MS = 10000;
const IP_SETTLE_WAIT_MS = 30000;

// Load network config (list of WiFi networks in priority order)
// networks[0] = primary (preferred), networks[1] = fallback, etc.
let networkConfig = null;
try {
  if (fs.existsSync(NETWORK_CONFIG_FILE)) {
    networkConfig = JSON.parse(fs.readFileSync(NETWORK_CONFIG_FILE, "utf-8"));
  }
} catch {}

function execAsync(cmd) {
  return new Promise((resolve) => {
    exec(cmd, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

// Get current connected WiFi SSID
async function getCurrentWifi() {
  const { stdout } = await execAsync("netsh wlan show interfaces");
  // Use multiline + word boundary to avoid matching BSSID
  // Matches line starting with optional whitespace + "SSID" (not BSSID) + colon + value
  const match = stdout.match(/^\s*SSID\s*:\s*(.+?)\s*$/m);
  if (match && match[1]) return match[1].trim();
  // Fallback: try to find any SSID line that isn't a BSSID
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    if (/BSSID/i.test(line)) continue;
    const m = line.match(/SSID\s*:\s*(.+?)\s*$/);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

// Get list of visible WiFi networks right now
async function getVisibleNetworks() {
  const { stdout } = await execAsync("netsh wlan show networks");
  const names = [];
  const re = /SSID\s+\d+\s+:\s(.+)/g;
  let m;
  while ((m = re.exec(stdout))) names.push(m[1].trim());
  return names;
}

// Detect the actual WiFi interface name (could be "Wi-Fi", "WiFi", "WLAN", etc.)
async function getWifiInterfaceName() {
  const { stdout } = await execAsync("netsh wlan show interfaces");
  const match = stdout.match(/^\s*Name\s*:\s*(.+?)\s*$/m);
  return match ? match[1].trim() : "Wi-Fi";
}

// Try to connect to a specific WiFi
async function connectWifi(ssid) {
  await execAsync("netsh wlan show networks"); // force scan
  await sleep(2000);
  const ifaceName = await getWifiInterfaceName();
  const { ok } = await execAsync(`netsh wlan connect name="${ssid}" interface="${ifaceName}"`);
  if (!ok) return false;
  // Verify connection within 20 sec
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const current = await getCurrentWifi();
    if (current === ssid) return true;
  }
  return false;
}

// Check internet connectivity (ping bazos)
async function hasInternet() {
  const { stdout } = await execAsync("ping -n 1 -w 3000 bazos.sk");
  return stdout.includes("Reply from") || stdout.includes("TTL=");
}

// Ensure we're on the best available network
// Priority: preferred network first, fallbacks if unavailable
// Returns: true if the WiFi SSID changed (so caller can wait for new IP rotation)
async function ensureBestNetwork() {
  if (!networkConfig || !Array.isArray(networkConfig.networks) || networkConfig.networks.length === 0) {
    return false;
  }

  // Check if Windows Location services are enabled (required for netsh wlan)
  const { stdout: checkStdout } = await execAsync("netsh wlan show interfaces");
  if (checkStdout.includes("Access is denied") || checkStdout.includes("location permission")) {
    log(`WARNING: Windows Location services disabled. Cannot manage WiFi.`);
    return false;
  }

  const networks = networkConfig.networks;
  const wifiBefore = await getCurrentWifi();
  let internetOk = await hasInternet();

  // If already on primary AND internet works → we're good, no action
  if (wifiBefore === networks[0] && internetOk) return false;

  // If already on primary but internet is briefly down (MacroDroid toggling airplane mode)
  // give it 30 sec grace period before switching to fallback
  if (wifiBefore === networks[0] && !internetOk) {
    log(`On primary "${networks[0]}" but internet briefly down. Waiting 30 sec before switching...`);
    for (let i = 0; i < 6; i++) {
      await sleep(5000);
      if (await hasInternet()) {
        log(`Primary's internet recovered. Staying on "${networks[0]}".`);
        return false;
      }
    }
    log(`Primary still has no internet after 30 sec. Falling back.`);
    internetOk = false;
  }

  // Force a fresh scan (avoid stale cache)
  await execAsync("netsh wlan show networks mode=bssid");
  await sleep(3000);

  // Always try primary first
  const primary = networks[0];
  if (wifiBefore !== primary) {
    log(`Trying to connect to primary WiFi "${primary}"...`);
    const ok = await connectWifi(primary);
    if (ok) {
      await sleep(5000);
      if (await hasInternet()) {
        log(`Connected to "${primary}" with working internet`);
        return wifiBefore !== primary; // switched
      }
      log(`Connected to "${primary}" but no internet, falling back...`);
    } else {
      log(`Primary "${primary}" not available, trying fallbacks...`);
    }
  }

  // Try fallbacks
  for (let i = 1; i < networks.length; i++) {
    const ssid = networks[i];
    if (wifiBefore === ssid && internetOk) return false; // already on good fallback
    log(`Trying to connect to "${ssid}"...`);
    const ok = await connectWifi(ssid);
    if (ok) {
      await sleep(5000);
      if (await hasInternet()) {
        log(`Connected to "${ssid}" with working internet`);
        return wifiBefore !== ssid; // switched
      }
    }
  }
  log(`No working network found. Using current (${wifiBefore || "none"}).`);
  return false;
}

function log(msg) {
  const ts = new Date().toLocaleTimeString();
  console.log(`[${ts}] [coordinator] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadSessions() {
  return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8"));
}

// Get current public IP (what bazos sees)
function getCurrentIP() {
  return new Promise((resolve) => {
    const req = https.get("https://api.ipify.org?format=text", { timeout: 10000 }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve(data.trim()));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

// Wait until public IP is different from lastIP (or timeout)
async function waitForNewIP(lastIP) {
  if (!lastIP) {
    // First run, just grab current IP
    const ip = await getCurrentIP();
    return ip;
  }

  log(`Waiting for IP to change from ${lastIP}...`);
  // Initial settling wait
  await sleep(IP_SETTLE_WAIT_MS);

  const start = Date.now();
  while (Date.now() - start < IP_CHECK_TIMEOUT_MS) {
    const current = await getCurrentIP();
    if (current && current !== lastIP) {
      log(`IP changed to ${current}`);
      return current;
    }
    if (!current) {
      log(`  (no internet response, retrying...)`);
    } else {
      log(`  (still ${current}, waiting...)`);
    }
    await sleep(IP_CHECK_INTERVAL_MS);
  }
  return null; // timeout — IP didn't change
}

function savePids(pids) {
  try {
    fs.writeFileSync(path.join(LOGS_DIR, "pids.json"), JSON.stringify(pids, null, 2));
  } catch {}
}

function loadOldPids() {
  try {
    return JSON.parse(fs.readFileSync(path.join(LOGS_DIR, "pids.json"), "utf-8"));
  } catch {
    return [];
  }
}

async function killOrphanProcesses() {
  const oldPids = loadOldPids();
  if (oldPids.length === 0) return;
  log(`Cleaning up ${oldPids.length} processes from previous run...`);
  for (const pid of oldPids) {
    try {
      process.kill(pid, "SIGTERM");
      await sleep(1500);
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {}
    } catch {}
  }
  savePids([]);
}

function getLogStream(name) {
  const date = new Date().toISOString().slice(0, 10);
  return fs.createWriteStream(path.join(LOGS_DIR, `${name}-${date}.log`), { flags: "a" });
}

// ---- Run a single worker window for one session, wait for it to finish ----
function runWorkerWindow(sessionId) {
  return new Promise((resolve) => {
    const logFile = getLogStream(`worker-${sessionId}`);
    log(`Launching worker for session ${sessionId}`);
    const child = spawn(
      "node",
      ["worker.js", `--session-id=${sessionId}`],
      { cwd: __dirname, stdio: ["ignore", "pipe", "pipe"] }
    );

    savePids([child.pid]);

    child.stdout.on("data", (data) => {
      const line = data.toString().trim();
      logFile.write(line + "\n");
      console.log(`  ${line}`);
    });
    child.stderr.on("data", (data) => {
      logFile.write(`[ERROR] ${data.toString().trim()}\n`);
    });

    child.on("exit", (code) => {
      savePids([]);
      const status = code === 0 ? "finished" : code === 1 ? "rate limited" : `error ${code}`;
      log(`Worker for ${sessionId} exited: ${status}`);
      resolve(code);
    });
  });
}

// ---- Generate CSV at end ----
async function generateCSV() {
  const leads = await readShared("leads.json");
  if (!leads || leads.length === 0) return;
  const esc = (s) => `"${(s || "").replace(/"/g, '""')}"`;
  const header = "Phone,Source,Seller,Total Listings,Location,Website,Email,Services,Description,URL\n";
  const rows = leads
    .map((l) =>
      [
        esc(l.phone),
        esc(l.phoneSource),
        esc(l.seller),
        l.totalListings || 1,
        esc(l.location),
        esc(l.website),
        esc(l.email),
        esc(l.services),
        esc(l.description),
        esc(l.url),
      ].join(",")
    )
    .join("\n");
  const BOM = "﻿";
  await safeWriteFile(path.join(SHARED_DIR, "leads.csv"), BOM + header + rows);
}

// ---- Print report ----
async function printReport() {
  const leads = await readShared("leads.json");
  const stats = await queueStats();
  const sessions = loadSessions();

  console.log("\n=========================================");
  console.log("  SCRAPING REPORT");
  console.log("=========================================");
  console.log(`Total leads: ${leads ? leads.length : 0}`);
  console.log(`Queue: ${stats.pending} pending, ${stats.done} done\n`);
  console.log("Sessions:");
  for (const s of sessions) {
    const used = s.stats?.revealsUsed || 0;
    const flag = s.stats?.rateLimitHit ? " [RATE LIMITED]" : "";
    console.log(`  ${s.id} (phone: ${s.phone}, bank: ${s.bankAccount}): ${used} reveals${flag}`);
  }
  console.log("=========================================\n");
}

// Catch uncaught errors so coordinator stays alive
process.on("uncaughtException", (err) => {
  console.error(`[${new Date().toLocaleTimeString()}] [UNCAUGHT]`, err.message);
  console.error(err.stack);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[${new Date().toLocaleTimeString()}] [UNHANDLED REJECTION]`, reason);
});

// ---- Main loop ----
(async () => {
  console.log("=========================================");
  console.log("  BAZOS WINDOWED SCRAPER");
  console.log("=========================================\n");

  if (!fs.existsSync(SHARED_DIR)) fs.mkdirSync(SHARED_DIR, { recursive: true });
  if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

  for (const f of ["leads.json", "known_phones.json"]) {
    const fp = path.join(SHARED_DIR, f);
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, "[]", "utf-8");
  }
  const queuePath = path.join(SHARED_DIR, "queue.json");
  if (!fs.existsSync(queuePath)) {
    fs.writeFileSync(queuePath, JSON.stringify({ pending: [], processing: {}, done: [] }));
  }

  await killOrphanProcesses();

  // Save scraper start time + initial lead count
  const runtimeFile = path.join(SHARED_DIR, "runtime.json");
  const initialLeads = (await readShared("leads.json"))?.length || 0;
  const runStartTime = Date.now();
  fs.writeFileSync(
    runtimeFile,
    JSON.stringify({ startTime: runStartTime, initialLeadCount: initialLeads }),
    "utf-8"
  );

  // Run history — appends to runs.json when scraper stops
  async function saveRunToHistory() {
    try {
      const histFile = path.join(SHARED_DIR, "runs.json");
      const history = fs.existsSync(histFile)
        ? JSON.parse(fs.readFileSync(histFile, "utf-8"))
        : [];
      const finalLeads = (await readShared("leads.json"))?.length || 0;
      const sessions = loadSessions();
      const totalReveals = sessions.reduce((a, s) => a + (s.stats?.revealsUsed || 0), 0);
      const totalWasted = sessions.reduce((a, s) => a + (s.stats?.wastedReveals || 0), 0);
      history.unshift({
        startTime: new Date(runStartTime).toISOString(),
        endTime: new Date().toISOString(),
        durationMs: Date.now() - runStartTime,
        leadsStart: initialLeads,
        leadsEnd: finalLeads,
        leadsGained: finalLeads - initialLeads,
        totalReveals,
        totalWasted,
      });
      // Keep last 50 runs
      if (history.length > 50) history.length = 50;
      fs.writeFileSync(histFile, JSON.stringify(history, null, 2), "utf-8");
    } catch {}
  }

  let shuttingDown = false;

  // Launch dashboard automatically on port 3000 — auto-restart if it crashes
  log("Launching dashboard on http://localhost:3000");
  let dashboard;
  function startDashboard() {
    const dashboardLog = getLogStream("dashboard");
    dashboard = spawn("node", ["dashboard.js"], {
      cwd: __dirname,
      stdio: ["ignore", "pipe", "pipe"],
    });
    dashboard.stdout.on("data", (d) => dashboardLog.write(d.toString()));
    dashboard.stderr.on("data", (d) => dashboardLog.write("[ERROR] " + d.toString()));
    dashboard.on("exit", (code) => {
      if (code !== 0 && !shuttingDown) {
        log(`Dashboard crashed (code ${code}). Restarting in 5 sec...`);
        setTimeout(startDashboard, 5000);
      }
    });
  }
  startDashboard();

  const sessions = loadSessions();
  log(`Loaded ${sessions.length} sessions`);

  if (sessions.length === 0) {
    log("ERROR: sessions.json has no sessions. Add at least one session via: npm run add-session");
    process.exit(1);
  }

  // Validate each session
  let invalidCount = 0;
  for (const s of sessions) {
    const bid = (s.cookies || []).find((c) => c.name === "bid");
    const bkod = (s.cookies || []).find((c) => c.name === "bkod");
    const missing = [];
    if (!bid || !bid.value) missing.push("bid");
    if (!bkod || !bkod.value) missing.push("bkod");
    if (!s.phone) missing.push("phone");

    if (missing.length > 0) {
      log(`  [INVALID] ${s.id}: missing ${missing.join(", ")} — will be skipped`);
      s._invalid = true;
      invalidCount++;
    } else {
      log(`  ${s.id}: ${s.name || "(no name)"} — phone=${s.phone}, bank=${s.bankAccount}`);
    }
  }

  if (invalidCount === sessions.length) {
    log("ERROR: All sessions are invalid. Fix sessions.json or add valid sessions.");
    process.exit(1);
  }

  process.on("SIGINT", async () => {
    shuttingDown = true;
    log("Ctrl+C — finishing after current window...");
    try { dashboard.kill("SIGINT"); } catch {}
    await saveRunToHistory();
    await generateCSV();
    await printReport();
    process.exit(0);
  });

  // Track the IP our session is STARTING with (not the previous one to wait away from)
  // On first run, startWindowIP tells the loop "this IP is already fresh, use it"
  let lastIP = null;
  let startWindowIP = null;
  let sessionIdx = 0;
  let lastSessionIdx = -1; // track which session was used on lastIP (for keep-session logic)

  // ---- Sync with MacroDroid's rotation schedule ----
  // Wait for the NEXT IP rotation before starting window 1
  // This ensures our window boundaries align with MacroDroid's IP changes
  log("Syncing with MacroDroid IP rotation...");
  const startupIP = await getCurrentIP();
  if (startupIP) {
    log(`Current IP: ${startupIP}`);
    log(`Waiting for MacroDroid to rotate IP (so we start synced with its timer)...`);
    log(`This may take up to 10 minutes.`);

    const syncStart = Date.now();
    const maxSyncWait = 11 * 60 * 1000; // 11 min max
    let synced = false;

    while (Date.now() - syncStart < maxSyncWait && !shuttingDown) {
      await sleep(10000);
      const current = await getCurrentIP();
      if (current && current !== startupIP) {
        log(`IP rotated to ${current} — synced with MacroDroid! Starting windows now.`);
        startWindowIP = current;
        synced = true;
        break;
      }
    }

    if (!synced) {
      log(`WARNING: No IP rotation in 11 min. Starting with current IP anyway.`);
      startWindowIP = startupIP;
    }
  }

  // Reset stale rate-limit flags (older than 24h might have reset on bazos side)
  function shouldSkipRateLimited(s) {
    if (!s.stats?.rateLimitHit) return false;
    if (!s.stats?.lastUsed) return true; // unknown, be safe
    const hoursSince = (Date.now() - new Date(s.stats.lastUsed).getTime()) / (3600 * 1000);
    if (hoursSince > 24) {
      // Been rate limited > 24h, clear flag and try again
      log(`Session ${s.id} was rate limited ${hoursSince.toFixed(1)}h ago — clearing flag and retrying`);
      s.stats.rateLimitHit = false;
      return false;
    }
    return true;
  }

  // ---- Main rotation loop ----
  while (!shuttingDown) {
    // Reload sessions from disk each iteration (pick up rate-limit + disabled flags)
    const freshSessions = loadSessions();
    for (let i = 0; i < sessions.length; i++) {
      if (freshSessions[i]) {
        sessions[i].stats = freshSessions[i].stats;
        sessions[i].disabled = freshSessions[i].disabled;
      }
    }

    let session = sessions[sessionIdx];

    // Skip invalid sessions (missing bid/bkod)
    if (session._invalid) {
      log(`Skipping invalid session ${session.id}`);
      sessionIdx = (sessionIdx + 1) % sessions.length;
      continue;
    }

    // Skip disabled sessions (manually disabled from dashboard)
    if (session.disabled) {
      log(`Skipping ${session.id} (disabled via dashboard)`);
      sessionIdx = (sessionIdx + 1) % sessions.length;
      continue;
    }

    // Skip rate-limited sessions (unless ALL usable sessions are rate limited)
    const usableSessions = sessions.filter((s) => !s._invalid && !s.disabled);
    const allRateLimited =
      usableSessions.length > 0 &&
      usableSessions.every((s) => shouldSkipRateLimited(s));
    if (!allRateLimited && shouldSkipRateLimited(session)) {
      log(`Skipping ${session.id} (rate limited)`);
      sessionIdx = (sessionIdx + 1) % sessions.length;
      continue;
    }

    if (usableSessions.length === 0) {
      log(`No usable sessions (all disabled/invalid). Waiting 5 min...`);
      await sleep(5 * 60 * 1000);
      continue;
    }

    if (allRateLimited) {
      log(`\n🚨 ALL SESSIONS RATE LIMITED.`);
      log(`   All ${usableSessions.length} accounts hit their limit.`);
      log(`   Waiting for accounts to cool down (auto-resets after 24h).`);
      log(`   You can also manually Reset sessions from the dashboard.\n`);

      // Check every 15 min for recovery (either auto-reset after 24h, or manual reset from dashboard)
      let recovered = false;
      for (let i = 0; i < 96 && !shuttingDown; i++) { // 96 × 15min = 24h max
        await sleep(15 * 60 * 1000);
        const fresh = loadSessions();
        const anyUsable = fresh.some(
          (s) =>
            !s._invalid &&
            !s.disabled &&
            (!s.stats?.rateLimitHit ||
              (s.stats?.lastUsed &&
                (Date.now() - new Date(s.stats.lastUsed).getTime()) / 3600000 > 24))
        );
        if (anyUsable) {
          log(`   ✓ A session recovered or was reset. Resuming scraping.`);
          recovered = true;
          break;
        }
        const elapsedHrs = ((i + 1) * 15) / 60;
        log(`   ⏳ Still all rate limited — waited ${elapsedHrs.toFixed(1)}h`);
      }
      if (!recovered) {
        log(`   24 hours passed. Assuming all flags should be clear now. Retrying...`);
      }
      continue;
    }

    // Check WiFi: prefer primary (Su100), fallback to next (Redmi) if unavailable
    const wifiSwitched = await ensureBestNetwork();

    if (wifiSwitched) {
      // WiFi changed — the new network's current IP might have been used by another session
      // Set lastIP to the new network's current IP so we wait for its next rotation (sync)
      const ipAfterSwitch = await getCurrentIP();
      if (ipAfterSwitch) {
        log(`WiFi switched. Treating IP ${ipAfterSwitch} as "used" — will wait for next rotation to sync.`);
        lastIP = ipAfterSwitch;
      }
    }

    if (!(await hasInternet())) {
      log(`No internet. Waiting 60 sec for Windows to auto-connect...`);
      await sleep(60000);
      if (!(await hasInternet())) {
        log(`Still no internet. Skipping this window.`);
        await sleep(10 * 60 * 1000);
        continue;
      }
    }

    // Strict rule: ONE IP = ONE account only. Never reuse an IP for any session.
    // Every window requires a fresh IP that no previous session has used.
    let newIP;
    if (startWindowIP) {
      // First window after startup sync — use the freshly-rotated IP
      newIP = startWindowIP;
      startWindowIP = null;
      log(`Window 1 starting with IP: ${newIP}`);
    } else {
      // Always wait for IP to change before starting the next session
      const current = await getCurrentIP();
      if (!current) {
        log(`No internet reachable. Waiting 60 sec...`);
        await sleep(60000);
        continue;
      }

      if (current === lastIP) {
        log(`⏳ Checking IP for rotation (will proceed once new IP is detected)...`);
        const waitStart = Date.now();
        let lastWarnAt = 0;
        while (!shuttingDown) {
          await sleep(30000);
          const nowIP = await getCurrentIP();
          if (nowIP && nowIP !== lastIP) {
            const elapsed = Math.round((Date.now() - waitStart) / 60000);
            log(`✓ IP rotated to ${nowIP} after ${elapsed} min! Starting ${session.id}.`);
            newIP = nowIP;
            break;
          }
          // Warn every 30 min of no rotation
          const elapsedMin = Math.floor((Date.now() - waitStart) / 60000);
          if (elapsedMin >= 30 && elapsedMin > lastWarnAt && elapsedMin % 30 === 0) {
            log(`\n⚠️  WARNING: IP hasn't rotated in ${elapsedMin} min.`);
            log(`   Check if MacroDroid is still running on your phone!\n`);
            lastWarnAt = elapsedMin;
          }
        }
        if (!newIP) continue;
      } else {
        newIP = current;
      }
    }

    lastIP = newIP;
    lastSessionIdx = sessionIdx;
    log(`\n=== 🚀 Window ${sessionIdx + 1}/${sessions.length}: ${session.id} (${session.name || ""}) ===`);
    log(`   IP: ${newIP}  |  Profile: ${session.profileName || "default"}`);

    // Save current window state for dashboard
    const windowStatePath = path.join(SHARED_DIR, "current-window.json");
    fs.writeFileSync(
      windowStatePath,
      JSON.stringify({
        sessionId: session.id,
        phone: session.phone,
        bankAccount: session.bankAccount,
        ip: newIP,
        startTime: Date.now(),
        leadCountAtStart: (await readShared("leads.json"))?.length || 0,
      })
    );

    // Run the worker window
    const startTime = Date.now();
    await runWorkerWindow(session.id);
    const elapsed = Date.now() - startTime;

    // Clear current window state
    try { fs.unlinkSync(windowStatePath); } catch {}

    // Re-check IP after window ends
    // If IP changed mid-window, BOTH IPs were used by this session
    // Boss's rule: next account must not use ANY IP this session touched
    // So we track the END IP (the IP this session last touched)
    const endIP = await getCurrentIP();
    if (endIP) {
      if (endIP !== newIP) {
        log(`IP changed during window (${newIP} -> ${endIP}). Session ${session.id} used both IPs.`);
      }
      lastIP = endIP;
    }

    // Regenerate CSV after each window so user can see progress
    await generateCSV();

    log(`Window completed in ${(elapsed / 1000 / 60).toFixed(1)} min`);

    // Rotate to next session
    sessionIdx = (sessionIdx + 1) % sessions.length;

    // Small buffer between windows (lets MacroDroid kick in again)
    if (!shuttingDown) {
      log(`Waiting 20 sec before next window...`);
      await sleep(20000);
    }
  }
})();
