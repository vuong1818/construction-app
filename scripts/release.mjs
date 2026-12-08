#!/usr/bin/env node
//
// One command to ship a JS-only (OTA) release. (2026-12-07)
//
//   npm run release -- "what changed, in words a crew lead would understand"
//
// Shipping used to be five hand-typed steps (type-check, push, OTA to
// production, OTA to preview, record the release in the web repo), and every
// one that got skipped cost somebody: Android fell four days behind when only
// production got the OTA (2026-08-08), and the download page went three weeks
// stale when nobody recorded anything. This runs them in order and stops at
// the first failure, so a half-shipped release cannot happen quietly.
//
// What it does:
//   1. Refuses if you are not on main, have uncommitted changes to tracked
//      files, or have commits that are not pushed. An OTA built from code that
//      is not on GitHub cannot be traced back to a commit.
//   2. Type-checks (npx tsc --noEmit). Zero errors, or it stops.
//   3. Publishes the update to the production branch.
//   4. Checks that the preview channel reads the production branch (set
//      2026-12-07 with `eas channel:edit preview --branch production`). If
//      somebody has pointed it elsewhere, publishes to preview as well, so
//      Android installs built on the preview channel still get the update.
//   5. Records the release in app_releases (scripts/record-release.mjs in the
//      web repo), so siteofficeiq.com/download and the stale-phone nudge are
//      right.
//
// NOT for native changes (new native module, config plugin, permission,
// runtimeVersion bump): those need `eas build --platform all`, and an OTA
// cannot deliver them. See AGENTS.md "Builds go out in pairs".
//
// Web repo location: WEB_REPO env var, default E:/Websites/GitHub/nguyenmep-website.

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const notes = process.argv.slice(2).join(" ").trim();
if (!notes) {
  console.error('usage: npm run release -- "what changed"');
  process.exit(1);
}

const WEB_REPO = process.env.WEB_REPO || "E:/Websites/GitHub/nguyenmep-website";

function run(cmd, opts = {}) {
  console.log(`\n$ ${cmd}`);
  return execSync(cmd, { stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8", ...opts });
}
function capture(cmd, opts = {}) {
  return execSync(cmd, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...opts }).trim();
}
function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}
// Quote for the shell (Windows cmd and POSIX both accept double quotes).
const q = s => `"${String(s).replace(/"/g, '\\"')}"`;

// ── 1. git state ────────────────────────────────────────────────────────────
const branch = capture("git rev-parse --abbrev-ref HEAD");
if (branch !== "main") fail(`On branch ${branch}. Releases go out from main.`);
const dirty = capture("git status --porcelain --untracked-files=no");
if (dirty) fail(`Uncommitted changes to tracked files:\n${dirty}\nCommit (or stash) them first.`);
capture("git fetch -q origin main");
const ahead = capture("git rev-list --count origin/main..HEAD");
if (ahead !== "0") fail(`${ahead} commit(s) not pushed. Run: git push origin main`);
const sha = capture("git rev-parse --short HEAD");

// ── 2. type-check ───────────────────────────────────────────────────────────
try {
  run("npx tsc --noEmit");
} catch {
  fail("Type-check failed. Fix the errors above before shipping.");
}

const { version, runtimeVersion } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")).expo;
const message = `${notes} (${sha})`;

// ── 3. production ───────────────────────────────────────────────────────────
try {
  run(`npx eas update --branch production --message ${q(message)} --non-interactive`);
} catch {
  fail("eas update to production failed. Nothing was recorded.");
}

// ── 4. preview channel ──────────────────────────────────────────────────────
let previewReadsProduction = false;
try {
  const view = capture("npx eas channel:view preview --non-interactive");
  // The view lists the branches the channel reads; production alone is what we want.
  previewReadsProduction = /Branch\s+production\b/.test(view) && !/Branch\s+preview\b/.test(view);
} catch {
  /* fall through to publishing preview too */
}
if (previewReadsProduction) {
  console.log("\n✓ preview channel reads the production branch — no separate preview publish needed.");
} else {
  console.log("\n! preview channel does not read production — publishing to the preview branch as well.");
  try {
    run(`npx eas update --branch preview --message ${q(message)} --non-interactive`);
  } catch {
    fail("eas update to preview failed AFTER production succeeded. Android installs on the preview channel did not get it — rerun the preview publish, then record by hand.");
  }
}

// ── 5. record ───────────────────────────────────────────────────────────────
try {
  run(
    `node scripts/record-release.mjs --platform all --kind ota --version ${q(version)} --runtime ${q(runtimeVersion)} --channel production --notes ${q(notes)}`,
    { cwd: WEB_REPO },
  );
} catch {
  fail(`The update is live but was NOT recorded. Run in ${WEB_REPO}:\n  node scripts/record-release.mjs --platform all --kind ota --version ${version} --notes ${q(notes)}`);
}

console.log(`\n✓ Released ${version} (runtime ${runtimeVersion}) from ${sha}: ${notes}`);
