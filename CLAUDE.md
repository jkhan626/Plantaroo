# Plantaroo

Adaptive plant care app — an event-anchored watering/fertilizing tracker that learns from real behavior. Competes with Planta but fixes the core flaw: schedules are anchored to actual watering events and learn from real behavior.

## Two front-ends, one backend

- **`index.html`** — the original single-file web app (GitHub Pages). Jamal's personal instance.
- **`app/`** — the **native iOS app** (Expo + React Native + TypeScript), a **multi-user public product** (anyone signs in, starts empty, adds their own plants). App-Store-bound. See `app/README.md` and `app/SETUP.md`.

Both talk to the **same Firebase project `plantaroo-204ca`** (per-user isolation via `firestore.rules`), so a signed-in account syncs across web + mobile. The native app ports the web app's data model, learning algorithm, and seasonal/soil/fertilize logic **verbatim** (`app/src/logic/`). It is **local-first for plant profiles** — a bundled ~350-entry plant+herb DB (`app/src/logic/profiles.ts`) replaces the Claude API entirely ($0, offline); unknown plants fall back to editable manual defaults. Watering reminders are on-device local notifications (no server). Auth = Sign in with Apple (required by App Store 4.8) + Google. In-app account deletion is implemented (required by 5.1.1). Built on the Liftaroo Expo stack; **always `npm install --legacy-peer-deps`**. The native app does NOT seed Jamal's 28 plants and does NOT use the Render Claude API.

## Cloud AI on Claude — added 2026-12-07

The same `local-ai/` server also runs on **Render as `plantaroo-ai`** (`https://plantaroo-ai.onrender.com`, see `render.yaml`) with `AI_BACKEND=claude`: identify/profile/diagnose go to **Claude Sonnet 5.5** (`lib/claude.js`), billed to Jamal's Anthropic Console org (monthly $200 promo API credit). Routes, prompts, normalizers, auth and per-uid limits are shared verbatim with the Ollama backend. The app (`localAi.ts`) tries **cloud first, then the PC**, then the bundled DB.
- **Spend cap:** `lib/spend.js` estimates $ from token usage and turns Claude off (503 `ai_budget_exhausted`, `/health` ok=false) once the month passes `AI_MONTHLY_CAP_USD` (default 150). The running total persists in Firestore `aiSpend/{YYYY-MM}` via `FIREBASE_SERVICE_ACCOUNT`; if that store is configured but unreadable it fails **closed**. A Console spend limit is the authoritative backstop.
- ~0.8¢ per call measured (2–4 s). Live test: `node local-ai/test/claude-live.mjs` (costs ~2¢).
- This deliberately relaxes the old strict-$0 rule for photo AI only, paid from promo credit. Privacy policy updated to name Anthropic.

## Local AI (photo plant-ID + tailored schedules) — added 2026-09-12

Runs on **Jamal's PC**, $0: Ollama `qwen2.5vl:7b` (vision, ~6 GB VRAM) behind `local-ai/` (Express, 127.0.0.1:3100), exposed publicly via **Tailscale Funnel** at `https://jamal.taila00dc9.ts.net`. The iOS app (`app/src/lib/localAi.ts`, used by `AddPlantScreen`) calls:
- `POST /api/identify` — photo (768px JPEG data URI) → 1–3 name candidates with confidence; fills the name in Add Plant.
- `POST /api/profile` — name + light/soil/room + optional pot (size/material/drainage) → the 6 profile fields + mist/clean cadence + rationale, applied on every add unless the user hand-edited a field. Baseline includes the pot but is soil/season-agnostic on purpose; the app still applies its soil + seasonal multipliers. **The AI only sets the starting guess — the still-wet/too-busy learning remains the authority and pot fields never feed the learning.**
- `POST /api/diagnose` — photo + the plant's real watering evidence (days since watered, still_wet/too_busy events, season, pot, carnivore) → verdict (over/under/ok/unclear), observations, likely causes, actions. "Check plant health" on Plant Detail (shown only when the server is up); result can be saved to the journal. 20/day per user.
- Gated on a 4 s `GET /health` probe (cached 60 s): when the PC is off, Add Plant behaves exactly as before (bundled DB → defaults).
- **Auth:** Firebase ID token verified server-side (no secret in the app). Per-uid limits: identify 20/day, profile 80/day. Photos are processed in memory only, never stored or logged.
- **Ops:** Windows scheduled task **"Plantaroo Local AI"** starts `local-ai/start-hidden.vbs` at logon; log in `local-ai/server.log`. Funnel: `tailscale funnel --bg 3100` (one-time enable in the tailnet admin console). Never set `DEV_ALLOW_NO_AUTH=1` on this machine. See `local-ai/README.md`.

## Architecture

- **Frontend:** Single `index.html` file — all HTML/CSS/JS inline, no build tools, no npm for the UI (same pattern as the CSCS study hub)
- **Backend:** Express server (`server/index.js`) proxying Claude API calls — keeps API key server-side
- **Storage:** **Firebase Firestore** is the source of truth (durable + syncs across devices). Firestore's `persistentLocalCache` keeps the app offline-first. Data lives under `users/{uid}/...`. The classic script keeps the legacy `db*` API (`dbGetAll/dbGet/dbAdd/dbPut/dbDelete`) but it now reads from an in-memory session cache and writes through to Firestore — see the "DATA LAYER" comment block in `index.html`. The Firebase SDK + auth are wired in a `<script type="module">` at the bottom of `index.html` (exposes `window.FB`).
  - **Why the move from IndexedDB:** client-only IndexedDB got evicted by iOS Safari (~7-day cap for non-installed sites), wiping data; a now-deleted `migrateWateringDates()` also reset watering dates if its localStorage guard was lost. Firestore + Google sign-in fixes both.
- **Auth:** Google sign-in (Firebase Auth, `signInWithPopup`) gates the app. A returning user's session persists (offline too) via `browserLocalPersistence`. Account/sign-out button is in the header.
- **Hosting:**
  - Frontend: GitHub Pages at https://jkhan626.github.io/Plantaroo/
  - API: Render.com at https://plantaroo.onrender.com (live since 2026-06-09; free tier, deploys from the `ios-app` branch; serves the Apple sign-in revocation endpoint for the iOS app — the Claude proxy is dormant without `ANTHROPIC_API_KEY`)
- **AI / plant profiles:** When adding a plant, the 6-field profile (watering days, moisture, feed-every-N, fert type, carnivore, water source) is resolved **local-first**:
  1. **Bundled local DB** in `index.html` (`LOCAL_PROFILES` exact map + `LOCAL_PROFILE_PATTERNS` genus/type fallbacks, between the `<<LOCAL_DB_START/END>>` markers) — **free, instant, offline, zero API cost.** Covers Jamal's whole collection + common houseplants. This is the default path now.
  2. **Claude API fallback** (Claude Sonnet 4.6, `POST /api/plant-profile`) only when the local DB has no match for a genuinely unknown plant.
  3. **Manual defaults** if the API is also unreachable.
  - **Why local-first:** the metered Anthropic API was the only thing costing money (~$0.004/add). The local DB was generated by Claude Code on the subscription (not the metered key), so known plants now cost $0. To extend coverage, add rows to `LOCAL_PROFILES`/`LOCAL_PROFILE_PATTERNS` (ask Claude Code to generate them — never needs the API). Successful API responses are still cached in `profileCache`; local matches are not written to the cloud cache.

## Project structure

```
├── index.html               # THE APP — single file, all CSS/JS inline (~3000 lines)
├── server/index.js           # Express API proxy (POST /api/plant-profile, GET /health)
├── render.yaml               # Render.com deployment blueprint
├── firebase.json             # Firebase config (points at firestore.rules)
├── firestore.rules           # Firestore security rules (per-user isolation)
├── .env                      # ANTHROPIC_API_KEY (gitignored, never in client code)
├── .gitignore
├── package.json              # Server deps (express, @anthropic-ai/sdk, dotenv, cors)
├── CLAUDE.md
└── plant-app-spec.md         # Original design spec
```

## Features

- **3-tab UI:** To Do (actionable items) / All Plants (full list) / History (log)
- **Plant detail view:** Tap card → full profile, care info, schedule, notes, per-plant history, quick actions
- **Watering:** Dedicated water button on each card (pulses when due/overdue), undo toast
- **Learning rule:** Rolling average of last 5 valid watering gaps, clamped 0.5x–2x baseline
- **Late watering:** Inline prompt — "Still wet" (learn) vs "Too busy" (discard gap)
- **Skip:** Resets schedule anchor without corrupting the learning model
- **Repot:** Sets 2-week fertilizer suppression
- **Search + Sort:** By name, due date, or room in All Plants
- **Filters:** Room chips + grow light / natural light toggle
- **Seasonal multiplier:** 1.3x Nov–Feb, 1.15x Sep–Oct for natural light; always 1.0 for grow light
- **Fertilizing:** Rides on watering count (every Nth watering), never a separate schedule
- **Distilled water reminders:** Inline text on carnivorous plant cards
- **Dynamic stats header:** Plant count, due count, current season
- **Photos:** Camera capture, resized to 200px / JPEG q0.7 (~10–30 KB), stored as base64 inside the plant doc (well under Firestore's 1 MB/doc limit)
- **28 pre-seeded plants** (Jamal's collection from Planta, organized by room) — only seeded if the user's cloud is empty AND no local data to import
- **First-sign-in import:** if the cloud is empty, existing legacy IndexedDB plants + history + photos are migrated up so nothing is lost
- **Cross-device sync:** sign in with the same Google account on phone + desktop; data loads from the cloud (refreshes on app open)
- **Profile resolution:** local DB first (free/offline) → Claude API (unknown plants only) → manual entry if API unreachable; failed API lookups are never cached

## Design principles

- **No colored pill badges** — status shown as subtle colored text (iOS style)
- **No emoji in the UI** — SVG icons throughout
- **iOS design patterns:** 14px border-radius, 48px photos, clean rows, generous whitespace
- **Font weights:** 400 (body), 500 (labels), 600 (names/buttons), 700 (titles) — never 800
- **Quiet by default:** Only things needing attention draw the eye

## Key rules

- **API key is server-side only.** Never expose in client code.
- `.env` is in `.gitignore` — never commit it.
- **Firebase web config is NOT a secret** (it's public by design); per-user isolation is enforced by `firestore.rules`. Keep the config in `index.html`.
- **IDs stay integers**, client-generated via `genId()` (the UI relies on `parseInt`/`data-*`); the Firestore doc id is `String(id)`.
- Reads come from the in-memory `_cache`; **all writes go through `dbPut/dbAdd/dbDelete`** so the cache and Firestore stay in sync. Don't read Firestore directly in feature code — use the `db*` API.
- `learned_interval` and `seasonal_multiplier` are always separate. Multiplier applied at display time, never stored.
- Late "too busy" gaps discarded from learning. "Still wet" gaps are valid evidence.
- **"Still wet" on a To Do card is snooze-only (decided 2026-09-13):** it hides the plant until tomorrow, sets `still_wet_at`, logs a `Still wet` history event, and feeds NOTHING into `recent_valid_gaps`. The next real watering skips the late prompt and records the real gap as valid evidence. Never re-add a synthetic "+1 day" nudge.
- `next_due`, feed flags, seasonal adjustments are **computed, never stored**.
- Single `index.html` pattern — no React, no build tools. Firebase loads via CDN ESM imports in the module script.
- Failed API profile lookups are NOT cached — only successful responses.
- **Never re-add a migration that overwrites `last_watered`/`current_interval` unconditionally** — that bug wiped real data.

## Data model

### Firestore schema
- Per-user subtree: `users/{uid}/plants/{idStr}`, `users/{uid}/history/{idStr}`, `users/{uid}/profileCache/{cacheKey}`
- Doc id = `String(id)` for plants/history (integer `id` field preserved in the doc); `cacheKey` for profileCache
- `initializeFirestore` uses `ignoreUndefinedProperties: true` + `persistentLocalCache` (offline)
- Legacy (pre-migration) IndexedDB `PlantarooDB` is still read once on first sign-in for the import, then no longer used
- **`public/{uid}/summary` (per-user, world-readable):** a tiny **names-free** doc the nightly "Plantaroo Watering" Notion routine reads. Written by `writeWateringSummary()` (in `index.html` on render, called from app startup/water/skip in `app/src/lib/wateringSummary.ts`), only when contents change. Fields: `totalPlants`, `neverWateredCount`, `dueDates[]` (computed next-due `YYYY-MM-DD` per watered plant — anonymous, absolute), `newestWateringDaysAgo`, `updatedAt`. **Privacy: only counts + dates — never plant names/notes/rooms/photos.** Per-user isolation via UID path enforced by `firestore.rules` (world read, owner write only). Exists because cloud routines can't auth as Jamal to read `users/{uid}/**`. iOS app publishes on app open and after watering/skipping (OTA deployed 2026-06-12). See `Claude Agent/agents/plantaroo-watering.md`.

### Sharing schema (co-owners + plant-sitter "away mode")
Two capability-token flows, both built on the world-readable `public/{uid}/**` pattern (no Cloud Functions, ships OTA). Code lives in `app/src/lib/sharing.ts`; web pages in `web/sitter/` and `web/join/` (deploy to **jamasha.com/plantaroo/**).
- **Co-owner (Planta "Family"):** owner publishes `public/{ownerUid}/invites/{token}` → invitee (own account) stamps `acceptedBy`/`status` → owner's app finalizes by writing `users/{ownerUid}/members/{memberUid}` (`{role:'coowner', name, addedAt}`). `firestore.rules` grants a member full read/write to the owner's subtree via the `isMember(ownerUid)` helper. The viewer's app loads the owner's data via **`_activeOwnerUid`** in `app/src/data/db.ts` (defaults to the signed-in uid; `switchAccount()` changes it and persists it; `onSnapshot` live-sync attaches only while a *shared* account is active). Auth-bound work (account deletion, the names-free summary) always uses the signed-in uid, never the active owner — `writeWateringSummary()` and `drainGuestEvents()` early-return when `!isViewingOwnAccount()`.
- **Plant-sitter / away mode:** owner publishes `public/{ownerUid}/shares/{token}` (`{ownerName, start, end, plants:[{id,name,room,photo,dueDates[]}], status}`) computed by `getDueDatesInWindow()` (`app/src/logic/schedule.ts`). The sitter opens `jamasha.com/plantaroo/sitter/?u=&t=` (world-read, anon-auth, no app) and check-offs land in `.../shares/{token}/events/{plantId-ymd}`. The owner's app **drains** that inbox on open (`drainGuestEvents()`) and replays each as a real `waterPlant()` so history + learning stay correct (idempotent via applied-id set in AsyncStorage). Away mode is own-account only.
- Token = unguessable capability; shares/invites are revocable; `get` is public but `list` is owner-only (rules) so collections can't be enumerated. Deep links use the `plantaroo://join` custom scheme with a paste-the-link fallback in Settings → Sharing.
- **Deploy:** `firebase deploy --only firestore:rules` + deploy `web/` to jamasha.com (Netlify) + `npx eas update` for the app JS — **no native build** (web link instead of `expo-print`).

### Plant fields
name, room, light_type, soil_type, photo, species_baseline_days, moisture_pref, feed_every_n_waterings, fert_type, carnivore, water_source, current_interval, recent_valid_gaps[], last_watered, last_fertilized, last_fed_at_count, no_fert_until, watering_count, notes, created_at

### Valid option values
- **moisture_pref:** moist, light_dry, moderate_dry, full_dry
- **fert_type:** balanced, orchid_30_10_10, high_phosphorus, none
- **water_source:** tap_ok, distilled_or_rain
- **light_type:** grow, natural
- **soil_type:** chunky_aroid, orchid_bark, sphagnum_moss, regular_perlite, cactus_gritty, carnivore_peat

## Commands

```bash
node server/index.js         # Start API proxy on port 3001 (local dev)
```

The app itself is just `index.html` — open in browser or access via GitHub Pages.

## Deployment

### Firebase / Firestore (one-time setup)
1. https://console.firebase.google.com → **Add project** (e.g. `plantaroo`). Google Analytics optional.
2. **Build → Firestore Database → Create database** → Production mode → pick a region.
3. **Build → Authentication → Get started → Sign-in method → Google → Enable** (set a support email) → Save.
4. **Authentication → Settings → Authorized domains → Add domain:** `jkhan626.github.io` (localhost is already allowed for local testing).
5. **Project settings (gear) → General → Your apps → Web (`</>`)** → register app → copy the `firebaseConfig` object.
6. Paste those values into the `firebaseConfig` block in `index.html` (bottom module script, marked `PASTE_...`).
7. Deploy security rules: `firebase login` then `firebase deploy --only firestore:rules` (uses `firebase.json` + `firestore.rules`). Or paste `firestore.rules` into Firestore → Rules → Publish.

### Frontend (already live)
GitHub Pages: https://jkhan626.github.io/Plantaroo/ (auto-deploys on push to `main`)

### API server (Render.com)
1. Go to https://render.com → sign up with GitHub
2. New + → Web Service → connect Plantaroo repo
3. Name: `plantaroo-api`, Build: `npm install`, Start: `node server/index.js`
4. Add env var: `ANTHROPIC_API_KEY` = your key
5. Create — URL is https://plantaroo.onrender.com (DONE 2026-06-09: service name `plantaroo`, branch `ios-app`, Apple revocation env vars set)
6. Frontend already points to this URL (var API_BASE in index.html)
