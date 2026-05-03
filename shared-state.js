const fs = require("fs");
const path = require("path");
const lockfile = require("proper-lockfile");

let SHARED_DIR = process.env.SHARED_DIR_OVERRIDE || path.join(__dirname, "shared");

// Allow tests to patch the shared dir
function _patchSharedDir(dir) {
  SHARED_DIR = dir;
}

// Safe write: retries on EBUSY (file locked by Excel/editor)
async function safeWriteFile(filePath, content) {
  const maxRetries = 30;
  for (let i = 0; i < maxRetries; i++) {
    try {
      fs.writeFileSync(filePath, content, "utf-8");
      return true;
    } catch (err) {
      if (err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES") {
        if (i === 0) {
          console.log(`  [WARN] File locked: ${filePath}. Retrying (close Excel/editor to resume saves)...`);
        }
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }
  console.log(`  [ERROR] Could not write ${filePath} after ${maxRetries} retries. Data will be saved on next successful write.`);
  return false;
}
const LOCK_OPTIONS = {
  retries: { retries: 50, factor: 1.3, minTimeout: 50, maxTimeout: 500 },
  stale: 10000, // auto-release lock after 10s if process crashes
};

// Read a shared JSON file with locking
async function readShared(filePath) {
  const fullPath = path.join(SHARED_DIR, filePath);
  let release;
  try {
    release = await lockfile.lock(fullPath, LOCK_OPTIONS);
    const data = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
    return data;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  } finally {
    if (release) await release();
  }
}

// Write a shared JSON file with locking
async function writeShared(filePath, data) {
  const fullPath = path.join(SHARED_DIR, filePath);
  let release;
  try {
    // Ensure file exists for locking
    if (!fs.existsSync(fullPath)) {
      await safeWriteFile(fullPath, "[]");
    }
    release = await lockfile.lock(fullPath, LOCK_OPTIONS);
    await safeWriteFile(fullPath, JSON.stringify(data, null, 2));
  } finally {
    if (release) await release();
  }
}

// Atomic read-modify-write with locking
async function mergeShared(filePath, mergeFn) {
  const fullPath = path.join(SHARED_DIR, filePath);
  let release;
  try {
    if (!fs.existsSync(fullPath)) {
      await safeWriteFile(fullPath, "[]");
    }
    release = await lockfile.lock(fullPath, LOCK_OPTIONS);
    const current = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
    const updated = mergeFn(current);
    await safeWriteFile(fullPath, JSON.stringify(updated, null, 2));
    return updated;
  } finally {
    if (release) await release();
  }
}

// --- Queue operations ---

// Add URLs to queue (discoverer uses this)
async function queueAdd(urls) {
  return mergeShared("queue.json", (queue) => {
    const allKnown = new Set([
      ...queue.pending,
      ...Object.keys(queue.processing),
      ...queue.done,
    ]);
    let added = 0;
    for (const url of urls) {
      if (!allKnown.has(url)) {
        queue.pending.push(url);
        added++;
      }
    }
    return queue;
  });
}

// Claim next URL from queue (worker uses this)
async function queueClaim(workerId) {
  let claimed = null;
  await mergeShared("queue.json", (queue) => {
    // Reset stale processing items (older than 20 min — workers have long delays)
    const now = Date.now();
    for (const [url, info] of Object.entries(queue.processing)) {
      if (now - info.since > 20 * 60 * 1000) {
        queue.pending.push(url);
        delete queue.processing[url];
      }
    }

    if (queue.pending.length > 0) {
      const url = queue.pending.shift();
      queue.processing[url] = { worker: workerId, since: now };
      claimed = url;
    }
    return queue;
  });
  return claimed;
}

// Mark URL as done (worker uses this after processing)
async function queueDone(url) {
  return mergeShared("queue.json", (queue) => {
    delete queue.processing[url];
    if (!queue.done.includes(url)) {
      queue.done.push(url);
    }
    return queue;
  });
}

// Release URL back to pending (worker uses this on shutdown)
async function queueRelease(url) {
  return mergeShared("queue.json", (queue) => {
    if (queue.processing[url]) {
      delete queue.processing[url];
      queue.pending.unshift(url);
    }
    return queue;
  });
}

// Get queue stats
async function queueStats() {
  const queue = await readShared("queue.json");
  if (!queue) return { pending: 0, processing: 0, done: 0 };
  return {
    pending: queue.pending.length,
    processing: Object.keys(queue.processing).length,
    done: queue.done.length,
  };
}

// --- Leads operations ---

// Add a new lead (worker uses this) — atomic: adds to leads AND known_phones
// Returns true if actually added (not a duplicate), false if already existed
async function addLead(lead) {
  // Ensure required fields have defaults
  if (!lead._locations) lead._locations = lead.location ? [lead.location] : [];
  if (!lead._titles) lead._titles = lead.services ? [lead.services] : [];
  if (!lead._urls) lead._urls = lead.url ? [lead.url] : [];
  if (lead.totalListings === undefined) lead.totalListings = Math.max(1, lead._urls.length);
  if (lead.phoneSource === undefined) lead.phoneSource = "verified";

  let wasNew = false;
  await mergeShared("leads.json", (leads) => {
    const exists = leads.some((l) => l.phone === lead.phone);
    if (!exists) {
      leads.push(lead);
      wasNew = true;
    }
    return leads;
  });
  // Also add to known_phones atomically
  if (wasNew) {
    await mergeShared("known_phones.json", (phones) => {
      if (!phones.includes(lead.phone)) {
        phones.push(lead.phone);
      }
      return phones;
    });
  }
  return wasNew;
}

// Extract just the CITY NAME from a location string
// "020 01 Púchov" → "Púchov"
// "811 02 Bratislava" → "Bratislava"
// "Púchov" → "Púchov" (no change if no postal)
function extractCityName(loc) {
  if (!loc) return "";
  // Strip leading postal code (NNN NN or NNNNN format)
  const cleaned = loc
    .replace(/^\s*\d{3}\s*\d{2}\s+/, "") // "020 01 Púchov"
    .replace(/^\s*\d{5}\s+/, "") // "02001 Púchov"
    .trim();
  return cleaned || loc.trim();
}

// Update an existing lead's location/listing count
// Uses private arrays (_locations, _titles, _urls) to preserve full data
async function updateLead(phone, location, title, url) {
  await mergeShared("leads.json", (leads) => {
    const lead = leads.find((l) => l.phone === phone);
    if (!lead) return leads;

    // Initialize private arrays if missing (from old format)
    if (!lead._locations) lead._locations = lead.location ? [lead.location] : [];
    if (!lead._titles) lead._titles = lead.services ? lead.services.split(" | ") : [];
    if (!lead._urls) lead._urls = lead.url ? [lead.url] : [];

    const isDuplicateUrl = url && lead._urls.includes(url);

    if (!isDuplicateUrl) {
      if (location) lead._locations.push(location);
      if (title) lead._titles.push(title);
      if (url) lead._urls.push(url);
    }

    // Count UNIQUE CITIES (dedup by city name, ignoring postal codes)
    const uniqueCities = new Set(
      lead._locations.filter(Boolean).map(extractCityName)
    );
    const uniqueTitles = [...new Set(lead._titles.filter(Boolean))];

    lead.totalListings = Math.max(1, lead._urls.length);
    lead.location =
      uniqueCities.size <= 1
        ? [...uniqueCities][0] || ""
        : `${uniqueCities.size} cities`;
    lead.services = uniqueTitles.join(" | ");

    return leads;
  });
}

// Reset a lead's private arrays (used by backfill to get fresh state)
async function resetLeadForBackfill(phone) {
  await mergeShared("leads.json", (leads) => {
    const lead = leads.find((l) => l.phone === phone);
    if (!lead) return leads;
    lead._locations = [];
    lead._titles = [];
    lead._urls = [];
    return leads;
  });
}

// Check if a phone is already known
async function isPhoneKnown(phone) {
  const phones = await readShared("known_phones.json");
  if (!phones) return false;
  return phones.includes(phone);
}

// Add a phone to known phones
async function addKnownPhone(phone) {
  await mergeShared("known_phones.json", (phones) => {
    if (!phones.includes(phone)) {
      phones.push(phone);
    }
    return phones;
  });
}

// Atomic session stats update (prevents race when multiple workers exit)
async function updateSessionStats(sessionId, stats) {
  const sessionsPath = path.join(__dirname, "sessions.json");
  let release;
  try {
    release = await lockfile.lock(sessionsPath, LOCK_OPTIONS);
    const sessions = JSON.parse(fs.readFileSync(sessionsPath, "utf-8"));
    const session = sessions.find((s) => s.id === sessionId);
    if (session) {
      session.stats = { ...session.stats, ...stats };
      await safeWriteFile(sessionsPath, JSON.stringify(sessions, null, 2));
    }
  } finally {
    if (release) await release();
  }
}

module.exports = {
  readShared,
  writeShared,
  mergeShared,
  queueAdd,
  queueClaim,
  queueDone,
  queueRelease,
  queueStats,
  addLead,
  updateLead,
  resetLeadForBackfill,
  isPhoneKnown,
  addKnownPhone,
  updateSessionStats,
  safeWriteFile,
  _patchSharedDir,
  get SHARED_DIR() { return SHARED_DIR; },
};
