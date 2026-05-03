const { test, describe, beforeEach, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const TEST_DIR = path.join(__dirname, "test-stress");

function resetTestDir() {
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.writeFileSync(path.join(TEST_DIR, "leads.json"), "[]");
  fs.writeFileSync(path.join(TEST_DIR, "known_phones.json"), "[]");
  fs.writeFileSync(
    path.join(TEST_DIR, "queue.json"),
    JSON.stringify({ pending: [], processing: {}, done: [] })
  );
}

function freshSharedState() {
  delete require.cache[require.resolve("../shared-state")];
  const mod = require("../shared-state");
  mod._patchSharedDir(TEST_DIR);
  return mod;
}

describe("Stress: full worker simulation", () => {
  beforeEach(() => resetTestDir());

  test("Simulates 5 workers processing 50 URLs with mixed known/unknown", async () => {
    const s = freshSharedState();

    // Seed: 10 known phones from existing leads
    const existingPhones = [];
    for (let i = 0; i < 10; i++) {
      const phone = "0900000" + String(i).padStart(3, "0");
      existingPhones.push(phone);
      await s.addLead({
        phone,
        url: `old-url-${i}`,
        location: `City${i % 3}`,
        services: `Service ${i}`,
        _locations: [`City${i % 3}`],
        _titles: [`Service ${i}`],
        _urls: [`old-url-${i}`],
      });
    }

    // Add 50 URLs to queue (mix of known/unknown sellers)
    const urls = [];
    for (let i = 0; i < 50; i++) {
      urls.push(`url-${i}`);
    }
    await s.queueAdd(urls);

    // Simulate 5 workers concurrently processing
    async function worker(workerId) {
      const processed = [];
      while (true) {
        const url = await s.queueClaim(workerId);
        if (!url) break;

        // Simulate processing: 50% chance URL belongs to known seller
        const urlNum = parseInt(url.replace("url-", ""));
        if (urlNum % 2 === 0 && urlNum < 20) {
          // Known seller — update their lead
          const phone = existingPhones[urlNum % 10];
          await s.updateLead(phone, `City${urlNum}`, `Service-${url}`, url);
        } else {
          // New seller — reveal and add
          const newPhone = "0901" + String(urlNum).padStart(6, "0");
          await s.addLead({
            phone: newPhone,
            url,
            location: `NewCity${urlNum}`,
            services: `NewService${urlNum}`,
            _locations: [`NewCity${urlNum}`],
            _titles: [`NewService${urlNum}`],
            _urls: [url],
          });
        }

        await s.queueDone(url);
        processed.push(url);
      }
      return processed;
    }

    const results = await Promise.all([
      worker("w-1"),
      worker("w-2"),
      worker("w-3"),
      worker("w-4"),
      worker("w-5"),
    ]);

    // Verify: all 50 URLs processed exactly once (no duplicates, no misses)
    const allProcessed = results.flat();
    assert.strictEqual(allProcessed.length, 50, "Should process all 50 URLs");
    assert.strictEqual(new Set(allProcessed).size, 50, "Each URL processed exactly once");

    // Verify: queue is empty
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 0);
    assert.strictEqual(stats.processing, 0);
    assert.strictEqual(stats.done, 50);

    // Verify: leads count is correct
    const leads = await s.readShared("leads.json");
    // 10 existing + new ones (odd-numbered urls and urls >= 20)
    const expectedNew = 50 - 10; // url-0,2,4,6,8,10,12,14,16,18 are known
    assert.strictEqual(leads.length, 10 + expectedNew);

    // Verify: known phones got their listings updated
    for (let i = 0; i < 10; i++) {
      const phone = existingPhones[i];
      const lead = leads.find((l) => l.phone === phone);
      assert.ok(lead, `Lead ${phone} should exist`);
      assert.ok(lead.totalListings >= 1);
    }
  });

  test("Handles realistic 6-writer concurrent load (5 workers + discoverer)", async () => {
    const s = freshSharedState();

    await s.addLead({
      phone: "0900000000",
      url: "start",
      _locations: [],
      _titles: [],
      _urls: ["start"],
    });

    // 6 concurrent writers, each doing 10 updates = 60 total
    async function writer(id) {
      for (let i = 0; i < 10; i++) {
        await s.updateLead(
          "0900000000",
          `City-${id}-${i}`,
          `Service-${id}-${i}`,
          `url-${id}-${i}`
        );
      }
    }
    await Promise.all([
      writer(1),
      writer(2),
      writer(3),
      writer(4),
      writer(5),
      writer(6),
    ]);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads.length, 1);
    assert.strictEqual(leads[0].totalListings, 61); // start + 60 new
    assert.strictEqual(leads[0].location, "60 cities");
  });
});

after(() => {
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
