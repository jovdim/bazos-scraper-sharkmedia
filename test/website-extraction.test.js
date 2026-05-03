const { test, describe } = require("node:test");
const assert = require("node:assert");

// Re-use the extraction function by loading worker.js logic
// Simpler: inline the function for testing (same logic as in worker.js)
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

function extractWebsites(text) {
  if (!text) return [];
  const pattern = /(?:https?:\/\/|www\.)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}[^\s,;<>"')]*|\b[a-z0-9][a-z0-9-]{1,}\.(?:sk|cz|eu|com|hu|pl|de|at|org|net|info|biz|shop|online|eu|io|app|me|co)(?:\/[^\s,;<>"')]*)?/gi;
  const matches = text.match(pattern) || [];
  const cleaned = new Set();
  for (let match of matches) {
    let url = match.toLowerCase().trim();
    url = url.replace(/^https?:\/\//, "").replace(/^www\./, "");
    url = url.replace(/[.,;:!?)\]}>"']+$/, "");
    if (!url || url.length < 4) continue;
    const domain = url.split("/")[0];
    if (SOCIAL_DOMAINS.has(domain)) continue;
    let isSocial = false;
    for (const social of SOCIAL_DOMAINS) {
      if (domain.endsWith("." + social)) { isSocial = true; break; }
    }
    if (isSocial) continue;
    const idx = text.toLowerCase().indexOf(match.toLowerCase());
    if (idx > 0 && text[idx - 1] === "@") continue;
    if (!domain.includes(".")) continue;
    const parts = domain.split(".");
    if (parts[0].length < 2) continue;
    cleaned.add(domain);
  }
  return [...cleaned];
}

describe("Website extraction", () => {
  test("extracts basic .sk domain with www", () => {
    const result = extractWebsites("Visit www.plumbing-pro.sk for more");
    assert.deepStrictEqual(result, ["plumbing-pro.sk"]);
  });

  test("extracts https:// URL", () => {
    const result = extractWebsites("See https://example.com/about for info");
    assert.deepStrictEqual(result, ["example.com"]);
  });

  test("extracts bare domain with recognized TLD", () => {
    const result = extractWebsites("Check company.sk or email us");
    assert.deepStrictEqual(result, ["company.sk"]);
  });

  test("ignores social media domains", () => {
    const result = extractWebsites("Find us on facebook.com/us and instagram.com/me");
    assert.deepStrictEqual(result, []);
  });

  test("ignores bazos itself", () => {
    const result = extractWebsites("Posted on bazos.sk");
    assert.deepStrictEqual(result, []);
  });

  test("ignores emails (@ prefix)", () => {
    const result = extractWebsites("Email: info@company.sk or call us");
    // Email's domain shouldn't be extracted (but if standalone company.sk appears, it would)
    // Actually regex catches "company.sk" standalone. The @ check filters it.
    // But if text is just "info@company.sk", only the email, result should be []
    assert.deepStrictEqual(result, []);
  });

  test("extracts multiple websites", () => {
    const result = extractWebsites(
      "Visit www.first.sk and check second.com for info"
    );
    assert.ok(result.includes("first.sk"));
    assert.ok(result.includes("second.com"));
  });

  test("filters duplicates", () => {
    const result = extractWebsites(
      "www.example.sk is great. example.sk also. https://example.sk/page"
    );
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0], "example.sk");
  });

  test("handles mixed content with Slovak text", () => {
    const text =
      "Volajte na 0948 808 741 alebo navštívte www.stavebne-prace.sk pre viac informácií. Email: info@stavebne-prace.sk";
    const result = extractWebsites(text);
    assert.deepStrictEqual(result, ["stavebne-prace.sk"]);
  });

  test("handles text with no websites", () => {
    const result = extractWebsites("Plumber in Bratislava. Call 0948808741");
    assert.deepStrictEqual(result, []);
  });

  test("handles empty/null input", () => {
    assert.deepStrictEqual(extractWebsites(""), []);
    assert.deepStrictEqual(extractWebsites(null), []);
    assert.deepStrictEqual(extractWebsites(undefined), []);
  });

  test("extracts .eu, .com, .cz, .hu, .pl, .de, .at TLDs", () => {
    const text =
      "website.sk website.eu website.com website.cz website.hu website.pl website.de website.at";
    const result = extractWebsites(text);
    assert.strictEqual(result.length, 8);
  });

  test("ignores subdomains of social media", () => {
    const result = extractWebsites("m.facebook.com/user and some.instagram.com/me");
    assert.deepStrictEqual(result, []);
  });

  test("strips trailing punctuation", () => {
    const result = extractWebsites("Visit example.sk.");
    assert.deepStrictEqual(result, ["example.sk"]);
  });
});
