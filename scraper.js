const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const readline = require("readline");

// ============ CONFIGURATION ============
const BASE_URL = "https://sluzby.bazos.sk/remesla/";
const TARGET_LEADS = 99999;
const MAX_PAGES = 300;
const DELAY_MIN_MS = 15000; // 15 sec between listings (browsing is safe)
const DELAY_MAX_MS = 30000; // 30 sec between listings
const PHONE_REVEAL_DELAY_MIN = 120000; // 2 min before clicking reveal (this is what matters)
const PHONE_REVEAL_DELAY_MAX = 300000; // 5 min before clicking reveal
const LONG_BREAK_EVERY = 15; // Every 15 listings
const LONG_BREAK_MIN_MS = 120000; // Long break: 2 min
const LONG_BREAK_MAX_MS = 240000; // Long break: 4 min
const STOP_ON_RATE_LIMIT = true;
// =======================================

// Matches Slovak mobile numbers in many formats:
// 0901234567, 0901 234 567, 0901/234/567, 0901-234-567,
// +421901234567, +421 901 234 567, 421901234567, 00421901234567
const PHONE_REGEX =
  /(?:00421|\+421|421)[\s.\/-]?\d{3}[\s.\/-]?\d{3}[\s.\/-]?\d{3}|0\d{3}[\s.\/-]?\d{3}[\s.\/-]?\d{3}/g;

function extractPhones(text) {
  if (!text) return [];
  const matches = text.match(PHONE_REGEX);
  if (!matches) return [];
  // Normalize: strip separators, convert +421/421/00421 → 0 prefix
  const normalized = matches.map((m) => {
    let n = m.replace(/[\s.\/-]/g, "");
    if (n.startsWith("00421")) n = "0" + n.slice(5);
    else if (n.startsWith("+421")) n = "0" + n.slice(4);
    else if (n.startsWith("421")) n = "0" + n.slice(3);
    return n;
  });
  // Only keep valid Slovak mobile numbers (0 + 9 digits)
  return [...new Set(normalized.filter((n) => /^0\d{9}$/.test(n)))];
}

function cleanText(s) {
  if (!s) return "";
  // Whitelist: Latin letters (incl. Slovak/Czech diacritics), digits, common punctuation, €, whitespace
  return s
    .split("")
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      // Basic ASCII printable
      if (code >= 0x20 && code <= 0x7e) return true;
      // Latin-1 Supplement + Latin Extended (Slovak/Czech accents)
      if (code >= 0xa0 && code <= 0x024f) return true;
      // Euro sign
      if (code === 0x20ac) return true;
      // Newline/tab
      if (code === 0x0a || code === 0x09) return true;
      return false;
    })
    .join("")
    // Remove leftover decorative punctuation
    .replace(/[•●◆♦♣♠★☆▪■□▶▷▸►◀◁◂◄]/g, "")
    .replace(/[–—‒―]/g, "-")
    .replace(/[""''‚„«»‹›]/g, '"')
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .trim();
}

function fixLocation(loc) {
  if (!loc) return "";
  return loc
    .replace(/([a-zA-ZáčďéíľĺňóôŕšťúýžÁČĎÉÍĽĹŇÓÔŔŠŤÚÝŽ])(\d{3}\s?\d{2})/, "$1 $2")
    .trim();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelay(min, max) {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ask(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ---- Cookie persistence ----

const COOKIES_BATCH_FILE = path.join(__dirname, "cookies_batch.json");

// ---- Cookie batch (rotation) ----

const COOKIES_BATCH_BACKUP = path.join(__dirname, "cookies_batch.backup.json");

function loadCookieBatch() {
  if (!fs.existsSync(COOKIES_BATCH_FILE)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(COOKIES_BATCH_FILE, "utf-8"));
    // Support old format (array of cookie arrays) and new format (array of {phone, cookies})
    return raw.map((entry) => {
      if (Array.isArray(entry)) {
        return { phone: "unknown", cookies: entry };
      }
      return entry;
    });
  } catch {
    return [];
  }
}

function sessionHasAuth(session) {
  const cookies = session.cookies || session;
  if (!Array.isArray(cookies)) return false;
  return cookies.some((c) => c.name === "bid" && c.value);
}

function getSessionBid(session) {
  const cookies = session.cookies || session;
  const bid = cookies.find((c) => c.name === "bid");
  return bid ? bid.value : "unknown";
}

function saveCookieBatch(batch) {
  // Read existing file for comparison
  let existing = [];
  if (fs.existsSync(COOKIES_BATCH_FILE)) {
    try {
      existing = JSON.parse(fs.readFileSync(COOKIES_BATCH_FILE, "utf-8"));
    } catch {
      existing = [];
    }
  }

  const existingValid = existing.filter(sessionHasAuth);
  const newValid = batch.filter(sessionHasAuth);

  // SAFETY: never reduce the number of valid sessions
  if (newValid.length < existingValid.length) {
    console.log(
      `  [SAFETY] Refusing to overwrite ${existingValid.length} valid sessions with ${newValid.length}. Keeping existing.`
    );
    return;
  }

  // SAFETY: never write an empty file if we had valid sessions
  if (batch.length === 0 && existingValid.length > 0) {
    console.log("  [SAFETY] Refusing to wipe cookies_batch.json (had valid sessions).");
    return;
  }

  // Backup the current file before overwriting (only if current file has valid sessions)
  if (existingValid.length > 0) {
    try {
      fs.writeFileSync(
        COOKIES_BATCH_BACKUP,
        JSON.stringify(existing, null, 2),
        "utf-8"
      );
    } catch {}
  }

  fs.writeFileSync(COOKIES_BATCH_FILE, JSON.stringify(batch, null, 2), "utf-8");
}

async function applyCookieSet(context, session) {
  await context.clearCookies();
  const cookies = session.cookies || session;
  const now = Date.now() / 1000;
  const valid = cookies.filter((c) => c.expires === -1 || c.expires > now);
  if (valid.length === 0) return false;
  await context.addCookies(valid);
  return true;
}

// ---- Phone verification (one-time SMS) ----

async function verifyPhone(page) {
  await page.goto("https://sluzby.bazos.sk/remesla/", {
    waitUntil: "domcontentloaded",
  });

  const cookieBtn = page.locator(".cc-nb-okagree");
  if (await cookieBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await cookieBtn.click();
    await delay(500);
  }

  const firstUrl = await page.$eval(
    ".inzeraty.inzeratyflex h2.nadpis a",
    (a) => a.href
  );
  await page.goto(firstUrl, { waitUntil: "domcontentloaded" });

  const phoneNumber = await ask(
    "\nEnter your Slovak phone number (e.g. 0901234567): "
  );

  await page.click(".teldetail");
  await page.waitForSelector("#teloverit", { timeout: 5000 });
  await page.fill("#teloverit", phoneNumber);

  const [resp1] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("ad-phone.php"), {
      timeout: 10000,
    }),
    page.click("#agentbutton"),
  ]);

  const html1 = await resp1.text();
  if (html1.includes("Neplatné číslo")) {
    console.log("Invalid phone number. Please try again.");
    return false;
  }

  if (!html1.includes("klic")) {
    console.log("Unexpected response. Verification failed.");
    return false;
  }

  console.log(`SMS code sent to +421${phoneNumber.replace(/^0/, "")}!`);

  const smsCode = await ask("Enter the SMS code you received: ");

  await page.waitForSelector("#klic", { timeout: 5000 });
  await page.fill("#klic", smsCode);

  const [resp2] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("ad-phone.php"), {
      timeout: 10000,
    }),
    page.click("#agentbutton"),
  ]);

  const html2 = await resp2.text();

  if (html2.includes("Neplatný") || html2.includes("chyb")) {
    console.log("Invalid SMS code. Verification failed.");
    return false;
  }

  // Give the server a moment to set cookies, then verify they exist
  await delay(1000);
  const cookies = await page.context().cookies();
  const bid = cookies.find((c) => c.name === "bid");
  const bkod = cookies.find((c) => c.name === "bkod");

  if (!bid || !bkod) {
    console.log(
      `Verification did NOT set auth cookies (bid=${bid?.value || "missing"}, bkod=${bkod?.value || "missing"}).`
    );
    console.log("Session is not valid. Not saving.\n");
    return false;
  }

  console.log(`Phone verified! bid=${bid.value}, bkod=${bkod.value}\n`);
  return true;
}

// ---- Check if verified ----

async function isVerified(page) {
  await page.goto(
    "https://sluzby.bazos.sk/inzerat/190589458/striekana-a-fukana-izolacia-cela-sr.php",
    { waitUntil: "domcontentloaded" }
  );

  const telEl = await page.$(".teldetail");
  if (!telEl) return false;

  await telEl.click();

  const response = await page
    .waitForResponse((r) => r.url().includes("ad-phone.php"), {
      timeout: 5000,
    })
    .catch(() => null);

  if (!response) return false;

  const html = await response.text();
  return (
    html.includes("tel:") ||
    (html.match(/0\d{9}/) && !html.includes("teloverit"))
  );
}

// ---- Reveal phone number (already verified) ----

const VALID_PHONE = /^(\+421|0)\d{9}$/;

const DEBUG_REVEAL = false;

async function revealPhone(page) {
  const telEl = await page.$(".teldetail");
  if (!telEl) {
    if (DEBUG_REVEAL) console.log("\n    [debug] no .teldetail element found");
    return null;
  }

  // Snapshot the initial overlay content so we know when it changes
  const beforeHtml = await page.evaluate(() => {
    const overlay = document.querySelector("#overlaytel");
    return overlay ? overlay.innerHTML : "";
  });

  // Scroll to the phone area naturally
  try {
    await telEl.scrollIntoViewIfNeeded();
    await randomDelay(400, 1000);
  } catch {}

  await randomDelay(PHONE_REVEAL_DELAY_MIN, PHONE_REVEAL_DELAY_MAX);

  try {
    // Move mouse to the element's position smoothly
    const box = await telEl.boundingBox();
    if (box) {
      const targetX = box.x + box.width / 2 + (Math.random() - 0.5) * 8;
      const targetY = box.y + box.height / 2 + (Math.random() - 0.5) * 4;
      await humanMouseMove(page, targetX, targetY);
      // Pause like you're deciding to click
      await randomDelay(300, 900);
    }
    // Click (small delay between press and release, like a real click)
    await page.mouse.down();
    await delay(40 + Math.random() * 80);
    await page.mouse.up();

    // Wait for the overlay to actually change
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

    // Read the updated overlay
    const result = await page.evaluate(() => {
      const overlay = document.querySelector("#overlaytel");
      if (!overlay) return { kind: "no_overlay", html: "" };
      const html = overlay.innerHTML;
      const text = overlay.textContent || "";

      // Check rate limit FIRST (bazos returns <a href="tel:">max tel</a>)
      if (text.includes("max tel") || text.includes("skúste") || text.includes("neskôr")) {
        return { kind: "rate_limited", text: text.substring(0, 100), html: html.substring(0, 300) };
      }

      // Check not verified
      if (text.includes("teloverit") || text.includes("overený")) {
        return { kind: "not_verified", text: text.substring(0, 100), html: html.substring(0, 300) };
      }

      // Only then check for a real phone link (href must have digits)
      const link = overlay.querySelector('a[href^="tel:"]');
      if (link) {
        const href = link.getAttribute("href") || "";
        const hrefDigits = href.replace(/[^0-9]/g, "");
        if (hrefDigits.length >= 9) {
          return {
            kind: "phone",
            href,
            text: link.textContent.trim(),
            html: html.substring(0, 300),
          };
        }
      }

      return { kind: "unknown", text: text.substring(0, 200), html: html.substring(0, 300) };
    });

    if (DEBUG_REVEAL) {
      console.log(`\n    [debug] reveal result kind: ${result.kind}`);
      if (result.text) console.log(`    [debug] text: ${result.text}`);
      if (result.html) console.log(`    [debug] html: ${result.html}`);
    }

    if (result.kind === "phone") {
      let num = (result.href || "").replace("tel:", "").replace(/[\s\-+]/g, "");
      if (num.startsWith("421")) num = "0" + num.slice(3);
      if (VALID_PHONE.test(num)) return num;
      num = (result.text || "").replace(/[\s\-+]/g, "");
      if (num.startsWith("421")) num = "0" + num.slice(3);
      if (VALID_PHONE.test(num)) return num;
      return null;
    }
    if (result.kind === "rate_limited") return "RATE_LIMITED";
    if (result.kind === "not_verified") return "NOT_VERIFIED";
    return null;
  } catch (err) {
    if (DEBUG_REVEAL) console.log(`\n    [debug] reveal error: ${err.message}`);
    return null;
  }
}

// ---- Scrape listing page ----

async function scrapeListingPage(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });

  const cookieBtn = page.locator(".cc-nb-okagree");
  if (await cookieBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await cookieBtn.click();
    await delay(500);
  }

  return page.$$eval(".inzeraty.inzeratyflex", (items) => {
    return items.map((item) => {
      const titleEl = item.querySelector("h2.nadpis a");
      const priceEl = item.querySelector(".inzeratycena span[translate='no']");
      const priceFallback = item.querySelector(".inzeratycena b");
      const descEl = item.querySelector(".popis");
      const locationEl = item.querySelector(".inzeratylok");
      const dateMatch = item.querySelector(".velikost10");

      const title = titleEl ? titleEl.textContent.trim() : "";
      const url = titleEl ? titleEl.href : "";
      const price = priceEl
        ? priceEl.textContent.trim()
        : priceFallback
          ? priceFallback.textContent.trim()
          : "";
      const description = descEl ? descEl.textContent.trim() : "";
      const rawLoc = locationEl
        ? locationEl.textContent.trim().replace(/\s+/g, " ")
        : "";
      const location = rawLoc.replace(/([a-zA-Z\u00C0-\u024F])(\d{3}\s?\d{2})/, "$1 $2");

      const isTop = !!item.querySelector(".ztop");

      let date = "";
      if (dateMatch) {
        const match = dateMatch.textContent.match(/\[(.+?)\]/);
        if (match) date = match[1].trim();
      }

      return { title, url, price, description, location, date, isTop };
    });
  });
}

// ---- Scrape detail page ----

let rateLimited = false;

// Track mouse position so movements are continuous (like a real mouse)
let lastMouseX = 500;
let lastMouseY = 300;

async function humanMouseMove(page, targetX, targetY) {
  // Move mouse in a curved path with many steps + jitter
  const dx = targetX - lastMouseX;
  const dy = targetY - lastMouseY;
  const distance = Math.sqrt(dx * dx + dy * dy);
  const steps = Math.max(15, Math.floor(distance / 8)); // more distance = more steps

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Ease-out curve: fast start, slow finish (like real mouse)
    const eased = 1 - Math.pow(1 - t, 2);
    // Add small random jitter so the path isn't a perfect line
    const jitterX = (Math.random() - 0.5) * 4;
    const jitterY = (Math.random() - 0.5) * 4;
    const x = lastMouseX + dx * eased + jitterX;
    const y = lastMouseY + dy * eased + jitterY;
    await page.mouse.move(x, y);
    // Tiny pause between moves
    await delay(5 + Math.random() * 15);
  }
  lastMouseX = targetX;
  lastMouseY = targetY;
}

async function humanScroll(page, pixels) {
  // Scroll in small chunks with random pauses (like using a scroll wheel)
  const totalSteps = Math.floor(Math.abs(pixels) / 50) + 1;
  const direction = pixels > 0 ? 1 : -1;
  for (let i = 0; i < totalSteps; i++) {
    const chunk = (30 + Math.random() * 50) * direction;
    await page.mouse.wheel(0, chunk);
    await delay(80 + Math.random() * 200);
  }
}

// ---- Check listing snippets for known phone numbers (no extra requests) ----

function findKnownPhonesInSnippets(listings, knownPhones) {
  const skipUrls = new Set();
  for (const listing of listings) {
    const desc = listing.description || "";
    const phones = extractPhones(desc);
    for (const phone of phones) {
      if (knownPhones.has(phone)) {
        skipUrls.add(listing.url);
        break;
      }
    }
  }
  return skipUrls;
}

// ---- Search bazos for a phone number (typed like a human) ----

async function humanType(page, selector, text) {
  await page.click(selector, { clickCount: 3 }); // select existing text
  await randomDelay(200, 500);
  for (const char of text) {
    await page.keyboard.type(char, { delay: 80 + Math.random() * 150 });
  }
}

async function searchSellerListings(page, phone) {
  // Quick search — navigate directly (searching is not a reveal, no rate limit risk)
  const searchUrl = `https://sluzby.bazos.sk/?hledat=${phone}&rubriky=sluzby&Submit=H%C4%BEada%C5%A5`;
  await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
  await randomDelay(1500, 3000);

  // Collect all listing URLs from search results
  const urls = await page.$$eval(
    ".inzeraty.inzeratyflex h2.nadpis a",
    (links) => links.map((a) => a.href)
  );

  return urls;
}

async function humanBrowse(page) {
  // Initial pause to "look at the page"
  await randomDelay(800, 2000);

  // Move mouse to a random spot (like looking around)
  const firstX = 200 + Math.random() * 700;
  const firstY = 150 + Math.random() * 400;
  await humanMouseMove(page, firstX, firstY);
  await randomDelay(300, 900);

  // Scroll down in 2-5 natural wheel motions
  const scrollCount = 2 + Math.floor(Math.random() * 4);
  for (let i = 0; i < scrollCount; i++) {
    const scrollAmount = 150 + Math.random() * 400;
    await humanScroll(page, scrollAmount);
    // Pause to "read" (variable reading time)
    await randomDelay(600, 2500);

    // Sometimes move mouse while reading
    if (Math.random() < 0.6) {
      const mx = 150 + Math.random() * 800;
      const my = 200 + Math.random() * 400;
      await humanMouseMove(page, mx, my);
      await randomDelay(200, 800);
    }
  }

  // Sometimes scroll back up a bit (re-reading)
  if (Math.random() < 0.4) {
    await humanScroll(page, -(100 + Math.random() * 200));
    await randomDelay(500, 1500);
  }

  // Final random pause before doing anything
  await randomDelay(700, 2000);
}

async function scrapeDetailPage(page, url, verified, knownLeadPhones) {
  await page.goto(url, { waitUntil: "domcontentloaded" });

  // Act like a human reading the page
  await humanBrowse(page);

  const detail = await page.evaluate(() => {
    const fullDesc = document.querySelector(".popisdetail");
    const sellerArea = document.querySelector(".listadvlevo");
    const phoneEl = document.querySelector(".teldetail");

    let sellerName = "";
    if (sellerArea) {
      const match = sellerArea.textContent.match(
        /Meno:\s*(.+?)(?:\s*Telefón|$)/
      );
      if (match) sellerName = match[1].trim();
    }

    let partialPhone = "";
    if (phoneEl) {
      partialPhone = phoneEl.textContent
        .trim()
        .replace(/zobraz číslo/i, "")
        .trim();
    }

    return {
      fullDescription: fullDesc ? fullDesc.textContent.trim() : "",
      sellerName,
      partialPhone,
    };
  });

  let phone = null;
  let phoneSource = "none";
  let revealAttempted = false;
  let revealResult = null; // "success" | "empty" | "rate_limited"

  const fromDesc = extractPhones(detail.fullDescription);

  // Check description for known phones — if already a known lead, skip reveal
  const descPhone = fromDesc.length > 0 ? fromDesc[0] : null;
  const alreadyKnown = descPhone && knownLeadPhones && knownLeadPhones.has(descPhone);

  if (alreadyKnown) {
    // Known lead — don't waste a reveal
    phone = descPhone;
    phoneSource = "known";
  } else if (verified && !rateLimited) {
    // Try verified reveal — ONLY way to get a phone
    revealAttempted = true;
    const revealed = await revealPhone(page);
    if (revealed === "RATE_LIMITED") {
      rateLimited = true;
      revealResult = "rate_limited";
    } else if (revealed === "NOT_VERIFIED") {
      revealResult = "not_verified";
    } else if (revealed) {
      phone = revealed;
      phoneSource = "verified";
      revealResult = "success";
    } else {
      revealResult = "empty";
    }
  }

  // NO description fallback — phone only comes from verified reveal

  return {
    fullDescription: detail.fullDescription,
    sellerName: detail.sellerName,
    phone: phone || "",
    phoneSource,
    partialPhone: detail.partialPhone,
    revealAttempted,
    revealResult,
    descriptionHasPhone: fromDesc.length > 0,
  };
}

// ---- Deduplicate leads by phone number ----

function formatLocation(locations) {
  const unique = [...new Set(locations.filter(Boolean))];
  if (unique.length === 0) return "";
  if (unique.length === 1) return unique[0];
  return `${unique.length} cities`;
}

function deduplicateLeads(listings) {
  const leadMap = new Map();

  for (const listing of listings) {
    const phone = listing.phone;
    const isValidPhone = VALID_PHONE.test(phone.replace(/[\s\/.-]/g, ""));
    if (!phone || !isValidPhone || listing.phoneSource === "partial") {
      const key = `no-phone-${listing.url}`;
      leadMap.set(key, {
        phone: phone || "",
        phoneSource: listing.phoneSource || "",
        sellerName: listing.sellerName || "",
        locations: [listing.location],
        location: listing.location,
        listingsCount: 1,
        listings: [
          {
            title: listing.title,
            price: listing.price,
            description: listing.fullDescription || listing.description || "",
            date: listing.date,
            isTop: listing.isTop,
            url: listing.url,
          },
        ],
      });
      continue;
    }

    const normalizedPhone = phone.replace(/[\s\/.-]/g, "");

    if (leadMap.has(normalizedPhone)) {
      const lead = leadMap.get(normalizedPhone);
      lead.listingsCount++;
      lead.locations.push(listing.location);
      lead.listings.push({
        title: listing.title,
        price: listing.price,
        date: listing.date,
        url: listing.url,
      });
    } else {
      leadMap.set(normalizedPhone, {
        phone: normalizedPhone,
        phoneSource: listing.phoneSource,
        sellerName: listing.sellerName || "",
        locations: [listing.location],
        location: "",
        listingsCount: 1,
        listings: [
          {
            title: listing.title,
            price: listing.price,
            description: listing.fullDescription || listing.description || "",
            date: listing.date,
            isTop: listing.isTop,
            url: listing.url,
          },
        ],
      });
    }
  }

  // Finalize location display
  const leads = [...leadMap.values()];
  for (const lead of leads) {
    lead.location = formatLocation(lead.locations);
    delete lead.locations;
  }

  return leads;
}

// ---- Main ----

(async () => {
  console.log("=== Bazos.sk Scraper ===\n");
  console.log(`Target: ${BASE_URL}`);
  console.log(`Pages:  ${MAX_PAGES}\n`);

  const browser = await chromium.launch({
    headless: false, // Visible browser — passes headless fingerprint checks
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
      "--no-sandbox",
    ],
  });
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "sk-SK",
    timezoneId: "Europe/Bratislava",
    viewport: { width: 1920, height: 1080 },
    extraHTTPHeaders: {
      "Accept-Language": "sk-SK,sk;q=0.9,en;q=0.8",
    },
  });
  // Remove automation fingerprints
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();

  // ---- Cookie batch management ----
  // Load existing batch (verified phone sessions from previous runs)
  let cookieBatch = loadCookieBatch();
  console.log(`Loaded ${cookieBatch.length} saved verification session(s) from previous runs.`);

  // Always ask if user wants to add new sessions before scraping
  console.log(
    `\nYou currently have ${cookieBatch.length} saved session(s):`
  );
  cookieBatch.forEach((s, i) => {
    console.log(`  Session ${i + 1}: phone=${s.phone}, bid=${getSessionBid(s)}`);
  });
  console.log("\nYou can add more now. Existing sessions will NOT be deleted.\n");

  while (true) {
    const add = await ask(
      `Add another verification session? (y/n, currently have ${cookieBatch.length}): `
    );
    if (add.toLowerCase() !== "y") break;

    // Fresh context for each verification
    await context.clearCookies();
    const ok = await verifyPhone(page);
    if (ok) {
      const cookies = await context.cookies();
      const hasAuth = cookies.some((c) => c.name === "bid" && c.value);
      if (!hasAuth) {
        console.log("WARNING: no bid cookie after verification. Not saving.\n");
        continue;
      }
      cookieBatch.push(cookies);
      saveCookieBatch(cookieBatch);
      console.log(
        `Session ${cookieBatch.length} saved! bid=${cookies.find((c) => c.name === "bid").value}\n`
      );
    } else {
      console.log("Verification failed. Try again.\n");
    }
  }

  // Apply the first session so we start with valid cookies for scraping
  let verified = false;
  if (cookieBatch.length > 0) {
    const ok = await applyCookieSet(context, cookieBatch[0]);
    if (ok) {
      verified = true;
      console.log(`Using session 1/${cookieBatch.length} (phone: ${cookieBatch[0].phone}) for scraping.\n`);
    }
  } else {
    console.log("\nNo verified sessions. Only verified reveal can get phone numbers.\n");
  }

  // Track which session we are currently using
  let currentSessionIdx = 0;

  async function rotateToNextSession() {
    for (let i = currentSessionIdx + 1; i < cookieBatch.length; i++) {
      console.log(`\nRotating to session ${i + 1}/${cookieBatch.length}...`);
      const ok = await applyCookieSet(context, cookieBatch[i]);
      if (!ok) continue;
      // Don't burn a reveal to check — just trust the cookies and let scraping find out
      if (sessionHasAuth(cookieBatch[i])) {
        currentSessionIdx = i;
        console.log(`Session ${i + 1} loaded (phone: ${cookieBatch[i].phone}, bid=${getSessionBid(cookieBatch[i])}).\n`);
        return true;
      }
    }
    return false;
  }

  console.log(`\nTarget: ${TARGET_LEADS} unique leads\n`);

  // ---- Safe file writer ----
  const warnedFiles = new Set();
  function safeWrite(filePath, content) {
    try {
      fs.writeFileSync(filePath, content, "utf-8");
      warnedFiles.delete(filePath);
      return true;
    } catch (err) {
      if (err.code === "EBUSY") {
        if (!warnedFiles.has(filePath)) {
          console.log(`  [WARN] ${filePath} is open in another program (close it to resume saves)`);
          warnedFiles.add(filePath);
        }
        return false;
      }
      throw err;
    }
  }

  // ---- Save current leads state to disk ----
  function saveLeads(leadMap) {
    const leads = [...leadMap.values()];
    safeWrite("leads.json", JSON.stringify(leads, null, 2));

    const esc = (s) => `"${(s || "").replace(/"/g, '""')}"`;
    const csvHeader = "Phone,Source,Seller,Total Listings,Location,Services,Description,URL\n";
    const csvRows = leads
      .map((l) =>
        [
          esc(l.phone),
          esc(l.phoneSource),
          esc(l.seller),
          l.totalListings || 1,
          esc(l.location),
          esc(l.services),
          esc(l.description),
          esc(l.url),
        ].join(",")
      )
      .join("\n");
    safeWrite("leads.csv", csvHeader + csvRows);
  }

  // ---- Build or update a lead from a listing ----
  function upsertLead(leadMap, listing) {
    const phone = listing.phone.replace(/[\s\/.-]/g, "");
    if (!VALID_PHONE.test(phone)) return false;

    if (leadMap.has(phone)) {
      // Existing lead — add location and service title
      const lead = leadMap.get(phone);
      lead._locations.push(listing.location);
      lead._titles.push(cleanText(listing.title));
      lead.totalListings = lead._titles.length;
      lead.location = formatLocation(lead._locations);
      lead.services = [...new Set(lead._titles)].join(" | ");
      return false; // not a new lead
    }

    const clean = {
      phone,
      phoneSource: listing.phoneSource,
      seller: cleanText(listing.sellerName),
      totalListings: 1,
      location: listing.location,
      services: cleanText(listing.title),
      description: cleanText(listing.fullDescription),
      url: listing.url,
      _locations: [listing.location],
      _titles: [cleanText(listing.title)],
    };
    leadMap.set(phone, clean);
    return true; // new lead
  }

  // ---- Load existing leads + progress so we continue where we left off ----
  const leadMap = new Map();
  const knownSellerUrls = new Set();
  const PROGRESS_FILE = path.join(__dirname, "progress.json");
  let startPage = 0;

  // Load saved progress (page + visited URLs)
  const visitedUrls = new Set();

  try {
    if (fs.existsSync(PROGRESS_FILE)) {
      const progress = JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf-8"));
      const savedPage = progress.lastPage || 0;
      if (progress.visitedUrls) {
        progress.visitedUrls.forEach((u) => visitedUrls.add(u));
      }
      if (savedPage > 0) {
        console.log(`Last run stopped at page ${savedPage}. ${visitedUrls.size} URLs already visited.`);
        const choice = await ask(`Continue from page ${savedPage + 1}? (y = continue / n = start from page 1): `);
        if (choice.toLowerCase() === "y") {
          startPage = savedPage;
          console.log(`Resuming from page ${savedPage + 1}.\n`);
        } else {
          console.log(`Starting from page 1. Already visited URLs will be skipped.\n`);
        }
      }
    }
  } catch {}

  try {
    if (fs.existsSync("leads.json")) {
      const existing = JSON.parse(fs.readFileSync("leads.json", "utf-8"));
      for (const lead of existing) {
        const phone = (lead.phone || "").replace(/[\s\/.-]/g, "");
        if (VALID_PHONE.test(phone)) {
          lead._locations = lead.location ? lead.location.split(", ") : [];
          lead._titles = lead.services ? lead.services.split(" | ") : [];
          lead.totalListings = lead.totalListings || lead._titles.length || 1;
          leadMap.set(phone, lead);
        }
      }
      console.log(`Loaded ${leadMap.size} existing leads from leads.json — will continue from here.\n`);
    }
  } catch {
    console.log("No existing leads found. Starting fresh.\n");
  }
  const stats = {
    totalListingsProcessed: 0,
    newLeads: 0,
    duplicates: 0,
    noPhone: 0,
    skippedKnownSeller: 0,
    phoneFromDescription: 0,
    phoneFromReveal: 0,
    rateLimitHitAtListing: null,
    rateLimitHitAtLead: null,
    errors: 0,
    startTime: Date.now(),
  };
  let totalListingsProcessed = 0;
  let pageIndex = startPage;
  let benchmarkStopped = false;

  // ---- Ctrl+C handler: save everything and exit cleanly ----
  let isShuttingDown = false;
  process.on("SIGINT", async () => {
    if (isShuttingDown) {
      console.log("\nForce quitting...");
      process.exit(1);
    }
    isShuttingDown = true;
    console.log("\n\n======================================");
    console.log("  STOPPING — saving what we have...");
    console.log("======================================");

    // Strip private fields
    for (const lead of leadMap.values()) {
      delete lead._locations;
      delete lead._titles;
    }
    saveLeads(leadMap);

    // Save progress so next run resumes from this page
    safeWrite(PROGRESS_FILE, JSON.stringify({ lastPage: pageIndex, visitedUrls: [...visitedUrls] }));

    console.log(`Saved ${leadMap.size} leads to leads.json + leads.csv`);
    console.log(`Stopped at page ${pageIndex + 1}. Next run will resume from here.`);
    console.log(`Listings processed: ${totalListingsProcessed}`);
    console.log("Press Ctrl+C again to force quit.\n");
    try {
      await browser.close();
    } catch {}
    process.exit(0);
  });

  mainLoop: while (leadMap.size < TARGET_LEADS && pageIndex < MAX_PAGES) {
    const offset = pageIndex * 20;
    const pageUrl = pageIndex === 0 ? BASE_URL : `${BASE_URL}${offset}/`;
    console.log(
      `\n=== Page ${pageIndex + 1} (${leadMap.size} leads so far) ===`
    );

    const listings = await scrapeListingPage(page, pageUrl);
    pageIndex++;

    // Save progress after each page so we can resume later
    safeWrite(PROGRESS_FILE, JSON.stringify({ lastPage: pageIndex, visitedUrls: [...visitedUrls] }));

    if (listings.length === 0) {
      console.log("No more listings. Stopping.");
      break;
    }

    // Pre-scan snippets for known phone numbers
    // Don't skip entirely — update their location + listing count (free data)
    const knownPhones = new Set([...leadMap.keys()]);
    let snippetUpdates = 0;
    for (const listing of listings) {
      if (!listing.description) continue;
      const phones = extractPhones(listing.description);
      for (const phone of phones) {
        if (knownPhones.has(phone)) {
          const lead = leadMap.get(phone);
          if (lead && listing.location) {
            lead._locations.push(listing.location);
            lead._titles.push(cleanText(listing.title));
            lead.totalListings = lead._titles.length;
            lead.location = formatLocation(lead._locations);
            lead.services = [...new Set(lead._titles)].join(" | ");
            snippetUpdates++;
          }
          knownSellerUrls.add(listing.url);
          break;
        }
      }
    }
    if (snippetUpdates > 0) {
      console.log(`  (updated ${snippetUpdates} existing leads with new location/listing data)`);
      saveLeads(leadMap);
    }

    for (const listing of listings) {
      if (leadMap.size >= TARGET_LEADS) break mainLoop;
      if (!listing.url) continue;

      // Layer 1: Skip if we already visited this exact URL before
      if (visitedUrls.has(listing.url)) {
        continue;
      }

      // Layer 2: Skip if this seller's URL was found via phone search
      if (knownSellerUrls.has(listing.url)) {
        stats.skippedKnownSeller++;
        continue;
      }

      // Take a long break every N listings to look natural
      if (
        totalListingsProcessed > 0 &&
        totalListingsProcessed % LONG_BREAK_EVERY === 0
      ) {
        const breakMs =
          Math.floor(Math.random() * (LONG_BREAK_MAX_MS - LONG_BREAK_MIN_MS)) +
          LONG_BREAK_MIN_MS;
        console.log(
          `\n  [break ${(breakMs / 1000 / 60).toFixed(1)} min...]\n`
        );
        await delay(breakMs);
      }

      totalListingsProcessed++;
      stats.totalListingsProcessed = totalListingsProcessed;
      const shortTitle = cleanText(listing.title).substring(0, 40);
      process.stdout.write(
        `  [${totalListingsProcessed}] leads:${leadMap.size} | ${shortTitle}...`
      );

      try {
        let detail = await scrapeDetailPage(page, listing.url, verified, new Set([...leadMap.keys()]));

        // Session is dead (rate limited OR not verified) — rotate to next session
        const sessionDead =
          (rateLimited && verified) ||
          (detail.revealResult === "not_verified" && verified);

        if (sessionDead) {
          // Record where we hit the limit (for benchmark)
          if (stats.rateLimitHitAtListing === null) {
            stats.rateLimitHitAtListing = totalListingsProcessed;
            stats.rateLimitHitAtLead = leadMap.size;
          }

          const reason = rateLimited ? "RATE LIMIT" : "SESSION DEAD (not verified)";
          console.log("\n");
          console.log("========================================");
          const currentPhone = cookieBatch[currentSessionIdx]?.phone || "unknown";
          console.log(`  ${reason}`);
          console.log(
            `  Session ${currentSessionIdx + 1}/${cookieBatch.length} (phone: ${currentPhone}) is exhausted.`
          );
          console.log(
            `  Reached: ${totalListingsProcessed} listings, ${leadMap.size} unique leads`
          );
          console.log(
            `  Reveals used before limit: ${stats.phoneFromReveal}`
          );
          console.log("========================================\n");

          rateLimited = false;

          // Benchmark mode: stop completely when rate limit hits
          if (STOP_ON_RATE_LIMIT && cookieBatch.length <= 1) {
            console.log(
              "  STOP_ON_RATE_LIMIT is on. Stopping scrape to report benchmark."
            );
            benchmarkStopped = true;
            break mainLoop;
          }

          // Try to rotate
          let rotated = await rotateToNextSession();

          if (!rotated) {
            console.log("  No more sessions available.");
            const add = await ask("  Add another verification session now? (y/n): ");
            if (add.toLowerCase() === "y") {
              await context.clearCookies();
              const ok = await verifyPhone(page);
              if (ok) {
                const cookies = await context.cookies();
                cookieBatch.push(cookies);
                saveCookieBatch(cookieBatch);
                currentSessionIdx = cookieBatch.length - 1;
                rotated = true;
                console.log(`  New session added! Total: ${cookieBatch.length}\n`);
              }
            }
          }

          if (rotated) {
            detail = await scrapeDetailPage(page, listing.url, verified, new Set([...leadMap.keys()]));
          } else {
            console.log("  Continuing with description-only mode.\n");
            verified = false;
          }
        }

        listing.fullDescription = detail.fullDescription;
        listing.sellerName = detail.sellerName;
        listing.phone = detail.phone;
        listing.phoneSource = detail.phoneSource;

        // Track stats
        if (detail.phoneSource === "verified") stats.phoneFromReveal++;
        else if (detail.phoneSource === "description") stats.phoneFromDescription++;

        const isNew = upsertLead(leadMap, listing);
        const phoneClean = (listing.phone || "").replace(/[\s\/.-]/g, "");
        const hasRealPhone = VALID_PHONE.test(phoneClean);

        // Show reveal attempt info
        const revealInfo = detail.revealAttempted
          ? ` (reveal: ${detail.revealResult})`
          : "";

        if (isNew) {
          stats.newLeads++;
          console.log(
            ` ${listing.phone} [${detail.phoneSource}]${revealInfo} NEW (total: ${leadMap.size})`
          );
          saveLeads(leadMap); // crash-safe

          // Quick search for other listings by this seller (fast, no reveal needed)
          try {
            console.log(`    -> Finding other listings by ${phoneClean}...`);
            await randomDelay(3000, 6000);
            const sellerUrls = await searchSellerListings(page, phoneClean);
            const newSkips = sellerUrls.filter((u) => !knownSellerUrls.has(u));
            newSkips.forEach((u) => knownSellerUrls.add(u));
            if (newSkips.length > 0) {
              console.log(`    -> Found ${newSkips.length} listings to skip`);
            }
          } catch {}
        } else if (hasRealPhone) {
          stats.duplicates++;
          knownSellerUrls.add(listing.url);

          // Also search for this duplicate's other listings
          try {
            console.log(` ${listing.phone} DUPLICATE — marking their other listings...`);
            await randomDelay(3000, 6000);
            const sellerUrls = await searchSellerListings(page, phoneClean);
            sellerUrls.forEach((u) => knownSellerUrls.add(u));
          } catch {
            console.log(` ${listing.phone} DUPLICATE`);
          }
        } else {
          stats.noPhone++;
          // Detailed skip reason
          let reason;
          const rr = detail.revealResult;
          if (!detail.revealAttempted) {
            reason = `SKIP: no phone in description, reveal disabled (not verified)`;
          } else if (rr === "rate_limited") {
            reason = `SKIP: no phone in description, reveal RATE LIMITED`;
          } else if (rr === "not_verified") {
            reason = `SKIP: no phone in description, session NOT VERIFIED (cookies dead)`;
          } else if (rr === "empty") {
            reason = `SKIP: no phone in description, reveal returned nothing`;
          } else if (rr === "success") {
            reason = `SKIP: reveal succeeded but phone format invalid`;
          } else {
            reason = `SKIP: no phone found (reveal: ${rr || "n/a"})`;
          }
          console.log(` ${reason}`);
        }
      } catch (err) {
        stats.errors++;
        console.log(` ERROR: ${err.message}`);
      }

      // Mark this URL as visited so we never process it again
      visitedUrls.add(listing.url);

      await randomDelay(DELAY_MIN_MS, DELAY_MAX_MS);
    }
  }

  // Update current session in batch before closing — ONLY if we still have valid auth cookies
  if (verified && cookieBatch[currentSessionIdx]) {
    const currentCookies = await context.cookies();
    const hasAuth = currentCookies.some((c) => c.name === "bid" && c.value);
    if (hasAuth) {
      cookieBatch[currentSessionIdx] = currentCookies;
      saveCookieBatch(cookieBatch);
    }
    // If no bid cookie, keep the original saved session intact
  }
  await browser.close();

  // Strip private fields before final save
  for (const lead of leadMap.values()) {
    delete lead._locations;
    delete lead._titles;
  }
  saveLeads(leadMap);

  // Summary
  const elapsedSec = ((Date.now() - stats.startTime) / 1000).toFixed(0);
  const elapsedMin = (elapsedSec / 60).toFixed(1);
  const hitRate = totalListingsProcessed
    ? ((leadMap.size / totalListingsProcessed) * 100).toFixed(1)
    : "0";

  console.log("\n=========================================");
  console.log("  SCRAPING REPORT");
  console.log("=========================================");
  console.log(`Time elapsed:            ${elapsedSec}s (${elapsedMin} min)`);
  console.log(`Pages scraped:           ${pageIndex}`);
  console.log(`Listings processed:      ${totalListingsProcessed}`);
  console.log(`Unique leads found:      ${leadMap.size}`);
  console.log(`Hit rate:                ${hitRate}% (leads / listings)`);
  console.log(``);
  console.log(`Breakdown:`);
  console.log(`  New leads added:       ${stats.newLeads}`);
  console.log(`  Duplicates (skipped):  ${stats.duplicates}`);
  console.log(`  Known seller (skipped):${stats.skippedKnownSeller}`);
  console.log(`  No phone (skipped):    ${stats.noPhone}`);
  console.log(`  Errors:                ${stats.errors}`);
  console.log(``);
  console.log(`Phone sources:`);
  console.log(`  From description:      ${stats.phoneFromDescription}`);
  console.log(`  From reveal (verified):${stats.phoneFromReveal}`);

  if (stats.rateLimitHitAtListing !== null) {
    console.log(``);
    console.log(`Rate limit benchmark:`);
    console.log(`  Hit at listing #:      ${stats.rateLimitHitAtListing}`);
    console.log(`  Unique leads at that point: ${stats.rateLimitHitAtLead}`);
    console.log(`  Reveals that worked:   ${stats.phoneFromReveal}`);
  } else {
    console.log(``);
    console.log(`Rate limit: NOT HIT in this run.`);
  }

  console.log(``);
  console.log(`Files saved:`);
  console.log(`  leads.json  — ${leadMap.size} unique leads`);
  console.log(`  leads.csv   — same, for spreadsheet use`);
  console.log(`=========================================\n`);
})();
