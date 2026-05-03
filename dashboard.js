const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const SHARED_DIR = path.join(__dirname, "shared");
const SESSIONS_FILE = path.join(__dirname, "sessions.json");

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

function generateCSV(leads) {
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
  return "﻿" + header + rows;
}

function isScraperActive() {
  // Check if coordinator's PID file exists and process is alive
  try {
    const pidFile = path.join(__dirname, "logs", "pids.json");
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf-8"));
    if (pids.length === 0) return false;
    // Check if at least one PID is alive
    for (const pid of pids) {
      try {
        process.kill(pid, 0); // signal 0 = check if exists
        return true;
      } catch {}
    }
    return false;
  } catch {
    return false;
  }
}

function getLastActivityTime() {
  try {
    const stats = fs.statSync(path.join(SHARED_DIR, "leads.json"));
    const ms = Date.now() - stats.mtimeMs;
    if (ms < 60000) return `${Math.round(ms / 1000)}s ago`;
    if (ms < 3600000) return `${Math.round(ms / 60000)}m ago`;
    return `${Math.round(ms / 3600000)}h ago`;
  } catch {
    return "never";
  }
}

function formatDuration(ms) {
  const hours = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h ${mins}m`;
  }
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function getRuntimeInfo() {
  try {
    const rt = JSON.parse(fs.readFileSync(path.join(SHARED_DIR, "runtime.json"), "utf-8"));
    const ms = Date.now() - rt.startTime;
    return {
      ms,
      text: formatDuration(ms),
      startTime: rt.startTime,
      initialLeadCount: rt.initialLeadCount || 0,
    };
  } catch {
    return null;
  }
}

function getRunHistory() {
  try {
    return JSON.parse(fs.readFileSync(path.join(SHARED_DIR, "runs.json"), "utf-8"));
  } catch {
    return [];
  }
}

function computeLeadsPerHour(leads, runtime) {
  const now = Date.now();
  const oneHourAgo = now - 3600000;
  const leadsLastHour = leads.filter((l) => {
    if (!l.createdAt) return false;
    return new Date(l.createdAt).getTime() > oneHourAgo;
  }).length;

  let avgPerHour = 0;
  if (runtime && runtime.ms > 0) {
    // Only count leads created AFTER scraper start (old leads don't count toward rate)
    const leadsSinceStart = leads.filter((l) => {
      if (!l.createdAt) return false;
      return new Date(l.createdAt).getTime() >= runtime.startTime;
    }).length;
    const hours = runtime.ms / 3600000;
    if (hours > 0) avgPerHour = Math.round(leadsSinceStart / hours);
  }
  return { leadsLastHour, avgPerHour };
}

function html(leads, sessions, queue) {
  const total = leads.length;
  const active = isScraperActive();
  const lastActivity = getLastActivityTime();
  const runtime = getRuntimeInfo();
  const rates = computeLeadsPerHour(leads, runtime);
  const history = getRunHistory();
  const leadsThisRun = runtime ? Math.max(0, leads.length - runtime.initialLeadCount) : 0;

  // Current window info
  const currentWindow = readJSON(path.join(SHARED_DIR, "current-window.json"));
  let windowHtml = "";
  if (currentWindow) {
    const elapsedMs = Date.now() - currentWindow.startTime;
    const elapsedMin = (elapsedMs / 60000).toFixed(1);
    const remaining = Math.max(0, (10 * 60 * 1000 - elapsedMs) / 60000).toFixed(1);
    const leadsThisWindow = total - (currentWindow.leadCountAtStart || 0);
    windowHtml = `
      <div class="current-window">
        <h3>Current Window</h3>
        <div class="window-grid">
          <div><strong>Session:</strong> ${currentWindow.sessionId}</div>
          <div><strong>Phone:</strong> ${currentWindow.phone}</div>
          <div><strong>Bank:</strong> ${currentWindow.bankAccount}</div>
          <div><strong>IP:</strong> ${currentWindow.ip}</div>
          <div><strong>Elapsed:</strong> ${elapsedMin} min</div>
          <div><strong>Remaining:</strong> ~${remaining} min</div>
          <div><strong>New leads this window:</strong> <span style="color: #22c55e; font-weight: bold;">${leadsThisWindow}</span></div>
        </div>
      </div>
    `;
  } else {
    windowHtml = `
      <div class="current-window" style="background: #fef3c7;">
        <h3>Current Window</h3>
        <div>No active window (scraper may be waiting for IP change or stopped)</div>
      </div>
    `;
  }

  const recent = leads.slice(-20).reverse();
  const recentHtml = recent
    .map((l) => {
      const webCell = l.website
        ? l.website.split(" | ").map((w) => `<a href="https://${w}" target="_blank">${w}</a>`).join(", ")
        : "";
      const emailCell = l.email
        ? l.email.split(" | ").map((e) => `<a href="mailto:${e}">${e}</a>`).join(", ")
        : "";
      return `
    <tr>
      <td>${l.phone || ""}</td>
      <td>${(l.seller || "").substring(0, 25)}</td>
      <td>${l.location || ""}</td>
      <td>${l.totalListings || 1}</td>
      <td>${webCell}</td>
      <td>${emailCell}</td>
      <td>${(l.services || "").substring(0, 40)}</td>
    </tr>`;
    })
    .join("");

  const sessionsHtml = sessions
    .map((s, i) => {
      const used = s.stats?.revealsUsed || 0;
      const wasted = s.stats?.wastedReveals || 0;
      const newLeads = Math.max(0, used - wasted);
      const effPct = used > 0 ? Math.round((newLeads / used) * 100) : 0;
      const isLimited = s.stats?.rateLimitHit;
      const isDisabled = s.disabled;

      let statusBadge;
      if (isDisabled) {
        statusBadge = '<span style="background:#6b7280;color:white;padding:2px 8px;border-radius:4px;font-size:0.8em;font-weight:bold;">DISABLED</span>';
      } else if (isLimited) {
        statusBadge = '<span style="background:#ef4444;color:white;padding:2px 8px;border-radius:4px;font-size:0.8em;font-weight:bold;">RATE LIMITED</span>';
      } else {
        statusBadge = '<span style="background:#22c55e;color:white;padding:2px 8px;border-radius:4px;font-size:0.8em;font-weight:bold;">OK</span>';
      }

      const profile = s.profileName || "<em style='color:#aaa'>default</em>";
      const effColor = effPct >= 70 ? "#22c55e" : effPct >= 40 ? "#f59e0b" : "#ef4444";
      const idEnc = encodeURIComponent(s.id);

      const toggleBtn = isDisabled
        ? `<button class="btn btn-green" onclick="sessionAction('${idEnc}','enable')">Enable</button>`
        : `<button class="btn btn-gray" onclick="sessionAction('${idEnc}','disable')">Disable</button>`;
      const resetBtn = isLimited
        ? `<button class="btn btn-blue" onclick="sessionAction('${idEnc}','reset')">Reset</button>`
        : "";

      return `<tr${isDisabled ? ' style="opacity:0.5"' : ""}>
        <td>${i + 1}</td>
        <td><strong>${s.id}</strong></td>
        <td>${s.name || "-"}</td>
        <td>${s.phone || "?"}</td>
        <td>${s.bankAccount || "?"}</td>
        <td>${profile}</td>
        <td>${used}</td>
        <td style="color:#ef4444">${wasted}</td>
        <td style="color:${effColor};font-weight:bold">${effPct}%</td>
        <td>${statusBadge}</td>
        <td>${resetBtn} ${toggleBtn}</td>
      </tr>`;
    })
    .join("");

  // Global efficiency stats
  const totalReveals = sessions.reduce((a, s) => a + (s.stats?.revealsUsed || 0), 0);
  const totalWasted = sessions.reduce((a, s) => a + (s.stats?.wastedReveals || 0), 0);
  const totalNewReveals = Math.max(0, totalReveals - totalWasted);
  const globalEff = totalReveals > 0 ? Math.round((totalNewReveals / totalReveals) * 100) : 0;

  const statusColor = active ? "#22c55e" : "#ef4444";
  const statusText = active ? "RUNNING" : "STOPPED";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Bazos Scraper Dashboard</title>
  <meta http-equiv="refresh" content="10">
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 10px auto; padding: 0 15px; background: #f5f5f5; font-size: 13px; }
    h1 { color: #333; margin: 0 0 6px 0; font-size: 1.3em; }
    h2 { color: #555; margin: 18px 0 6px 0; font-size: 1em; }
    h3 { margin: 0 0 8px 0; color: #0066cc; font-size: 0.95em; }
    .status { display: flex; align-items: center; gap: 8px; margin: 8px 0; padding: 8px 12px; background: white; border-radius: 6px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); font-size: 0.9em; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: ${statusColor}; box-shadow: 0 0 6px ${statusColor}; animation: ${active ? "pulse 2s infinite" : "none"}; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
    .status-text { font-weight: bold; color: ${statusColor}; }
    .stats { display: flex; gap: 10px; margin: 10px 0; }
    .stat { flex: 1; background: white; padding: 10px 12px; border-radius: 6px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .stat-value { font-size: 1.5em; font-weight: bold; color: #0066cc; line-height: 1; }
    .stat-label { color: #666; font-size: 0.75em; margin-top: 3px; }
    table { width: 100%; border-collapse: collapse; background: white; border-radius: 6px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.08); margin: 8px 0; font-size: 0.85em; }
    th, td { padding: 6px 10px; text-align: left; border-bottom: 1px solid #eee; }
    th { background: #0066cc; color: white; font-weight: 500; font-size: 0.9em; }
    tr:last-child td { border-bottom: none; }
    .download-btn { display: inline-block; padding: 7px 14px; background: #0066cc; color: white; text-decoration: none; border-radius: 5px; font-weight: 500; font-size: 0.9em; }
    .download-btn:hover { background: #0052a3; }
    .updated { color: #999; font-size: 0.75em; margin-top: 15px; text-align: center; }
    .current-window { background: white; padding: 10px 14px; border-radius: 6px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); margin: 10px 0; }
    .window-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 15px; font-size: 0.85em; }
    .btn { display: inline-block; padding: 3px 8px; margin: 0 1px; border: none; border-radius: 4px; cursor: pointer; font-size: 0.75em; font-weight: 500; color: white; }
    .btn:hover { opacity: 0.85; }
    .btn-blue { background: #0066cc; }
    .btn-green { background: #22c55e; }
    .btn-gray { background: #6b7280; }
    .btn-red { background: #ef4444; }
  </style>
</head>
<body>
  <h1>Bazos Scraper Dashboard</h1>

  <div class="status">
    <div class="dot"></div>
    <span class="status-text">${statusText}</span>
    <span style="color: #666;">&bull; Last save: ${lastActivity}</span>
  </div>

  <div class="stats">
    <div class="stat">
      <div class="stat-value">${total}</div>
      <div class="stat-label">Total Leads (all time)</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="color:#22c55e">+${leadsThisRun}</div>
      <div class="stat-label">Leads this run</div>
    </div>
    <div class="stat">
      <div class="stat-value">${rates.leadsLastHour}</div>
      <div class="stat-label">Last hour</div>
    </div>
    <div class="stat">
      <div class="stat-value">${rates.avgPerHour}/h</div>
      <div class="stat-label">Avg per hour</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="font-size:1.2em">${runtime ? runtime.text : "—"}</div>
      <div class="stat-label">Uptime</div>
    </div>
  </div>
  <div class="stats">
    <div class="stat">
      <div class="stat-value">${sessions.length}</div>
      <div class="stat-label">Sessions</div>
    </div>
    <div class="stat">
      <div class="stat-value">${sessions.filter(s => !s.stats?.rateLimitHit && !s.disabled).length}</div>
      <div class="stat-label">Active Sessions</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="color:#ef4444">${sessions.filter(s => s.stats?.rateLimitHit).length}</div>
      <div class="stat-label">Rate Limited</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="color:#6b7280">${sessions.filter(s => s.disabled).length}</div>
      <div class="stat-label">Disabled</div>
    </div>
  </div>

  ${windowHtml}

  <a href="/download" class="download-btn">Download Current CSV</a>

  <div class="stats">
    <div class="stat">
      <div class="stat-value">${totalReveals}</div>
      <div class="stat-label">Total Reveals</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="color:#ef4444">${totalWasted}</div>
      <div class="stat-label">Wasted (already known)</div>
    </div>
    <div class="stat">
      <div class="stat-value" style="color:${globalEff >= 70 ? "#22c55e" : globalEff >= 40 ? "#f59e0b" : "#ef4444"}">${globalEff}%</div>
      <div class="stat-label">Efficiency (new leads per reveal)</div>
    </div>
  </div>

  <h2>Sessions (${sessions.length} total)</h2>
  <table>
    <thead><tr><th>#</th><th>Session ID</th><th>Name</th><th>Phone</th><th>Bank</th><th>Profile</th><th>Reveals</th><th>Wasted</th><th>Eff.</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${sessionsHtml}</tbody>
  </table>
  <script>
    async function sessionAction(sessionId, action) {
      const res = await fetch('/api/session/' + sessionId + '/' + action, { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        location.reload();
      } else {
        alert('Error: ' + data.error);
      }
    }
  </script>

  ${history.length > 0 ? `
  <h2>Recent Runs (last ${Math.min(10, history.length)})</h2>
  <table>
    <thead><tr><th>Started</th><th>Duration</th><th>Leads gained</th><th>Reveals</th><th>Wasted</th><th>Efficiency</th></tr></thead>
    <tbody>${history.slice(0, 10).map((r) => {
      const eff = r.totalReveals > 0 ? Math.round(((r.totalReveals - r.totalWasted) / r.totalReveals) * 100) : 0;
      const effColor = eff >= 70 ? "#22c55e" : eff >= 40 ? "#f59e0b" : "#ef4444";
      return `<tr>
        <td>${new Date(r.startTime).toLocaleString()}</td>
        <td>${formatDuration(r.durationMs)}</td>
        <td style="color:#22c55e;font-weight:bold">+${r.leadsGained}</td>
        <td>${r.totalReveals}</td>
        <td style="color:#ef4444">${r.totalWasted}</td>
        <td style="color:${effColor};font-weight:bold">${eff}%</td>
      </tr>`;
    }).join("")}</tbody>
  </table>
  ` : ""}

  <h2>Recent Leads (last 20)</h2>
  <table>
    <thead><tr><th>Phone</th><th>Seller</th><th>Location</th><th>Listings</th><th>Website</th><th>Email</th><th>Services</th></tr></thead>
    <tbody>${recentHtml}</tbody>
  </table>

  <div class="updated">Auto-refreshes every 10 seconds &bull; Last updated: ${new Date().toLocaleTimeString()}</div>
</body>
</html>`;
}

// Modify a session atomically — read, apply mutator, write
function modifySession(sessionId, mutator) {
  try {
    const sessions = readJSON(SESSIONS_FILE);
    if (!sessions) return { ok: false, error: "Sessions not found" };
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) return { ok: false, error: "Session not found" };
    mutator(session);
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), "utf-8");
    return { ok: true, session };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const server = http.createServer((req, res) => {
  // --- Session control endpoints (POST) ---
  if (req.url.startsWith("/api/session/") && req.method === "POST") {
    // Parse: /api/session/:id/:action
    const parts = req.url.split("/").filter(Boolean);
    // parts = ["api", "session", "<id>", "<action>"]
    const sessionId = decodeURIComponent(parts[2] || "");
    const action = parts[3];

    let result;
    if (action === "reset") {
      // Clear rate limit flag
      result = modifySession(sessionId, (s) => {
        s.stats = s.stats || {};
        s.stats.rateLimitHit = false;
      });
    } else if (action === "disable") {
      result = modifySession(sessionId, (s) => {
        s.disabled = true;
      });
    } else if (action === "enable") {
      result = modifySession(sessionId, (s) => {
        s.disabled = false;
      });
    } else {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unknown action" }));
      return;
    }

    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.url === "/download") {
    const leads = readJSON(path.join(SHARED_DIR, "leads.json")) || [];
    const csv = generateCSV(leads);
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="leads-${Date.now()}.csv"`,
    });
    res.end(csv);
    return;
  }

  if (req.url === "/api/leads") {
    const leads = readJSON(path.join(SHARED_DIR, "leads.json")) || [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(leads));
    return;
  }

  // Default: dashboard
  const leads = readJSON(path.join(SHARED_DIR, "leads.json")) || [];
  const sessions = readJSON(SESSIONS_FILE) || [];
  const queue = readJSON(path.join(SHARED_DIR, "queue.json")) || { pending: [], processing: {}, done: [] };

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html(leads, sessions, queue));
});

server.listen(PORT, () => {
  console.log(`[dashboard] Running at http://localhost:${PORT}`);
  console.log(`[dashboard] Open in browser to see live stats and download CSV`);
});
