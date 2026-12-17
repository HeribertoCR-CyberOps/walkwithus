// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Savvy Solution Pros LLC. Walk With Us — see NOTICE.
// End-to-end tests against the real Workers runtime (wrangler dev --local) and a real local D1.
// Coordinator identity uses genuine RS256 JWTs signed by a test key; production code has no bypass.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, randomBytes, randomUUID, createHash } from "node:crypto";
import { createServer } from "node:http";
import { writeFileSync, rmSync, openSync, readFileSync, mkdirSync, cpSync, mkdtempSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";

process.env.CI = "1"; process.env.WRANGLER_SEND_METRICS = "false";
const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`, PERSIST = ".wrangler/test-state";
const TEAM = "test.cloudflareaccess.com", AUD = "test-aud";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { publicKey: rogueKey, privateKey: roguePriv } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "k1";
// Google sign-in: a separate key pair, and a fake Google token endpoint on loopback that behaves like the real one
// (client authentication, one-time codes, PKCE S256 and redirect_uri checks). The Worker still verifies every claim.
const { publicKey: gPub, privateKey: gPriv } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GKID = "g1", GCLIENT = "wwu-test-client-id", GSECRET = "test-google-secret", IDP_PORT = 8797;
const idpCodes = new Map();   // code -> { claims, challenge, used, redirect }
let idp;
let proc, LOGFD; const DEVLOG = ".wrangler/test-dev.log"; mkdirSync(".wrangler", { recursive: true });  const devTail = () => { try { return readFileSync(DEVLOG, "utf8").slice(-3000); } catch { return ""; } };

const b64u = (b) => Buffer.from(b).toString("base64url");
function jwt(claims, { key = privateKey, kid = KID, alg = "RS256" } = {}) {
  const h = b64u(JSON.stringify({ alg, kid, typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], iat: now, exp: now + 600, ...claims }));
  const s = b64u(sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key));
  return `${h}.${p}.${s}`;
}
function gjwt(claims, { key = gPriv, kid = GKID, alg = "RS256" } = {}) {
  const h = b64u(JSON.stringify({ alg, kid, typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ iss: "https://accounts.google.com", aud: GCLIENT, iat: now, exp: now + 3600, email_verified: true, sub: "1", ...claims }));
  return `${h}.${p}.${alg === "none" ? "" : b64u(sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key))}`;
}
const cookiesOf = (r) => Object.fromEntries((r.headers.getSetCookie?.() || []).map((c) => { const [kv] = c.split(";"); const i = kv.indexOf("="); return [kv.slice(0, i), kv.slice(i + 1)]; }));
/** Run the whole Google sign-in as a browser would. `tamper` lets a test attack one step. Returns { status, location, session }. */
async function googleSignIn(email, { claims = {}, opts, tamper = {} } = {}) {
  const ip = "198.51.100." + Math.floor(Math.random() * 250);
  const st = await fetch(BASE + "/api/auth/google/start", { redirect: "manual", headers: { connection: "close", "cf-connecting-ip": ip } });
  const loc = new URL(st.headers.get("location")), q = loc.searchParams, flow = cookiesOf(st)["__Host-wwu_oa"];
  const code = "c-" + randomUUID();
  idpCodes.set(code, { claims: { email, nonce: q.get("nonce"), ...claims }, opts, challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), idToken: tamper.idToken });
  const cbq = new URLSearchParams({ code: tamper.code ?? code, state: tamper.state ?? q.get("state"), ...(tamper.error ? { error: tamper.error } : {}) });
  const ck = tamper.flowCookie === null ? undefined : `__Host-wwu_oa=${tamper.flowCookie ?? flow}`;
  const cb = await fetch(BASE + "/api/auth/google/callback?" + cbq, { redirect: "manual", headers: { connection: "close", "cf-connecting-ip": ip, ...(ck ? { cookie: ck } : {}) } });
  const s = cookiesOf(cb)["__Host-wwu_s"];
  return { start: st, startUrl: loc, code, flow, status: cb.status, location: cb.headers.get("location"), session: s ? `__Host-wwu_s=${s}` : null, setCookies: cb.headers.getSetCookie() };
}
const ADMIN = () => jwt({ email: "admin@org.test" });
const COORD = () => jwt({ email: "coord@org.test" });

async function req(path, { method = "GET", body, token, ip, headers = {}, cookie } = {}) {
  const h = { connection: "close", ...headers };   // no keep-alive reuse: sync CLI calls let idle sockets go stale
  if (cookie) { h.cookie = cookie; if (method !== "GET" && !("origin" in headers)) h.origin = BASE; }
  for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];   // a test may remove a header by setting it undefined
  if (body !== undefined) h["content-type"] = "application/json";
  if (token) h["cf-access-jwt-assertion"] = token;
  h["cf-connecting-ip"] = ip || "203.0.113." + Math.floor(Math.random() * 250);
  const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, j, headers: r.headers };
}
function sqlRaw(command) {
  for (let i = 0; ; i++) {
    try {
      const out = execFileSync("npx", ["wrangler", "d1", "execute", "walkwithus", "--local", "--persist-to", PERSIST, "--json", "--command", command],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
      return { ok: true, rows: JSON.parse(out)[0].results };
    } catch (e) {
      const msg = String(e.stderr || "") + String(e.stdout || "") + String(e.message || "");
      if (/SQLITE_BUSY|database is locked/.test(msg) && i < 8) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400 * (i + 1)); continue; }
      return { ok: false, msg };
    }
  }
}
function sql(command) {
  const r = sqlRaw(command);
  if (!r.ok) throw new Error(r.msg.slice(0, 600));
  return r.rows;
}
// Passes only if the statement was refused BY A CONSTRAINT — a lock or tooling error does not count.
function sqlFails(command) {
  const r = sqlRaw(command);
  if (r.ok) return false;
  if (/CHECK constraint failed|UNIQUE constraint failed|append-only|NOT NULL constraint failed|FOREIGN KEY/.test(r.msg)) return true;
  throw new Error("statement failed for a non-constraint reason: " + r.msg.slice(0, 400));
}
// Same format as src/crypto.ts seal(): "v1." + base64(iv || ciphertext+tag), AES-256-GCM with AAD.
const enc = new TextEncoder();
const aesKey = (b64) => crypto.subtle.importKey("raw", Buffer.from(b64, "base64"), "AES-GCM", false, ["encrypt", "decrypt"]);
async function sealNode(keyB64, aad, pt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await aesKey(keyB64), enc.encode(pt)));
  return "v1." + Buffer.concat([iv, ct]).toString("base64");
}
async function openNode(keyB64, aad, sealed) {
  const raw = Buffer.from(sealed.slice(3), "base64");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(aad) }, await aesKey(keyB64), raw.subarray(12)));
}
const nyDate = (plusDays) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(Date.now() + plusDays * 86400000));

const KEY1 = randomBytes(32).toString("base64"), KEY2 = randomBytes(32).toString("base64"), HKEY = randomBytes(32).toString("base64");
function writeVars(extra, over = {}) {
  const jwk = publicKey.export({ format: "jwk" });
  const base = [
    `HMAC_KEY=${HKEY}`, `ACCESS_TEAM_DOMAIN=${TEAM}`, `ACCESS_AUD=${AUD}`,
    `ACCESS_JWKS_JSON=${JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: "RS256" }] })}`, "OPERATOR_EMAILS=ops@maintainer.test", "JOIN_PENDING_CAP=3",
    `GOOGLE_CLIENT_ID=${GCLIENT}`, `GOOGLE_CLIENT_SECRET=${GSECRET}`, `GOOGLE_TOKEN_URL=http://127.0.0.1:${IDP_PORT}/token`,
    `GOOGLE_JWKS_JSON=${JSON.stringify({ keys: [{ ...gPub.export({ format: "jwk" }), kid: GKID, alg: "RS256" }] })}`,
    // Most tests use self-serve sign-up and Access tokens for staff; the last test runs the production defaults.
    "JOIN_MODE=open", "ACCESS_FOR_STAFF=1", "WWU_TEST=1", ...extra,
  ];
  const lines = base.filter((l) => !(l.split("=")[0] in over)).concat(Object.entries(over).filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`));
  writeFileSync(".dev.vars", lines.join("\n") + "\n");
}
async function startServer() {
  LOGFD = openSync(DEVLOG, "a");
  proc = spawn("npx", ["wrangler", "dev", "--local", "--port", String(PORT), "--persist-to", PERSIST, "--test-scheduled", "--ip", "127.0.0.1"],
    { stdio: ["ignore", LOGFD, LOGFD], env: { ...process.env, NO_COLOR: "1" }, detached: true });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(BASE + "/api/health", { headers: { connection: "close" } }); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not start:\n" + devTail());
}
async function stopServer() {
  try { process.kill(-proc.pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + "/api/health", { headers: { connection: "close" } }); } catch { return; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not stop");
}

before(async () => {
  idp = createServer((rq, rs) => {
    let buf = ""; rq.on("data", (c) => { buf += c; }); rq.on("end", () => {
      const f = new URLSearchParams(buf), c = idpCodes.get(f.get("code"));
      const fail = (e) => { rs.writeHead(400, { "content-type": "application/json" }); rs.end(JSON.stringify({ error: e })); };
      if (rq.url !== "/token" || f.get("client_id") !== GCLIENT || f.get("client_secret") !== GSECRET) return fail("invalid_client");
      if (!c || c.used) return fail("invalid_grant");                                   // codes are single-use
      c.used = true;
      if (f.get("grant_type") !== "authorization_code" || f.get("redirect_uri") !== c.redirect) return fail("invalid_grant");
      if (createHash("sha256").update(f.get("code_verifier") || "").digest("base64url") !== c.challenge) return fail("invalid_grant");   // PKCE
      rs.writeHead(200, { "content-type": "application/json" }); rs.end(JSON.stringify({ id_token: c.idToken ?? gjwt(c.claims, c.opts), token_type: "Bearer" }));
    });
  });
  await new Promise((r) => idp.listen(IDP_PORT, "127.0.0.1", r));
  try { await fetch(BASE + "/api/health"); throw new Error(`port ${PORT} already in use — stop the other dev server first`); }
  catch (e) { if (String(e.message).startsWith("port")) throw e; }
  rmSync(PERSIST, { recursive: true, force: true });
  writeFileSync(DEVLOG, "");
  writeVars([`DATA_KEY=${KEY1}`]);
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "walkwithus", "--local", "--persist-to", PERSIST], { stdio: "ignore", timeout: 90000 });
  sql(`INSERT INTO orgs (id, slug, name, borough) VALUES (1,'crotona-test','Crotona Test Program','Bronx'), (2,'other-org','Other Org','Queens');
       INSERT INTO corners (id, org_id, label, cross_streets, lat, lon) VALUES
         (1,1,'Crotona Ave & E 173 St','NE corner, by the park gate',40.8399,-73.8935),
         (2,1,'E 171 St & Crotona Pl','South side',40.8381,-73.8986),
         (3,2,'Other corner','x y z',40.75,-73.80);
       INSERT INTO windows (org_id, corner_id, dow, start_min, end_min) VALUES
         (1,1,0,0,1440),(1,1,1,0,1440),(1,1,2,0,1440),(1,1,3,0,1440),(1,1,4,0,1440),(1,1,5,0,1440),(1,1,6,0,1440),
         (1,2,1,450,525);
       INSERT INTO coordinators (email, org_id, role) VALUES ('admin@org.test',1,'admin'), ('coord@org.test',1,'coordinator'),
         ('other@org.test',2,'admin'), ('bulk@org.test',1,'coordinator'), ('rot@org.test',1,'admin');
       -- 3: two approved adults but NO coordinator; 4: demo program; 5: ready program used for the daily ceilings
       INSERT INTO orgs (id, slug, name, demo) VALUES (3,'no-coord','No Coordinator Org',0), (4,'demo-test','Demo Test',1), (5,'cap-test','Ceiling Test',0);
       INSERT INTO corners (id, org_id, label, cross_streets, lat, lon) VALUES (4,3,'NC corner','a b',40.8,-73.9), (5,4,'Demo corner','a b',40.8,-73.9), (6,5,'Cap corner','a b',40.8,-73.9);
       INSERT INTO windows (org_id, corner_id, dow, start_min, end_min) VALUES
         (3,4,0,0,1440),(3,4,1,0,1440),(3,4,2,0,1440),(3,4,3,0,1440),(3,4,4,0,1440),(3,4,5,0,1440),(3,4,6,0,1440),
         (4,5,0,0,1440),(4,5,1,0,1440),(4,5,2,0,1440),(4,5,3,0,1440),(4,5,4,0,1440),(4,5,5,0,1440),(4,5,6,0,1440),
         (5,6,0,0,1440),(5,6,1,0,1440),(5,6,2,0,1440),(5,6,3,0,1440),(5,6,4,0,1440),(5,6,5,0,1440),(5,6,6,0,1440);
       INSERT INTO coordinators (email, org_id, role) VALUES ('cap@org.test',5,'admin');
       INSERT INTO volunteers (org_id, name_enc, phone_enc, phone_hmac, status, token_hash, briefing_ack, approved_by) VALUES
         (3,'x','x','nc1','approved','tnc1',1,'seed'), (3,'x','x','nc2','approved','tnc2',1,'seed'),
         (5,'x','x','cp1','approved','tcp1',1,'seed'), (5,'x','x','cp2','approved','tcp2',1,'seed');`);
  await startServer();
});
after(async () => {
  await stopServer().catch(() => {});
  idp?.close();
  rmSync(".dev.vars", { force: true });
});

// ---------------------------------------------------------------- public surface
test("public org page exposes schedule only — no live presence, no people", async () => {
  const r = await req("/api/o/crotona-test");
  assert.equal(r.status, 200);
  assert.equal(r.j.corners.length, 2);
  const s = JSON.stringify(r.j);
  for (const forbidden of ["adults_now", "volunteer", "phone_enc", "checkin", "callback"]) assert.ok(!s.includes(forbidden), forbidden);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("static pages carry a strict CSP and no third-party origins", async () => {
  const r = await fetch(BASE + "/");
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy") || "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self'/);
  // Trusted Types: DOM-XSS sinks (innerHTML, script URLs, ...) refuse plain strings; only the service-worker policy exists.
  assert.match(csp, /require-trusted-types-for 'script'/);
  assert.match(csp, /trusted-types wwu-sw(;|$)/);
  assert.match(r.headers.get("permissions-policy") || "", /geolocation=\(\)/);
  const html = await r.text();
  assert.ok(!/https?:\/\/(?!www\.openstreetmap|www\.schools|advocatesfor)/.test(html.replace(/href="tel:[^"]+"/g, "")), "no external URLs in shell");
});

test("unknown org → 404; malformed slug → 404", async () => {
  assert.equal((await req("/api/o/nope-nope")).status, 404);
  assert.equal((await req("/api/o/..%2f..")).status, 404);
});

// ---------------------------------------------------------------- walk requests: the privacy wall
// ---------------------------------------------------------------- readiness gate, demo mode, daily ceilings
const walkBody = (corner_id, time = "10:00", cb = "718-555-0" + String(100 + Math.floor(Math.random() * 899))) =>
  ({ corner_id, date: nyDate(1), time, callback: cb, consent: true });
let seed1, seed2;
test("readiness gate: no walk requests until a coordinator AND two approved adults exist; public page says so", async () => {
  // crotona-test has coordinators but no approved adults yet
  let pub = await req("/api/o/crotona-test");
  assert.equal(pub.j.accepting_walks, false);
  let r = await req("/api/o/crotona-test/walk", { method: "POST", body: walkBody(1) });
  assert.deepEqual([r.status, r.j.error], [409, "program_not_ready"]);
  // no-coord has two approved adults but nobody to call families back
  r = await req("/api/o/no-coord/walk", { method: "POST", body: walkBody(4) });
  assert.deepEqual([r.status, r.j.error], [409, "program_not_ready"]);
  assert.equal(sql("SELECT COUNT(*) n FROM walk_requests")[0].n, 0, "nothing stored while not ready");
  // two adults apply and are approved through the real API -> ready, and the public page updates at once (cache invalidated)
  const ap = (name, phone) => req("/api/o/crotona-test/volunteer", { method: "POST", body: { name, phone, corners: [1], briefing_ack: true } });
  assert.equal((await ap("Seed One", "917-555-0181")).status, 202);
  assert.equal((await ap("Seed Two", "917-555-0182")).status, 202);
  [seed1, seed2] = sql("SELECT id FROM volunteers WHERE org_id=1 ORDER BY id").map((x) => x.id);
  await req(`/api/c/crotona-test/volunteers/${seed1}/approve`, { method: "POST", token: ADMIN(), body: {} });
  pub = await req("/api/o/crotona-test");
  assert.equal(pub.j.accepting_walks, false, "one adult is not enough (Rule of Two)");
  await req(`/api/c/crotona-test/volunteers/${seed2}/approve`, { method: "POST", token: ADMIN(), body: {} });
  pub = await req("/api/o/crotona-test");
  assert.equal(pub.j.accepting_walks, true);
  const d = await req("/api/c/crotona-test/dashboard", { token: COORD() });
  assert.deepEqual({ ...d.j.readiness }, { coordinators: 4, approved_adults: 2, min_approved_adults: 2, accepting_walks: true });
});

test("demo program: forms validate exactly like a real program but nothing is ever stored", async () => {
  const before = sql("SELECT (SELECT COUNT(*) FROM walk_requests) w, (SELECT COUNT(*) FROM volunteers) v, (SELECT COUNT(*) FROM audit) a")[0];
  const pub = await req("/api/o/demo-test");
  assert.equal(pub.j.org.demo, true); assert.equal(pub.j.accepting_walks, true);
  const w = await req("/api/o/demo-test/walk", { method: "POST", body: walkBody(5) });
  assert.equal(w.status, 201); assert.equal(w.j.demo, true); assert.match(w.j.ref, /^[2-9A-HJKMNP-TV-Z]{6}$/);
  assert.equal((await req("/api/o/demo-test/walk", { method: "POST", body: { ...walkBody(5), consent: false } })).j.error, "consent_required");
  assert.equal((await req("/api/o/demo-test/walk", { method: "POST", body: { ...walkBody(5), lat: 1 } })).status, 400);
  const v = await req("/api/o/demo-test/volunteer", { method: "POST", body: { name: "Demo Person", phone: "917-555-0190", briefing_ack: true } });
  assert.equal(v.status, 202); assert.equal(v.j.demo, true);
  const after = sql("SELECT (SELECT COUNT(*) FROM walk_requests) w, (SELECT COUNT(*) FROM volunteers) v, (SELECT COUNT(*) FROM audit) a")[0];
  assert.deepEqual(after, before, "no rows and no audit entries from the demo");
  const orgs = (await req("/api/orgs")).j.orgs;
  assert.equal(orgs.find((o) => o.slug === "demo-test").demo, 1);
  assert.equal(orgs.find((o) => o.slug === "crotona-test").demo, 0);
});

test("daily ceilings: per program per NY day, counted from stored rows, enforced atomically in the INSERT", async () => {
  // fill cap-test to one below its walk ceiling (default 100) with rows created today
  sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 99)
       INSERT INTO walk_requests (id, ref, org_id, corner_id, slot_start, callback_enc, callback_hmac, lang, expires_at)
       SELECT printf('cap%023d', i), printf('C%05d', i), 5, 6, (unixepoch()/900+200)*900, 'v1.x', 'h'||i, 'en', unixepoch()+999999 FROM n`);
  let r = await req("/api/o/cap-test/walk", { method: "POST", body: walkBody(6) });
  assert.equal(r.status, 201, "the 100th request of the day is accepted");
  let d = await req("/api/c/cap-test/dashboard", { token: jwt({ email: "cap@org.test" }) });
  assert.deepEqual([d.j.today.walks, d.j.today.walk_cap, d.j.today.walks_near_cap], [100, 100, true]);
  r = await req("/api/o/cap-test/walk", { method: "POST", body: walkBody(6) });
  assert.deepEqual([r.status, r.j.error], [429, "program_daily_limit"], "the 101st is refused");
  // concurrency: a burst at the ceiling cannot overshoot it
  const burst = await Promise.all(Array.from({ length: 8 }, () => req("/api/o/cap-test/walk", { method: "POST", body: walkBody(6) })));
  assert.ok(burst.every((x) => x.status === 429));
  assert.equal(sql("SELECT COUNT(*) n FROM walk_requests WHERE org_id=5")[0].n, 100);
  // applications ceiling (default 50): 2 seeded approved adults + 47 rows today = 49, so the 50th is accepted, the 51st refused
  sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 47)
       INSERT INTO volunteers (org_id, name_enc, phone_enc, phone_hmac, briefing_ack) SELECT 5, 'x', 'x', 'capv'||i, 1 FROM n`);
  r = await req("/api/o/cap-test/volunteer", { method: "POST", body: { name: "Fiftieth Person", phone: "917-555-0150", briefing_ack: true } });
  assert.equal(r.status, 202);
  r = await req("/api/o/cap-test/volunteer", { method: "POST", body: { name: "Over Limit", phone: "917-555-0151", briefing_ack: true } });
  assert.deepEqual([r.status, r.j.error], [429, "program_daily_limit"]);
  d = await req("/api/c/cap-test/dashboard", { token: jwt({ email: "cap@org.test" }) });
  assert.deepEqual([d.j.today.applications, d.j.today.applications_near_cap], [50, true]);
  // the seeded rows are deliberately not real ciphertext: the dashboard must survive them and say so
  assert.ok(d.j.unreadable_records >= 2);
  assert.ok(d.j.volunteers.some((v) => v.unreadable === true && v.name === null && v.phone_masked === null));
  // other programs are unaffected by cap-test's ceiling
  assert.equal((await req("/api/o/crotona-test/walk", { method: "POST", body: walkBody(1, "11:00") })).status, 201);
  // remove the fake (non-ciphertext) seed rows so the key-rotation drill below sees only real data
  sql(`DELETE FROM walk_requests WHERE id LIKE 'cap%'; DELETE FROM volunteers WHERE name_enc='x';`);
});

test("walk request: strict schema rejects any location/child field", async () => {
  for (const extra of [{ lat: 40.8, lon: -73.9 }, { child_name: "x" }, { school: "09X001" }, { note: "free text" }]) {
    const r = await req("/api/o/crotona-test/walk", { method: "POST",
      body: { corner_id: 1, date: nyDate(1), time: "08:00", callback: "718-555-0123", consent: true, ...extra } });
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.match(r.j.error, /^unknown_field:/);
  }
});

test("walk request: validation (consent, corner of another org, outside coverage, past, 15-min grid, phone)", async () => {
  const ok = { corner_id: 1, date: nyDate(1), time: "08:00", callback: "(718) 555-0123", consent: true };
  const cases = [
    [{ ...ok, consent: false }, "consent_required"],
    [{ ...ok, corner_id: 3 }, "bad_corner"],
    [{ ...ok, corner_id: 2, time: "15:00" }, "outside_published_coverage"],
    [{ ...ok, date: nyDate(-3) }, "slot_out_of_range"],
    [{ ...ok, date: nyDate(20) }, "slot_out_of_range"],
    [{ ...ok, time: "08:07" }, "slot_must_be_15_min"],
    [{ ...ok, callback: "123" }, "bad_phone"],
    [{ ...ok, callback: "+44 20 7946 0958" }, "bad_phone"],
  ];
  for (const [b, code] of cases) {
    const r = await req("/api/o/crotona-test/walk", { method: "POST", body: b });
    assert.equal(r.status, 400, code); assert.equal(r.j.error, code);
  }
});

let walkId, walkRef;
test("walk request accepted; callback stored only as ciphertext; expiry = slot + 72h", async () => {
  const r = await req("/api/o/crotona-test/walk", { method: "POST",
    body: { corner_id: 1, date: nyDate(1), time: "08:15", callback: "718-555-0199", lang: "es", consent: true } });
  assert.equal(r.status, 201, JSON.stringify(r.j));
  assert.match(r.j.ref, /^[2-9A-HJKMNP-TV-Z]{6}$/);
  assert.equal(r.j.deletes_at - r.j.slot_start, 72 * 3600);
  walkRef = r.j.ref;
  const row = sql(`SELECT id, callback_enc, callback_hmac, slot_start FROM walk_requests WHERE ref='${walkRef}'`)[0];
  walkId = row.id;
  assert.ok(row.callback_enc.startsWith("v1."));
  assert.ok(!row.callback_enc.includes("5550199") && !row.callback_hmac.includes("5550199"));
  assert.equal(row.slot_start % 900, 0);
  // structural wall: the table has no column that could hold a child's identity or location
  const cols = sql("PRAGMA table_info(walk_requests)").map((c) => c.name);
  for (const c of cols) assert.ok(!/child|student|name|lat|lon|geo|school|note|text/.test(c), "unexpected column " + c);
});

test("rate limits: 6th request/hour from one IP → 429; 4th/day for one callback → 429", async () => {
  const ip = "198.51.100.7";
  // Fixed numbers from the 332 block, which no other test uses: walkBody() draws random 718-555-0100..0998 numbers, and a
  // random draw equal to a number counted here made this test fail in roughly 1 run in 200 (seen once on main, 2026-11-02).
  const mk = (i) => ({ corner_id: 1, date: nyDate(2), time: "09:00", callback: `332-555-01${10 + i}`, consent: true });
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await req("/api/o/crotona-test/walk", { method: "POST", ip, body: mk(i) })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
  const c2 = [];
  for (let i = 0; i < 4; i++) c2.push((await req("/api/o/crotona-test/walk", { method: "POST", body: { ...mk(0), callback: "332-555-0177" } })).status);
  assert.deepEqual(c2, [201, 201, 201, 429]);
  assert.equal(sql("SELECT COUNT(*) n FROM rate WHERE k LIKE '%198.51%'")[0].n, 0, "raw IPs never stored");
});

test("rate limits group an IPv6 /64 as one network, and refused requests cost no database write", async () => {
  const net = "2001:db8:abcd:12";
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await req("/api/o/crotona-test/walk", { method: "POST", ip: `${net}::${(i + 1).toString(16)}:${i}`,
    body: { corner_id: 1, date: nyDate(3), time: "09:00", callback: `718-555-02${10 + i}`, consent: true } })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429], "addresses in one /64 share the 5/hour limit");
  assert.equal((await req("/api/o/crotona-test/walk", { method: "POST", ip: "2001:db8:abcd:13::1",
    body: { corner_id: 1, date: nyDate(3), time: "09:15", callback: "718-555-0230", consent: true } })).status, 201, "a different /64 is a different network");
  const before = sql("SELECT MAX(n) m FROM rate")[0].m;
  for (let i = 0; i < 5; i++) await req("/api/o/crotona-test/walk", { method: "POST", ip: `${net}::99`, body: {} });
  assert.equal(sql("SELECT MAX(n) m FROM rate")[0].m, before, "refusals past the limit do not write");
});

test("CSRF/abuse: wrong content-type → 415, cross-origin → 403, oversized → 413", async () => {
  let r = await fetch(BASE + "/api/o/crotona-test/walk", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(r.status, 415);
  r = await fetch(BASE + "/api/o/crotona-test/walk", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
  assert.equal(r.status, 403);
  r = await fetch(BASE + "/api/o/crotona-test/walk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: "a".repeat(5000) }) });
  assert.equal(r.status, 413);
});

// ---------------------------------------------------------------- volunteers
let v1, v2, v3, tok1;
test("volunteer apply → pending, encrypted, duplicate phone gives identical response", async () => {
  const mk = (name, phone) => req("/api/o/crotona-test/volunteer", { method: "POST", body: { name, phone, corners: [1, 2], briefing_ack: true } });
  assert.equal((await mk("Ana Rivera", "917-555-0101")).status, 202);
  assert.equal((await mk("Ben Osei", "917-555-0102")).status, 202);
  assert.equal((await mk("Cara Diaz", "917-555-0103")).status, 202);
  const dup = await mk("Someone Else", "917-555-0101");
  assert.equal(dup.status, 202);
  const rows = sql(`SELECT id, name_enc, phone_enc, status FROM volunteers WHERE org_id=1 AND id NOT IN (${seed1},${seed2}) ORDER BY id`);
  assert.equal(rows.length, 3);
  for (const r of rows) { assert.equal(r.status, "pending"); assert.ok(!/Ana|Ben|Cara|555/.test(r.name_enc + r.phone_enc)); }
  [v1, v2, v3] = rows.map((r) => r.id);
  assert.equal((await req("/api/o/crotona-test/volunteer", { method: "POST", body: { name: "No Ack", phone: "917-555-0109", briefing_ack: false } })).j.error, "briefing_ack_required");
});

// ---------------------------------------------------------------- coordinator identity
test("Access JWT: missing/forged/wrong-aud/expired/alg-none/unknown-kid/other-org all refused", async () => {
  const P = "/api/c/crotona-test/dashboard";
  assert.equal((await req(P)).status, 401);
  assert.equal((await req(P, { token: jwt({ email: "admin@org.test" }, { key: roguePriv }) })).status, 401, "forged signature");
  assert.equal((await req(P, { token: jwt({ email: "admin@org.test", aud: ["other"] }) })).status, 401, "wrong aud");
  assert.equal((await req(P, { token: jwt({ email: "admin@org.test", iss: "https://evil.cloudflareaccess.com" }) })).status, 401, "wrong iss");
  assert.equal((await req(P, { token: jwt({ email: "admin@org.test", exp: Math.floor(Date.now() / 1000) - 3600 }) })).status, 401, "expired");
  assert.equal((await req(P, { token: jwt({ email: "admin@org.test" }, { kid: "nope" }) })).status, 401, "unknown kid");
  const none = `${b64u(JSON.stringify({ alg: "none", kid: KID }))}.${b64u(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], email: "admin@org.test", exp: 9e9 }))}.`;
  assert.equal((await req(P, { token: none })).status, 401, "alg none");
  assert.equal((await req(P, { token: jwt({ email: "stranger@x.test" }) })).status, 403, "valid identity, not a coordinator");
  assert.equal((await req(P, { token: jwt({ email: "other@org.test" }) })).status, 403, "coordinator of a different org");
  assert.equal((await req(P, { token: COORD() })).status, 200);
});

test("dashboard decrypts names for coordinators but masks phones; callback never in dashboard", async () => {
  const r = await req("/api/c/crotona-test/dashboard", { token: COORD() });
  const names = r.j.volunteers.map((v) => v.name).filter((n) => !n.startsWith("Seed")).sort();
  assert.deepEqual(names, ["Ana Rivera", "Ben Osei", "Cara Diaz"]);
  for (const v of r.j.volunteers) assert.match(v.phone_masked, /^•••-•••-\d{4}$/);
  assert.ok(!JSON.stringify(r.j).includes("5550199"));
  assert.ok(r.j.walks.some((w) => w.id === walkId));
});

test("approve → one-time capability link; token stored only as hash; rotation invalidates old link", async () => {
  const denied = await req(`/api/c/crotona-test/volunteers/${v1}/approve`, { method: "POST", token: COORD(), body: {} });
  assert.deepEqual([denied.status, denied.j.error], [403, "admin_only"], "a plain coordinator cannot enrol adults");
  const a = await req(`/api/c/crotona-test/volunteers/${v1}/approve`, { method: "POST", token: ADMIN(), body: {} });
  assert.equal(a.status, 200);
  const t = /#t=([A-Za-z0-9_-]{43})$/.exec(a.j.checkin_link)[1];
  assert.ok(!sql(`SELECT token_hash FROM volunteers WHERE id=${v1}`)[0].token_hash.includes(t));
  const b = await req(`/api/c/crotona-test/volunteers/${v1}/approve`, { method: "POST", token: ADMIN(), body: {} });
  tok1 = /#t=([A-Za-z0-9_-]{43})$/.exec(b.j.checkin_link)[1];
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: t } })).status, 401, "old token dead");
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: tok1 } })).status, 200);
  await req(`/api/c/crotona-test/volunteers/${v2}/approve`, { method: "POST", token: ADMIN(), body: {} });
});

test("volunteer check-in/out: one open shift, corner must belong to org, bad token 401", async () => {
  assert.equal((await req("/api/v/checkin", { method: "POST", body: { token: "x".repeat(43), corner_id: 1 } })).status, 401);
  assert.equal((await req("/api/v/checkin", { method: "POST", body: { token: tok1, corner_id: 3 } })).j.error, "bad_corner");
  assert.equal((await req("/api/v/checkin", { method: "POST", body: { token: tok1, corner_id: 1 } })).status, 200);
  assert.equal((await req("/api/v/checkin", { method: "POST", body: { token: tok1, corner_id: 2 } })).j.error, "already_checked_in");
  const d = await req("/api/c/crotona-test/dashboard", { token: COORD() });
  assert.equal(d.j.corners.find((c) => c.id === 1).adults_now, 1);
  assert.equal((await req("/api/v/checkout", { method: "POST", body: { token: tok1 } })).status, 200);
  assert.equal((await req("/api/v/checkout", { method: "POST", body: { token: tok1 } })).j.error, "not_checked_in");
});

// ---------------------------------------------------------------- Rule of Two
test("Rule of Two enforced in API and in the database itself", async () => {
  const A = (b) => req(`/api/c/crotona-test/walks/${walkId}/assign`, { method: "POST", token: COORD(), body: b });
  assert.equal((await A({ v1, v2: v1 })).j.error, "rule_of_two_needs_two_distinct_adults");
  assert.equal((await A({ v1, v2: v3 })).j.error, "both_adults_must_be_approved", "v3 still pending");
  assert.equal((await req(`/api/c/crotona-test/walks/${walkId}/close`, { method: "POST", token: COORD(), body: { status: "done" } })).j.error,
    "only_assigned_walks_can_be_done");
  assert.ok(sqlFails(`UPDATE walk_requests SET status='assigned', v1=${v1}, v2=NULL WHERE id='${walkId}'`), "DB CHECK blocks one adult");
  assert.ok(sqlFails(`UPDATE walk_requests SET status='assigned', v1=${v1}, v2=${v1} WHERE id='${walkId}'`), "DB CHECK blocks same adult twice");
  assert.equal((await A({ v1, v2 })).status, 200);
  const me = await req("/api/v/me", { method: "POST", body: { token: tok1 } });
  const w = me.j.walks.find((x) => x.ref === walkRef);
  assert.ok(w); assert.ok(!("callback" in w), "volunteers never receive the family's number");
});

test("callback reveal is logged; suspend kills the link and closes the shift", async () => {
  const r = await req(`/api/c/crotona-test/walks/${walkId}/reveal`, { method: "POST", token: COORD(), body: {} });
  assert.equal(r.j.callback, "+17185550199");
  assert.ok(sql("SELECT COUNT(*) n FROM audit WHERE action='walk_callback_revealed' AND actor='coord@org.test'")[0].n >= 1);
  await req("/api/v/checkin", { method: "POST", body: { token: tok1, corner_id: 1 } });
  assert.equal(sql(`SELECT status FROM walk_requests WHERE id='${walkId}'`)[0].status, "assigned");
  const susp = await req(`/api/c/crotona-test/volunteers/${v1}/suspend`, { method: "POST", token: COORD(), body: {} });
  assert.equal(susp.status, 200);
  assert.equal(susp.j.walks_reopened, 1);
  const wr = sql(`SELECT status, v1, v2 FROM walk_requests WHERE id='${walkId}'`)[0];
  assert.deepEqual(wr, { status: "open", v1: null, v2: null }, "a suspended adult is removed from upcoming walks");
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='volunteer_suspended' AND subject LIKE '%walks_reopened:1'")[0].n, 1);
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: tok1 } })).status, 401);
  assert.equal(sql(`SELECT COUNT(*) n FROM shifts WHERE volunteer_id=${v1} AND checkout_at IS NULL`)[0].n, 0);
});

test("admin-only actions refused for a coordinator; allowed for admin", async () => {
  const body = { label: "Test Ave & 1 St", cross_streets: "corner", lat: 40.84, lon: -73.9 };
  assert.equal((await req("/api/c/crotona-test/corners", { method: "POST", token: COORD(), body })).j.error, "admin_only");
  assert.equal((await req("/api/c/crotona-test/corners", { method: "POST", token: ADMIN(), body: { ...body, lat: 51.5 } })).j.error, "outside_nyc");
  assert.equal((await req("/api/c/crotona-test/corners", { method: "POST", token: ADMIN(), body })).status, 201);
  assert.equal((await req("/api/c/crotona-test/windows", { method: "POST", token: ADMIN(), body: { corner_id: 1, dow: 1, start: "07:10", end: "08:00" } })).j.error, "bad_hhmm_15");
  // a corner of another org cannot be touched, and no false audit entry is written
  const n0 = sql("SELECT COUNT(*) n FROM audit WHERE action='corner_deactivated'")[0].n;
  assert.equal((await req("/api/c/crotona-test/corners/3/deactivate", { method: "POST", token: ADMIN(), body: {} })).j.error, "no_corner");
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='corner_deactivated'")[0].n, n0);
  assert.equal(sql("SELECT active FROM corners WHERE id=3")[0].active, 1);
});

test("coordinator management: no self-change, last admin protected, removal, audit names the target", async () => {
  const C = (body, path = "") => req(`/api/c/crotona-test/coordinators${path}`, { method: "POST", token: ADMIN(), body });
  assert.equal((await C({ email: "admin@org.test", role: "coordinator" })).j.error, "cannot_change_own_access");
  assert.equal((await C({ email: "admin@org.test" }, "/remove")).j.error, "cannot_change_own_access");
  assert.equal((await C({ email: "new@org.test", role: "coordinator" })).status, 200);
  assert.equal((await C({ email: "new@org.test", role: "admin" })).status, 200);
  const subj = sql("SELECT subject FROM audit WHERE action='coordinator_set' ORDER BY seq DESC LIMIT 1")[0].subject;
  assert.match(subj, /^coord:[0-9a-f]{16}\|coordinator->admin$/, "target (keyed hash, no email) and transition recorded");
  assert.equal((await C({ email: "new@org.test" }, "/remove")).status, 200);
  assert.equal((await C({ email: "nobody@org.test" }, "/remove")).j.error, "no_coordinator");
  assert.equal(sql("SELECT COUNT(*) n FROM coordinators WHERE email='new@org.test'")[0].n, 0);
  // other-org: a plain coordinator cannot manage coordinators; the last admin can never be removed or demoted
  const as = (email) => jwt({ email });
  const OC = (who, body, path = "") => req(`/api/c/other-org/coordinators${path}`, { method: "POST", token: as(who), body });
  assert.equal((await OC("other@org.test", { email: "second@org.test", role: "coordinator" })).status, 200);
  assert.equal((await OC("second@org.test", { email: "other@org.test" }, "/remove")).j.error, "admin_only");
  // promote second, let second remove other (allowed: second remains admin), then second is the last admin
  assert.equal((await OC("other@org.test", { email: "second@org.test", role: "admin" })).status, 200);
  assert.equal((await OC("second@org.test", { email: "other@org.test" }, "/remove")).status, 200);
  assert.equal((await OC("second@org.test", { email: "plain@org.test", role: "coordinator" })).status, 200);
  assert.equal((await OC("plain@org.test", { email: "second@org.test" }, "/remove")).j.error, "admin_only");
  assert.equal(sql("SELECT COUNT(*) n FROM coordinators WHERE org_id=2 AND role='admin'")[0].n, 1, "exactly one admin left, and only another admin could remove it");
});

// ---------------------------------------------------------------- audit integrity
test("audit chain verifies; rows cannot be altered or deleted", async () => {
  const v = await req("/api/c/crotona-test/audit/verify", { method: "POST", token: ADMIN(), body: {} });
  assert.equal(v.status, 200); assert.equal(v.j.ok, true); assert.ok(v.j.entries >= 10);
  assert.ok(sqlFails("UPDATE audit SET actor='nobody' WHERE seq=1"), "update blocked");
  assert.ok(sqlFails("DELETE FROM audit WHERE seq=1"), "delete blocked");
  assert.ok(sqlFails("INSERT INTO audit (org_id,ts,actor,action,subject,prev,hash) SELECT org_id,ts,actor,action,subject,prev,'x' FROM audit WHERE seq=1"), "fork blocked");
  // Hashes and keyed-hash names are long hex runs; a random hex string can contain "5550" + 3 digits by chance (a flaky
  // false positive). They are removed first: a phone number is at most 11 digits and is still caught.
  const all = JSON.stringify(sql("SELECT actor, action, subject FROM audit")).replace(/[0-9a-f]{16,}/g, "");
  assert.ok(!/5550\d{3}|Rivera|Osei|Diaz|\+1\d{10}/.test(all), "audit holds no personal data");
});

// ---------------------------------------------------------------- retention
test("cron purge: expired requests deleted, done walks and adult-minutes aggregated, identities gone", async () => {
  // The walk was reopened when v1 was suspended: assign two other approved adults and finish it through the API.
  assert.equal((await req(`/api/c/crotona-test/walks/${walkId}/assign`, { method: "POST", token: COORD(), body: { v1: seed1, v2: seed2 } })).status, 200);
  assert.equal((await req(`/api/c/crotona-test/walks/${walkId}/close`, { method: "POST", token: COORD(), body: { status: "done" } })).status, 200);
  sql(`UPDATE walk_requests SET expires_at = unixepoch() - 10 WHERE id='${walkId}'`);
  sql(`UPDATE walk_requests SET expires_at = unixepoch() - 10 WHERE status='open'`);
  sql(`UPDATE shifts SET checkin_at = unixepoch() - 400000, checkout_at = unixepoch() - 399000`);
  const before = sql("SELECT COUNT(*) n FROM walk_requests")[0].n;
  assert.ok(before > 0);
  let r;
  try { r = await fetch(BASE + "/__scheduled?cron=17+*+*+*+*", { headers: { connection: "close" } }); }
  catch (e) { throw new Error("dev server unreachable; last log:\n" + devTail()); }
  assert.equal(r.status, 200);
  assert.equal(sql("SELECT COUNT(*) n FROM walk_requests")[0].n, 0);
  assert.equal(sql("SELECT COUNT(*) n FROM shifts")[0].n, 0);
  const agg = sql("SELECT SUM(walks_done) w, SUM(adult_minutes) m FROM coverage_daily")[0];
  assert.equal(agg.w, 1); assert.ok(agg.m > 0);
});

// ---------------------------------------------------------------- coverage export (docs/OUTCOMES.md)
test("coverage export: admin only, aggregates only, small cells suppressed, range validated, audited", async () => {
  sql(`INSERT INTO coverage_daily (org_id, day, corner_id, adult_minutes, walks_done) VALUES
         (1,'2025-03-03',1,120,5), (1,'2025-03-03',2,90,2), (1,'2025-03-04',1,60,0), (1,'2025-03-05',2,30,1),
         (2,'2025-03-03',3,999,9)`);
  const url = (q) => `/api/c/crotona-test/coverage${q}`;
  const q = "?from=2025-03-01&to=2025-03-31";
  assert.equal((await req(url(q))).status, 401, "no Access token");
  const c = await req(url(q), { token: COORD() });
  assert.equal(c.status, 403); assert.equal(c.j.error, "admin_only", "plain coordinators cannot export");
  assert.equal((await req(url(q), { token: jwt({ email: "other@org.test" }) })).status, 403, "another org's admin cannot export this org");
  for (const bq of ["", "?from=2025-03-01", "?from=2025-02-30&to=2025-03-31", "?from=2025-03-31&to=2025-03-01",
                    "?from=2023-01-01&to=2025-03-31", "?from=2025-3-1&to=2025-03-31", "?from=2025-03-01&to=2025-03-31%27--"]) {
    const r = await req(url(bq), { token: ADMIN() });
    assert.equal(r.status, 400, bq); assert.match(r.j.error, /^(bad_range|range_too_long)$/, bq);
  }
  const auditBefore = sql("SELECT COUNT(*) n FROM audit WHERE action='coverage_exported'")[0].n;
  const r = await req(url(q), { token: ADMIN() });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.j.schema, "walkwithus.coverage.v1"); assert.equal(r.j.day_basis, "UTC calendar date"); assert.equal(r.j.min_cell, 3);
  assert.equal(r.j.rows_count, 4); assert.equal(r.j.rows.length, 4);
  assert.deepEqual(r.j.rows.map(x => [x.day, x.corner_id, x.adult_minutes, x.walks_done]),
    [["2025-03-03", 1, 120, 5], ["2025-03-03", 2, 90, null], ["2025-03-04", 1, 60, 0], ["2025-03-05", 2, 30, null]]);
  assert.equal(r.j.rows[1].walks_done_suppressed, true); assert.equal(r.j.rows[3].walks_done_suppressed, true);
  assert.equal(r.j.rows[0].walks_done_suppressed, undefined); assert.equal(r.j.rows[2].walks_done_suppressed, undefined, "zero is not a small cell");
  assert.deepEqual(r.j.rows[0], { day: "2025-03-03", corner_id: 1, label: "Crotona Ave & E 173 St", lat: 40.8399, lon: -73.8935,
    adult_minutes: 120, walks_done: 5 }, "exactly the aggregate fields, nothing else");
  assert.ok(!r.j.rows.some(x => x.corner_id === 3), "another org's corner never appears");
  assert.ok(!/5550\d{3}|Rivera|Osei|Diaz|@|phone|name_enc|cross_streets/.test(JSON.stringify(r.j)), "no personal data, emails or free text");
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='coverage_exported'")[0].n, auditBefore + 1);
  assert.equal(sql("SELECT subject FROM audit WHERE action='coverage_exported' ORDER BY seq DESC LIMIT 1")[0].subject,
    "range:2025-03-01..2025-03-31|rows:4");
  const empty = await req(url("?from=2019-01-01&to=2019-12-31"), { token: ADMIN() });
  assert.equal(empty.status, 200); assert.equal(empty.j.rows_count, 0);
  sql("DELETE FROM coverage_daily WHERE day LIKE '2025-03-%'");   // leave later tests the purge-produced totals they expect
});

// ---------------------------------------------------------------- v1.1 hardening
test("observability: every API response carries a request id and API-level CSP/HSTS", async () => {
  const r = await req("/api/o/crotona-test");
  assert.match(r.headers.get("x-request-id") || "", /^[0-9a-f-]{36}$/);
  assert.match(r.headers.get("content-security-policy") || "", /default-src 'none'/);
  assert.match(r.headers.get("strict-transport-security") || "", /max-age=63072000/);
  const e = await req("/api/o/nope-nope");
  assert.equal(e.j.request_id, e.headers.get("x-request-id"), "errors return the id so support can find the log line");
});

test("readiness probe reports maintenance and audit status without personal data", async () => {
  const r = await req("/api/health/ready");
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.ok, true);
  assert.equal(r.j.checks.db, true);
  assert.equal(r.j.checks.keys, true);
  assert.equal(r.j.checks.purge.ok, true, "cron purge ran in the previous test and recorded success");
  assert.equal(r.j.checks.audit_verify.ok, true);
  assert.equal(r.j.checks.purge.result, undefined, "no activity counts in the public probe");
  assert.equal(r.j.checks.rekey_state, undefined, "internal re-seal state is not published");
  // programs: crotona-test, other-org, no-coord, demo-test, cap-test. Accepting = crotona-test only: cap-test's seeded adults
  // were removed after the ceiling test, other-org has none, no-coord has no coordinator, and demo is never counted.
  assert.deepEqual(r.j.checks.programs, { total: 5, demo: 1, accepting_walks: 1 });
  assert.ok(!/5550\d{3}|Rivera|Osei|Diaz|@/.test(JSON.stringify(r.j)), "no personal data or emails in health");
});

test("public schedule is edge-cached and invalidated by admin changes", async () => {
  await req("/api/c/crotona-test/windows", { method: "POST", token: ADMIN(), body: { corner_id: 2, dow: 2, start: "07:30", end: "08:45" } });
  const a = await req("/api/o/crotona-test");
  assert.equal(a.headers.get("x-cache"), "miss", "invalidated by the admin change");
  const b = await req("/api/o/crotona-test");
  assert.equal(b.headers.get("x-cache"), "hit");
  assert.ok(b.j.windows.some((w) => w.corner_id === 2 && w.dow === 2));
});

test("NYC languages: Local Law 30 + West African call languages accepted; unknown codes fall back to English", async () => {
  for (const lang of ["zh", "bn", "ht", "ar", "ur", "ak", "wo"]) {
    const r = await req("/api/o/crotona-test/walk", { method: "POST",
      body: { corner_id: 1, date: nyDate(3), time: "10:00", callback: `646-555-01${lang.charCodeAt(0) % 90 + 10}`, lang, consent: true } });
    assert.equal(r.status, 201, lang + " " + JSON.stringify(r.j));
    assert.equal(sql(`SELECT lang FROM walk_requests WHERE ref='${r.j.ref}'`)[0].lang, lang);
  }
  const x = await req("/api/o/crotona-test/walk", { method: "POST",
    body: { corner_id: 1, date: nyDate(3), time: "10:15", callback: "646-555-0199", lang: "xx", consent: true } });
  assert.equal(sql(`SELECT lang FROM walk_requests WHERE ref='${x.j.ref}'`)[0].lang, "en");
});

test("bulk-exfiltration ceiling: a coordinator can decrypt at most 30 numbers per hour; the 31st is refused and audited", async () => {
  const vid = sql("SELECT id FROM volunteers WHERE org_id=1 ORDER BY id LIMIT 1")[0].id;
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await req(`/api/c/crotona-test/volunteers/${vid}/reveal`, { method: "POST", token: jwt({ email: "bulk@org.test" }), body: {} })).status);
  assert.deepEqual(codes.slice(0, 30), Array(30).fill(200));
  assert.equal(codes[30], 429);
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE actor='bulk@org.test' AND action='reveal_throttled'")[0].n, 1);
  assert.equal((await req(`/api/c/crotona-test/volunteers/${vid}/reveal`, { method: "POST", token: COORD(), body: {} })).status, 200, "limit is per coordinator");
});

test("key rotation drill: cursor reaches every row (batch of 2), legacy-bound rows upgrade, then the old key can be removed", async () => {
  const ROT = () => jwt({ email: "rot@org.test" });
  // A volunteer sealed the pre-1.1.7 way (AAD without the row binding) must still open, then be upgraded.
  const legacyName = await sealNode(KEY1, "volunteers|name|1", "Legacy Person");
  const legacyPhone = await sealNode(KEY1, "volunteers|phone|1", "+19175550177");
  sql(`INSERT INTO volunteers (org_id, name_enc, phone_enc, phone_hmac, briefing_ack) VALUES (1, '${legacyName}', '${legacyPhone}', 'legacyhmac1', 1)`);
  const legacyId = sql("SELECT id FROM volunteers WHERE phone_hmac='legacyhmac1'")[0].id;
  const dash = await req("/api/c/crotona-test/dashboard", { token: ROT() });
  assert.ok(dash.j.volunteers.some((v) => v.id === legacyId && v.name === "Legacy Person" && v.phone_masked.endsWith("0177")), "legacy binding still opens");

  const vid = sql("SELECT id FROM volunteers WHERE org_id=1 AND phone_hmac<>'legacyhmac1' ORDER BY id LIMIT 1 OFFSET 1")[0].id;
  const before = (await req(`/api/c/crotona-test/volunteers/${vid}/reveal`, { method: "POST", token: ROT(), body: {} })).j.phone;
  assert.match(before, /^\+1\d{10}$/);
  const sealedBefore = sql(`SELECT phone_enc FROM volunteers WHERE id=${vid}`)[0].phone_enc;

  await stopServer(); writeVars([`DATA_KEY=${KEY2}`, `DATA_KEY_PREV=${KEY1}`, "REKEY_BATCH=2"]); await startServer();
  assert.equal((await req(`/api/c/crotona-test/volunteers/${vid}/reveal`, { method: "POST", token: ROT(), body: {} })).j.phone, before, "readable during rotation");
  assert.equal((await req("/api/health/ready")).j.checks.rotation_in_progress, true);
  const rows = sql("SELECT (SELECT COUNT(*) FROM volunteers) + (SELECT COUNT(*) FROM walk_requests) n")[0].n;
  let runs = 0, st;
  do {
    assert.equal((await fetch(BASE + "/__scheduled?cron=17+*+*+*+*", { headers: { connection: "close" } })).status, 200);
    st = JSON.parse(sql("SELECT v FROM system_status WHERE k='rekey'")[0].v);
    assert.equal(st.ok, true); assert.equal(st.result.failed, 0, JSON.stringify(st));
    runs++;
  } while (st.result.pending && runs < 200);
  assert.equal(st.result.pending, false, "rotation completes");
  assert.ok(runs >= Math.ceil(rows / 2), `the cursor walked the tables in batches of 2 (${runs} runs for ${rows} rows)`);
  assert.equal((await req("/api/health/ready")).j.checks.rekey_pending, false);
  assert.notEqual(sql(`SELECT phone_enc FROM volunteers WHERE id=${vid}`)[0].phone_enc, sealedBefore, "row re-sealed under the new key");
  // The legacy row now opens under the NEW key with the row-bound AAD, and no longer under the legacy binding.
  const up = sql(`SELECT name_enc FROM volunteers WHERE id=${legacyId}`)[0].name_enc;
  assert.equal(await openNode(KEY2, "volunteers|name|1|legacyhmac1", up), "Legacy Person");
  await assert.rejects(openNode(KEY2, "volunteers|name|1", up));

  await stopServer(); writeVars([`DATA_KEY=${KEY2}`]); await startServer();
  assert.equal((await req(`/api/c/crotona-test/volunteers/${vid}/reveal`, { method: "POST", token: ROT(), body: {} })).j.phone, before, "readable with only the new key");
  const walkRow = sql("SELECT id FROM walk_requests LIMIT 1")[0];
  const w = await req(`/api/c/crotona-test/walks/${walkRow.id}/reveal`, { method: "POST", token: ROT(), body: {} });
  assert.match(w.j.callback, /^\+1\d{10}$/, "walk callbacks re-sealed too");
  const d2 = await req("/api/c/crotona-test/dashboard", { token: ROT() });
  assert.equal(d2.j.unreadable_records, 0, "nothing left unreadable after removing the old key");
});


// ---------------------------------------------------------------- v1.3: a program lead signs up, is reviewed, then recruits
const LEAD = () => jwt({ email: "lead@newprog.test" }), OPS = () => jwt({ email: "ops@maintainer.test" });
const joinBody = (o = {}) => ({ name: "Mott Haven Safe Corners", slug: "mott-haven", borough: "Bronx", org_type: "tenant_association",
  public_phone: "718-555-0177", ack_lead: true, ack_meet_in_person: true, ack_rule_of_two: true, ack_not_emergency: true, ack_coverage: true, ...o });
test("program sign-up: Access-verified lead, strict input, pending until an operator approves, nothing public before", async () => {
  assert.equal((await req("/api/c/join", { method: "POST", body: joinBody() })).status, 401, "no Access identity, no sign-up");
  const me0 = await req("/api/c/me", { token: LEAD() });
  assert.deepEqual([me0.status, me0.j.orgs, me0.j.operator], [200, [], false]);
  for (const [o, code] of [[{ ack_rule_of_two: false }, "commitments_required"], [{ ack_coverage: undefined }, "commitments_required"],
      [{ slug: "join" }, "slug_reserved"], [{ slug: "-mh" }, "bad_slug"], [{ slug: "a--b" }, "bad_slug"], [{ slug: "MH" }, "bad_slug"],
      [{ borough: "Jersey City" }, "bad_borough"], [{ org_type: "company" }, "bad_org_type"], [{ public_phone: "555" }, "bad_phone"],
      [{ name: "<b>x</b>" }, "bad_name"]]) {
    const r = await req("/api/c/join", { method: "POST", token: LEAD(), body: joinBody(o) });
    assert.deepEqual([r.status, r.j.error], [400, code], JSON.stringify(o));
  }
  assert.equal((await req("/api/c/join", { method: "POST", token: LEAD(), body: { ...joinBody(), extra: 1 } })).j.error, "unknown_field:extra");
  assert.deepEqual(((r) => [r.status, r.j.error])(await req("/api/c/join", { method: "POST", token: LEAD(), body: joinBody({ slug: "crotona-test" }) })), [409, "slug_taken"]);
  const ok = await req("/api/c/join", { method: "POST", token: LEAD(), body: joinBody() });
  assert.deepEqual([ok.status, ok.j.slug, ok.j.status], [201, "mott-haven", "pending"], JSON.stringify(ok.j));
  assert.equal(sql("SELECT public_phone FROM orgs WHERE slug='mott-haven'")[0].public_phone, "(718) 555-0177");
  assert.equal((await req("/api/c/join", { method: "POST", token: LEAD(), body: joinBody({ slug: "mott-haven-2" }) })).j.error, "application_pending", "one pending program per lead");
  // Nothing public while pending.
  assert.equal((await req("/api/o/mott-haven")).status, 404);
  assert.ok(!(await req("/api/orgs")).j.orgs.some((o) => o.slug === "mott-haven"));
  assert.equal((await req("/api/o/mott-haven/volunteer", { method: "POST", body: { name: "Early Bird", phone: "917-555-0190", briefing_ack: true } })).status, 404);
  // The lead prepares the program while it waits.
  const me = await req("/api/c/me", { token: LEAD() });
  assert.deepEqual(me.j.orgs, [{ slug: "mott-haven", name: "Mott Haven Safe Corners", status: "pending", role: "admin", applied: 1 }]);
  const d = await req("/api/c/mott-haven/dashboard", { token: LEAD() });
  assert.deepEqual([d.status, d.j.org.status, d.j.readiness.accepting_walks], [200, "pending", false]);
  const c = await req("/api/c/mott-haven/corners", { method: "POST", token: LEAD(), body: { label: "E 138 St & Willis Ave", cross_streets: "by the library", lat: 40.8104, lon: -73.9235 } });
  assert.equal(c.status, 201);
  for (let dow = 0; dow < 7; dow++) assert.equal((await req("/api/c/mott-haven/windows", { method: "POST", token: LEAD(), body: { corner_id: c.j.id, dow, start: "00:00", end: "23:45" } })).status, 201);
  assert.equal((await req("/api/c/mott-haven/dashboard", { token: ADMIN() })).j.error, "not_a_coordinator_for_org", "other programs' admins see nothing");
  // Operator review.
  assert.deepEqual(((r) => [r.status, r.j.error])(await req("/api/op/programs", { token: ADMIN() })), [403, "operator_only"]);
  assert.equal((await req("/api/op/programs")).status, 401);
  assert.equal((await req("/api/c/me", { token: OPS() })).j.operator, true);
  const list = await req("/api/op/programs", { token: OPS() });
  assert.equal(list.j.programs[0].slug, "mott-haven", "pending programs first");
  assert.deepEqual([list.j.programs[0].status, list.j.programs[0].lead, list.j.programs[0].corners, list.j.programs[0].windows], ["pending", "lead@newprog.test", 1, 7]);
  assert.equal((await req("/api/op/programs/mott-haven/approve", { method: "POST", token: LEAD(), body: {} })).status, 403, "a lead cannot approve their own program");
  assert.equal((await req("/api/op/programs/demo-test/approve", { method: "POST", token: OPS(), body: {} })).j.error, "demo_program");
  const ap = await req("/api/op/programs/mott-haven/approve", { method: "POST", token: OPS(), body: {} });
  assert.deepEqual([ap.status, ap.j.status, ap.j.changed], [200, "live", true]);
  const pub = await req("/api/o/mott-haven");
  assert.deepEqual([pub.status, pub.j.accepting_walks, pub.j.corners.length], [200, false, 1], "live, but no walks until two adults are approved");
  const progAudit = sql("SELECT actor, action FROM audit WHERE org_id=(SELECT id FROM orgs WHERE slug='mott-haven') AND action LIKE 'program_%' ORDER BY seq");
  assert.equal(progAudit.length, 2);
  assert.match(progAudit[0].actor, /^lead:[0-9a-f]{16}$/, "an unvetted applicant is recorded by keyed hash, never by email");
  assert.deepEqual(progAudit.map((x) => x.action), ["program_applied", "program_approved"]);
  assert.equal(progAudit[1].actor, "ops@maintainer.test");
});

let mhCorner, mhTok;
test("live program onboards volunteers end to end: public application → in-person approval → walk accepted", async () => {
  mhCorner = sql("SELECT id FROM corners WHERE org_id=(SELECT id FROM orgs WHERE slug='mott-haven')")[0].id;
  for (const [n, ph] of [["Dee Alvarez", "917-555-0181"], ["Eli Brooks", "917-555-0182"]])
    assert.equal((await req("/api/o/mott-haven/volunteer", { method: "POST", body: { name: n, phone: ph, corners: [mhCorner], briefing_ack: true } })).status, 202);
  const d = await req("/api/c/mott-haven/dashboard", { token: LEAD() });
  assert.deepEqual(d.j.volunteers.map((v) => [v.name, v.status]), [["Dee Alvarez", "pending"], ["Eli Brooks", "pending"]]);
  for (const v of d.j.volunteers) {
    const a = await req(`/api/c/mott-haven/volunteers/${v.id}/approve`, { method: "POST", token: LEAD(), body: {} });
    assert.equal(a.status, 200); mhTok = /#t=([A-Za-z0-9_-]{43})$/.exec(a.j.checkin_link)[1];
  }
  assert.equal((await req("/api/o/mott-haven")).j.accepting_walks, true, "lead + two approved adults: the walk form opens");
  const w = await req("/api/o/mott-haven/walk", { method: "POST", body: walkBody(mhCorner) });
  assert.equal(w.status, 201, JSON.stringify(w.j));
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: mhTok } })).status, 200);
});

test("closures: any coordinator sets a day off; families see it; walks that day are refused; presets come from the official calendar", async () => {
  const day = nyDate(2), C = (b, t = LEAD()) => req("/api/c/mott-haven/closures", { method: "POST", token: t, body: b });
  for (const [b, code] of [[{ day: "2026-02-30", reason: "weather" }, "bad_day"], [{ day: nyDate(-1), reason: "weather" }, "day_out_of_range"],
      [{ day: nyDate(500), reason: "weather" }, "day_out_of_range"], [{ day, reason: "because" }, "bad_reason"], [{ day, reason: "weather", note: "x" }, "unknown_field:note"]]) {
    const r = await C(b); assert.deepEqual([r.status, r.j.error], [400, code], JSON.stringify(b));
  }
  assert.equal((await C({ day, reason: "weather" }, ADMIN())).j.error, "not_a_coordinator_for_org");
  const pre = await req("/api/o/mott-haven/walk", { method: "POST", body: { ...walkBody(mhCorner), date: day } });
  assert.equal(pre.status, 201, "a walk requested before the closure exists…");
  const s = await C({ day, reason: "weather" });
  assert.deepEqual([s.status, s.j.walks_to_call], [201, 1], "…is reported so the coordinator calls that family");
  const pub = await req("/api/o/mott-haven");
  assert.deepEqual(pub.j.closures, [{ day, reason: "weather" }], "public schedule shows it (cache invalidated)");
  const refused = await req("/api/o/mott-haven/walk", { method: "POST", body: { ...walkBody(mhCorner), date: day } });
  assert.deepEqual([refused.status, refused.j.error], [409, "closed_that_day"]);
  assert.equal((await req("/api/o/mott-haven/walk", { method: "POST", body: walkBody(mhCorner) })).status, 201, "other days unaffected");
  assert.equal((await C({ day, reason: "not_staffed" })).j.changed, 1, "re-setting a day updates its reason");
  const dash = await req("/api/c/mott-haven/dashboard", { token: LEAD() });
  const cl = dash.j.closures.find((x) => x.day === day);
  assert.equal(cl.reason, "not_staffed");
  assert.equal((await req(`/api/c/mott-haven/closures/${cl.id}/remove`, { method: "POST", token: LEAD(), body: {} })).status, 200);
  assert.equal((await req(`/api/c/mott-haven/closures/${cl.id}/remove`, { method: "POST", token: LEAD(), body: {} })).j.error, "no_closure");
  assert.equal((await req("/api/o/mott-haven/walk", { method: "POST", body: { ...walkBody(mhCorner), date: day } })).status, 201, "open again after removal");
  // Preset: official NYC Public Schools 2026-27 full-closure days, only from today forward, idempotent.
  assert.equal((await req("/api/c/mott-haven/closures/preset", { method: "POST", token: LEAD(), body: { preset: "nyc-2099" } })).j.error, "bad_preset");
  const p1 = await req("/api/c/mott-haven/closures/preset", { method: "POST", token: LEAD(), body: { preset: "nyc-public-schools-2026-27" } });
  assert.equal(p1.status, 201); assert.match(p1.j.source, /^https:\/\/www\.schools\.nyc\.gov\//); assert.equal(p1.j.not_included.length, 4);
  const today = nyDate(0);
  const all = ["2026-09-21","2026-10-12","2026-11-03","2026-11-11","2026-11-26","2026-11-27","2026-12-24","2026-12-25","2026-12-28","2026-12-29","2026-12-30",
    "2026-12-31","2027-01-01","2027-01-18","2027-02-15","2027-02-16","2027-02-17","2027-02-18","2027-02-19","2027-03-09","2027-03-26","2027-04-22","2027-04-23",
    "2027-04-26","2027-04-27","2027-04-28","2027-04-29","2027-04-30","2027-05-17","2027-05-31","2027-06-10"];
  const expected = all.filter((x) => x >= today && x <= nyDate(400));
  assert.equal(p1.j.added, expected.length, "weekday expansion of every recess, nothing in the past");
  assert.deepEqual((await req("/api/c/mott-haven/dashboard", { token: LEAD() })).j.closures.map((x) => x.day), expected);
  const p2 = await req("/api/c/mott-haven/closures/preset", { method: "POST", token: LEAD(), body: { preset: "nyc-public-schools-2026-27" } });
  assert.deepEqual([p2.j.added, p2.j.skipped_existing], [0, expected.length], "running it twice changes nothing");
  // Retention: closures more than 7 days old are purged by maintenance.
  const org = sql("SELECT id FROM orgs WHERE slug='mott-haven'")[0].id;
  sql(`INSERT INTO closures (org_id, day, reason) VALUES (${org}, '${nyDate(-10)}', 'holiday'), (${org}, '${nyDate(-3)}', 'holiday')`);
  assert.equal((await fetch(BASE + "/__scheduled?cron=17+*+*+*+*", { headers: { connection: "close" } })).status, 200);
  assert.deepEqual(sql(`SELECT day FROM closures WHERE org_id=${org} AND day < '${today}' ORDER BY day`).map((r) => r.day), [nyDate(-3)]);
});

test("schedule edits: admins see and remove coverage windows; coordinators cannot; families see the change", async () => {
  const d = await req("/api/c/crotona-test/dashboard", { token: ADMIN() });
  const w = d.j.windows.find((x) => x.corner_id === 2);
  assert.ok(w && Number.isInteger(w.id) && "dow" in w && "start_min" in w);
  assert.deepEqual(((r) => [r.status, r.j.error])(await req(`/api/c/crotona-test/windows/${w.id}/remove`, { method: "POST", token: COORD(), body: {} })), [403, "admin_only"]);
  assert.equal((await req(`/api/c/cap-test/windows/${w.id}/remove`, { method: "POST", token: jwt({ email: "cap@org.test" }), body: {} })).j.error, "no_window", "another program's admin cannot remove it");
  assert.equal((await req(`/api/c/crotona-test/windows/${w.id}/remove`, { method: "POST", token: ADMIN(), body: {} })).status, 200);
  const same = (list) => list.filter((x) => x.corner_id === w.corner_id && x.dow === w.dow && x.start_min === w.start_min && x.end_min === w.end_min).length;
  assert.equal(same((await req("/api/o/crotona-test")).j.windows), same(d.j.windows) - 1, "public schedule updated at once");
  assert.equal(sql(`SELECT COUNT(*) n FROM audit WHERE action='window_removed' AND subject='window:${w.id}'`)[0].n, 1);
});

test("operator decline: program disappears, its links stop, its lead cannot open it; sign-up queue is capped", async () => {
  const held = await req("/api/op/programs/mott-haven/decline", { method: "POST", token: OPS(), body: {} });
  assert.deepEqual([held.status, held.j.error], [409, "walks_pending"], "a live program with booked walks is not taken offline blindly");
  assert.ok(held.j.walks >= 1);
  assert.equal(sql("SELECT status FROM orgs WHERE slug='mott-haven'")[0].status, "live");
  const dec = await req("/api/op/programs/mott-haven/decline", { method: "POST", token: OPS(), body: { force: true } });
  assert.deepEqual([dec.status, dec.j.status], [200, "declined"]);
  assert.equal((await req("/api/o/mott-haven")).status, 404);
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: mhTok } })).status, 401, "volunteer links stop with the program");
  assert.equal((await req("/api/c/mott-haven/dashboard", { token: LEAD() })).status, 404);
  assert.deepEqual((await req("/api/c/me", { token: LEAD() })).j.orgs, []);
  assert.equal((await req("/api/op/programs/mott-haven/approve", { method: "POST", token: OPS(), body: {} })).j.status, "live", "an operator can reverse it");
  assert.equal((await req("/api/v/me", { method: "POST", body: { token: mhTok } })).status, 200);
  // JOIN_PENDING_CAP=3 in this test run: the 4th waiting program is refused until one is reviewed.
  for (let i = 1; i <= 3; i++) assert.equal((await req("/api/c/join", { method: "POST", token: jwt({ email: `l${i}@q.test` }), body: joinBody({ slug: `queue-${i}` }) })).status, 201);
  assert.deepEqual(((r) => [r.status, r.j.error])(await req("/api/c/join", { method: "POST", token: jwt({ email: "l4@q.test" }), body: joinBody({ slug: "queue-4" }) })), [429, "review_queue_full"]);
  assert.equal((await req("/api/op/programs/queue-1/decline", { method: "POST", token: OPS(), body: {} })).status, 200);
  assert.equal((await req("/api/c/join", { method: "POST", token: jwt({ email: "l4@q.test" }), body: joinBody({ slug: "queue-4" }) })).status, 201);
  assert.equal((await req("/api/health/ready")).j.checks.programs.total, 6, "the probe counts live programs only (5 seeded + mott-haven)");
});

test("v1.3.1 hardening: sign-up identity, pending limits, booked-walk notices, self-draining queue", async () => {
  // Bidirectional overrides cannot be used to spoof a program name.
  assert.equal((await req("/api/c/join", { method: "POST", token: jwt({ email: "bidi@q.test" }), body: joinBody({ slug: "bidi-x", name: "Safe \u202eSKRAW" }) })).j.error, "bad_name");
  assert.equal((await req("/api/c/join", { method: "POST", token: jwt({ email: "bidi@q.test" }), body: joinBody({ slug: "x12-bronx" }) })).j.error, "slug_reserved", "the released-address form is reserved");
  // A pending program's lead cannot make anyone else an admin (nobody can be made to look like its lead) …
  const L2 = () => jwt({ email: "l2@q.test" });
  assert.deepEqual(((r) => [r.status, r.j.error])(await req("/api/c/queue-2/coordinators", { method: "POST", token: L2(), body: { email: "victim@x.test", role: "admin" } })), [400, "admin_after_review"]);
  assert.equal((await req("/api/c/queue-2/coordinators", { method: "POST", token: L2(), body: { email: "victim@x.test", role: "coordinator" } })).status, 200);
  // … and being listed on someone else's pending program does not stop that person from starting their own.
  assert.equal((await req("/api/op/programs/queue-3/decline", { method: "POST", token: OPS(), body: {} })).status, 200);
  const own = await req("/api/c/join", { method: "POST", token: jwt({ email: "victim@x.test" }), body: joinBody({ slug: "victim-own" }) });
  assert.equal(own.status, 201, JSON.stringify(own.j));
  const me = await req("/api/c/me", { token: jwt({ email: "victim@x.test" }) });
  assert.deepEqual(me.j.orgs.map((o) => [o.slug, o.role, o.applied]).sort(), [["queue-2", "coordinator", 0], ["victim-own", "admin", 1]]);
  const q2 = (await req("/api/op/programs", { token: OPS() })).j.programs.find((x) => x.slug === "queue-2");
  assert.deepEqual([q2.lead, q2.other_coordinators], ["l2@q.test", "victim@x.test (coordinator)"], "the reviewer sees who signed up, separately from people the lead added");
  // Pending programs: at most 5 people.
  for (const n of [3, 4, 5]) assert.equal((await req("/api/c/queue-2/coordinators", { method: "POST", token: L2(), body: { email: `c${n}@q.test`, role: "coordinator" } })).status, 200);
  assert.equal((await req("/api/c/queue-2/coordinators", { method: "POST", token: L2(), body: { email: "c6@q.test", role: "coordinator" } })).j.error, "too_many_coordinators");
  // Pending programs: at most 60 changes per person per hour (a free sign-up cannot load the shared database).
  let n = 0, last;
  do { last = await req("/api/c/queue-2/closures", { method: "POST", token: L2(), body: { day: nyDate(3), reason: "weather" } }); n++; } while (last.status !== 429 && n < 70);
  assert.deepEqual([last.status, last.j.error], [429, "rate_limited"]); assert.ok(n <= 60, `stopped after ${n}`);
  // Per-network sign-up ceiling: 10 attempts a day from one network, whatever the email.
  const ip = "198.51.100.77"; let r;
  for (let i = 0; i < 11; i++) r = await req("/api/c/join", { method: "POST", ip, token: jwt({ email: `net${i}@q.test` }), body: joinBody({ slug: `net-${i}`, ack_lead: false }) });
  assert.deepEqual([r.status, r.j.error], [429, "rate_limited"]);
  // Removing hours that already have a booked walk tells the coordinator to call that family.
  assert.equal((await req("/api/op/programs/mott-haven/approve", { method: "POST", token: OPS(), body: {} })).j.status, "live");
  const dow = new Date(nyDate(1) + "T12:00:00Z").getUTCDay();
  const win = (await req("/api/c/mott-haven/dashboard", { token: LEAD() })).j.windows.find((w) => w.dow === dow);
  const rm = await req(`/api/c/mott-haven/windows/${win.id}/remove`, { method: "POST", token: LEAD(), body: {} });
  assert.equal(rm.status, 200); assert.ok(rm.j.walks_to_call >= 1, JSON.stringify(rm.j));
  // The queue drains by itself: a sign-up nobody reviewed in 30 days is closed, and a declined program's address is released.
  sql(`UPDATE orgs SET applied_at = unixepoch() - 31*86400 WHERE slug='queue-2'`);
  sql(`UPDATE orgs SET reviewed_at = unixepoch() - 31*86400 WHERE slug='queue-1'`);
  const q1id = sql("SELECT id FROM orgs WHERE slug='queue-1'")[0].id;
  assert.equal((await fetch(BASE + "/__scheduled?cron=17+*+*+*+*", { headers: { connection: "close" } })).status, 200);
  assert.equal(sql("SELECT status FROM orgs WHERE id=(SELECT org_id FROM audit WHERE action='program_expired' ORDER BY seq DESC LIMIT 1)")[0].status, "declined");
  assert.equal(sql(`SELECT slug FROM orgs WHERE id=${q1id}`)[0].slug, `x${q1id}-queue-1`, "declined address released");
  assert.equal((await req("/api/c/join", { method: "POST", token: jwt({ email: "l1@q.test" }), body: joinBody({ slug: "queue-1" }) })).status, 201, "and can be used again");
  assert.equal((await req("/api/health/ready")).j.ok, true, "maintenance still healthy");
});

test("operator sets up a program from an intake and assigns its lead; the lead then runs it", async () => {
  const body = { name: "Highbridge Walk Partners", slug: "highbridge", borough: "Bronx", org_type: "nonprofit", lead_email: "Host@Intake.test",
    status: "live", commitments_confirmed: true };
  const OP = (b, t = OPS()) => req("/api/op/programs", { method: "POST", token: t, body: b });
  assert.equal((await OP(body, LEAD())).j.error, "operator_only", "only operators");
  for (const [o, code] of [[{ commitments_confirmed: false }, "commitments_required"], [{ status: "open" }, "bad_status"],
      [{ lead_email: "nope" }, "bad_email"], [{ slug: "join" }, "slug_reserved"], [{ slug: "mott-haven" }, "slug_taken"], [{ extra: 1 }, "unknown_field:extra"]]) {
    const r = await OP({ ...body, ...o }); assert.equal(r.j.error, code, JSON.stringify(o));
  }
  const c = await OP(body);
  assert.deepEqual([c.status, c.j.slug, c.j.status, c.j.lead], [201, "highbridge", "live", "host@intake.test"], "email stored lowercase");
  assert.equal((await req("/api/o/highbridge")).status, 200, "live at once: the operator verified it");
  const me = await req("/api/c/me", { token: jwt({ email: "host@intake.test" }) });
  assert.deepEqual(me.j.orgs, [{ slug: "highbridge", name: "Highbridge Walk Partners", status: "live", role: "admin", applied: 1 }]);
  const list = (await req("/api/op/programs", { token: OPS() })).j.programs.find((p) => p.slug === "highbridge");
  assert.deepEqual([list.lead, list.status], ["host@intake.test", "live"]);
  const a = sql("SELECT actor, action, subject FROM audit WHERE action='program_created' ORDER BY seq DESC LIMIT 1")[0];
  assert.equal(a.actor, "ops@maintainer.test"); assert.match(a.subject, /^status:live\|lead:[0-9a-f]{16}$/, "the lead's email is not in the audit chain");
  // The assigned lead manages their own program, and only it.
  assert.equal((await req("/api/c/highbridge/corners", { method: "POST", token: jwt({ email: "host@intake.test" }),
    body: { label: "Ogden Ave & W 168 St", cross_streets: "by the school gate", lat: 40.8402, lon: -73.9301 } })).status, 201);
  assert.equal((await req("/api/c/mott-haven/dashboard", { token: jwt({ email: "host@intake.test" }) })).j.error, "not_a_coordinator_for_org");
  // A pending set-up respects the one-pending-per-lead rule.
  assert.equal((await OP({ ...body, slug: "hb-two", status: "pending" })).status, 201);
  assert.equal((await OP({ ...body, slug: "hb-three", status: "pending" })).j.error, "application_pending");
});

// ---------------------------------------------------------------- v1.5.0: Google sign-in for program staff
test("Google sign-in: authorization request is PKCE S256 + state + nonce, email scope only, flow cookie sealed and host-locked", async () => {
  const st = await fetch(BASE + "/api/auth/google/start", { redirect: "manual", headers: { connection: "close" } });
  assert.equal(st.status, 303);
  const u = new URL(st.headers.get("location")), q = u.searchParams;
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual([q.get("client_id"), q.get("response_type"), q.get("scope"), q.get("code_challenge_method"), q.get("redirect_uri")],
    [GCLIENT, "code", "openid email", "S256", BASE + "/api/auth/google/callback"]);
  assert.match(q.get("state"), /^[A-Za-z0-9_-]{43}$/); assert.match(q.get("nonce"), /^[A-Za-z0-9_-]{43}$/); assert.match(q.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
  const raw = st.headers.getSetCookie().find((c) => c.startsWith("__Host-wwu_oa="));
  assert.match(raw, /; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  const val = decodeURIComponent(raw.split(";")[0].split("=").slice(1).join("="));
  assert.ok(val.startsWith("v1.") && !val.includes(q.get("state")) && !val.includes(q.get("nonce")), "state/nonce/verifier sealed, not readable");
  assert.equal(st.headers.get("referrer-policy"), "no-referrer");
});

test("Google sign-in: a staff member signs in, gets a hashed server-side session, and sees only their program", async () => {
  const s = await googleSignIn("Admin@Org.Test");
  assert.deepEqual([s.status, s.location], [303, "/c.html"]);
  assert.ok(s.session, "session cookie set");
  const raw = s.setCookies.find((c) => c.startsWith("__Host-wwu_s="));
  assert.match(raw, /; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax$/);
  assert.ok(s.setCookies.some((c) => c.startsWith("__Host-wwu_oa=;") && /Max-Age=0/.test(c)), "flow cookie cleared");
  const sid = s.session.split("=")[1];
  const rows = sql("SELECT id_hash, email FROM sessions WHERE email='admin@org.test'");
  assert.ok(rows.length >= 1 && rows.every((r) => r.id_hash !== sid && /^[0-9a-f]{64}$/.test(r.id_hash)), "only the SHA-256 of the session id is stored");
  const me = await req("/api/c/me", { cookie: s.session });
  assert.deepEqual([me.status, me.j.signed_in, me.j.email, me.j.via, me.j.operator], [200, true, "admin@org.test", "google", false]);
  const anon = await req("/api/c/me");
  assert.deepEqual([anon.status, anon.j.signed_in, anon.j.email, anon.j.orgs, anon.j.operator, anon.j.google], [200, false, null, [], false, true], "signed out: a normal answer, nothing revealed");
  assert.ok(me.j.orgs.some((o) => o.slug === "crotona-test" && o.role === "admin"));
  const d = await req("/api/c/crotona-test/dashboard", { cookie: s.session });
  assert.deepEqual([d.status, d.j.you.via], [200, "google"]);
  assert.equal((await req("/api/c/other-org/dashboard", { cookie: s.session })).j.error, "not_a_coordinator_for_org", "another program stays closed");
  const a = sql("SELECT org_id, actor, action FROM audit WHERE action='signin_google' ORDER BY seq DESC LIMIT 1")[0];
  assert.equal(a.org_id, 0); assert.match(a.actor, /^staff:[0-9a-f]{16}$/, "staff sign-in audited by keyed hash, no address");
});

test("Google sign-in: every forged, replayed or mismatched step is refused and creates no session", async () => {
  const failed = async (label, r) => {
    assert.equal(r.status, 303, label); assert.equal(r.location, "/c.html#signin=failed", label); assert.equal(r.session, null, label);
  };
  const now = Math.floor(Date.now() / 1000);
  await failed("forged signature", await googleSignIn("admin@org.test", { opts: { key: roguePriv } }));
  await failed("unknown key id", await googleSignIn("admin@org.test", { opts: { kid: "nope" } }));
  await failed("alg none", await googleSignIn("admin@org.test", { opts: { alg: "none" } }));
  await failed("wrong audience", await googleSignIn("admin@org.test", { claims: { aud: "someone-elses-client-id" } }));
  await failed("multi-audience not issued to us", await googleSignIn("admin@org.test", { claims: { aud: [GCLIENT, "x"], azp: "x" } }));
  await failed("wrong issuer", await googleSignIn("admin@org.test", { claims: { iss: "https://evil.example" } }));
  await failed("expired (recently issued)", await googleSignIn("admin@org.test", { claims: { iat: now - 300, exp: now - 120 } }));
  await failed("issued too long ago", await googleSignIn("admin@org.test", { claims: { iat: now - 3600, exp: now + 3600 } }));
  await failed("no sub", await googleSignIn("admin@org.test", { claims: { sub: undefined } }));
  await failed("issued in the future", await googleSignIn("admin@org.test", { claims: { iat: now + 3600 } }));
  await failed("email not verified", await googleSignIn("admin@org.test", { claims: { email_verified: false } }));
  await failed("email_verified as string", await googleSignIn("admin@org.test", { claims: { email_verified: "true" } }));
  await failed("nonce from another sign-in", await googleSignIn("admin@org.test", { claims: { nonce: "x".repeat(43) } }));
  await failed("no nonce", await googleSignIn("admin@org.test", { claims: { nonce: undefined } }));
  await failed("state mismatch", await googleSignIn("admin@org.test", { tamper: { state: "y".repeat(43) } }));
  await failed("no flow cookie (login CSRF)", await googleSignIn("admin@org.test", { tamper: { flowCookie: null } }));
  await failed("tampered flow cookie", await googleSignIn("admin@org.test", { tamper: { flowCookie: encodeURIComponent("v1.AAAA" + "B".repeat(80)) } }));
  await failed("code the provider never issued", await googleSignIn("admin@org.test", { tamper: { code: "never-issued" } }));
  await failed("user cancelled at Google", await googleSignIn("admin@org.test", { tamper: { error: "access_denied" } }));
  // A flow cookie from one sign-in cannot complete another (state is bound to its own cookie).
  const a = await googleSignIn("admin@org.test", { tamper: { flowCookie: null } });
  const b = await fetch(BASE + "/api/auth/google/start", { redirect: "manual", headers: { connection: "close" } });
  const r = await fetch(BASE + "/api/auth/google/callback?" + new URLSearchParams({ code: a.code, state: a.startUrl.searchParams.get("state") }),
    { redirect: "manual", headers: { connection: "close", cookie: "__Host-wwu_oa=" + cookiesOf(b)["__Host-wwu_oa"] } });
  assert.equal(r.headers.get("location"), "/c.html#signin=failed", "another sign-in's flow cookie");
  // Replay: a code that worked once never works again.
  const ok = await googleSignIn("coord@org.test");
  assert.ok(ok.session);
  const replay = await fetch(BASE + "/api/auth/google/callback?" + new URLSearchParams({ code: ok.code, state: ok.startUrl.searchParams.get("state") }),
    { redirect: "manual", headers: { connection: "close", cookie: "__Host-wwu_oa=" + ok.flow } });
  assert.equal(replay.headers.get("location"), "/c.html#signin=failed", "replayed code");
  assert.equal(cookiesOf(replay)["__Host-wwu_s"], undefined);
  for (const p of ["/api/auth/google/other", "/api/auth/github/start", "/api/auth/google"]) assert.equal((await req(p)).status, 404, p);
});

test("Google sessions: forged ids refused, cross-site writes refused, sign-out ends the session", async () => {
  for (const c of ["__Host-wwu_s=" + "A".repeat(43), "__Host-wwu_s=short", "__Host-wwu_s=" + "A".repeat(42) + "*", "wwu_s=" + "A".repeat(43)])
    assert.equal((await req("/api/c/me", { cookie: c })).j.signed_in, false, c);
  const s = await googleSignIn("coord@org.test");
  const P = "/api/c/crotona-test/closures";
  const body = { day: nyDate(30), reason: "weather" };
  assert.equal((await req(P, { method: "POST", cookie: s.session, body, headers: { origin: "https://evil.example" } })).status, 403, "other site's Origin");
  assert.equal((await req(P, { method: "POST", cookie: s.session, body, headers: { origin: undefined, "sec-fetch-site": "cross-site" } })).j.error, "cross_origin", "no Origin, cross-site");
  assert.equal((await req(P, { method: "POST", cookie: s.session, body, headers: { origin: undefined } })).j.error, "cross_origin", "no Origin, no Sec-Fetch-Site");
  assert.equal((await req(P, { method: "POST", cookie: s.session, body })).status, 201, "same-origin write accepted");
  // Reads too: a page on another site navigating the browser to the staff API is refused.
  for (const site of ["cross-site", "same-site", "none"])
    assert.equal((await req("/api/c/crotona-test/dashboard", { cookie: s.session, headers: { "sec-fetch-site": site } })).j.error, "cross_origin", site);
  assert.equal((await req("/api/c/crotona-test/coverage?from=" + nyDate(-7) + "&to=" + nyDate(0), { cookie: s.session, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await req("/api/c/crotona-test/dashboard", { cookie: s.session, headers: { "sec-fetch-site": "same-origin" } })).status, 200);
  assert.equal((await req("/api/auth/logout", { method: "POST", cookie: s.session, body: {}, headers: { origin: "https://evil.example" } })).status, 403, "cross-site sign-out refused");
  const out = await req("/api/auth/logout", { method: "POST", cookie: s.session, body: {} });
  assert.equal(out.status, 200); assert.match(out.headers.get("set-cookie"), /^__Host-wwu_s=; .*Max-Age=0/);
  assert.equal((await req("/api/c/me", { cookie: s.session })).j.signed_in, false, "ended on the server, not just in the browser");
});

test("Google sessions: idle and absolute expiry, removal signs the person out everywhere, maintenance purges", async () => {
  const s = await googleSignIn("bulk@org.test"), s2 = await googleSignIn("bulk@org.test");
  const h = createHash("sha256").update(s.session.split("=")[1]).digest("hex");
  sql(`UPDATE sessions SET last_seen = last_seen - 13*3600 WHERE id_hash='${h}'`);
  assert.equal((await req("/api/c/me", { cookie: s.session })).j.signed_in, false, "12 idle hours");
  assert.equal(sql(`SELECT COUNT(*) AS n FROM sessions WHERE id_hash='${h}'`)[0].n, 0, "expired row deleted on sight");
  const s3 = await googleSignIn("bulk@org.test");
  const h3 = createHash("sha256").update(s3.session.split("=")[1]).digest("hex");
  sql(`UPDATE sessions SET expires_at = created_at + 1 WHERE id_hash='${h3}'`);
  assert.equal((await req("/api/c/me", { cookie: s3.session })).j.signed_in, false, "7-day absolute limit");
  assert.equal((await req("/api/c/me", { cookie: s2.session })).status, 200);
  // Removed from their only program: every device is signed out at once.
  assert.equal((await req("/api/c/crotona-test/coordinators/remove", { method: "POST", token: ADMIN(), body: { email: "bulk@org.test" } })).status, 200);
  assert.equal((await req("/api/c/me", { cookie: s2.session })).j.signed_in, false, "removed: signed out everywhere");
  assert.match(sql("SELECT subject FROM audit WHERE action='coordinator_removed' ORDER BY seq DESC LIMIT 1")[0].subject, /\|sessions_ended$/);
  // Maintenance deletes stale rows.
  sql(`INSERT INTO sessions (id_hash, email, created_at, last_seen, expires_at) VALUES ('${"e".repeat(64)}','old@x.test',1,1,2)`);
  assert.equal((await fetch(BASE + "/__scheduled?cron=17+*+*+*+*", { headers: { connection: "close" } })).status, 200);
  for (let i = 0; i < 40 && sql(`SELECT COUNT(*) AS n FROM sessions WHERE id_hash='${"e".repeat(64)}'`)[0].n; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(sql(`SELECT COUNT(*) AS n FROM sessions WHERE id_hash='${"e".repeat(64)}'`)[0].n, 0, "purged");
  // A person keeps at most 10 sessions: the oldest end first.
  const caps = [];
  for (let i = 0; i < 11; i++) {   // give each session a distinct creation time, in order, so "oldest" is well defined
    const c = await googleSignIn("cap@org.test"); caps.push(c);
    const hc = createHash("sha256").update(c.session.split("=")[1]).digest("hex");
    sql(`UPDATE sessions SET created_at = strftime('%s','now') - 1000 + ${i} WHERE id_hash='${hc}'`);
  }
  assert.equal(sql("SELECT COUNT(*) AS n FROM sessions WHERE email='cap@org.test'")[0].n, 10);
  assert.equal((await req("/api/c/me", { cookie: caps[0].session })).j.signed_in, false, "the oldest session ended");
  assert.equal((await req("/api/c/me", { cookie: caps[10].session })).j.signed_in, true, "the newest is kept");
});

test("operator rights only through Cloudflare Access: a Google session never reaches the operator console", async () => {
  const s = await googleSignIn("ops@maintainer.test");
  const me = await req("/api/c/me", { cookie: s.session });
  assert.deepEqual([me.status, me.j.operator, me.j.via], [200, false, "google"], "same address, but not through the operator's seat");
  assert.equal((await req("/api/op/programs", { cookie: s.session })).status, 401);
  assert.equal((await req("/api/op/programs", { method: "POST", cookie: s.session, body: {} })).status, 401);
  assert.equal((await req("/api/op/programs", { token: OPS() })).status, 200, "Access identity: allowed");
  assert.equal((await req("/api/c/me", { token: OPS() })).j.operator, true);
  assert.equal((await req("/api/c/op/programs", { token: OPS() })).status, 404, "old operator path is gone");
});

test("a newcomer signed in with Google can only apply (pending, reviewed), never see a program", async () => {
  const s = await googleSignIn("newhost@community.test");
  const me = await req("/api/c/me", { cookie: s.session });
  assert.deepEqual([me.j.orgs, me.j.operator], [[], false]);
  for (const p of ["/api/c/crotona-test/dashboard", "/api/c/other-org/dashboard"]) assert.equal((await req(p, { cookie: s.session })).status, 403, p);
  assert.equal((await req("/api/op/programs", { cookie: s.session })).status, 401);
  const before = sql("SELECT COUNT(*) AS n FROM audit WHERE action='signin_google'")[0].n;
  await googleSignIn("another-newcomer@community.test");
  assert.equal(sql("SELECT COUNT(*) AS n FROM audit WHERE action='signin_google'")[0].n, before, "non-staff sign-ins do not write to the audit chain");
});

test("lead handover: one step, never without an admin, audited; pending programs keep their applicant as only admin", async () => {
  const L1 = jwt({ email: "lead1@hand.test" }), L2 = jwt({ email: "lead2@hand.test" });
  assert.equal((await req("/api/op/programs", { method: "POST", token: OPS(), body: { name: "Handover Test", slug: "hand-test", borough: "Queens",
    org_type: "faith", lead_email: "lead1@hand.test", status: "live", commitments_confirmed: true } })).status, 201);
  const H = (t, b) => req("/api/c/hand-test/coordinators/handover", { method: "POST", token: t, body: b });
  assert.equal((await H(L1, { email: "lead1@hand.test" })).j.error, "cannot_change_own_access");
  assert.equal((await H(L1, { email: "nope" })).j.error, "bad_email");
  assert.equal((await H(L1, { email: "lead2@hand.test", extra: 1 })).j.error, "unknown_field:extra");
  assert.equal((await H(L1, { email: "Lead2@Hand.test" })).status, 200);
  assert.deepEqual(sql("SELECT email, role FROM coordinators WHERE org_id=(SELECT id FROM orgs WHERE slug='hand-test') ORDER BY email"),
    [{ email: "lead1@hand.test", role: "coordinator" }, { email: "lead2@hand.test", role: "admin" }]);
  assert.equal((await H(L1, { email: "x@hand.test" })).j.error, "admin_only", "the former lead is now a coordinator");
  assert.match(sql("SELECT subject FROM audit WHERE action='lead_handover' ORDER BY seq DESC LIMIT 1")[0].subject,
    /^coord:[0-9a-f]{16}\|none->admin\|coord:[0-9a-f]{16}\|admin->coordinator$/);
  // The new lead may remove the old one; the program always keeps an admin.
  assert.equal((await req("/api/c/hand-test/coordinators/remove", { method: "POST", token: L2, body: { email: "lead1@hand.test" } })).status, 200);
  // Pending program: no handover before review.
  assert.equal((await req("/api/c/hb-two/coordinators/handover", { method: "POST", token: jwt({ email: "host@intake.test" }), body: { email: "z@hand.test" } })).j.error, "admin_after_review");
});

test("operator lead recovery: assign or replace a program's lead (live and pending), audited, never for declined or demo", async () => {
  const A = (slug, b, t = OPS()) => req(`/api/op/programs/${slug}/lead`, { method: "POST", token: t, body: b });
  assert.equal((await A("hand-test", { email: "lead3@hand.test" }, jwt({ email: "lead2@hand.test" }))).j.error, "operator_only");
  assert.equal((await A("hand-test", { email: "bad" })).j.error, "bad_email");
  assert.equal((await A("no-such-prog", { email: "a@b.test" })).status, 404);
  assert.equal((await A("demo-test", { email: "a@b.test" })).j.error, "demo_program");
  // Live, without replace: the new lead is added as an admin, the existing admin stays.
  let r = await A("hand-test", { email: "Lead3@Hand.test" });
  assert.deepEqual([r.status, r.j.lead, r.j.replaced], [200, "lead3@hand.test", false]);
  const roles = () => sql("SELECT email, role FROM coordinators WHERE org_id=(SELECT id FROM orgs WHERE slug='hand-test') ORDER BY email");
  assert.deepEqual(roles(), [{ email: "lead2@hand.test", role: "admin" }, { email: "lead3@hand.test", role: "admin" }]);
  // Live, with replace: every other admin steps down to coordinator; nobody is removed.
  r = await A("hand-test", { email: "lead3@hand.test", replace: true });
  assert.deepEqual(roles(), [{ email: "lead2@hand.test", role: "coordinator" }, { email: "lead3@hand.test", role: "admin" }]);
  assert.match(sql("SELECT actor, subject FROM audit WHERE action='lead_assigned' ORDER BY seq DESC LIMIT 1")[0].subject, /^lead:[0-9a-f]{16}\|replace:true$/);
  // Pending: the new lead also becomes the applicant of record and the only admin.
  r = await A("hb-two", { email: "newlead@intake.test" });
  assert.deepEqual([r.status, r.j.replaced], [200, true]);
  assert.equal(sql("SELECT applied_by FROM orgs WHERE slug='hb-two'")[0].applied_by, "newlead@intake.test");
  assert.deepEqual(sql("SELECT email, role FROM coordinators WHERE org_id=(SELECT id FROM orgs WHERE slug='hb-two') ORDER BY email"),
    [{ email: "newlead@intake.test", role: "admin" }], "a replaced applicant keeps no access to a pending program");
  assert.match(sql("SELECT subject FROM audit WHERE action='lead_assigned' ORDER BY seq DESC LIMIT 1")[0].subject, /\|replace:true\|previous_removed$/);
  // One pending program per lead still holds.
  assert.equal((await req("/api/op/programs", { method: "POST", token: OPS(), body: { name: "Other Pending", slug: "other-pending", borough: "Bronx",
    org_type: "faith", lead_email: "busy@intake.test", status: "pending", commitments_confirmed: true } })).status, 201);
  assert.equal((await A("hb-two", { email: "busy@intake.test" })).j.error, "application_pending");
  // Declined programs are approved first.
  assert.equal((await req("/api/op/programs/other-pending/decline", { method: "POST", token: OPS(), body: {} })).status, 200);
  assert.equal((await A("other-pending", { email: "a@b.test" })).j.error, "program_declined");
});

test("readiness reports Google sign-in configuration without secrets", async () => {
  const r = await req("/api/health/ready");
  assert.equal(r.j.checks.google_signin, true);
  // Leak check: neither configured value appears anywhere in the public readiness answer.
  const body = JSON.stringify(r.j);
  assert.equal(body.indexOf(GSECRET), -1, "no client secret");
  assert.equal(body.indexOf(GCLIENT), -1, "no client id");
});

test("an address is bound to the first Google account that used it; the operator's lead assignment releases it", async () => {
  assert.ok((await googleSignIn("boundlead@hand.test", { claims: { sub: "acct-A" } })).session);
  const other = await googleSignIn("boundlead@hand.test", { claims: { sub: "acct-B" } });
  assert.deepEqual([other.location, other.session], ["/c.html#signin=account", null], "same address, different Google account: refused");
  assert.ok((await googleSignIn("boundlead@hand.test", { claims: { sub: "acct-A" } })).session, "the bound account still works");
  assert.equal((await req("/api/op/programs/hand-test/lead", { method: "POST", token: OPS(), body: { email: "boundlead@hand.test" } })).status, 200);
  assert.ok((await googleSignIn("boundlead@hand.test", { claims: { sub: "acct-B" } })).session, "after operator recovery the new account binds");
});

test("staff actions through a Google session: handover and pending rules apply exactly as with Access", async () => {
  const s3 = await googleSignIn("lead3@hand.test");
  assert.equal((await req("/api/c/hand-test/coordinators/handover", { method: "POST", cookie: s3.session, body: { email: "lead2@hand.test" }, headers: { origin: "https://evil.example" } })).status, 403, "cross-site handover refused");
  assert.equal((await req("/api/c/hand-test/coordinators/handover", { method: "POST", cookie: s3.session, body: { email: "lead2@hand.test" } })).status, 200);
  const roles = sql("SELECT email, role FROM coordinators WHERE org_id=(SELECT id FROM orgs WHERE slug='hand-test') AND email IN ('lead2@hand.test','lead3@hand.test') ORDER BY email");
  assert.deepEqual(roles, [{ email: "lead2@hand.test", role: "admin" }, { email: "lead3@hand.test", role: "coordinator" }]);
  const sp = await googleSignIn("newlead@intake.test");
  assert.equal((await req("/api/c/hb-two/coordinators", { method: "POST", cookie: sp.session, body: { email: "x@intake.test", role: "admin" } })).j.error, "admin_after_review");
  assert.equal((await req("/api/c/hb-two/coordinators/handover", { method: "POST", cookie: sp.session, body: { email: "x@intake.test" } })).j.error, "admin_after_review");
  // With both an Access token and a session cookie (migration period), the Access identity is the one used.
  const both = await req("/api/c/me", { token: ADMIN(), cookie: sp.session });
  assert.deepEqual([both.j.email, both.j.via], ["admin@org.test", "access"]);
});

test("the last admin cannot be removed or demoted, checked inside the write", async () => {
  const L2 = jwt({ email: "lead2@hand.test" });
  const admins = () => sql("SELECT COUNT(*) AS n FROM coordinators WHERE org_id=(SELECT id FROM orgs WHERE slug='hand-test') AND role='admin'")[0].n;
  assert.equal((await req("/api/c/hand-test/coordinators/remove", { method: "POST", token: L2, body: { email: "boundlead@hand.test" } })).status, 200);
  assert.equal((await req("/api/c/hand-test/coordinators", { method: "POST", token: L2, body: { email: "co@hand.test", role: "admin" } })).status, 200);
  assert.equal(admins(), 2, "exactly two admins before the race");
  const [a, b] = await Promise.all([
    req("/api/c/hand-test/coordinators/remove", { method: "POST", token: L2, body: { email: "co@hand.test" } }),
    req("/api/c/hand-test/coordinators/remove", { method: "POST", token: jwt({ email: "co@hand.test" }), body: { email: "lead2@hand.test" } }),
  ]);
  assert.ok(admins() >= 1, `never zero admins (statuses ${a.status}/${b.status})`);
});

test("production defaults: invite-only programs, staff pages ignore Access tokens, '//' refused, test settings flagged", async () => {
  await stopServer(); writeVars([`DATA_KEY=${KEY2}`], { JOIN_MODE: "", ACCESS_FOR_STAFF: "", WWU_TEST: "" }); await startServer();
  assert.equal((await req("/api/c/crotona-test/dashboard", { token: ADMIN() })).status, 401, "an Access token is not a staff identity on the public staff API");
  assert.equal((await req("/api/c/me", { token: OPS() })).j.signed_in, false);
  assert.equal((await req("/api/op/programs", { token: OPS() })).status, 200, "the operator console still uses Access");
  const s = await googleSignIn("invited-not@community.test");
  const me = await req("/api/c/me", { cookie: s.session });
  assert.deepEqual([me.j.signed_in, me.j.join_open], [true, false]);
  assert.equal((await req("/api/c/join", { method: "POST", cookie: s.session, body: joinBody({ slug: "invite-only-try" }) })).j.error, "join_by_invitation");
  assert.equal(sql("SELECT COUNT(*) AS n FROM orgs WHERE slug='invite-only-try'")[0].n, 0);
  assert.ok((await req("/api/c/crotona-test/dashboard", { cookie: (await googleSignIn("admin@org.test")).session })).status === 200, "staff sign in with Google");
  for (const p of ["/api//op/programs", "/api/op//programs", "//api/op/programs"]) assert.equal((await req(p, { token: OPS() })).status, 404, p);
  const ready = await req("/api/health/ready");
  assert.equal(ready.status, 503); assert.ok(ready.j.problems.includes("test_overrides_set"), "test-only key overrides are flagged outside the test suite");
  assert.equal(ready.j.checks.self_serve_signup, false);
});

// ── Deploy verification (scripts/verify-deploy.mjs): the same tool the operator runs against production after a deploy ──
test("verify-deploy: _headers rules, the HSTS floor and the sign-in layout verdicts", async () => {
  const vd = await import("../scripts/verify-deploy.mjs");
  const rules = vd.parseHeadersFile(readFileSync("public/_headers", "utf8"));
  assert.equal(vd.expectedHeaders(rules, "/c.html").get("cache-control"), "no-store, no-transform", "! detaches, then the path value applies");
  assert.match(vd.expectedHeaders(rules, "/").get("cache-control"), /no-transform/);
  assert.match(vd.expectedHeaders(rules, "/").get("content-security-policy"), /require-trusted-types-for 'script'/);
  assert.equal(vd.hstsMaxAge("max-age=15552000"), 15552000);
  const exp = new Map([["strict-transport-security", "max-age=63072000; includeSubDomains"]]);
  assert.equal(vd.compareHeaders(exp, new Headers({ "strict-transport-security": "max-age=15552000" })).problems.length, 1, "under one year fails");
  const yr = vd.compareHeaders(exp, new Headers({ "strict-transport-security": "max-age=31536000" }));
  assert.deepEqual([yr.problems.length, yr.notes.length], [0, 1], "one year passes, with a note that the edge value differs");
  assert.ok(vd.isStaffPath("/c.html") && vd.isStaffPath("/api/c/me") && !vd.isStaffPath("/contact"));
  assert.ok(vd.isOperatorPath("/op") && vd.isOperatorPath("/api/op/programs") && !vd.isOperatorPath("/open"));

  // Simulated edge: the local build, except Cloudflare Access in front of the staff page and API, and (second run) an
  // operator API that answers anonymously. Only verdicts are asserted; no network.
  const gate = (u) => new Response(null, { status: 302, headers: { location: `https://team.cloudflareaccess.com/cdn-cgi/access/login/${u.host}` } });
  const local = (u) => fetch(BASE + u.pathname + u.search, { redirect: "manual" });
  const edge = (opApi) => async (url) => { const u = new URL(url);
    if (vd.isStaffPath(u.pathname)) return gate(u);
    if (u.pathname === "/api/op/programs") return opApi(u);
    return local(u); };
  const first = await vd.verify("https://walk.example.org", "public", { fetchImpl: edge(local) });
  const byName = (r, n) => r.checks.find((c) => c.name.startsWith(n));
  assert.equal(byName(first, "/c.html").state, "fail", "staff page behind Access fails");
  assert.equal(byName(first, "/api/c/me").state, "fail", "staff API behind Access fails");
  assert.equal(byName(first, "/api/op/programs").state, "pass", "Worker refusal (401 access_required) passes with a note");
  const open = await vd.verify("https://walk.example.org", "public", { fetchImpl: edge(() => new Response("{}", { status: 200 })) });
  assert.equal(byName(open, "/api/op/programs").state, "fail", "an operator API answering anonymously always fails");
  const gatedOp = await vd.verify("https://walk.example.org", "public", { fetchImpl: edge(gate) });
  assert.equal(byName(gatedOp, "/api/op/programs").state, "pass", "Access in front of the operator API passes");
});

test("verify-deploy: the local build matches this checkout byte for byte, and tampering is caught", () => {
  const run = (dir) => spawnSync(process.execPath, ["scripts/verify-deploy.mjs", BASE, "--public-dir", dir], { encoding: "utf8", timeout: 120000 });
  const good = run("public");
  assert.equal(good.status, 0, `expected a clean match:\n${good.stdout.split("\n").filter((l) => !l.startsWith("PASS")).join("\n")}`);
  assert.equal(JSON.parse(good.stdout.trim().split("\n").pop()).failed, 0);
  // A checkout that differs from what is served: one changed stylesheet byte and a weakened CSP promise.
  const dir = mkdtempSync(pjoin(tmpdir(), "wwu-verify-"));
  try {
    cpSync("public", dir, { recursive: true });
    appendFileSync(pjoin(dir, "app.css"), "\n");
    writeFileSync(pjoin(dir, "_headers"), readFileSync(pjoin(dir, "_headers"), "utf8").replace("trusted-types wwu-sw", "trusted-types other"));
    const bad = run(dir);
    assert.equal(bad.status, 1, "drift exits 1");
    assert.match(bad.stdout, /FAIL\s+\/app\.css\s+content differs/);
    assert.match(bad.stdout, /content-security-policy is ".*trusted-types wwu-sw" \(expected ".*trusted-types other"\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

