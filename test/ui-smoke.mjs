// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Savvy Solution Pros LLC. Walk With Us — see NOTICE.
// Browser smoke test: renders the family page in every language (light + dark, phone viewport) and the volunteer and
// coordinator pages, against the real Worker. Fails on any JS error, any literal "null"/"undefined" in the page, a
// missing 911 link, a wrong text direction, or reversed phone numbers in RTL languages.
// Run: npm run test:ui   (Playwright is a pinned devDependency; first time: `npx playwright install --with-deps chromium`)
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync, openSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

process.env.CI = "1"; process.env.WRANGLER_SEND_METRICS = "false";
const require = createRequire(import.meta.url);
// ENGINE selects the browser engine: chromium (default), webkit (Safari / every iOS browser) or firefox.
const ENGINE = process.env.ENGINE || "chromium";
let pw;
try { pw = require("playwright"); }
catch { pw = createRequire("/opt/node22/lib/node_modules/")("playwright"); }
const chromium = pw[ENGINE];
if (!chromium) throw new Error("unknown ENGINE " + ENGINE);
// WebKit applies the CSP's upgrade-insecure-requests even to 127.0.0.1 (Chromium and Firefox exempt loopback), so the
// WebKit run serves the app over local HTTPS, exactly as production does. The dev server's certificate is self-signed, so
// only the Playwright contexts that talk to this loopback server accept it; Node's own TLS validation is never changed.
const PROTO = ENGINE === "webkit" ? "https" : "http";
const P = ".wrangler/ui-smoke", PORT = 8803, B = `${PROTO}://127.0.0.1:${PORT}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
rmSync(P, { recursive: true, force: true }); mkdirSync(".wrangler", { recursive: true });
writeFileSync(".dev.vars", [`DATA_KEY=${randomBytes(32).toString("base64")}`, `HMAC_KEY=${randomBytes(32).toString("base64")}`,
  "ACCESS_TEAM_DOMAIN=t.cloudflareaccess.com", "ACCESS_AUD=a", "OPERATOR_EMAILS=ops@demo.test", "GOOGLE_CLIENT_ID=wwu-ui-test-client-id", "GOOGLE_CLIENT_SECRET=ui-test-secret", "JOIN_MODE=open", "ACCESS_FOR_STAFF=1", "WWU_TEST=1", `ACCESS_JWKS_JSON=${JSON.stringify({ keys: [{ ...jwk, kid: "k", alg: "RS256" }] })}`].join("\n") + "\n");
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "walkwithus", "--local", "--persist-to", P], { stdio: "ignore" });
// A closure two days out: every family-page language must render the closure list, and that day must offer no times.
const CLOSED_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(Date.now() + 2 * 86400000));
const win = [0, 1, 2, 3, 4, 5, 6].flatMap((d) => [`(1,1,${d},450,525)`, `(1,1,${d},870,945)`, `(1,2,${d},0,1440)`]).join(",");
execFileSync("npx", ["wrangler", "d1", "execute", "walkwithus", "--local", "--persist-to", P, "--command",
  `INSERT INTO orgs (id,slug,name,borough,public_phone,demo) VALUES (1,'demo','Demo Program','Bronx','(718) 555-0100',1);
   INSERT INTO corners (id,org_id,label,cross_streets,lat,lon) VALUES (1,1,'Corner A','Example Ave & 1st St',40.84,-73.89),(2,1,'Corner B','Example Ave & 2nd St',40.841,-73.891);
   INSERT INTO windows (org_id,corner_id,dow,start_min,end_min) VALUES ${win};
   INSERT INTO coordinators (email,org_id,role) VALUES ('lead@demo.test',1,'admin'), ('coord@demo.test',1,'coordinator');
   INSERT INTO closures (org_id,day,reason) VALUES (1,'${CLOSED_DAY}','holiday');`], { stdio: "ignore" });
const LOGFD = openSync(".wrangler/ui-smoke.log", "w");
const proc = spawn("npx", ["wrangler", "dev", "--local", "--port", String(PORT), "--persist-to", P, "--ip", "127.0.0.1", "--local-protocol", PROTO],
  { stdio: ["ignore", LOGFD, LOGFD], detached: true });
const stop = () => { try { process.kill(-proc.pid, "SIGTERM"); } catch {} rmSync(".dev.vars", { force: true }); };
process.on("exit", stop);
{ // wait for the dev server through a Playwright request context scoped to this loopback origin
  const probe = await pw.request.newContext({ baseURL: B, ignoreHTTPSErrors: PROTO === "https" });
  for (let i = 0; i < 90; i++) { try { if ((await probe.get("/api/health")).ok()) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  await probe.dispose();
}

const b64u = (x) => Buffer.from(x).toString("base64url");
const tok = (email) => { const h = b64u(JSON.stringify({ alg: "RS256", kid: "k" })), p = b64u(JSON.stringify({ iss: "https://t.cloudflareaccess.com", aud: ["a"], email, exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `${h}.${p}.${b64u(sign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey))}`; };

const { META } = await import(new URL("../public/js/strings.js", import.meta.url));
const browser = await chromium.launch();
{ const nc = browser.newContext.bind(browser); browser.newContext = (o = {}) => nc({ ...o, ignoreHTTPSErrors: PROTO === "https" }); }
const failures = [];
// WebKit 27 (Playwright >= 1.64) reports the styling of its own <select> and <option> controls as a CSP "style-src-attr"
// violation, attributed to the HTML or to the script that inserted the control. By message and source that is
// indistinguishable from a real inline style attribute, so it is set aside ONLY on WebKit, ONLY for style-src-attr, and
// ONLY because check() first proves the page's DOM holds no style attribute at all (a blocked attribute stays in the
// DOM, so a real one is still caught). Chromium reports no such violation and stays fully strict, and every other CSP
// directive (style-src-elem, script-src, connect-src, ...) still fails on both engines.
const CSP_STYLE_MSG = /^Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive/;
function webkitSelectCsp(msg, cspv) {
  return ENGINE === "webkit" && CSP_STYLE_MSG.test(msg) && cspv.length > 0 && cspv.every((v) => v.d === "style-src-attr" && v.blocked === "inline");
}
async function check(label, ctxOpts, url, assertions) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...ctxOpts.ctx });
  if (ctxOpts.lang) await ctx.addInitScript((x) => { try { localStorage.setItem("wwu.lang", x); } catch {} }, ctxOpts.lang);
  // Record every Content-Security-Policy violation with its directive and source, so CSP findings are exact, not guessed.
  await ctx.addInitScript(() => { window.__cspv = []; document.addEventListener("securitypolicyviolation",
    (e) => window.__cspv.push({ d: e.violatedDirective, src: e.sourceFile, blocked: e.blockedURI })); });
  const pg = await ctx.newPage(); const errs = [];
  pg.on("pageerror", (e) => errs.push(e.message)); pg.on("console", (m) => m.type() === "error" && errs.push(m.text()));
  try {
    await pg.goto(url); await pg.waitForSelector(ctxOpts.ready, { timeout: 15000 });
    const text = await pg.evaluate(() => document.body.innerText);
    // Every engine: the page's own DOM never carries an inline style attribute (the CSP forbids them; CSSOM is used instead).
    assert.equal(await pg.evaluate(() => document.querySelectorAll("[style]").length), 0, "inline style attribute in the page");
    const cspv = await pg.evaluate(() => window.__cspv || []);
    assert.deepEqual(errs.filter((m) => !webkitSelectCsp(m, cspv)), [], "JS errors");
    assert.ok(!/\bnull\b|\bundefined\b|\[object Object\]/.test(text), "literal null/undefined in page");
    await assertions(pg, text);
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); await pg.screenshot({ path: `.wrangler/ui-fail-${label.replace(/\W+/g, "_")}.png` }).catch(() => {}); }
  await ctx.close();
}

for (const [code, m] of Object.entries(META)) for (const scheme of ["light", "dark"]) {
  await check(`family ${code} ${scheme}`, { lang: code, ctx: { colorScheme: scheme }, ready: "#wh" }, B + "/?o=demo", async (pg, text) => {
    assert.equal(await pg.evaluate(() => document.documentElement.dir), m.dir);
    assert.equal(await pg.evaluate(() => document.documentElement.lang), code);
    assert.ok(await pg.$('a[href="tel:911"]'), "911 link");
    assert.ok(await pg.$('a[href="tel:18005778477"]'), "tips link");
    assert.ok(/1-800-577-TIPS/.test(text), "tips number in logical order");
    // Each emergency button must read as one phrase with its spaces intact ("Call 911", not "Call911").
    for (const id of ["sos911", "sostips", "soscrisis"]) {
      const t = (await pg.$eval("#" + id, (n) => n.innerText)).trim();   // WebKit appends a trailing line break
      // Engines differ in whether innerText keeps bidi isolates (Firefox drops them), so strip them and look at the
      // character right before the first digit: a space, a full-width colon (Chinese), or nothing (number first).
      const plain = t.replace(/[\u2066-\u2069]/g, ""), at = plain.search(/[0-9]/), before = at > 0 ? plain[at - 1] : "";
      assert.ok(!/\n/.test(t) && at >= 0 && (before === "" || /[\s\uFF1A]/.test(before)), `${id} lost the space before its number: ${JSON.stringify(t)}`);
    }
    assert.equal((await pg.$$(".corner")).length, 2);
    assert.ok((await pg.$$("#w-lang option")).length >= 14, "call languages");
    if (!m.reviewed) assert.ok(await pg.isVisible("#draftnote"), "machine-translation notice shown");
  });
}
await check("volunteer page", { ready: "h1" }, B + "/v.html", async (pg, text) => { assert.ok(/coordinator/i.test(text)); assert.ok(await pg.$('a[href="tel:911"]')); });
for (const who of ["lead@demo.test", "coord@demo.test"]) {
  await check(`coordinator ${who}`, { ctx: { viewport: { width: 1100, height: 900 }, extraHTTPHeaders: { "cf-access-jwt-assertion": tok(who) } }, ready: "text=Program status" },
    B + "/c.html?o=demo", async (pg, text) => { assert.equal(/Admin/.test(text), who.startsWith("lead"), "admin section only for admins"); });
}
// Closure day: listed for families, and choosing it offers no times.
await check("closure day shown and not bookable", { ctx: {}, ready: "#wh" }, B + "/?o=demo", async (pg, text) => {
  assert.ok(await pg.isVisible('[role="note"]'), "closure list visible");
  assert.ok(/School holiday/.test(text));
  await pg.fill("#w-date", CLOSED_DAY); await pg.dispatchEvent("#w-date", "change");
  assert.deepEqual(await pg.$$eval("#w-time option", (o) => o.map((x) => [x.value, x.textContent])), [["", "No adults on the corners that day. Choose another date."]]);
});
// A new program lead: signs in, sees the sign-up form, submits, lands on the pending dashboard.
await check("new lead signs up and sees the pending dashboard", { ctx: { viewport: { width: 1100, height: 900 }, extraHTTPHeaders: { "cf-access-jwt-assertion": tok("new@lead.test") } }, ready: "#jh" },
  B + "/c.html", async (pg) => {
    await pg.fill("#j-name", "Hunts Point Walkers");
    assert.equal(await pg.inputValue("#j-slug"), "hunts-point-walkers", "web address suggested from the name");
    for (const k of ["ack_lead", "ack_meet_in_person", "ack_rule_of_two", "ack_not_emergency", "ack_coverage"]) await pg.check("#" + k);
    await pg.click("text=Submit for review");
    await pg.waitForSelector("text=Waiting for review", { timeout: 15000 });
    assert.match(pg.url(), /\?o=hunts-point-walkers$/);
    assert.ok(await pg.isVisible("text=Add the NYC Public Schools 2026-27 days off"));
  });
// The operator sees it waiting, first.
await check("operator review lists the pending program", { ctx: { viewport: { width: 1100, height: 900 }, extraHTTPHeaders: { "cf-access-jwt-assertion": tok("ops@demo.test") } }, ready: "#oph" },
  B + "/op.html", async (pg, text) => {
    assert.ok(/Program review \(1 waiting\)/.test(text));
    assert.ok(/Hunts Point Walkers/.test(text) && /new@lead\.test/.test(text));
    assert.ok(await pg.isVisible("text=Assign or replace the lead"), "lead recovery offered");
  });
// The operator's staff page links to the console and does not offer the self-serve sign-up form.
await check("operator staff page: console link, no self-serve form", { ctx: { viewport: { width: 1100, height: 900 }, extraHTTPHeaders: { "cf-access-jwt-assertion": tok("ops@demo.test") } }, ready: 'a[href="/op.html"]' },
  B + "/c.html", async (pg) => { assert.equal(await pg.locator("#jh").count(), 0, "no 'Start a program' form for the operator"); });
// Signed out: program staff see Google sign-in; volunteers are pointed to their own link.
await check("signed-out staff page offers Google sign-in", { ctx: { viewport: { width: 1100, height: 900 } }, ready: "#sh" },
  B + "/c.html", async (pg, text) => {
    assert.equal(await pg.locator('a[href="/api/auth/google/start"]').count(), 1, "Sign in with Google link");
    assert.ok(/check-in link/.test(text));
  });
// Demo program: the walk form submits, shows the "nothing was saved" note, and stores nothing.
await check("demo walk request shows 'nothing saved'", { ctx: {}, ready: "#wh" }, B + "/?o=demo", async (pg) => {
  await pg.fill("#w-cb", "(718) 555-0123"); await pg.check("#w-consent"); await pg.click("form button[type=submit]");
  await pg.waitForSelector("form .result.ok .demo-note", { timeout: 10000 });
});
// Home page: with only the demo program, "/" must stay on an honest landing page (no redirect into the demo).
for (const [code, dir] of [["en", "ltr"], ["es", "ltr"], ["ar", "rtl"]]) {
  await check(`home landing ${code}`, { lang: code, ctx: {}, ready: "#hh" }, B + "/", async (pg, text) => {
    assert.equal(new URL(pg.url()).search, "", "redirected away from /");
    assert.equal(await pg.evaluate(() => document.documentElement.dir), dir);
    assert.ok(await pg.$('a[href="?o=demo"]'), "demo link");
    assert.ok(await pg.$('a[href^="mailto:"]'), "organizations contact");
    assert.ok(await pg.$('a[href="tel:911"]'), "911 link");
    assert.ok(await pg.isVisible('#content [role="status"]'), "no-program-yet notice");
  });
}
// Accessibility (WCAG 2.2 AA + best practice) with axe-core, and reflow at 320 CSS px (WCAG 1.4.10), light and dark, LTR and RTL.
{
  const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
  for (const [page, path, ready] of [["home", "/", "#hh"], ["family", "/?o=demo", "#wh"], ["volunteer", "/v.html", "h1"], ["privacy", "/privacy", "h1"]])
    for (const scheme of ["light", "dark"]) for (const lang of ["en", "ar"]) {
      const label = `a11y ${page} ${lang} ${scheme}`;
      // bypassCSP only lets the test inject axe; the page itself runs under its real CSP.
      const ctx = await browser.newContext({ viewport: { width: 320, height: 700 }, colorScheme: scheme, bypassCSP: true });
      await ctx.addInitScript((x) => { try { localStorage.setItem("wwu.lang", x); } catch {} }, lang);
      const pg = await ctx.newPage();
      try {
        await pg.goto(B + path); await pg.waitForSelector(ready, { timeout: 15000 });
        assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal scroll at 320 px");
        // Evaluated through Playwright's debugger channel, not a <script> element: the page enforces Trusted Types, and
        // WebKit keeps enforcing them even with bypassCSP, so an injected script tag would be (rightly) refused.
        await pg.evaluate(AXE);
        const v = await pg.evaluate(async () => (await axe.run(document, { runOnly: { type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] } })).violations.map((x) => `${x.id}(${x.nodes.length})`));
        assert.deepEqual(v, [], "axe violations");
        console.log("ok  ", label);
      } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); }
      await ctx.close();
    }
}
// Now add a real program that has no approved adults yet (inserted while the server runs, after the home-page checks).
execFileSync("npx", ["wrangler", "d1", "execute", "walkwithus", "--local", "--persist-to", P, "--command",
  `INSERT INTO orgs (id,slug,name,borough) VALUES (20,'notready','Not Ready Program','Queens');
   INSERT INTO corners (id,org_id,label,cross_streets,lat,lon) VALUES (30,20,'Corner N','Example Rd & 3rd St',40.75,-73.85);
   INSERT INTO windows (org_id,corner_id,dow,start_min,end_min) VALUES ${[0, 1, 2, 3, 4, 5, 6].map((d) => `(20,30,${d},0,1440)`).join(",")};`], { stdio: "ignore" });
// A real program without two approved adults: the walk form is replaced by an honest notice; the volunteer form stays.
await check("not-ready program hides the walk form", { ctx: {}, ready: "#wh" }, B + "/?o=notready", async (pg) => {
  assert.equal(await pg.$("#w-cb"), null, "walk form must not render");
  assert.ok(await pg.isVisible('section [role="status"]'));
  assert.ok(await pg.$("#v-name"), "volunteer form still available");
});
// With exactly one real program, "/" opens it directly (the demo never counts as a program).
await check("home opens the single real program", { ctx: {}, ready: "#v-name" }, B + "/", async (pg) => {
  assert.equal(new URL(pg.url()).search, "?o=notready");
});
// A crafted ?o= value must never turn into an API request outside /api/o/<valid-slug> or /api/c/<valid-slug>.
for (const [label, url] of [["family page rejects crafted org slug", "/?o=..%2F..%2Fhealth"], ["coordinator page rejects crafted org slug", "/c.html?o=demo%2Fvolunteers%2F1%2Fsuspend"]]) {
  const ctx = await browser.newContext({ extraHTTPHeaders: { "cf-access-jwt-assertion": tok("lead@demo.test") } });
  const pg = await ctx.newPage(); const hits = [];
  pg.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) hits.push(u.pathname); });
  try {
    await pg.goto(B + url); await pg.waitForLoadState("networkidle");
    const bad = hits.filter((h) => !/^\/api\/(orgs|o\/(demo|notready)|c\/me|c\/demo\/dashboard)$/.test(h));
    assert.ok(hits.length > 0, "page made no API calls");
    assert.deepEqual(bad, [], "unexpected API paths: " + bad.join(", "));
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); }
  await ctx.close();
}
// A program that does not exist, or is pending or declined, answers 404 no_org. Families must see a plain message, the way
// back to the program list and 911, never a raw error code or a stray "null" (both were live in 1.4.0).
await (async () => {
  const label = "unknown program shows a plain message";
  const ctx = await browser.newContext(); const pg = await ctx.newPage();
  try {
    await pg.goto(B + "/?o=no-such-program"); await pg.waitForLoadState("networkidle");
    const text = await pg.locator("#content").innerText();
    assert.match(text, /isn't available/, "plain message missing: " + text);
    assert.doesNotMatch(text, /no_org|\bnull\b|Something went wrong/, "raw error shown: " + text);
    assert.equal(await pg.locator('#content a[href="/"]').count(), 1, "no link back to the program list");
    assert.ok(await pg.locator('a[href="tel:911"]').count() >= 1, "911 link missing");
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); }
  await ctx.close();
})();
// After the last slot of the day (20:00 NY), the walk form must move to the next day with open times instead of showing an empty list.
await (async () => {
  const label = "walk form skips a day with no times left";
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pg = await ctx.newPage();
  try {
    await pg.clock.setFixedTime(new Date("2026-10-30T20:00:00-04:00"));
    await pg.goto(B + "/?o=demo"); await pg.waitForSelector("#wh");
    const r = await pg.evaluate(() => ({ date: document.getElementById("w-date").value,
      first: [...document.querySelectorAll("#w-time option")].map((o) => o.value)[0] }));
    assert.deepEqual(r, { date: "2026-10-31", first: "07:30" });
    // The emergency tip number must render on one line.
    const lines = await pg.$eval("#sostips .nowrap", (n) => n.getClientRects().length);
    assert.equal(lines, 1, "tip number wrapped");
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); }
  await ctx.close();
})();
// Cloudflare's bot check (cf-mitigated: challenge, HTML body) on an API call: the family sees a translated reload
// instruction, a working reload button and 911, never a raw "HTTP 403".
await (async () => {
  const label = "edge challenge shows reload and 911";
  // Service workers are blocked so page.route sees the request (Playwright cannot route requests a service worker makes).
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await ctx.addInitScript(() => { try { localStorage.setItem("wwu.lang", "es"); } catch {} });
  const pg = await ctx.newPage();
  // The walk form's own result box (the hidden offline banner also carries .result.err).
  const BOX = "form:has(#w-cb) .result.err"; let step = "route";
  try {
    await pg.route("**/api/o/demo/walk", (r) => r.fulfill({ status: 403, contentType: "text/html",
      headers: { "cf-mitigated": "challenge" }, body: "<!DOCTYPE html><title>Just a moment...</title>" }));
    step = "load"; await pg.goto(B + "/?o=demo"); await pg.waitForSelector("#wh");
    await pg.fill("#w-cb", "(718) 555-0100"); await pg.check("#w-consent");
    await pg.click("form:has(#w-cb) button[type=submit]");
    step = "error box"; await pg.waitForSelector(BOX);
    const s = await pg.$eval(BOX, (n) => ({ text: n.textContent, has911: !!n.querySelector('a[href="tel:911"]'),
      reload: [...n.querySelectorAll("button")].map((b) => b.textContent) }));
    assert.ok(s.text.includes("verificación de seguridad"), "translated message: " + s.text);
    assert.ok(!/HTTP 403/.test(s.text), "raw status leaked");
    assert.ok(s.has911, "911 link"); assert.deepEqual(s.reload, ["Recargar la página"]);
    step = "reload"; await pg.unroute("**/api/o/demo/walk");
    await Promise.all([pg.waitForEvent("load"), pg.click(BOX + " button")]);
    await pg.waitForSelector("#wh");
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "[" + step + "] —", e.message.split("\n")[0]); }
  await ctx.close();
})();
// Offline: after one visit, the shell, the 911 link and the last schedule still render with no network.
// Runs on Chromium only: Playwright's offline emulation with an active service worker fails inside its own WebKit build
// ("internal error") and times out in Firefox, so on those engines it would test the harness, not the app.
if (ENGINE !== "chromium") console.log("skip offline after first visit (offline emulation with service workers is Chromium-only in Playwright)");
else await (async () => {
  const label = "offline after first visit";
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pg = await ctx.newPage();
  try {
    await pg.goto(B + "/?o=demo"); await pg.waitForSelector("#wh");
    const ready = await pg.evaluate(() => Promise.race([navigator.serviceWorker.ready.then(() => "ready"), new Promise((r) => setTimeout(() => r("timeout"), 15000))]));
    assert.equal(ready, "ready", "service worker installs");
    await pg.reload(); await pg.waitForSelector("#wh");
    await ctx.setOffline(true); await pg.reload(); await pg.waitForSelector("#wh", { timeout: 10000 });
    const s = await pg.evaluate(() => ({ has911: !!document.querySelector('a[href="tel:911"]'), banner: !document.getElementById("offline").hidden, corners: document.querySelectorAll(".corner").length }));
    assert.deepEqual(s, { has911: true, banner: true, corners: 2 });
    console.log("ok  ", label);
  } catch (e) { failures.push(label); console.log("FAIL", label, "—", e.message.split("\n")[0]); }
  await ctx.close();
})();
await browser.close();
stop();
console.log(failures.length ? `\n${failures.length} FAILED (${ENGINE})` : `\nALL UI CHECKS PASSED (${ENGINE})`);
process.exit(failures.length ? 1 : 0);
