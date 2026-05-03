const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const {
  addLead,
  updateLead,
  isPhoneKnown,
  updateSessionStats,
  readShared,
  mergeShared,
} = require("./shared-state");

// Prevent worker crashes from unexpected errors
process.on("uncaughtException", (err) => {
  console.error(`[UNCAUGHT]`, err.message);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[UNHANDLED REJECTION]`, reason);
});

// ============ CONFIGURATION ============
const MIN_REVEALS = 9;  // random per window
const MAX_REVEALS = 15;
const MAX_WINDOW_MS = 30 * 60 * 1000; // 30 min safety cap (prevent stuck worker)
const PAGE_WAIT_MIN = 5000;
const PAGE_WAIT_MAX = 20000;
const REVEAL_WAIT_MIN = 30000;
const REVEAL_WAIT_MAX = 60000;
const VALID_PHONE = /^(\+421|0)\d{9}$/;
const BASE_URL = "https://sluzby.bazos.sk/remesla/";
// =======================================

// Get current public IP (worker uses to detect mid-window IP changes)
const https = require("https");
function getCurrentIP() {
  return new Promise((resolve) => {
    const req = https.get("https://api.ipify.org?format=text", { timeout: 10000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve(data.trim()));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

// ---- CLI args ----
const args = process.argv.slice(2).reduce((acc, arg) => {
  const [key, val] = arg.replace(/^--/, "").split("=");
  acc[key] = val;
  return acc;
}, {});

const SESSION_ID = args["session-id"];
const START_PAGE = parseInt(args["start-page"] || "0", 10);
if (!SESSION_ID) {
  console.error("ERROR: --session-id required");
  process.exit(2);
}

// ---- Phone extraction ----
const PHONE_REGEX =
  /(?:00421|\+421|421)[\s.\/-]?\d{3}[\s.\/-]?\d{3}[\s.\/-]?\d{3}|0\d{3}[\s.\/-]?\d{3}[\s.\/-]?\d{3}/g;

function extractPhones(text) {
  if (!text) return [];
  const matches = text.match(PHONE_REGEX);
  if (!matches) return [];
  const normalized = matches.map((m) => {
    let n = m.replace(/[\s.\/-]/g, "");
    if (n.startsWith("00421")) n = "0" + n.slice(5);
    else if (n.startsWith("+421")) n = "0" + n.slice(4);
    else if (n.startsWith("421")) n = "0" + n.slice(3);
    return n;
  });
  return [...new Set(normalized.filter((n) => /^0\d{9}$/.test(n)))];
}

function cleanText(s) {
  if (!s) return "";
  return s
    .split("")
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 0x20 && code <= 0x7e) return true;
      if (code >= 0xc0 && code <= 0x24f) return true;
      if (code === 0x20ac) return true;
      return false;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- Website extraction ----
// Filters out social media and bazos itself (those aren't "websites")
const SOCIAL_DOMAINS = new Set([
  "facebook.com", "fb.com", "fb.me", "m.facebook.com",
  "instagram.com", "ig.com",
  "tiktok.com",
  "youtube.com", "youtu.be",
  "linkedin.com",
  "twitter.com", "x.com",
  "pinterest.com",
  "bazos.sk", "bazos.cz", "bazos.at",
  "whatsapp.com", "wa.me", "t.me", "telegram.org",
  "google.com", "maps.google.com",
]);

// ---- Email extraction ----
function extractEmails(text) {
  if (!text) return [];
  // Standard email regex
  const pattern = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;
  const matches = text.match(pattern) || [];
  const cleaned = new Set();

  for (const raw of matches) {
    const email = raw.toLowerCase().trim();
    // Filter obvious junk
    if (email.includes("test@test") || email.includes("example@example")) continue;
    if (email.includes("info@info")) continue;
    if (email.includes("xxx@") || email.endsWith("@xxx")) continue;
    // Basic sanity: has reasonable structure
    const [local, domain] = email.split("@");
    if (!local || !domain) continue;
    if (local.length < 1 || domain.length < 4) continue;
    if (!domain.includes(".")) continue;
    cleaned.add(email);
  }
  return [...cleaned];
}

function extractWebsites(text) {
  if (!text) return [];

  // Regex: matches URLs with common patterns
  // http(s)://..., www..., or bare domains with common TLDs
  const pattern = /(?:https?:\/\/|www\.)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}[^\s,;<>"')]*|\b[a-z0-9][a-z0-9-]{1,}\.(?:sk|cz|eu|com|hu|pl|de|at|org|net|info|biz|shop|online|eu|io|app|me|co)(?:\/[^\s,;<>"')]*)?/gi;

  const matches = text.match(pattern) || [];
  const cleaned = new Set();

  for (let match of matches) {
    // Normalize: strip http(s), www, trailing punctuation
    let url = match.toLowerCase().trim();
    url = url.replace(/^https?:\/\//, "").replace(/^www\./, "");
    url = url.replace(/[.,;:!?)\]}>"']+$/, ""); // strip trailing punctuation
    if (!url || url.length < 4) continue;

    // Extract just the domain (before any path)
    const domain = url.split("/")[0];

    // Filter out social media
    if (SOCIAL_DOMAINS.has(domain)) continue;

    // Filter out subdomains of social platforms
    let isSocial = false;
    for (const social of SOCIAL_DOMAINS) {
      if (domain.endsWith("." + social)) { isSocial = true; break; }
    }
    if (isSocial) continue;

    // Filter out emails (a@b.com would match regex as b.com, false positive)
    // Check if the match is preceded by @ in the original text
    const idx = text.toLowerCase().indexOf(match.toLowerCase());
    if (idx > 0 && text[idx - 1] === "@") continue;

    // Only keep if domain has at least one dot (legit TLD)
    if (!domain.includes(".")) continue;

    // Basic validity: no spaces, has at least 2 chars before the dot
    const parts = domain.split(".");
    if (parts[0].length < 2) continue;

    cleaned.add(domain);
  }

  return [...cleaned];
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelay(min, max) {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(msg) {
  const ts = new Date().toLocaleTimeString();
  console.log(`[${ts}] [${SESSION_ID}] ${msg}`);
}

// ---- Human-like behavior ----
let lastMouseX = 500;
let lastMouseY = 300;

async function humanMouseMove(page, targetX, targetY) {
  const dx = targetX - lastMouseX;
  const dy = targetY - lastMouseY;
  const distance = Math.sqrt(dx * dx + dy * dy);
  const steps = Math.max(15, Math.floor(distance / 8));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 2);
    const jitterX = (Math.random() - 0.5) * 4;
    const jitterY = (Math.random() - 0.5) * 4;
    await page.mouse.move(
      lastMouseX + dx * eased + jitterX,
      lastMouseY + dy * eased + jitterY
    );
    await delay(5 + Math.random() * 15);
  }
  lastMouseX = targetX;
  lastMouseY = targetY;
}

async function humanScroll(page, pixels) {
  const totalSteps = Math.floor(Math.abs(pixels) / 50) + 1;
  const direction = pixels > 0 ? 1 : -1;
  for (let i = 0; i < totalSteps; i++) {
    const chunk = (30 + Math.random() * 50) * direction;
    await page.mouse.wheel(0, chunk);
    await delay(80 + Math.random() * 200);
  }
}

// ---- Scrape one listing page, return URLs and metadata ----
async function scrapeListingPage(page, pageUrl) {
  await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
  await randomDelay(1500, 3000);

  const cookieBtn = page.locator(".cc-nb-okagree");
  if (await cookieBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await cookieBtn.click();
    await delay(500);
  }

  // Scroll a bit like reading
  await humanScroll(page, 200 + Math.random() * 300);
  await randomDelay(500, 1500);

  const listings = await page.$$eval(".inzeraty.inzeratyflex", (items) =>
    items.map((item) => {
      const link = item.querySelector("h2.nadpis a");
      const desc = item.querySelector(".popis");
      const locEl = item.querySelector(".inzeratylok");
      return {
        url: link ? link.href : "",
        title: link ? link.textContent.trim() : "",
        description: desc ? desc.textContent.trim() : "",
        location: locEl ? locEl.textContent.trim().replace(/\s+/g, " ") : "",
      };
    })
  );

  return listings.filter((l) => l.url);
}

// ---- Visit detail page (no reveal yet) ----
async function scrapeDetail(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await randomDelay(2000, 4000);
  await humanScroll(page, 150 + Math.random() * 300);
  await randomDelay(1000, 2500);

  return await page.evaluate(() => {
    const fullDesc = document.querySelector(".popisdetail");
    const sellerArea = document.querySelector(".listadvlevo");
    let sellerName = "";
    let location = "";
    if (sellerArea) {
      const text = sellerArea.textContent;
      const nameMatch = text.match(/Meno:\s*([^\n]+)/);
      if (nameMatch) sellerName = nameMatch[1].trim();
      const locMatch = text.match(/Lokalita:\s*([^\n]+)/);
      if (locMatch) location = locMatch[1].trim();
    }
    return {
      fullDescription: fullDesc ? fullDesc.textContent.trim() : "",
      sellerName,
      location,
    };
  });
}

// ---- Click reveal on the already-loaded detail page ----
async function revealPhoneOnPage(page) {
  const telEl = await page.$(".teldetail");
  if (!telEl) return { revealResult: "no_element", phone: null };

  try {
    await telEl.scrollIntoViewIfNeeded();
    await randomDelay(500, 1500);
  } catch {}

  const beforeHtml = await page.evaluate(() => {
    const overlay = document.querySelector("#overlaytel");
    return overlay ? overlay.innerHTML : "";
  });

  try {
    const box = await telEl.boundingBox();
    if (box) {
      await humanMouseMove(
        page,
        box.x + box.width / 2 + (Math.random() - 0.5) * 6,
        box.y + box.height / 2 + (Math.random() - 0.5) * 4
      );
      await randomDelay(400, 900);
    }
    await page.mouse.down();
    await delay(40 + Math.random() * 80);
    await page.mouse.up();

    await page
      .waitForFunction(
        (before) => {
          const overlay = document.querySelector("#overlaytel");
          if (!overlay) return false;
          return overlay.innerHTML !== before;
        },
        beforeHtml,
        { timeout: 10000 }
      )
      .catch(() => null);

    const result = await page.evaluate(() => {
      const overlay = document.querySelector("#overlaytel");
      if (!overlay) return { kind: "no_overlay" };
      const text = overlay.textContent || "";
      if (text.includes("max tel") || text.includes("skúste") || text.includes("neskôr")) {
        return { kind: "rate_limited" };
      }
      if (text.includes("teloverit") || text.includes("overený")) {
        return { kind: "not_verified" };
      }
      const link = overlay.querySelector('a[href^="tel:"]');
      if (link) {
        const href = link.getAttribute("href") || "";
        const hrefDigits = href.replace(/[^0-9]/g, "");
        if (hrefDigits.length >= 9) {
          return { kind: "phone", href, text: link.textContent.trim() };
        }
      }
      return { kind: "unknown" };
    });

    if (result.kind === "phone") {
      let num = (result.href || "").replace("tel:", "").replace(/[\s\-+]/g, "");
      if (num.startsWith("421")) num = "0" + num.slice(3);
      if (VALID_PHONE.test(num)) return { revealResult: "success", phone: num };
      return { revealResult: "unknown", phone: null };
    }
    return { revealResult: result.kind, phone: null };
  } catch (err) {
    return { revealResult: "error", phone: null };
  }
}

// ---- Search bazos for a phone to find all listings by same seller ----
// Searches ONLY in sluzby (services category) with pagination
async function searchSellerListings(page, phone) {
  const allListings = [];
  const seen = new Set();
  let offset = 0;
  const maxPages = 5;

  for (let pageNum = 0; pageNum < maxPages; pageNum++) {
    const searchUrl =
      offset === 0
        ? `https://sluzby.bazos.sk/?hledat=${phone}&rubriky=sluzby&Submit=H%C4%BEada%C5%A5`
        : `https://sluzby.bazos.sk/${offset}/?hledat=${phone}&rubriky=sluzby&Submit=H%C4%BEada%C5%A5`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
    await randomDelay(2000, 4000);

    const batch = await page.$$eval(".inzeraty.inzeratyflex", (items) =>
      items.map((item) => {
        const link = item.querySelector("h2.nadpis a");
        const locEl = item.querySelector(".inzeratylok");
        return {
          url: link ? link.href : "",
          title: link ? link.textContent.trim() : "",
          location: locEl ? locEl.textContent.trim().replace(/\s+/g, " ") : "",
        };
      })
    );

    const newOnes = batch.filter((l) => l.url && !seen.has(l.url));
    if (newOnes.length === 0) break;
    for (const l of newOnes) seen.add(l.url);
    allListings.push(...newOnes);

    if (batch.length < 20) break;
    offset += 20;
  }

  return allListings;
}

// ---- Load session and launch browser ----
function loadSession(sessionId) {
  const sessions = JSON.parse(
    fs.readFileSync(path.join(__dirname, "sessions.json"), "utf-8")
  );
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  return session;
}

// ---- Progress: which page are we on globally? ----
function loadProgress() {
  const file = path.join(__dirname, "shared", "scrape-progress.json");
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {}
  return { nextPage: 0, cycle: 1 };
}

function saveProgress(p) {
  const file = path.join(__dirname, "shared", "scrape-progress.json");
  fs.writeFileSync(file, JSON.stringify(p, null, 2), "utf-8");
}

// ---- Main ----
(async () => {
  log(`Starting window for ${SESSION_ID}`);

  const session = loadSession(SESSION_ID);
  log(`Session: phone=${session.phone}, bank=${session.bankAccount}`);

  const revealCap = MIN_REVEALS + Math.floor(Math.random() * (MAX_REVEALS - MIN_REVEALS + 1));
  log(`Target this window: ${revealCap} reveals (stop on reveal cap OR IP change)`);

  // Browser profile per session — bazos sees each account as a different computer
  // Different user agents + viewports + language per profile for fingerprint variation
  const profileName = session.profileName || session.id;
  const profileDir = path.join(__dirname, "browser-profiles", profileName);
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });

  log(`Using browser profile: ${profileName}`);

  // Hash the profile name into consistent fingerprint variations
  // So the same profile always gets the same UA + viewport (persistent fingerprint)
  const hash = [...profileName].reduce((a, c) => a + c.charCodeAt(0), 0);
  const USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ];
  const VIEWPORTS = [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 1536, height: 864 },
    { width: 1440, height: 900 },
    { width: 1600, height: 900 },
    { width: 1280, height: 720 },
  ];
  const LOCALES = ["sk-SK", "sk", "cs-CZ", "sk-SK"];

  const selectedUA = USER_AGENTS[hash % USER_AGENTS.length];
  const selectedViewport = VIEWPORTS[hash % VIEWPORTS.length];
  const selectedLocale = LOCALES[hash % LOCALES.length];

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    args: ["--disable-blink-features=AutomationControlled"],
    userAgent: selectedUA,
    locale: selectedLocale,
    timezoneId: "Europe/Bratislava",
    viewport: selectedViewport,
    extraHTTPHeaders: { "Accept-Language": `${selectedLocale},sk;q=0.9,en;q=0.8` },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  const now = Date.now() / 1000;
  const validCookies = (session.cookies || []).filter((c) => c.expires === -1 || c.expires > now);
  await context.addCookies(validCookies);

  const page = context.pages()[0] || (await context.newPage());
  const browser = context.browser() || context;

  // Stats
  let revealsThisWindow = 0;
  let leadsThisWindow = 0;
  let wastedRevealsThisWindow = 0; // revealed but phone was already known
  const windowStart = Date.now();

  // Graceful shutdown
  let stopping = false;
  process.on("SIGINT", async () => {
    if (stopping) process.exit(1);
    stopping = true;
    log("SIGINT received, finishing up...");
    await updateSessionStats(SESSION_ID, {
      revealsUsed: (session.stats?.revealsUsed || 0) + revealsThisWindow,
      wastedReveals: (session.stats?.wastedReveals || 0) + wastedRevealsThisWindow,
      lastUsed: new Date().toISOString(),
    });
    await browser.close();
    process.exit(0);
  });

  let progress = loadProgress();
  let pageIndex = progress.nextPage;
  let cycle = progress.cycle;

  log(`Resuming at page ${pageIndex + 1} (cycle ${cycle})`);

  // Track the IP we started on — if it changes, we stop (next session should take new IP)
  const windowStartIP = await getCurrentIP();
  if (windowStartIP) log(`Window IP at start: ${windowStartIP}`);

  mainLoop: while (!stopping && revealsThisWindow < revealCap) {
    // Safety max — if something hangs, exit after 30 min
    if (Date.now() - windowStart >= MAX_WINDOW_MS) {
      log(`Safety timeout (30 min) reached. Stopping with ${revealsThisWindow} reveals.`);
      break;
    }

    // Check if IP changed mid-window — if so, stop so next session takes the new IP
    if (windowStartIP && revealsThisWindow > 0) {
      const currentIP = await getCurrentIP();
      if (currentIP && currentIP !== windowStartIP) {
        log(`IP changed mid-window (${windowStartIP} -> ${currentIP}). Stopping so next session takes the new IP.`);
        break;
      }
    }

    // Load the listing page
    const offset = pageIndex * 20;
    const pageUrl = pageIndex === 0 ? BASE_URL : `${BASE_URL}${offset}/`;
    log(`Page ${pageIndex + 1}: loading...`);

    let listings;
    try {
      listings = await scrapeListingPage(page, pageUrl);
    } catch (err) {
      log(`Page ${pageIndex + 1}: error - ${err.message.substring(0, 60)}`);
      await randomDelay(5000, 10000);
      pageIndex++;
      continue;
    }

    if (listings.length === 0) {
      log(`Page ${pageIndex + 1}: empty. Looping back to page 1 (cycle ${cycle + 1}).`);
      pageIndex = 0;
      cycle++;
      progress.cycle = cycle;
      progress.nextPage = pageIndex;
      saveProgress(progress);
      continue;
    }

    // Get known URLs to skip
    const queue = (await readShared("queue.json")) || { pending: [], processing: {}, done: [] };
    const visitedUrls = new Set([
      ...queue.pending,
      ...Object.keys(queue.processing),
      ...queue.done,
    ]);

    // Count how many on this page are already visited vs fresh
    const alreadyVisited = listings.filter((l) => visitedUrls.has(l.url)).length;
    const toProcess = listings.length - alreadyVisited;
    log(
      `Page ${pageIndex + 1}: ${listings.length} listings — ${alreadyVisited} already visited, ${toProcess} fresh`
    );

    // Process each listing in order
    for (const listing of listings) {
      if (stopping) break mainLoop;
      if (revealsThisWindow >= revealCap) {
        log(`Reached cap of ${revealCap} reveals. Stopping window.`);
        break mainLoop;
      }
      if (Date.now() - windowStart >= MAX_WINDOW_MS) {
        log(`Safety timeout reached. Stopping.`);
        break mainLoop;
      }

      // Check if IP changed mid-window — between each listing
      // If so, stop so next session takes the new IP
      if (windowStartIP && revealsThisWindow > 0) {
        const currentIP = await getCurrentIP();
        if (currentIP && currentIP !== windowStartIP) {
          log(`IP changed mid-window (${windowStartIP} -> ${currentIP}). Stopping so next session takes the new IP.`);
          break mainLoop;
        }
      }

      // Skip if already visited
      if (visitedUrls.has(listing.url)) {
        continue;
      }

      // Mark as processing
      await mergeShared("queue.json", (q) => {
        if (!q.pending.includes(listing.url) && !q.processing[listing.url] && !q.done.includes(listing.url)) {
          q.processing[listing.url] = { worker: SESSION_ID, since: Date.now() };
        }
        return q;
      });

      try {
        log(`[${revealsThisWindow + 1}/${revealCap}] ${listing.title.substring(0, 50)}...`);

        // Visit detail page + reveal (URL tracking prevents known URLs being processed)
        const detail = await scrapeDetail(page, listing.url);
        const revealResult = await revealPhoneOnPage(page);
        Object.assign(detail, revealResult);

        if (detail.revealResult === "rate_limited") {
          log(`RATE LIMITED on ${SESSION_ID}. Stopping window.`);
          await updateSessionStats(SESSION_ID, {
            revealsUsed: (session.stats?.revealsUsed || 0) + revealsThisWindow,
            wastedReveals: (session.stats?.wastedReveals || 0) + wastedRevealsThisWindow,
            rateLimitHit: true,
            lastUsed: new Date().toISOString(),
          });
          // Release URL back to pending for next account
          await mergeShared("queue.json", (q) => {
            delete q.processing[listing.url];
            if (!q.pending.includes(listing.url)) q.pending.unshift(listing.url);
            return q;
          });
          await browser.close();
          process.exit(1); // Exit code 1 = rate limited
        }

        if (detail.revealResult === "not_verified") {
          log(`SESSION DEAD (not verified). Stopping.`);
          await updateSessionStats(SESSION_ID, {
            revealsUsed: (session.stats?.revealsUsed || 0) + revealsThisWindow,
            wastedReveals: (session.stats?.wastedReveals || 0) + wastedRevealsThisWindow,
            rateLimitHit: true,
            lastUsed: new Date().toISOString(),
          });
          await browser.close();
          process.exit(1);
        }

        if (detail.revealResult === "success" && detail.phone) {
          revealsThisWindow++;
          const alreadyKnown = await isPhoneKnown(detail.phone);

          if (alreadyKnown) {
            wastedRevealsThisWindow++;
            log(`  -> ${detail.phone} already known — WASTED reveal, updating lead data`);
            await updateLead(
              detail.phone,
              detail.location,
              cleanText(detail.sellerName),
              listing.url
            );
            // Re-search for this seller's OTHER listings — prevents wasting reveals on them
            try {
              const sellerListings = await searchSellerListings(page, detail.phone);
              if (sellerListings.length > 0) {
                let newlyMarked = 0;
                await mergeShared("queue.json", (q) => {
                  for (const l of sellerListings) {
                    if (!q.done.includes(l.url) && !q.pending.includes(l.url) && !q.processing[l.url]) {
                      q.done.push(l.url);
                      newlyMarked++;
                    }
                  }
                  return q;
                });
                // Enrich lead with all their listings' data
                for (const l of sellerListings) {
                  await updateLead(detail.phone, l.location, cleanText(l.title), l.url);
                }
                if (newlyMarked > 0) {
                  log(`  -> Re-searched: marked ${newlyMarked} new URLs done, updated counts`);
                }
              }
            } catch {}
          } else {
            const title = cleanText(detail.sellerName) || cleanText(listing.title.substring(0, 100));
            const websites = extractWebsites(detail.fullDescription);
            const emails = extractEmails(detail.fullDescription);
            const wasNew = await addLead({
              phone: detail.phone,
              phoneSource: "verified",
              seller: cleanText(detail.sellerName),
              totalListings: 1,
              location: detail.location || "",
              services: cleanText(listing.title.substring(0, 100)),
              description: cleanText(detail.fullDescription).substring(0, 500),
              website: websites.join(" | "),
              email: emails.join(" | "),
              url: listing.url,
              createdAt: new Date().toISOString(),
              _locations: detail.location ? [detail.location] : [],
              _titles: [cleanText(listing.title.substring(0, 100))],
              _urls: [listing.url],
              _websites: websites,
              _emails: emails,
            });

            if (wasNew) {
              leadsThisWindow++;
              log(`  -> ${detail.phone} NEW LEAD (${leadsThisWindow} new this window)`);

              // Search bazos for this phone to find all their other listings
              try {
                const sellerListings = await searchSellerListings(page, detail.phone);
                if (sellerListings.length > 0) {
                  // 1. Mark URLs as done (no need to re-visit)
                  await mergeShared("queue.json", (q) => {
                    for (const l of sellerListings) {
                      if (!q.done.includes(l.url) && !q.pending.includes(l.url) && !q.processing[l.url]) {
                        q.done.push(l.url);
                      }
                    }
                    return q;
                  });
                  // 2. Enrich the lead with data from ALL their listings (locations + titles + URLs)
                  for (const l of sellerListings) {
                    if (l.url === listing.url) continue; // already in lead
                    await updateLead(detail.phone, l.location, cleanText(l.title), l.url);
                  }
                  log(`  -> Found ${sellerListings.length} listings by this seller (enriched lead + marked done)`);
                }
              } catch (err) {
                log(`  -> search failed: ${err.message.substring(0, 50)}`);
              }
            }
          }
        } else {
          log(`  -> No phone (${detail.revealResult})`);
        }

        // Mark URL as done
        await mergeShared("queue.json", (q) => {
          delete q.processing[listing.url];
          if (!q.done.includes(listing.url)) q.done.push(listing.url);
          return q;
        });
      } catch (err) {
        log(`  -> ERROR: ${err.message.substring(0, 80)}`);
        await mergeShared("queue.json", (q) => {
          delete q.processing[listing.url];
          return q;
        });
      }

      // Wait between reveals (only if we actually did one)
      if (revealsThisWindow > 0 && revealsThisWindow < revealCap) {
        const wait = REVEAL_WAIT_MIN + Math.random() * (REVEAL_WAIT_MAX - REVEAL_WAIT_MIN);
        await delay(wait);
      }
    }

    // Move to next page
    pageIndex++;
    progress.nextPage = pageIndex;
    progress.cycle = cycle;
    saveProgress(progress);
    await randomDelay(PAGE_WAIT_MIN, PAGE_WAIT_MAX);
  }

  const efficiency = revealsThisWindow > 0
    ? ((leadsThisWindow / revealsThisWindow) * 100).toFixed(0)
    : 0;
  log(`Window ended. Reveals: ${revealsThisWindow}, NEW leads: ${leadsThisWindow}, WASTED (already known): ${wastedRevealsThisWindow}, efficiency: ${efficiency}%`);
  await updateSessionStats(SESSION_ID, {
    revealsUsed: (session.stats?.revealsUsed || 0) + revealsThisWindow,
    wastedReveals: (session.stats?.wastedReveals || 0) + wastedRevealsThisWindow,
    lastUsed: new Date().toISOString(),
  });
  await browser.close();
  process.exit(0);
})();
