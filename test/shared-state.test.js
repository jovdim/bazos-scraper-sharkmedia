const { test, describe, beforeEach, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

// Use a test-isolated shared directory
const TEST_DIR = path.join(__dirname, "test-shared");
process.env.SHARED_DIR_OVERRIDE = TEST_DIR;

// Clean slate before each test suite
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

// We need to override SHARED_DIR in shared-state.js for testing
// Simplest approach: delete cache and re-require with patched path
function freshSharedState() {
  // Remove from require cache
  delete require.cache[require.resolve("../shared-state")];
  const mod = require("../shared-state");
  // Patch SHARED_DIR
  mod._patchSharedDir?.(TEST_DIR);
  return mod;
}

describe("Queue operations", () => {
  beforeEach(() => resetTestDir());

  test("queueAdd adds new URLs", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1", "url2", "url3"]);
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 3);
  });

  test("queueAdd ignores duplicates in pending", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1", "url2"]);
    await s.queueAdd(["url1", "url3"]); // url1 is duplicate
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 3);
  });

  test("queueAdd ignores URLs already in done", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1"]);
    const url = await s.queueClaim("worker-1");
    await s.queueDone(url);
    await s.queueAdd(["url1"]); // should not re-add
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 0);
    assert.strictEqual(stats.done, 1);
  });

  test("queueAdd ignores URLs in processing", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1"]);
    await s.queueClaim("worker-1");
    await s.queueAdd(["url1"]); // already being processed
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 0);
    assert.strictEqual(stats.processing, 1);
  });

  test("queueClaim returns null when empty", async () => {
    const s = freshSharedState();
    const url = await s.queueClaim("worker-1");
    assert.strictEqual(url, null);
  });

  test("queueClaim moves URL from pending to processing", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1"]);
    const url = await s.queueClaim("worker-1");
    assert.strictEqual(url, "url1");
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 0);
    assert.strictEqual(stats.processing, 1);
  });

  test("queueDone moves URL from processing to done", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1"]);
    const url = await s.queueClaim("worker-1");
    await s.queueDone(url);
    const stats = await s.queueStats();
    assert.strictEqual(stats.processing, 0);
    assert.strictEqual(stats.done, 1);
  });

  test("queueRelease returns URL to pending", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1"]);
    const url = await s.queueClaim("worker-1");
    await s.queueRelease(url);
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 1);
    assert.strictEqual(stats.processing, 0);
  });
});

describe("Lead operations", () => {
  beforeEach(() => resetTestDir());

  test("addLead creates new lead with private arrays", async () => {
    const s = freshSharedState();
    const lead = {
      phone: "0901234567",
      phoneSource: "verified",
      seller: "Test Seller",
      totalListings: 1,
      location: "Bratislava",
      services: "Electrician",
      description: "desc",
      url: "url1",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    };
    const wasNew = await s.addLead(lead);
    assert.strictEqual(wasNew, true);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads.length, 1);
    assert.strictEqual(leads[0].phone, "0901234567");
    assert.strictEqual(leads[0].totalListings, 1);

    const phones = await s.readShared("known_phones.json");
    assert.strictEqual(phones.length, 1);
    assert.strictEqual(phones[0], "0901234567");
  });

  test("addLead returns false for duplicate phone", async () => {
    const s = freshSharedState();
    const lead = {
      phone: "0901234567",
      url: "url1",
      _locations: [],
      _titles: [],
      _urls: ["url1"],
    };
    await s.addLead(lead);
    const wasNew = await s.addLead(lead);
    assert.strictEqual(wasNew, false);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads.length, 1);
  });

  test("updateLead adds new location (single city)", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      location: "Bratislava",
      services: "Electrician",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    });

    await s.updateLead("0901234567", "Bratislava", "Plumber", "url2");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 2);
    assert.strictEqual(leads[0].location, "Bratislava"); // 1 unique city
    assert.ok(leads[0].services.includes("Electrician"));
    assert.ok(leads[0].services.includes("Plumber"));
  });

  test("updateLead with multiple cities shows count", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      location: "Bratislava",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    });

    await s.updateLead("0901234567", "Kosice", "Plumber", "url2");
    await s.updateLead("0901234567", "Zilina", "Painter", "url3");
    await s.updateLead("0901234567", "Presov", "Roofer", "url4");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 4);
    assert.strictEqual(leads[0].location, "4 cities");
  });

  test("updateLead deduplicates same URL (no double counting)", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      location: "Bratislava",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    });

    // Try to update with same URL multiple times
    await s.updateLead("0901234567", "Kosice", "Plumber", "url1");
    await s.updateLead("0901234567", "Kosice", "Plumber", "url1");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 1); // still 1
  });

  test("updateLead handles same city repeated", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      location: "Bratislava",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    });

    // 3 listings all in Bratislava
    await s.updateLead("0901234567", "Bratislava", "Plumber", "url2");
    await s.updateLead("0901234567", "Bratislava", "Painter", "url3");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 3);
    assert.strictEqual(leads[0].location, "Bratislava"); // same city
  });

  test("updateLead migrates old format leads (no private arrays)", async () => {
    const s = freshSharedState();
    // Simulate old-format lead (no _locations, _titles, _urls)
    await s.writeShared("leads.json", [
      {
        phone: "0901234567",
        location: "Bratislava",
        services: "Electrician",
        url: "url1",
        totalListings: 1,
      },
    ]);

    await s.updateLead("0901234567", "Kosice", "Plumber", "url2");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 2);
    assert.strictEqual(leads[0].location, "2 cities");
  });

  test("isPhoneKnown returns true for added phones", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      _locations: [],
      _titles: [],
      _urls: ["url1"],
    });
    const known = await s.isPhoneKnown("0901234567");
    assert.strictEqual(known, true);
  });

  test("isPhoneKnown returns false for unknown phones", async () => {
    const s = freshSharedState();
    const known = await s.isPhoneKnown("0909999999");
    assert.strictEqual(known, false);
  });
});

describe("Concurrent operations", () => {
  beforeEach(() => resetTestDir());

  test("concurrent queueAdd calls don't duplicate URLs", async () => {
    const s = freshSharedState();
    // 10 concurrent adds of same URLs
    const promises = [];
    for (let i = 0; i < 10; i++) {
      promises.push(s.queueAdd(["url1", "url2", "url3"]));
    }
    await Promise.all(promises);
    const stats = await s.queueStats();
    assert.strictEqual(stats.pending, 3);
  });

  test("concurrent queueClaim calls give different URLs", async () => {
    const s = freshSharedState();
    await s.queueAdd(["url1", "url2", "url3"]);
    const claims = await Promise.all([
      s.queueClaim("worker-1"),
      s.queueClaim("worker-2"),
      s.queueClaim("worker-3"),
    ]);
    // All claims should be unique
    const unique = new Set(claims);
    assert.strictEqual(unique.size, 3);
  });

  test("concurrent addLead with same phone only creates one", async () => {
    const s = freshSharedState();
    const lead = {
      phone: "0901234567",
      url: "url1",
      _locations: [],
      _titles: [],
      _urls: ["url1"],
    };
    const results = await Promise.all([
      s.addLead(lead),
      s.addLead(lead),
      s.addLead(lead),
    ]);
    // Only one should return true
    assert.strictEqual(results.filter((r) => r === true).length, 1);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads.length, 1);
  });

  test("concurrent updateLead doesn't lose data", async () => {
    const s = freshSharedState();
    await s.addLead({
      phone: "0901234567",
      url: "url1",
      location: "Bratislava",
      _locations: ["Bratislava"],
      _titles: ["Electrician"],
      _urls: ["url1"],
    });

    // 5 concurrent updates with different URLs
    await Promise.all([
      s.updateLead("0901234567", "Kosice", "Plumber", "url2"),
      s.updateLead("0901234567", "Zilina", "Painter", "url3"),
      s.updateLead("0901234567", "Presov", "Roofer", "url4"),
      s.updateLead("0901234567", "Nitra", "Carpenter", "url5"),
      s.updateLead("0901234567", "Trnava", "Mason", "url6"),
    ]);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 6);
    assert.strictEqual(leads[0].location, "6 cities");
  });
});

after(() => {
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
