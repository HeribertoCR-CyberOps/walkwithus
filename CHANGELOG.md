# Changelog

## Unreleased
**Docs: SECURITY.md matches 1.5.**
- Supported versions: 1.5.x (was 1.1.x).
- Threat model, compromised coordinator account: describes the 1.5.0 Google sign-in (staff no longer sign in through Cloudflare Access; the operator console still does), and states that the Worker does not check for 2-Step Verification on staff Google accounts.

**Operations: every deploy is verifiable.**
- `npm run verify:deploy -- https://<host>` (`scripts/verify-deploy.mjs`, no dependencies, read-only): proves the live site serves
  this checkout byte for byte, sends every header `public/_headers` promises (as the edge applies them), keeps HSTS at one year
  or more, and matches the 1.5 sign-in layout (staff pages not behind Access; operator API refuses anonymous requests).
- `docs/DEPLOY.md` now targets the operator config (`wrangler.local.jsonc`) throughout; plain `npx wrangler deploy` would ship the
  template's placeholders. New section 8: verification, zone-level HSTS, finishing the 1.4 → 1.5 Access layout, rollback.
- Tests: the check passes against the real local Worker, catches a tampered file and a weakened CSP, and its Access-layout
  verdicts are exercised against a simulated edge (an operator API that answers anonymously always fails).

**Hardening: Trusted Types enforced on every page.**
- CSP adds `require-trusted-types-for 'script'; trusted-types wwu-sw`. DOM-XSS sinks (`innerHTML`, script URLs, ...) now refuse plain strings in browsers that support Trusted Types, so a future injection bug fails closed instead of running script on staff pages that show callback numbers.
- The service worker registers through the single allowed policy `wwu-sw`, which accepts exactly `/sw.js`. Service-worker cache `wwu-v15`.
- Tests: e2e asserts both directives. Mutation-checked: registering the service worker with a plain string makes the browser suite fail (Chromium).
  WebKit (Safari, every iOS browser) enforces Trusted Types too; the accessibility checks now inject axe-core through Playwright's evaluate channel instead of a `<script>` tag, which the CSP rightly refuses.
- Dev tooling: `wrangler` 4.173.1 closes GHSA-37g9-w4hg-h9qr (`ws` DoS in the local dev server; not shipped).

## 1.5.0 — 2026-11-03
**Organizations run their own programs: staff sign in with Google, and only the operator uses a Cloudflare seat.**
- **Google sign-in for program staff (leads, admins, coordinators).**
  - A lead adds a person's Google address in the app; that person signs in at `/c.html` the same day.
  - Before, every new coordinator also had to be added to the Cloudflare Access policy by the operator, one seat each.
  - Protocol: OpenID Connect authorization code with PKCE (S256), state and nonce, and only the `openid email` scopes. The code is exchanged server-side with the client secret.
  - The Worker verifies the ID token itself: signature, issuer, audience, expiry, issued-at, nonce, and `email_verified`.
- **Server-side sessions.**
  - Cookie: `__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax`. The database holds only the SHA-256 of the session id.
  - Ends after 12 idle hours, after 7 days at most, on sign-out, and at once on every device when the person is removed from their last program.
  - At most 10 per person. Cookie-authenticated writes are accepted from this site only.
  - Staff sign-ins are in the audit chain, by keyed hash.
- **Operator console at `/op.html` (`/api/op/*`)**, behind Cloudflare Access only. Operator rights never come from a Google session.
  - The old `/api/c/op/*` paths are gone.
  - The operator's staff page links to the console and no longer shows the self-serve sign-up form.
- **Lead recovery:** the operator can assign or replace a program's lead (`POST /api/op/programs/:slug/lead`), for example when its only admin has left. Other admins step down; nobody is removed silently.
- **Lead handover in one step:** a live program's admin hands the lead role to someone else (`POST /api/c/:slug/coordinators/handover`). The program always keeps an admin.
- **Hardening from the independent security review** (no critical or high findings):
  - **Invite-only by default (`JOIN_MODE=invite`):** any Google account can sign in, so self-serve sign-up is off unless `JOIN_MODE=open`. Programs are set up by the operator from an intake.
  - **Account binding:** each address is bound to the first Google account (`sub`) that uses it. A different account with the same address is refused; only the operator's lead assignment releases it.
  - **Cross-site requests refused on every route:** session requests from another site are refused for reads too (`Sec-Fetch-Site`), not only writes.
  - **Access tokens off on public staff pages:** staff routes accept Access tokens only during a migration (`ACCESS_FOR_STAFF=1`). Paths with `//` are refused.
  - **Sign-in limits raised** for shared school and carrier networks.
  - **Replaced pending applicants lose access:** replacing the applicant of a pending program removes them.
  - **Last admin guaranteed:** the last-admin rule is enforced inside the database write, so concurrent removals cannot leave a program without an admin.
  - **Health check flags test settings:** readiness reports `test_overrides_set` when a test-only key or URL is configured outside the test suites.
- Migration `0006_google_sessions.sql` (new `sessions` and `google_identities` tables; hourly maintenance purges expired sessions).
- `/api/c/me` answers `200 { signed_in: false }` when signed out (a normal state for the staff page, not an error). Privacy page updated. Service-worker cache `wwu-v14`.
- Tests:
  - e2e 51 (14 new), with a fake Google token endpoint that enforces single-use codes, PKCE and `redirect_uri`. The last test restarts the Worker with production defaults.
  - Refused: forged, unknown-key, `alg: none`, wrong-audience, wrong-issuer, expired, future-dated, unverified-email, wrong-nonce and replayed tokens, as well as state mismatch, a missing or tampered flow cookie, and cross-site writes.
  - Mutation-checked: removing any of these makes a test fail:
    - the signature, nonce or `email_verified` check;
    - the same-site write or read check;
    - the account binding;
    - the `ACCESS_FOR_STAFF` gate;
    - invite-only sign-up;
    - the `//` refusal;
    - and granting operator rights via Google.
  - Migrations 4 and UI smoke (Chromium and WebKit) also pass.

## 1.4.1 — 2026-11-02
**Families who open a program link that isn't available now see a plain message, not an error code.**
- Found in the founder's live production test of 1.4.0. A declined test program opened at `/?o=test-hc` showed "Something went wrong: no_org" and a stray "null".
- The same happened for any program that doesn't exist or is pending.
- The page now says the program isn't available, links back to the program list, and keeps the 911, tip-line and crisis-line buttons. The text is in all 11 languages.
- Nothing about the program is revealed. Pending, declined and unknown programs look identical, as before.
- Service-worker cache `wwu-v13`, so phones pick up the fix.
- Tests: new UI check, run in Chromium and WebKit. It fails on 1.4.0 and passes on 1.4.1.

## 1.4.0 — 2026-11-02
**Operators can set up a program straight from an intake and assign its lead.**
- New operator action: **Set up a program from an intake**.
  - The operator enters the program and the lead's email, confirms the five commitments with the lead, and creates the program *pending* or *live*.
  - The lead signs in with that email and runs that program only: corners, hours, closures, coordinators and volunteers.
  - Same validation as self sign-up (one shared function), one-pending-per-lead still enforced, audited with the lead recorded by keyed hash.
- Dependabot now waits 5 days before proposing a new release (30 for major versions) as a supply-chain cooldown. Security updates are not delayed.
- Tests: e2e 37 (1 new).

## 1.3.1 — 2026-11-02
**Hardening of program sign-up after an independent security review.** No change for families or volunteers.
- **Sign-up identity.**
  - The person who signs a program up is recorded on the program (`applied_by`, migration `0005`). Reviewers see that person as the lead, and people the lead added are listed separately as unverified.
  - The migration backfills `applied_by` only for a pending program with exactly one admin. Where there are several, it stays empty and the reviewer is told "not recorded", rather than shown a guess (code-scanning finding on PR #18).
  - Before review, nobody else can be made an admin. A lead can no longer list a real, trusted person as an admin to mislead the reviewer, nor block that person from starting their own program.
  - "One pending program per lead" is a unique index, and the program and its lead are written in one transaction, so concurrent requests cannot get around either.
- **Abuse limits.**
  - Coordinator writes are capped per person per hour: 60 while a program waits for review, 600 when live.
  - Per program: 50 corners, 300 hour blocks, 50 coordinators (5 before review).
  - Sign-up attempts: 10 per network per day.
  - The audit chain retries with jittered backoff under contention.
- **The queue drains itself.** A sign-up nobody reviews in 30 days is closed (the lead can apply again), and a declined program's web address is released after 30 days.
- **No family is stranded.**
  - Taking a live program offline while walks are booked needs an explicit confirmation showing how many, so the lead can be told to call those families first.
  - Removing hours reports walks already booked in them.
  - A volunteer application racing a decline can no longer land in a declined program.
- **Privacy.**
  - Unvetted applicants appear in the permanent audit chain only as a keyed hash.
  - Program names reject bidirectional-override characters, which could be used for visual spoofing.
  - Operator-review log lines no longer carry the program's web address.
- Checked again against the official PDF: the NYC Public Schools 2026-27 preset is correct, including June 10, 2027 (Anniversary Day; students do not attend).
- Tests: e2e 36 (1 new, covering all of the above). New migration tests, run in CI: every migration applies in order on an empty database, and the `0005` backfill and uniqueness rules are checked on fixture rows. The test fails against the first version of the backfill.

## 1.3.0 — 2026-11-02
**Program leads can start a program themselves, safely; programs can close days; schedules can be corrected.**
- **Sign-up for program leads.**
  - A lead signs in through Cloudflare Access (verified email) at `/c.html` and submits *Start a Walk With Us program*: name, web address, borough, organization type, optional program phone and five commitments (named lead, volunteers met in person, Rule of Two, not an emergency service, liability coverage or fiscal sponsor).
  - The program is created **pending**. The lead can prepare corners, hours, coordinators and closure days, but there is no public page, volunteer form or walk form until an **operator** (`OPERATOR_EMAILS`) reviews the organization and approves it.
  - Decline or take-offline stops the public page and every volunteer link at once, and can be reversed. Every decision is audited.
  - Limits: one pending program per lead, at most `JOIN_PENDING_CAP` (default 25) waiting at once, 20 attempts per email per day, reserved web addresses.
- **Volunteer onboarding unchanged and now reachable end to end:** sign-up → operator approval → public volunteer form → in-person approval → personal check-in link → walk form opens with a coordinator and two approved adults (tested as one flow).
- **Closure days.**
  - Any coordinator can mark a date closed (school holiday, recess, remote day, weather, not enough adults, other; no free text). Families see the next 60 days of closures on the program page, the walk form offers no times that day, and the server refuses walks on it (`closed_that_day`).
  - Walks already requested for a newly closed day are counted, so the coordinator calls those families.
  - One button adds the official **NYC Public Schools 2026-27** no-attendance days, from today on. Partial days and early dismissals are listed for the program to decide, not added.
  - Closures older than 7 days are purged.
- **Schedule corrections:** admins see every published hour block and can remove one; the public schedule updates at once.
- **Coordinator page:** the 60-second refresh no longer wipes a form while someone is typing in it.
- Pending and declined programs are excluded from `/api/orgs`, the public page, the volunteer form and the readiness probe's counts.
- Strings for closures in all 11 page languages (machine-drafted outside English, as before).
- **Upgrade order:** apply migration `0004` **before** deploying this version. The migration only adds columns and a table, so 1.2.0 keeps running on the migrated database. Then set `OPERATOR_EMAILS` and choose the Access sign-up mode (`docs/DEPLOY.md` §3).
- Tests: e2e 35 (5 new: sign-up and review, end-to-end onboarding, closures and preset, schedule edits, decline and queue cap). Browser: 3 new checks (closure display and booking block, lead sign-up to pending dashboard, operator review), Chromium and WebKit.

## 1.2.0 — 2026-11-01
**Programs can measure outcomes with public data, without collecting anything new.**
- New admin-only `GET /api/c/:slug/coverage?from=&to=`: anonymous per-corner, per-day adult-minutes and completed walks, read only from the aggregate the 72-hour purge leaves behind. Days with 1–2 walks are suppressed. Coordinators cannot export. Every export is audited (`coverage_exported`). Ranges are validated and capped at 731 days.
- New `scripts/outcomes.mjs` (no dependencies): difference-in-differences of NYPD complaint rates near covered versus pre-registered control corners during school-travel hours, using NYC Open Data (`qgea-i56i`, `5uac-w243`).
  - Checks: seeded corner-level bootstrap intervals, placebo pre-trend check, sensitivity radii, spillover and bad-coordinate warnings, truncation to the published data end, and a minimum-sample guard.
  - Requests six fields only, never demographics, and refuses responses carrying any other field.
  - Reports carry dataset freshness and SHA-256 hashes of the input.
- `docs/OUTCOMES.md`: how to pre-register a study, run it and read it, with its limitations. `docs/outcomes-example.json` is a pipeline check on arbitrary points.
- CI runs the new unit tests (16, no network). End-to-end tests: 30, including the export (access, suppression, range validation, no personal fields, audit).
- The family and volunteer pages are unchanged.

## Repository update — 2026-11-01 (app unchanged, still 1.1.8)
**Public-repository hygiene: nothing in the repository describes how a particular deployment is operated.**
- The operator's real config (D1 id, Access AUD and team domain, route) is no longer tracked: `wrangler.ssp.jsonc` became an untracked `wrangler.local.jsonc` (in `.gitignore`); scripts are `deploy:operator` and `db:migrate:operator`.
- `docs/LAUNCH.md` is role-based (maintainer, operator, partner) with no host, tooling or key-custody details.
- The incident runbook no longer describes a specific zone's protection settings, and warns against exempting the monitor by user agent or path (both spoofable).
- Removed an outdated internal outreach draft (`docs/ORG-OUTREACH-EMAIL.md`). AI policy names no internal tools.
- No behaviour change in the app.

## 1.1.8 — 2026-10-31
**A family never sees a raw "HTTP 403" when Cloudflare's bot check intercepts a request.**
- When the network edge answers an API call with its own challenge page (`cf-mitigated` header), the family and volunteer pages now show, in the visitor's language, "A security check is needed. Reload the page, then try again," with a **Reload page** button, the program's phone and the 911 link. A full reload lets the browser complete the human check; code cannot.
- The monitor's incident issue explains this failure (`cloudflare_challenge`) separately from an app outage, with the dashboard fix.
- Tester guide: admins, not coordinators, approve volunteers.
- Public contact address (home page, trademark policy) is now intake@savvysolutionpros.com.
- New browser test intercepts a walk request with a simulated challenge and checks the message, the 911 link and the working reload, in Chromium and WebKit.

## 1.1.7 — 2026-10-31
**Security hardening from an independent audit, accessibility verification in CI, ownership and naming policy.** Full findings table: `docs/AUDIT.md` → "Independent review — v1.1.7".
- **Rate limits** are keyed on the client network (IPv4 address or IPv6 /64), closing a bypass where one household's /64 could flood a program. Refused requests no longer cost a database write.
- **Key rotation** walks every row with a persistent cursor and reports done only after a clean full sweep (`checks.rekey_pending`). Before, it only ever re-sealed the first 300 rows. Rows no key can open raise `rekey_unreadable_rows` instead of failing silently.
- **Volunteer encryption is bound to the row** (AAD includes the per-org phone HMAC). Existing records are upgraded automatically by maintenance.
- **Suspension reopens the person's upcoming walks**, so a coordinator must assign two other adults. Rule of Two can no longer be silently broken.
- **Approving volunteers and issuing check-in links are admin-only.** No one can change their own access, the last admin cannot be removed, and there is a new remove-coordinator action. The audit records who was changed (keyed hash) and the exact role transition. Coordinator dashboard views are audited.
- **Privacy:**
  - The public health probe shows pass/fail only, no activity counts.
  - Workers invocation logs are off, so client IPs aren't stored next to requests.
  - New and duplicate volunteer applications take identical work, so timing no longer reveals who already applied.
- **Correctness:**
  - Cross-org corner deactivation is refused (404) instead of writing a false audit entry.
  - Oversized bodies are refused before being read.
  - An unknown Access signing key triggers one key refresh instead of an hour-long lockout.
- **Self-diagnosis:**
  - The probe reports `turnstile_secret_set_but_ui_not_wired`, catching the one setting that would break both public forms.
  - New `scripts/incident.mjs`: the monitor workflow confirms failures on a retry, opens or updates one "incident" issue with a specific next step per failing probe, and closes it on recovery.
- **Accessibility:**
  - axe-core (WCAG 2.2 AA + best practice) and 320 px reflow checks run in CI on 4 pages × light/dark × English/Arabic.
  - Fixed a reflow failure on the home page at 320 px.
  - The browser suite runs on Chromium (required check) and WebKit (Safari, every iOS browser; new CI job). Firefox passed every accessibility scan against production; its local test run is not yet stable against the dev server (timeouts while loading), so it is not claimed in CI.
- **Ownership and licensing:**
  - New `NOTICE` (copyright Savvy Solution Pros LLC; code AGPL-3.0-only, free forever; docs CC BY 4.0).
  - New `TRADEMARK.md`: the name "Walk With Us" may be used only by programs that keep every safety guarantee.
  - SPDX license headers on every source file.
- Docs corrected where the audit found them overstating the code (row-bound encryption, Turnstile readiness, per-network limits).
- Tests: 29 end-to-end tests (including IPv6 /64, refused-request writes, suspension, coordinator management, cross-org corner, a rotation cursor in batches of 2 with legacy-row upgrade), 12 property tests, and the full browser suite with 16 accessibility scans.

## 1.1.6 — 2026-10-31
**Anti-spam and readiness: nothing is accepted unless a real, connected program stands behind it.**
- **Readiness gate.** A program takes walk requests only when it has at least one coordinator to call families back **and** at least two approved adults (Rule of Two). Until then the API answers `409 program_not_ready` and the family page replaces the form with "This program isn't taking walk requests yet. In danger, call 911.", plus the organization's phone. Volunteer applications stay open. The public page updates the moment a volunteer is approved or suspended or a coordinator is added (edge cache invalidated). Readiness is re-checked inside the `INSERT`, so a suspension racing a request cannot slip a row through.
- **Per-program daily ceilings.** `WALK_DAILY_CAP` (default 100) and `APPLY_DAILY_CAP` (default 50) per New York day, counted from real stored rows and enforced atomically in the `INSERT`. A concurrent burst at the ceiling stores nothing extra (tested with 8 parallel requests). Past the ceiling, families see "call the organization directly" and 911. Coordinators see today's counts and a warning at 80%.
- **Demo programs never store anything.** New `orgs.demo` flag (migration 0003 sets it for the `demo` program). Forms validate exactly as in a real program, but no row and no audit entry is written; the page says "Demo: nothing was saved and no one will call."
- **Self-healing dashboard.** One undecryptable volunteer record (corruption, or a key it was not sealed under) used to fail the whole coordinator dashboard. It is now shown as an unreadable record, excluded from walk assignment, logged without personal data, and counted (`unreadable_records`).
- **Coordinator "Program status" panel:** taking requests or not, exactly what is missing, and today's counts against the ceilings.
- **Readiness probe:** `checks.programs { total, demo, accepting_walks }` (no personal data).
- Strings: `not_ready`, `demo_saved`, `program_not_ready`, `program_daily_limit` in all 11 languages (52 strings + 7 error messages in every language).
- Tests: 3 new end-to-end tests (readiness gate, demo no-store, ceilings including concurrency) and 4 new browser checks (demo note, not-ready card, single-program redirect, coordinator status panel). 27/27 end-to-end tests pass.
- Service worker cache `wwu-v7`.

## 1.1.5 — 2026-10-31
- **Honest home page:** `/` no longer jumps into the demo when the demo is the only program. It shows what Walk With Us is, says plainly that no program runs in the area yet (with 911), links to the demo labelled as made-up corners, and gives organizations a contact to start one. When exactly one real program exists, `/` still opens it directly; with several, it lists them. The demo is never treated as a real program. New strings in all 11 languages (non-English drafts pending native review).
- **Fix (visible since 1.1.3):** the emergency buttons read "Call911", "tip:1-800-577-TIPS" and "line:988". Each button is a flex container, which drops the space at the edge of each text piece; the label is now one inline span. A browser test now checks every button in every language for the space before its number (Chinese correctly keeps its full-width colon). Verified: all 22 language/theme checks fail on the buggy version and pass on the fix.
- Service worker cache `wwu-v6`.

## 1.1.4 — 2026-10-31
- **Security fix (client-side request forgery, CodeQL alert #7):** the coordinator page built API paths from the raw `?o=` query value. A crafted link such as `c.html?o=demo/volunteers/1/suspend` made later clicks reach unintended endpoints with the coordinator's session; for example, **Add corner** would have suspended volunteer 1. Both the coordinator and family pages now accept only slugs matching the server's own rule (`^[a-z0-9-]{3,40}$`) and encode every path segment. Regression tests prove the old code made the forged request and the new code does not. No evidence of exploitation: the instance is a demo with test accounts, and every coordinator action is in the audit log.
- Test harness: the browser test opens its server log once and shares the descriptor (CodeQL alert #6, file-system race).
- Property tests moved to `test/property.test.ts` so OpenSSF Scorecard's fuzzing check detects fast-check.
- Service worker cache `wwu-v5`.

## 1.1.3 — 2026-10-31
- **Walk form after hours:** once the last slot of the day has passed, the form now moves to the next day with open times. Before, it showed an empty time list with no explanation. If a family picks a day with nothing left, the list says so in their language (new string `no_times`, all 11 languages; non-English drafts pending native review).
- **Emergency buttons:** phone numbers no longer break across lines ("1-800-577-TIPS" stays whole), and button text is centered with padding.
- Service worker cache bumped (`wwu-v4`) so installed copies pick up the new interface.
- Docs: `docs/API.md`, a complete HTTP API reference checked against the code. CONTRIBUTING now states the test policy and coding standard, and the PR template requires tests.
- Tests: browser check for the after-hours date advance (fixed clock) and the one-line tip number.

## 1.1.2 — 2026-10-31
- **Fix:** `randomString` threw for lengths above 32,768 characters because WebCrypto caps one `getRandomValues` call at 65,536 bytes. Random bytes are now drawn in chunks. Found by the new property tests; production only requests 6–43 characters, so the live service was never affected.
- **Property-based tests** (fast-check, 1,000 generated cases per property in CI): seal/open round-trip for any Unicode, fresh IV per value, AAD binding across rows/fields/orgs, wrong-key rejection, any single-bit tamper detected, malformed ciphertext rejected, HMAC separation, base64/base64url round-trip, alphabet and length of random strings, chi-square test for modulo bias, 256-bit capability tokens, constant-time compare equals `===`.
- CI: Playwright is now a pinned devDependency locked in `package-lock.json`; no unpinned `npm install` remains in any workflow.

## 1.1.1 — 2026-10-30
- **Privacy fix found on the first live deploy:** the Cloudflare edge was injecting a Web Analytics beacon and bot-detection script into HTML pages. The CSP already blocked them, but they broke the "no third-party requests" promise. All pages now send `Cache-Control: no-transform`, which stops edge injection; coordinator and volunteer pages are `no-store, no-transform` on both their canonical (`/c`, `/v`) and `.html` URLs.
- Monitor: new `no_injection` probe fails if any non-first-party `<script>` appears in the app shell or `no-transform` is missing.
- Deploy config: custom domain only; `workers.dev` and preview URLs disabled so there is one entry point behind one Access policy.
- Repository: GitHub Actions pinned to commit SHAs with least-privilege tokens; new dependency-review (PRs) and OpenSSF Scorecard workflows; `npm audit signatures` in CI; Dependabot grouped weekly updates; CODEOWNERS, issue forms (bug, translation, organization), PR checklist, CONTRIBUTING, CODE_OF_CONDUCT, SUPPORT; SECURITY.md response targets and supported versions.
- Dev tooling: wrangler 4.150.0 → 4.156.0 and workers-types → 5.20261031.1 (clears 8 undici advisories in the local dev server; the deployed Worker has zero runtime dependencies and was never affected).
- Docs: tester guide. Template `wrangler.jsonc` for forks; `wrangler.ssp.jsonc` for the reference deployment.

## 1.1.0 — 2026-10-30
- Hardening audit, self-healing operations (stale-if-error schedule cache, hourly maintenance, key rotation, readiness endpoint), all ten NYC Local Law 30 languages with RTL, offline mode.

## 1.0.0 — 2026-10-30
- First release: privacy-first safe-passage coordination on Workers + D1.
