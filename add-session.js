// Quick tool to add a new session to sessions.json
// Usage: node add-session.js

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const SESSIONS_FILE = path.join(__dirname, "sessions.json");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask(q) {
  return new Promise((resolve) => rl.question(q, resolve));
}

function loadSessions() {
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8"));
  } catch {
    return [];
  }
}

function makeSessionId(sessions, bank) {
  // Count existing sessions from same bank
  const existing = sessions.filter((s) => s.bankAccount === bank).length;
  const bankSlug = bank
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${bankSlug}-${existing + 1}`;
}

(async () => {
  console.log("=== Add New Session ===\n");

  const sessions = loadSessions();
  console.log(`Currently have ${sessions.length} session(s):`);
  sessions.forEach((s, i) => {
    console.log(`  ${i + 1}. ${s.id} — ${s.name} (${s.bankAccount})`);
  });
  console.log("");

  const name = await ask("Name (e.g. 'Peter main'): ");
  const phone = await ask("Phone (e.g. 0911787825, no spaces): ");
  const bankAccount = await ask("Bank Account (e.g. 'Peter SLSP'): ");
  const bid = await ask("bid cookie value: ");
  const bkod = await ask("bkod cookie value: ");

  if (!name || !phone || !bankAccount || !bid || !bkod) {
    console.log("\nERROR: All fields required. Aborting.");
    rl.close();
    process.exit(1);
  }

  // Normalize phone — remove +421, spaces, etc.
  let cleanPhone = phone.replace(/[\s\-+]/g, "");
  if (cleanPhone.startsWith("421")) cleanPhone = "0" + cleanPhone.slice(3);

  const id = makeSessionId(sessions, bankAccount);

  const newSession = {
    id,
    phone: cleanPhone,
    bankAccount,
    name,
    cookies: [
      {
        name: "bid",
        value: bid.trim(),
        domain: ".bazos.sk",
        path: "/",
        expires: 1810000000,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "bkod",
        value: bkod.trim(),
        domain: ".bazos.sk",
        path: "/",
        expires: 1810000000,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "cookie_consent_level",
        value:
          "%7B%22strictly-necessary%22%3Atrue%2C%22functionality%22%3Atrue%2C%22tracking%22%3Atrue%2C%22targeting%22%3Atrue%7D",
        domain: ".bazos.sk",
        path: "/",
        expires: 1810000000,
        sameSite: "Strict",
      },
      {
        name: "testcookie",
        value: "ano",
        domain: ".bazos.sk",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    stats: { revealsUsed: 0, rateLimitHit: false, lastUsed: null },
  };

  // Check for duplicate phone
  if (sessions.some((s) => s.phone === cleanPhone)) {
    const ow = await ask(
      `\nWARNING: phone ${cleanPhone} already exists. Overwrite? (y/n): `
    );
    if (ow.toLowerCase() !== "y") {
      console.log("Aborted.");
      rl.close();
      process.exit(0);
    }
    const idx = sessions.findIndex((s) => s.phone === cleanPhone);
    sessions[idx] = newSession;
  } else {
    sessions.push(newSession);
  }

  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), "utf-8");
  console.log(`\n✓ Session saved: ${id}`);
  console.log(`  Name: ${name}`);
  console.log(`  Phone: ${cleanPhone}`);
  console.log(`  Bank: ${bankAccount}`);
  console.log(`  bid: ${bid.trim()}`);
  console.log(`  bkod: ${bkod.trim()}`);
  console.log(`\nTotal sessions: ${sessions.length}`);
  rl.close();
})();
