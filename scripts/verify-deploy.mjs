#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Savvy Solution Pros LLC. Walk With Us — see NOTICE.
// Deploy verification: proves a live deployment serves exactly this checkout. Every public file is compared byte for byte
// (SHA-256), every response is checked against the security headers public/_headers promises (applied the way the edge
// applies them, "! Name" detaches included), HSTS must last at least one year, and the API must report healthy.
// It also checks the 1.5 sign-in layout from outside: program-staff pages must not sit behind Cloudflare Access (staff use
// Google), and the operator API must never answer an anonymous request. Only same-site redirects are followed; a redirect
// to Cloudflare Access is reported as GATE, not as content. Read-only; anonymous GETs to public paths only.
// Usage: node scripts/verify-deploy.mjs https://walk.example.org [--public-dir public]
// Exit 0 = the deployment matches; 1 = drift found; 2 = usage error.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** One year: the floor OWASP recommends and the HSTS preload list requires. */
export const HSTS_MIN_SECONDS = 31536000;
const NOT_SERVED = new Set(["_headers", "_redirects", "_routes.json"]);

/** Parse Cloudflare's _headers format: a path pattern line, then indented "Name: value" or "! Name" lines. */
export function parseHeadersFile(text) {
  const rules = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (!/^\s/.test(raw)) { cur = { pattern: line, set: [], detach: [] }; rules.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith("!")) { cur.detach.push(line.slice(1).trim().toLowerCase()); continue; }
    const i = line.indexOf(":");
    if (i > 0) cur.set.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
  }
  return rules;
}

const toRegExp = (pattern) => new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");

/** Headers the edge should send for a path: matching rules in file order; "!" removes earlier values; repeats join with ", ". */
export function expectedHeaders(rules, pathname) {
  const out = new Map();
  for (const r of rules) {
    if (!toRegExp(r.pattern).test(pathname)) continue;
    for (const name of r.detach) out.delete(name);
    for (const [name, value] of r.set) out.set(name, out.has(name) ? `${out.get(name)}, ${value}` : value);
  }
  return out;
}

export const hstsMaxAge = (v) => { const m = /max-age\s*=\s*"?(\d+)/i.exec(v || ""); return m ? Number(m[1]) : null; };
const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

/** Compare promised headers with a response's. HSTS gets a floor, not equality: the edge may legitimately rewrite it. */
export function compareHeaders(expected, actual) {
  const problems = [], notes = [];
  for (const [name, want] of expected) {
    const got = actual.get(name);
    if (name === "strict-transport-security") {
      const age = hstsMaxAge(got);
      if (age === null) problems.push(`${name} missing (repository sends "${want}")`);
      else if (age < HSTS_MIN_SECONDS) problems.push(`${name} max-age=${age} is under one year (${HSTS_MIN_SECONDS}); repository sends "${want}". Something at the edge replaces it: see docs/DEPLOY.md, section 8`);
      else if (norm(got) !== norm(want)) notes.push(`${name} at the edge is "${norm(got)}" (repository: "${want}")`);
      continue;
    }
    if (got === null || got === undefined) problems.push(`${name} missing (expected "${want}")`);
    else if (norm(got) !== norm(want)) problems.push(`${name} is "${norm(got)}" (expected "${want}")`);
  }
  return { problems, notes };
}

/** Every file the deployment should serve, as [url path, absolute path]. */
export function listAssets(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (!name.startsWith(".") && !NOT_SERVED.has(name)) out.push(["/" + relative(dir, p).split(sep).join("/"), p]);
    }
  };
  walk(dir);
  return out;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Explain a refusal: Cloudflare marks its own challenges with cf-mitigated. */
const who = (r) => (r.headers.get("cf-mitigated") ? ` (Cloudflare ${r.headers.get("cf-mitigated")})` : "");

const ACCESS_HOST = /(^|\.)cloudflareaccess\.com$/i, ACCESS_PATH = /^\/cdn-cgi\/access\//;
/** Pages and APIs program staff reach with Google in 1.5; an Access gate in front of them locks staff out. */
export const isStaffPath = (p) => p === "/c" || p === "/c.html" || p.startsWith("/api/c/");
/** The operator console, which docs/DEPLOY.md section 3a puts behind Access. */
export const isOperatorPath = (p) => p === "/op" || p === "/op.html" || p.startsWith("/api/op/");

export async function verify(base, publicDir = "public", { fetchImpl = fetch, log = () => {} } = {}) {
  const rules = parseHeadersFile(readFileSync(join(publicDir, "_headers"), "utf8"));
  const nonce = randomUUID().slice(0, 8);
  const checks = [];
  /** state: pass | fail | gate (behind Cloudflare Access, as documented: not verifiable anonymously). */
  const record = (name, state, detail = "", notes = []) => { checks.push({ name, state, detail, notes }); log(state, name, detail, notes); };

  /** GET with manual redirects: same-site hops are followed; Access or off-site redirects stop and are reported. */
  async function get(path) {
    let url = new URL(`${base}${path}${path.includes("?") ? "&" : "?"}verify=${nonce}`);
    for (let hop = 0; hop < 5; hop++) {
      const r = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(15000), headers: { "user-agent": "walkwithus-verify-deploy/1.0" } });
      const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
      if (!loc) return { r, url };
      const next = new URL(loc, url);
      if (ACCESS_HOST.test(next.hostname) || ACCESS_PATH.test(next.pathname)) return { r, url, gated: true };
      if (next.origin !== url.origin) return { r, url, offsite: next.origin };
      url = next;
    }
    return { r: null, url, loop: true };
  }
  const gatedVerdict = (name, path) => isStaffPath(path)
    ? record(name, "fail", "behind Cloudflare Access: program staff sign in with Google in 1.5 and cannot reach it without an Access seat (docs/DEPLOY.md 3a, upgrade step 3; acceptable only mid-upgrade with ACCESS_FOR_STAFF=1)")
    : isOperatorPath(path) ? record(name, "gate", "behind Cloudflare Access, as documented")
    : record(name, "fail", "behind Cloudflare Access, but this page is public by design");

  for (const [path, file] of listAssets(publicDir)) {
    try {
      const { r, url, gated, offsite, loop } = await get(path);
      if (gated) { gatedVerdict(path, path); continue; }
      if (offsite || loop) { record(path, "fail", offsite ? `redirects off-site to ${offsite}` : "redirect loop"); continue; }
      const finalPath = url.pathname, name = path === finalPath ? path : `${path} -> ${finalPath}`;
      const body = Buffer.from(await r.arrayBuffer());
      if (r.status !== 200) { record(name, "fail", `HTTP ${r.status}${who(r)}`); continue; }
      const live = sha256(body), want = sha256(readFileSync(file));
      const { problems, notes } = compareHeaders(expectedHeaders(rules, finalPath), r.headers);
      if (live !== want) problems.unshift(`content differs: live sha256 ${live.slice(0, 12)} vs repository ${want.slice(0, 12)} (not deployed yet, a partial deploy, or the edge modified it)`);
      if (isOperatorPath(finalPath)) notes.push("not behind Cloudflare Access; docs/DEPLOY.md 3a puts the operator console behind it (the Worker still verifies every Access token on /api/op/*)");
      record(name, problems.length ? "fail" : "pass", problems.join("; "), notes);
    } catch (e) { record(path, "fail", `request failed: ${e.name}`); }
  }

  // API: health, the HSTS floor on Worker responses, and the 1.5 sign-in layout (anonymous requests only).
  try {
    const { r } = await get("/api/health");
    let body = {}; try { body = await r.json(); } catch {}
    const age = hstsMaxAge(r.headers.get("strict-transport-security"));
    const problems = [];
    if (r.status !== 200 || body.ok !== true) problems.push(`HTTP ${r.status}${who(r)}, ok=${body.ok}`);
    if (age === null || age < HSTS_MIN_SECONDS) problems.push(`strict-transport-security max-age=${age ?? "missing"} is under one year`);
    record("/api/health", problems.length ? "fail" : "pass", problems.join("; "));
  } catch (e) { record("/api/health", "fail", `request failed: ${e.name}`); }
  try {
    const { r, gated } = await get("/api/c/me");
    if (gated) gatedVerdict("/api/c/me (staff API)", "/api/c/me");
    else { let b = {}; try { b = await r.json(); } catch {} record("/api/c/me (staff API)", r.status === 200 && b.signed_in === false ? "pass" : "fail", r.status === 200 && b.signed_in === false ? "" : `expected an anonymous "signed_in": false, got HTTP ${r.status}${who(r)}`); }
  } catch (e) { record("/api/c/me (staff API)", "fail", `request failed: ${e.name}`); }
  try {
    const { r, gated } = await get("/api/op/programs");
    if (gated) record("/api/op/programs (operator API)", "pass", "", ["behind Cloudflare Access, as documented"]);
    else { let b = {}; try { b = await r.json(); } catch {}
      if (r.status === 401 && b.error === "access_required") record("/api/op/programs (operator API)", "pass", "", ["refused by the Worker (401 access_required); Cloudflare Access is not in front of it (docs/DEPLOY.md 3a)"]);
      else record("/api/op/programs (operator API)", "fail", `an anonymous request got HTTP ${r.status}${who(r)}: the operator API must refuse it`); }
  } catch (e) { record("/api/op/programs (operator API)", "fail", `request failed: ${e.name}`); }

  const n = (st) => checks.filter((c) => c.state === st).length;
  return { ok: n("fail") === 0, passed: n("pass"), failed: n("fail"), gated: n("gate"), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const base = (args.find((a) => /^https?:\/\//.test(a)) || "").replace(/\/$/, "");
  const i = args.indexOf("--public-dir");
  const dir = i >= 0 ? args[i + 1] : "public";
  if (!base || !dir) { console.error("usage: verify-deploy.mjs <base-url> [--public-dir public]"); process.exit(2); }
  const res = await verify(base, dir, {
    log: (state, name, detail, notes) => {
      console.log(`${state.toUpperCase().padEnd(4)}  ${name}${detail ? "  " + detail : ""}`);
      for (const n of notes) console.log(`NOTE  ${name}  ${n}`);
    },
  });
  console.log(JSON.stringify({ at: new Date().toISOString(), base, ok: res.ok, passed: res.passed, failed: res.failed, gated: res.gated }));
  process.exit(res.ok ? 0 : 1);
}
