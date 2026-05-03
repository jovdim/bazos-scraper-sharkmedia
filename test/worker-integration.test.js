const { test, describe, beforeEach, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const TEST_DIR = path.join(__dirname, "test-worker");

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

describe("Worker integration: cities + post counting through full flow", () => {
  beforeEach(() => resetTestDir());

  test("Simulates worker adding new lead then receiving 5 more listings from same seller", async () => {
    const s = freshSharedState();

    // Worker reveals phone for first time — creates new lead
    const phone = "0948808741";
    const url1 = "https://bazos.sk/listing/1.php";
    await s.addLead({
      phone,
      phoneSource: "verified",
      seller: "John Plumber",
      totalListings: 1,
      location: "Bratislava 811 01",
      services: "Plumbing",
      description: "...",
      url: url1,
      _locations: ["Bratislava 811 01"],
      _titles: ["Plumbing"],
      _urls: [url1],
    });

    let leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 1);
    assert.strictEqual(leads[0].location, "Bratislava 811 01");

    // Later, worker encounters another listing of same seller (different URL)
    await s.updateLead(phone, "Košice 040 01", "Pipe repairs", "https://bazos.sk/listing/2.php");
    leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 2);
    assert.strictEqual(leads[0].location, "2 cities");

    // Another listing in same city as #2
    await s.updateLead(phone, "Košice 040 01", "Drain cleaning", "https://bazos.sk/listing/3.php");
    leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 3);
    assert.strictEqual(leads[0].location, "2 cities");

    // Another listing in 3rd city
    await s.updateLead(phone, "Žilina 010 01", "Boiler install", "https://bazos.sk/listing/4.php");
    leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 4);
    assert.strictEqual(leads[0].location, "3 cities");

    // Same URL as before (shouldn't duplicate)
    await s.updateLead(phone, "Presov", "Dupe", "https://bazos.sk/listing/2.php");
    leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 4); // unchanged!
    assert.strictEqual(leads[0].location, "3 cities");
  });

  test("Slovak characters preserved through addLead and updateLead", async () => {
    const s = freshSharedState();
    const slovakCity = "Púchov";
    const slovakName = "Žiar nad Hronom";
    const slovakTitle = "Strešná krytina";

    await s.addLead({
      phone: "0911111111",
      phoneSource: "verified",
      seller: "Štefan",
      totalListings: 1,
      location: slovakCity,
      services: slovakTitle,
      description: "Ďakujeme",
      url: "url1",
      _locations: [slovakCity],
      _titles: [slovakTitle],
      _urls: ["url1"],
    });

    await s.updateLead("0911111111", slovakName, "Rekonštrukcie", "url2");

    const leads = await s.readShared("leads.json");
    // Slovak chars should be intact, not mangled
    assert.ok(leads[0].seller.includes("Š") || leads[0].seller === "Štefan");
    assert.ok(leads[0]._locations.includes(slovakCity));
    assert.ok(leads[0]._locations.includes(slovakName));
    assert.strictEqual(leads[0].location, "2 cities");
    assert.strictEqual(leads[0].totalListings, 2);
    // No mangled chars (Ã/Â indicate UTF-8/Windows-1252 mismatch)
    assert.ok(!/[ÃÂ]/.test(JSON.stringify(leads[0])));
  });

  test("Lead with empty location gets filled by later update (fixes existing empty-location leads)", async () => {
    const s = freshSharedState();
    // Simulate an old lead with empty location (the bug we just fixed)
    await s.addLead({
      phone: "0912121212",
      phoneSource: "verified",
      seller: "Old Lead",
      totalListings: 1,
      location: "", // empty
      services: "something",
      description: "",
      url: "url-old",
      _locations: [], // empty array
      _titles: ["something"],
      _urls: ["url-old"],
    });

    // Later, discoverer/worker encounters same seller with location info
    await s.updateLead("0912121212", "Bratislava 811 01", "new service", "url-new");

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].location, "Bratislava 811 01");
    assert.strictEqual(leads[0].totalListings, 2);
  });

  test("Multiple concurrent updates (simulating worker burst) preserve all data", async () => {
    const s = freshSharedState();

    await s.addLead({
      phone: "0900000000",
      phoneSource: "verified",
      seller: "Bob",
      totalListings: 1,
      location: "Martin",
      services: "Service",
      description: "",
      url: "url0",
      _locations: ["Martin"],
      _titles: ["Service"],
      _urls: ["url0"],
    });

    // 10 rapid updates like from rapid page discoveries
    const promises = [];
    for (let i = 0; i < 10; i++) {
      promises.push(
        s.updateLead("0900000000", `City${i}`, `Title${i}`, `url${i + 1}`)
      );
    }
    await Promise.all(promises);

    const leads = await s.readShared("leads.json");
    assert.strictEqual(leads[0].totalListings, 11); // initial + 10
    assert.strictEqual(leads[0].location, "11 cities"); // Martin + 10 new = 11 unique
  });
});

after(() => {
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
