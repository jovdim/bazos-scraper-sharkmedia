// One-time cleanup — for each existing lead:
// 1. Search bazos for their phone to find all their listings
// 2. Update the lead with correct totalListings + cities
// 3. Mark all their URLs as "done" so scraper skips them later
//
// Run this ONCE on boss's laptop: node backfill-leads.js
// Stop the main scraper first (Ctrl+C) so we don't conflict.

const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { updateLead, mergeShared, readShared, resetLeadForBackfill } = require("./shared-state");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanText(s) {
  if (!s) return "";
  return s
    .split("")
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      if (c >= 0x20 && c <= 0x7e) return true;
      if (c >= 0xc0 && c <= 0x24f) return true;
      if (c === 0x20ac) return true;
      return false;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

async function searchSellerListings(page, phone) {
  // Search ONLY in sluzby (services) — we don't care about jobs/real estate/etc
  const allListings = [];
  const seen = new Set();
  let offset = 0;
  const maxPages = 5; // safety cap
  let bazosTotal = null;

  for (let pageNum = 0; pageNum < maxPages; pageNum++) {
    const searchUrl =
      offset === 0
        ? `https://sluzby.bazos.sk/?hledat=${phone}&rubriky=sluzby&Submit=H%C4%BEada%C5%A5`
        : `https://sluzby.bazos.sk/${offset}/?hledat=${phone}&rubriky=sluzby&Submit=H%C4%BEada%C5%A5`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
    await delay(1500 + Math.random() * 2000);

    // Extract the total count bazos reports (from "Zobrazených X-Y inzerátov z Z")
    if (bazosTotal === null) {
      bazosTotal = await page.evaluate(() => {
        const text = document.body.textContent || "";
        const m = text.match(/z\s+(\d+)/);
        return m ? parseInt(m[1]) : null;
      });
    }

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

  return { listings: allListings, bazosTotal };
}

(async () => {
  const leads = await readShared("leads.json");
  if (!leads || leads.length === 0) {
    console.log("No leads to backfill.");
    process.exit(0);
  }

  console.log(`Backfilling ${leads.length} leads...`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  let enriched = 0;
  let totalUrlsMarked = 0;

  for (let i = 0; i < leads.length; i++) {
    const lead = leads[i];
    if (!lead.phone) continue;

    process.stdout.write(
      `[${i + 1}/${leads.length}] ${lead.phone}... `
    );

    try {
      const { listings, bazosTotal } = await searchSellerListings(page, lead.phone);
      const validListings = listings.filter((l) => l.url);

      if (validListings.length === 0) {
        console.log("no results");
        continue;
      }

      // 1. RESET the lead's private arrays (fresh count from current bazos state)
      // This removes old expired listings from previous runs
      await resetLeadForBackfill(lead.phone);

      // 2. Mark all URLs as done in queue
      await mergeShared("queue.json", (q) => {
        let added = 0;
        for (const l of validListings) {
          if (!q.done.includes(l.url) && !q.pending.includes(l.url) && !q.processing[l.url]) {
            q.done.push(l.url);
            added++;
          }
        }
        totalUrlsMarked += added;
        return q;
      });

      // 3. Enrich the lead with each listing's data (location + title + url)
      for (const l of validListings) {
        await updateLead(lead.phone, l.location, cleanText(l.title), l.url);
      }

      // Get updated lead to show city count
      const updated = await readShared("leads.json");
      const enrichedLead = updated.find((x) => x.phone === lead.phone);
      const cityInfo = enrichedLead ? enrichedLead.location : "?";

      // Verify we got all listings bazos reports
      let verify = "";
      if (bazosTotal !== null) {
        if (validListings.length >= bazosTotal) {
          verify = ` ✓ (bazos says ${bazosTotal})`;
        } else {
          verify = ` ⚠ got ${validListings.length}/${bazosTotal} — bazos has more!`;
        }
      }

      console.log(`${validListings.length} listings, cities: ${cityInfo}${verify}`);
      enriched++;

      // Be polite — small delay between searches
      await delay(2000 + Math.random() * 3000);
    } catch (err) {
      console.log(`ERROR: ${err.message.substring(0, 60)}`);
    }
  }

  await browser.close();

  console.log("\n=== Backfill complete ===");
  console.log(`Leads processed: ${leads.length}`);
  console.log(`Leads enriched: ${enriched}`);
  console.log(`URLs marked as done: ${totalUrlsMarked}`);

  // Show sample of updated leads
  const updated = await readShared("leads.json");
  console.log("\nSample of updated leads:");
  updated.slice(0, 5).forEach((l) => {
    console.log(`  ${l.phone}: ${l.totalListings} listings, ${l.location}`);
  });
})();
