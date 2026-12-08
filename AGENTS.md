# Autopilot mode — commit + push automatically

Standing authorization from the user (2026-07-14). This is the Expo / React Native mobile app (bilingual EN/ES) on the shared Supabase backend. After each logical unit of work is done and the code type-checks, push without asking:

1. **Type-check first** — run `npx tsc --noEmit` and make sure the files you changed introduce no new errors (the repo has some pre-existing errors in unrelated files; don't let those block you, but don't add new ones in your files).
2. **Then commit + push** — `git add` only the files you changed (no `-A`/`.`), commit with a brief lowercase message in the existing style plus the standard `Co-Authored-By: Claude` line, then `git push origin main`.
**Shortcut (2026-12-07): steps 3 and 4 are one command** — after the commit is
pushed, `npm run release -- "<recap>"` type-checks, publishes the OTA, makes
sure Android's preview channel gets it, and records the release. It stops at
the first failure and says what did and did not happen. The steps below are
what it does, kept for when it cannot run.

**Channel mapping (2026-12-07):** the `preview` channel now reads the
`production` branch (`eas channel:edit preview --branch production`), so one
publish reaches every install — iOS, current Android APKs, and older APKs
built on the preview profile. Publishing to the `preview` branch is now only
needed if somebody points that channel elsewhere; the release script checks.

3. **Then publish an OTA update to BOTH branches (JS-only changes)** — standing authorization from the user (2026-07-15):

   ```
   npx eas update --branch production --message "<recap>" --non-interactive
   npx eas update --branch preview    --message "<recap>" --non-interactive
   ```

   **Both, every time.** iOS ships through TestFlight on the `production`
   channel; Android ships as a direct-download APK built from the `preview`
   profile, which is pinned to the `preview` channel (see `eas.json`). Updating
   only production leaves every Android user behind, silently — they keep
   running whatever JS their APK was built with and nothing warns anybody.

   That is not hypothetical. On 2026-08-08 Android users could not save a photo
   at all: "new row violates row-level security policy". The org-scoped storage
   wrapper had gone out on production two days earlier, the database started
   enforcing the matching write policy the next day, and `preview` was still
   four days stale — so Android was uploading to unprefixed paths the database
   now refused. iOS was fine throughout, which is exactly what makes this kind
   of drift hard to spot.
4. **Then record the release, or the download page lies** — standing
   authorization (2026-09-05):

   ```
   cd E:/Websites/GitHub/nguyenmep-website
   node scripts/record-release.mjs --platform all --kind ota --version <app.json version> --notes "<recap>"
   ```

   siteofficeiq.com/download reads `app_releases`, not an environment variable,
   and that table is only as truthful as the last thing that wrote to it. It
   went three weeks stale because nothing did.

   After an EAS **build** (not an OTA), record the binary instead — Android with
   the APK link uploaded to the public siteofficeiq-releases repo, iOS with the
   PUBLIC TestFlight invite link for that build, so somebody can install without
   being added as a tester by hand:

   ```
   node scripts/record-release.mjs --platform android --kind build --version 1.1.0 --build 3 --url <apk url>
   node scripts/record-release.mjs --platform ios --kind build --version 1.1.0 --build 3 --url https://testflight.apple.com/join/XXXXXXXX
   ```

## Builds go out in pairs — standing rule (2026-09-05)

**`runtimeVersion` is a pinned literal. Do not turn it back into a policy.**

```
"version": "1.2.0"            ← bump freely, it is the marketing number
"runtimeVersion": "1.2.0"     ← the NATIVE CONTRACT. bump only when native changes.
```

It was `{ "policy": "appVersion" }`, which ties the two together, and that is
how six people ended up on 1.1.0 unable to receive a week of OTAs: bumping
`version` to 1.2.0 moved the runtime with it, and an update published at
runtime 1.2.0 is invisible to a 1.1.0 binary. Stranding a fleet should be a
decision, not a side effect of renaming a release.

Bump `runtimeVersion` **only** when the native side actually changes — a new
config plugin, a new native module, an Expo SDK upgrade, a permission, an
entitlement. Shipping JS that calls native code an older binary does not have
is the failure this protects against, and it is the reason the number cannot
simply be frozen forever.

When you do bump it, every install still on the old runtime stops receiving
updates until a new binary reaches it. Plan that: ship the binary first, let it
land, and only then rely on OTAs again.

**Any EAS build builds BOTH platforms, at the same version and the same build
number.** Never iOS alone, never Android alone.

```
# app.json first — all three, by hand, and the two build numbers MATCH:
#   "version": "1.2.0"          ios.buildNumber "6"          android.versionCode 6
npx eas build --platform all --profile production --non-interactive
```

`appVersionSource` is **local** and auto-increment is off, on purpose. With
remote auto-increment each platform counted on its own and they drifted — iOS
reached build 5 while Android was on 3 for the same 1.2.0 — which is precisely
what this rule exists to prevent. The number is now one decision, written in
one file, and a build cannot quietly disagree with it.

One profile, both platforms (changed 2026-09-08). The production profile now
carries `android.buildType: "apk"`, so `--platform all --profile production`
gives an iOS build for App Store Connect and an installable Android APK, both
on the **production** channel. Before that, production Android produced an .aab
for a Play Store listing that does not exist, so the shipping APK had to be
taken from the **preview** profile — which quietly put those installs on the
preview OTA channel while iOS was on production. Two platforms, one profile,
one channel, one build number.

Two platforms drifting apart is how the field ends up with one crew on 1.1.0
and another on 1.0.0 running different rules against the same database, and how
a bug report becomes unanswerable because nobody knows which build the phone is
on. Matching numbers make "what are you running" a question with one answer.

The same rule applies to recording them: record both, with the same version and
build, or the download page starts describing two different apps.

```
node scripts/record-release.mjs --platform android --kind build --version 1.2.0 --build 3 --url <apk url>
node scripts/record-release.mjs --platform ios     --kind build --version 1.2.0 --build 3 --url <testflight join link>
```

   - **Skip OTA and note a rebuild is needed** when the change is NOT JS-only: a new/updated native dependency, an `app.json` plugin/native-config change, or a `runtimeVersion` bump. OTA can't deliver native changes.

### Sentry / EXPO_PUBLIC_SENTRY_DSN — the one that can brick the fleet

`@sentry/react-native` is a NATIVE module. It exists only in a binary built
with it. `runtimeVersion` is `{"policy": "appVersion"}`, so every phone in the
field is on runtime `1.0.0` and an OTA published today reaches all of them.

If a bundle that touches Sentry is delivered over the air to a binary built
before Sentry was added, that app crashes on startup — every user, both
platforms, unrecoverable without a store release.

`lib/crashReporting.ts` is written so this cannot happen by accident: with no
DSN it returns before the `require()`, so the module is never evaluated. The
DSN is inlined at BUILD time, so old binaries can never have one.

The rule that code cannot enforce:

> **Introducing `EXPO_PUBLIC_SENTRY_DSN` must happen in the same change as an
> `app.json` version bump, and must ship as an EAS build — never as an OTA.**

The version bump gives the new binary its own `runtimeVersion`, so updates
carrying a DSN can only ever reach binaries that have the native module. Old
binaries stay on their old runtime and never see it.

**Status: done, 2026-08-17.** The DSN is set in `eas.json` under the `preview`
and `production` build profiles, in the same commit as the `1.0.0 → 1.1.0`
version bump. A DSN is not a secret — it only permits SENDING events, and it is
inlined into the shipped binary anyway — so it lives in the repo rather than in
EAS secrets, where it is visible next to the profile it belongs to.

What this means for OTAs from now on:

- Runtime is now `1.1.0`. **Every phone in the field is still on `1.0.0` until
  the new build is installed**, so `eas update` reaches NOBODY in the meantime.
  Publishing one is harmless but pointless; don't mistake a successful
  `eas update` for a shipped change until the build is out.
- Once phones are on 1.1.0, normal JS-only OTA rules resume, and they are safe:
  a 1.1.0 bundle can only reach a 1.1.0 binary, which has the native module.
- The `development` profile deliberately has no DSN, so dev-client runs do not
  report into Sentry and a dev build without the native module still starts.

**Don't push mid-task.** Wait for a logical unit (feature, fix, related set of changes) to be complete and type-checking clean, then push + OTA the whole thing as one commit.

**Backend note.** DB schema/RLS lives in the web repo (`nguyenmep-website/supabase/migrations`), not here. If a mobile change needs a schema change, make the migration in the web repo (its own autopilot rules apply) and apply it before shipping the mobile code that depends on it.

**Testing before TestFlight (preferred flow).** The user wants to test each change before it reaches TestFlight. Do NOT `--auto-submit`. Instead:
1. For iteration, favor the dev-client loop: `npx expo start --dev-client` (the user has a development build installed) or `eas update --branch <channel>` for JS-only OTA changes — no rebuild, instant on-device.
2. When a real build is needed, build WITHOUT auto-submit (e.g. `eas build -p ios --profile production` or `--profile preview` for an internal-distribution test build).
3. Submit to TestFlight (`eas submit -p ios --latest`) ONLY after the user has tested and says to ship.

**Still pause and confirm for:**
- `git push --force` / `--force-with-lease`
- EAS builds / TestFlight submissions (`eas build`, `eas submit`) — outside the repo, cost build minutes; confirm first unless the user asked for a build in the same request. Never auto-submit to TestFlight without explicit approval.
- Anything outside the repo (App Store Connect, key/credential changes, dashboard changes)
