# DuelCam (Dueling Domain) — Discord Activity Implementation Plan

> **Owner handoff spec** for engineering execution (Claude Code / Opus).
> **Goal:** Ship **Remote Duels** as a verified **Discord Activity** (**DuelCam**, `client_id: 1577473754873864333`) as fast as possible — unlocking 1-click voice-channel tables, instant spectating, hybrid physical-vs-manual-digital cross-play (2–4 players), and seamless web interop for a 3,000-member partner launch (**Remote Dueling Brotherhood**) and public Discord growth.

---

## 1. Strategic Scope & Guardrails

1. **Remote Duels ONLY inside Discord (Phase 1):** Do not port the automated `ocgcore` simulator, drafts, or cubes into the initial Discord Activity. Physical tabletop tracking + card inspection carries drastically lower IP/approval risk, requires zero `ocgcore` worker RAM, and gets through Discord App Verification fastest.
2. **Keep the Discord Applications strictly separate:**
   - **Existing Admin Bot (`packages/bot`)**: Private guild-only bot with `Server Members Intent` and moderation permissions (`Kick/Ban/Manage Channels`). **Never** merge the public Activity into that Application ID.
   - **New Activity App (`DuelCam`, `client_id: 1577473754873864333`)**: User-Install + Guild-Install, **zero** privileged intents, `applications.commands` + `identify` OAuth scope only.
3. **Host on the existing Hetzner VPS (no migration):** Discord Activities proxy `https://1577473754873864333.discordsays.com` directly to `app.duelingdomain.com` via URL Mappings.
4. **Monetization note (Canada):** Discord native in-app payouts currently support US/UK/EU developers only (Canada is not listed). Keep the Discord Activity **100% free** (zero ads, zero external checkouts/affiliate links inside the iframe — required to pass review). Monetize web-side on `duelingdomain.com` later.
5. **Legal prerequisite:** PR #738 (`site/discord-activity-legal`) already aligns `site/public/privacy.html` and `site/public/terms.html` for Discord Activity sign-in, non-recorded camera feeds, and live-camera conduct. Merge PR #738 before submitting for Discord verification.

---

## 2. Existing Codebase Inventory (Reuse ~80% — Do NOT Rebuild)

This repo already has almost all Remote Duels plumbing built and tested:

| Capability | Existing Code | Discord Activity Reuse Strategy |
|---|---|---|
| Remote Duel state, reducer, rules, deck checks, replay | `packages/shared/src/remote/`, `packages/shared/src/services/remote-duels.ts` | Reuse intact. Add `discord_instance_id` / `discord_channel_id` / `discord_guild_id` columns and per-seat `seat_mode`. |
| Phone camera pairing (QR + 8-char code, no Clerk shell) | `packages/web/app/(phone)/duels/remote/[slug]/cam/page.tsx`, `packages/web/src/lib/remote/phone-server.ts`, `phone-capture.ts`, `phone-desktop.ts`, `app/api/remote/[slug]/phone/*` | Upgrade into the **universal Companion Camera Bridge** for **both Phone QR and PC USB Webcams** (top-level HTTPS outside Discord's iframe). |
| Receive-only LiveKit spectator client + SFU cap & janitor | `packages/web/src/lib/remote/spectator-video.ts` (`SpectatorVideo`), `spectator-server.ts` (`admitSpectator`, `makeRoomForPlayer`, `startSpectatorCleanup`), `app/api/remote/[slug]/spectate/route.ts` | Reuse directly for **instant VC spectating** AND as the blueprint for receive-only seated video inside the Activity iframe. |
| Seated LiveKit video & data topics | `packages/web/src/lib/remote/video.ts` (`RemoteVideo`), `video-protocol.ts`, `field-track-cache.ts`, `peer-preview.ts` | Reuse topics (`FIELD_TRACKS_TOPIC`, `PEER_PREVIEW_TOPIC`, `RECOGNITION_TOPIC`, `SPECTATOR_READ_TOPIC`) if LiveKit works in-iframe (Plan A); mirror over Socket.IO if pivoting (Plan B). |
| Auth & session resolution | `packages/web/proxy.ts`, `packages/web/src/lib/session-identity.ts` (60 lines), `packages/web/src/lib/web-access.ts` | Add Bearer JWT verification for Discord Activity sessions right next to the existing E2E cookie branch; keep Clerk untouched for web users. |
| Remote access rollout gate | `packages/shared/src/access/remote-duel-users.ts` | Admit `source === 'discord_activity'` sessions when `DISCORD_ACTIVITY_ENABLED=1` without requiring manual `REMOTE_DUELS_USERS` ID listing. |
| Local card image cache (zero YGOProDeck hotlinking) | `packages/web/src/lib/card-image-store.ts` (`CARD_IMAGE_CACHE_DIR`) | Already self-hosted on VPS! Serve strictly via same-origin routes through Discord's proxy. |
| Reverse proxy & self-hosted LiveKit | `Caddyfile` (`SITE_DOMAIN`, `/socket.io/*` → `ws:3001`, `RTC_DOMAIN` → `host.docker.internal:7880`) | Relax `X-Frame-Options` / `frame-ancestors` on Activity routes; keep `Caddyfile` body limits & security headers intact elsewhere. |
| Solo test mode | `remote_tables.solo` + `remote_bot_seats` | Reuse as the **1-click Reviewer Demo** so Discord reviewers can test every feature without physical cards or a camera. |

---

## 3. Unreasonably Ambitious Core Architecture

### Unified Companion-First Vision + Receive-Only Activity Iframe

Discord Activities block `navigator.mediaDevices.getUserMedia()` on Electron/Mobile AND cannot run cross-origin isolated threaded WASM (`COOP`/`COEP` `SharedArrayBuffer` in `packages/web/next.config.ts`) because Discord's outer parent document does not set `COEP`.

Instead of fighting the sandbox, **turn the constraint into a better architecture than today's web flow**:

```text
┌──────────────────────────────────────────────────────────────────────────┐
│  COMPANION CAMERA PAGE (Outside Discord Iframe — Top-Level HTTPS)        │
│  https://app.duelingdomain.com/duels/remote/<slug>/cam                   │
│                                                                          │
│  • Phone QR scan (overhead mat cam OR handheld tap-to-scan)              │
│  • PC USB Webcam (1-click "Connect PC Webcam" via openExternalLink)      │
│                                                                          │
│  Why top-level HTTPS wins:                                               │
│  1. Full 1080p getUserMedia (bypasses Discord's 720p VC cap & block)     │
│  2. Full COOP/COEP threaded @yugidraft/vision WASM on raw local frames   │
│  3. Zero desktop-transfer latency; Wake Lock + background keep-alive     │
│  4. Publishes LiveKit video (Plan A) + recognized card IDs/board deltas  │
└────────────────────────────────────┬─────────────────────────────────────┘
                                     │
                    LiveKit SFU (Plan A) + Socket.IO / HTTP
                                     │
                                     ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  DISCORD ACTIVITY IFRAME (https://1577473754873864333.discordsays.com)   │
│  /discord  (proxied to app.duelingdomain.com)                            │
│                                                                          │
│  • 1-click Discord SDK OAuth (identify only → Bearer JWT in memory)      │
│  • Auto-resolves room by Discord VC `instanceId`                         │
│  • Pure receive-only media client (no getUserMedia, no COEP needed)      │
│  • Hybrid 2–4p pods: Physical Cam seats + Manual Digital seats together  │
│  • Instant VC Spectating (overflow viewers auto-degrade to Board Twin!)  │
│  • Split-Focus UI: 68% table/cams + 32% HD Card Inspector, LP & Log      │
│  • Discord Layout SDK aware (Focused / Fullscreen / Grid / PIP)          │
└──────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Phase 0: 48-Hour Go/No-Go Spike (TEST BOTTLENECKS FIRST)

**Do NOT build full UI before proving the 3 hard platform constraints inside the `<25`-member private test server.**

### Spike Deliverables (Small, Throwaway-Safe Branch)
1. **Install SDK:** Add `@discord/embedded-app-sdk` to `packages/web`.
2. **Caddy framing headers (`Caddyfile`):**
   - On `/discord`, `/discord/*`, `/_next/*`, `/api/*`, `/socket.io/*`: do **not** send `X-Frame-Options: DENY`; send `Content-Security-Policy` with `frame-ancestors https://discord.com https://*.discordsays.com;` (keep `X-Frame-Options: DENY` on non-Activity web/marketing routes or replace globally with explicit `frame-ancestors` per route).
3. **Discord Activity Auth (`POST /api/discord/token` + `session-identity.ts` + `proxy.ts`):**
   - `POST /api/discord/token`: accepts `{ code }`, exchanges with `https://discord.com/api/oauth2/token` using `DISCORD_ACTIVITY_CLIENT_ID` / `DISCORD_ACTIVITY_CLIENT_SECRET`, fetches `GET /users/@me` (`id`, `username`, `global_name`, `avatar`), upserts/links `users` by `discord_user_id` (no email/Clerk), and mints an HMAC-SHA256 Bearer JWT (`dd_da_<payload>.<sig>`, 12h TTL, `userId`, `discordUserId`, `source: 'discord_activity'`).
   - Return `{ access_token, sessionToken, user }` (`access_token` is required by `discordSdk.commands.authenticate({ access_token })`; `sessionToken` is sent as `Authorization: Bearer ...` on all subsequent API requests and stored in memory only).
   - `proxy.ts`: bypass Clerk for `/discord(.*)`, `POST /api/discord/token`, and valid Activity Bearer tokens on `/api/discord/*`, `/api/remote/*`, `/api/cards/*`.
   - `session-identity.ts`: resolve Activity Bearer JWT right after the E2E cookie check; include `source: 'clerk' | 'e2e' | 'discord_activity'`.
4. **Diagnostic Spike Route (`/discord`):**
   - Calls `discordSdk.ready()`, `patchUrlMappings(...)`, `authorize({ scope: ['identify'] })`, exchanges token, calls `authenticate()`.
   - Connects to Socket.IO via `/.proxy/socket.io` (verify live event push).
   - Connects receive-only `SpectatorVideo` / `livekit-client` to a live test room where a phone/PC `/cam` tab is publishing video (with `/livekit` URL Mapping pointing to `RTC_DOMAIN` or LiveKit Cloud).
   - Displays live pass/fail diagnostics: SDK ready, `instanceId`/`channelId`/`guildId`, JWT auth, Socket.IO connected, LiveKit signaling state, ICE state, `framesDecoded > 0`, `openExternalLink` works, QR pairing works.

### Explicit Go/No-Go Matrix & Pivot Rules

Test the spike across **Discord Desktop (Windows/Mac)**, **Discord Web (Chrome)**, **iOS**, and **Android** in the `<25`-member test server:

| Test Result | Decision | Action |
|---|---|---|
| **Case 1 (Best): LiveKit receive-only decodes video on Desktop + Web + Mobile** | **Proceed with Plan A (Full Video-in-Activity)** | Keep LiveKit video inside the Activity iframe (with TURN/TLS 443 + H.264 baseline + `autoplay playsinline muted` click-to-unmute). **Never use P2P WebRTC** (IP exposure violates Discord Activity privacy). |
| **Case 2 (Likely): LiveKit works on Desktop + Web, fails on iOS/Android WebView** | **Proceed with Plan A on Desktop/Web + Auto-Degrade Mobile** | Uncheck iOS/Android in Portal Activity Settings for **v1 Verification** (ship approved Desktop/Web ASAP to Remote Dueling Brotherhood!). On mobile v1.1, auto-render **Board Twin + Card Inspector** when video decode stalls > 5s. |
| **Case 3 (Fallback): LiveKit UDP/ICE or CSP is blocked in Desktop Electron iframe** | **Immediately Pivot to Plan B (Discord Native VC Video + Activity HUD)** | **Zero wasted weeks!** Players turn on Discord Native VC video (free, $0 media cost, familiar to Remote Duelists). Companion `/cam` tab still runs local `@yugidraft/vision` and sends recognized card IDs + zone diffs over **Socket.IO/HTTP** (no LiveKit!). Activity iframe renders the synchronized **Digital Board Twin + HD Card Inspector + LP/Phases/Log + Hybrid Manual seats**. |

*(Note: Verify `RTC_DOMAIN` / LiveKit TURN over TCP/TLS 443 during the spike — corporate/school firewalls and Electron frequently drop UDP while allowing TURN/TLS 443.)*

---

## 5. Phase 1: Voice-Channel Lifecycle, Instant Spectating & Web Interop

### 5.1 Additive SQLite Schema (`packages/shared/src/db/schema.ts`)
- Add nullable columns on `remote_tables`:
  - `discord_instance_id TEXT`
  - `discord_channel_id TEXT`
  - `discord_guild_id TEXT`
  - `allow_spectators INTEGER NOT NULL DEFAULT 1`
  - Unique partial index: `CREATE UNIQUE INDEX IF NOT EXISTS remote_tables_active_discord_instance ON remote_tables(discord_instance_id) WHERE discord_instance_id IS NOT NULL AND status != 'ended'`
- Add `seat_mode TEXT NOT NULL DEFAULT 'camera'` (`'camera' | 'phone' | 'digital'`) on `remote_seats` (and `remote_bot_seats` defaults to `'digital'`).
- Add `remote_camera_reports` table (`id, table_id, reporter_user_id, target_seat, target_user_id, reason, created_at`) for moderation audit + Discord admin outbox alerts.
- **Multi-server scoping:** For Discord Activity tables, store `guild_id = discord_guild_id ?? 'discord-dm'` (or a dedicated `discord:<guildId>` scope) so any Discord server can host independent tables without colliding in the legacy single `DISCORD_GUILD_ID`. Keep legacy web queries unchanged; allow cross-join by exact room `slug` (see Web Interop below).

### 5.2 Smart Join Router (`POST /api/discord/instance/resolve`)
When **any** user clicks "Launch / Join DuelCam" in a Discord Voice Channel, `/discord` immediately posts `{ instanceId, channelId, guildId }` to `POST /api/discord/instance/resolve` and routes them with **zero dead ends**:

| Room State for `instanceId` | User's Role | Immediate Screen / Behavior |
|---|---|---|
| **None** (or last bound room `ended`) | Anyone | **VC Launch Pad:** (1) **Start New Table** (2p / 3p / 4p, Advanced / Domain / Genesys / Genesys Domain, Spectators ON by default), (2) **Link Existing Web Table** (enter 8-char room slug from `app.duelingdomain.com`), (3) **1-Click Solo Demo** (instant interactive table with bots — doubles as Discord Reviewer test path!). |
| **`lobby`** (seats open) | Creator or Seated | Enters seat lobby directly (camera pairing, seat mode, deck select, ready/start). |
| **`lobby`** (seats open) | New VC joiner | Shows live seat roster + big **"Take Seat"** button + secondary **"Watch as Spectator"** button. |
| **`lobby`** (seats full) or **`active`** | Seated player | Reconnects straight into their seat (preserving board, LP, paired phone/cam). |
| **`lobby`** (seats full) or **`active`** | **Any other VC member (friend, judge, viewer)** | **Auto-enters Live Spectator Mode IMMEDIATELY** (`POST /api/remote/[slug]/spectate`) — zero modal friction! Sees live cameras (Plan A) or live board twin (Plan B), LP/phase/turn ticker, duel log, and **click-any-card HD Inspector**. |
| **`ended`** | Anyone | Match summary + **Rematch** (`POST /api/remote/[slug]/rematch`, auto-rebinds `instanceId`) OR **Start Fresh Table**. |

### 5.3 Unreasonably Ambitious Spectating (Scales to 100+ Watch-Party Viewers!)
- **Reuse existing `spectator-server.ts` & `SpectatorVideo`:**
  - Strict privacy projection (`remoteRoomForViewer`) already guarantees spectators NEVER see private hands, decklists, hidden face-down effect candidates, or private recognition priors.
  - `makeRoomForPlayer` already guarantees a seated player or paired phone NEVER gets blocked by spectators.
- **Two-Tier Spectator Upgrade (for 3,000-member Remote Dueling Brotherhood feature matches):**
  1. **Tier 1 — Live Video Spectators (up to `REMOTE_SPECTATOR_CAP`):** Receive LiveKit video tracks + clickable card read requests (`SPECTATOR_READ_TOPIC`) + live board twin.
  2. **Tier 2 — Unlimited Digital-Twin Spectators (Overflow when `SPECTATORS_FULL`):** Instead of showing a hard 409 error when 15–100 server members click "Join Activity" on a tournament finals VC, **automatically admit them as Socket.IO-only Board Twin Spectators**! They see every recognized card placed on the 2–4 player digital playmats in real time, full clickable HD Card Inspector, live LP/phases/attacks/log, and a banner: *"Live video slots full — watching real-time Digital Board Twin (0 delay)."* Zero LiveKit bandwidth cost per extra viewer!
- **Spectator ↔ Seat fluidity:** If a seat opens in lobby (or a player leaves lobby), a spectator gets a 1-click **"Take Open Seat"** button without reloading.

### 5.4 Seamless Web ↔ Discord Interop
- A room created in Discord **is** a normal `remote_tables` row (`https://app.duelingdomain.com/duels/remote/<slug>`).
- A room created on the web app can be **attached** to any Discord VC Activity via its 8-char slug (or shared invite code) — web players (using full desktop webcam/Clerk/deck builder) and Discord Activity players/spectators play in the **exact same match**.
- Provide an optional **"Open in Browser"** button (`discordSdk.commands.openExternalLink`) for players who want deck building or replay tools on `app.duelingdomain.com` — never required for playing/spectating inside Discord.

---

## 6. Phase 2: Companion Camera Bridge & Hybrid Cross-Play

### 6.1 Universal Companion `/cam` (`packages/web/app/(phone)/duels/remote/[slug]/cam/page.tsx`)
Extend the existing phone pairing flow so **one code path** serves both setups:
1. **Phone QR Setup (No Webcam Needed):**
   - Activity displays QR code + 8-char code from `POST /api/remote/[slug]/phone`.
   - Player scans on phone → opens `/duels/remote/<slug>/cam` in mobile Safari/Chrome (top-level HTTPS, outside Discord!).
   - Supports **Overhead Mat Cam** (continuous field feed) OR **Handheld Scan Mode** (tap-to-scan cards without a stand).
2. **PC USB Webcam Setup:**
   - Activity shows **"Connect PC Webcam"** button → calls `POST /api/remote/[slug]/phone` (reusing the exact same short-lived pair token!) + `discordSdk.commands.openExternalLink({ url: "https://app.duelingdomain.com/duels/remote/<slug>/cam?pair=<token>&mode=desktop" })`.
   - Opens lightweight capture tab in user's native Chrome/Edge — bypasses Discord's iframe `getUserMedia` block AND Discord's 720p cap (streams crisp 1080p!).
   - Add **background-tab throttle mitigation** (Screen Wake Lock API + optional lightweight silent WebAudio / worker heartbeat while capturing) so Chrome doesn't freeze camera/vision when the user switches back to the Discord window.
3. **Companion-Side Vision (`@yugidraft/vision` on `/cam`):**
   - Because `/cam` runs top-level on `app.duelingdomain.com`, add `COOP: same-origin` + `COEP: credentialless` to `/duels/remote/:slug/cam` in `packages/web/next.config.ts` so threaded ONNX/WASM runs locally on the capture device with zero frame-transfer delay.
   - `/cam` sends lightweight recognized card detections + zone tracks directly to the room (via LiveKit data channel in Plan A, or `POST /api/remote/[slug]/actions` / Socket.IO in Plan B — keep a server-authenticated device endpoint for Plan B!).
   - **Low-end phone contingency:** Auto-detect slow inference (`> 3s/frame`) and offer a 1-tap **"Light Scan Mode"** (manual tap-to-scan burst instead of continuous auto-detect) so phones never overheat.
   - **Windows/Linux USB webcam lock note (Plan B):** If Plan B uses Discord Native VC for video, remind PC webcam users that Windows/Linux lock a USB camera to one app at a time — recommend either Phone QR for scanning while webcam stays in Discord VC, or OBS Virtual Camera.

### 6.2 Hybrid Cross-Play ("Paper vs. Manual Digital")
Let every seat choose its input mode in lobby (or toggle mid-match if a camera dies):
- **`camera` / `phone` (Physical):** Live tabletop feed + auto-detected/clicked card overlays + optional synced board twin.
- **`digital` (Manual Digital — DuelingBook-style):** No camera needed!
  - Load a saved deck, paste YDK/decklist, or use instant Card Search (`/api/cards/resolve`).
  - Place/move/flip/rotate/remove/stack cards across Monster, S/T, EMZ, Field, Pendulum, GY, Banished, Hand, Extra Deck, and **Deck Master Zone** (Domain Format).
  - Track LP, phases, turn order, coin/dice rolls, counters, tokens, and attack declarations using the **exact same `remoteActionSchema` reducer**.
- **Result:** A physical tabletop player with a phone/webcam can seamlessly duel 1–3 friends on manual digital boards in a 4-player **Domain Format** pod — right inside a Discord Voice Channel.

### 6.3 Discord Layout SDK & Split-Focus UI
Subscribe to `discordSdk.subscribe('ACTIVITY_LAYOUT_MODE_UPDATE', ...)`:
- **Focused / Fullscreen (`>= 1100px`):** ~68% live table area (1v1 stacked/side-by-side or 2×2 grid for 3–4p pods) + ~32% persistent **HD Card Inspector** (crisp card art/text, stats, banlist/Genesys points, rulings summary) + Turn/Phase/LP bar + Event Log.
- **Compact / Grid (`600–1099px`):** Collapsible Card Inspector drawer on tap.
- **PIP (Mini Picture-in-Picture tile):** Ultra-clean live scoreboard only (seat names, LP, current turn/phase badge — zero buttons, zero scrollbars).
- **Zero unmapped external assets:** Ensure every fetch, image, font, and Socket.IO call routes through relative `/.proxy/*` or Discord URL Mappings (`patchUrlMappings`). Never hit `images.ygoprodeck.com`, `jsDelivr` (Tesseract CDN — bundle/proxy or remove from Activity!), Clerk, or PostHog directly from inside the Activity iframe.

---

## 7. Phase 3: Moderation, IP Safety & Fast-Track Approval Checklist

**Optimize every decision below for passing Discord App Verification on the FIRST submission:**

### Mandatory Safety Controls (Live Video Activities Are Heavily Scrutinized)
- [ ] **Hide Camera / Mute Audio** toggle on EVERY remote video tile (immediately detaches/mutes track locally; persisted per room session).
- [ ] **Report Camera** button on EVERY video tile → immediately hides the feed for the reporter, writes to `remote_camera_reports`, alerts admins via existing `discord_outbox` / webhook, and gives table host / tournament organizer a 1-click **Disable Seat Camera / Kick**.
- [ ] **Private / VC-scoped video only:** No random-stranger video matchmaking. Live video only connects within a Discord Voice Channel instance or explicit room slug.
- [ ] **Hard-disable recording & external AI for Activity sessions:**
  - `/api/remote/[slug]/recording` rejects `source === 'discord_activity'` with `403`.
  - Disable Anthropic AI recognition and vision-feedback uploads by default for `source === 'discord_activity'`.
- [ ] **Legal pages live:** Merge PR #738 (`https://duelingdomain.com/privacy` and `https://duelingdomain.com/terms`) so reviewers see exact camera/Discord Activity disclosures.

### IP / Copyright Approval Insurance
- [ ] **Developer Portal metadata 100% IP-clean:** Name (`DuelCam`), Icon, Cover Art, Description, and Screenshots must contain **ZERO** Konami logos, **ZERO** `"Yu-Gi-Oh!"` trademarks in brand copy, and **ZERO** copyrighted card artwork (use Dueling Domain's original dark-navy/gold UI with generic/abstract placeholder card visuals in screenshots).
- [ ] **In-app disclaimer:** Subtle footer/about line: *"Unofficial fan-made tabletop companion. Not affiliated with or endorsed by Konami, Discord, or YGOPRODeck."*
- [ ] **Card Art Approval Kill-Switch (`DISCORD_ACTIVITY_CARD_ART=1|0`):**
  - Default `1` (serves self-hosted cached images from `CARD_IMAGE_CACHE_DIR` via same-origin route — zero hotlinking).
  - If a Discord reviewer pushes back on official card artwork during review, flip `DISCORD_ACTIVITY_CARD_ART=0` on the VPS → Card Inspector seamlessly displays rich structured card data (name, type, attribute, level/rank/link, ATK/DEF, full effect text, banlist/Genesys points) + cropped snapshots from the player's own camera. Zero rebuild needed to resubmit!

### Reviewer Fast-Pass Package
- [ ] **1-click Solo Demo Mode right on `/discord` launch pad:** Reviewers will NOT have physical cards or a second person. Solo Demo spawns a playable 2-player table with sample cards pre-placed on the board twin so a reviewer can verify Card Inspector, LP changes, Phase/Turn controls, Hide/Report UI, and PIP resize in under 60 seconds.
- [ ] **Desktop/Web first if mobile lags:** Before clicking "Submit for Review", test Desktop + Web + Mobile. If mobile layout needs extra weeks, **uncheck iOS/Android in Portal Activity Settings** to get verified Desktop/Web approved ASAP for Remote Dueling Brotherhood, then re-enable mobile in v1.1.
- [ ] **Submit with Public Discovery OFF first:** Verification immediately lifts the 25-member server cap without waiting on public App Directory curation.
- [ ] **Zero console errors / zero CSP warnings** in Discord Desktop DevTools (`Ctrl+Shift+I`).

---

## 8. Phase 4: Infrastructure Scaling & Rollout Plan (0 → 3,000+ Members)

### Capacity Planning for Remote Dueling Brotherhood (3,000 Members)
- **Web + WS + SQLite on Hetzner CAX11 (4 GB RAM, ARM64):**
  - Remote Duels use **zero** `ocgcore` WASM workers — 50–150 concurrent Remote Duel rooms consume minimal RAM/CPU.
  - Keep SQLite healthy: WAL mode + 5s busy timeout already enabled; never write vision/frame telemetry to SQLite; keep presence heartbeats >= 60s.
- **Media (LiveKit) Scaling Threshold:**
  - Self-hosted LiveKit on the *same* 4 GB CAX11 is fine for the `<25`-member test server and 30-member personal server (5–15 concurrent video streams).
  - **Before Remote Dueling Brotherhood (3,000 members):** Switch `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` in `.env` to **LiveKit Cloud** (zero code changes!) OR a dedicated Hetzner media node — AND rely on **Tier-2 Digital-Twin Overflow Spectating** so big watch parties don't burn media egress.
  - Upgrade CAX11 → CAX21 (8 GB RAM) if total host memory exceeds 70% during peak tournament nights.

### Staged Rollout Sequence
1. **Stage 0 (Today):** Merge PR #738 (Privacy/Terms live). Finish `<25`-member Discord test server + App Testers.
2. **Stage 1 (Days 1–2):** Run **Phase 0 Go/No-Go Spike** (local `cloudflared` tunnel or staging route on `app.duelingdomain.com`). Lock in **Plan A vs. Plan B** based on real Electron + Mobile test evidence.
3. **Stage 2 (Week 1):** Ship **PRs 1–4** (Auth/Caddy, `instanceId` Auto-Room + Instant/Overflow Spectating, Universal Companion `/cam` + Hybrid Digital Seats, Safety/Layout/Solo Demo). Dogfood in `<25`-member test server with Remote Dueling Brotherhood leads.
4. **Stage 3 (Week 2):** Submit **DuelCam** for **Discord App Verification** (Discovery OFF, clean Portal assets, Solo Demo reviewer walkthrough). Typical turnaround: **3–14 days**.
5. **Stage 4 (Post-Approval Week 1):** Roll out to your **30+ member personal server** for 1 week of real-world soak testing.
6. **Stage 5 (Post-Approval Week 2):** Partner launch in **Remote Dueling Brotherhood (3,000 members)** with LiveKit Cloud + Tier-2 Overflow Spectating.
7. **Stage 6 (Growth):** Enable **Public Discovery + User-Installed Apps** (and iOS/Android if deferred in v1), then expand web-side ecosystem funnels (automated duels, drafts, tournaments, replays on `duelingdomain.com`).

---

## 9. Concrete PR Execution Breakdown (For Claude Code / Opus)

Execute in small, independently verifiable PRs against `main`:

1. **PR 1 — `feat(discord): activity auth, proxy framing, and Day-1 diagnostic spike`**
   - Add `@discord/embedded-app-sdk` to `packages/web`.
   - `Caddyfile`: allow `frame-ancestors https://discord.com https://*.discordsays.com` on Activity routes; remove conflicting `X-Frame-Options: DENY` for those paths.
   - `packages/web/src/lib/discord-activity-auth.ts`: OAuth code exchange + HMAC Bearer JWT (`dd_da_...`) + `users.discord_user_id` upsert/link.
   - Wire Bearer JWT into `packages/web/proxy.ts`, `packages/web/src/lib/session-identity.ts` (`source: 'discord_activity'`), and `requireRemoteActor` (`DISCORD_ACTIVITY_ENABLED=1`).
   - Hard-block `/api/remote/[slug]/recording`, Anthropic AI, and vision feedback for `source === 'discord_activity'`.
   - Add `/discord` spike page testing SDK init, JWT auth, Socket.IO over `/.proxy/socket.io`, `openExternalLink`, and LiveKit receive-only video decode.
   - **STOP & TEST ON REAL DEVICES** → confirm Plan A vs. Plan B before PR 2!

2. **PR 2 — `feat(discord): VC instance room binding, instant spectating, and Tier-2 overflow`**
   - Additive SQLite migration (`discord_instance_id`, `discord_channel_id`, `discord_guild_id`, `allow_spectators`, `seat_mode`, `remote_camera_reports`).
   - `POST /api/discord/instance/resolve` (Launch Pad / Take Seat / Auto-Spectate / Attach Web Slug / 1-click Solo Demo).
   - Graceful Tier-2 Digital-Twin overflow when `SPECTATORS_FULL` (Socket.IO state without LiveKit track).
   - Multi-guild scope support for Discord Activity rooms while preserving legacy single-`DISCORD_GUILD_ID` web behavior.

3. **PR 3 — `feat(remote): universal companion /cam (PC webcam + Phone QR) and Hybrid Digital seats`**
   - Enable `COOP`/`COEP` on `/duels/remote/:slug/cam` in `packages/web/next.config.ts` and wire local `@yugidraft/vision` execution on `/cam` (with Light Scan fallback for low-end phones).
   - Support `?mode=desktop` PC USB webcam mode on `/cam` with Wake Lock / keep-alive and 1-click `openExternalLink` launch from Activity.
   - Add `digital` (Manual Digital) seat controls (deck load/search + full zone placement/flip/move/LP/Deck Master) alongside `camera`/`phone` seats in 2–4p pods.
   - *(If Plan B was triggered in PR 1: route `/cam` card detections & board tracks over HTTP/Socket.IO instead of LiveKit data packets.)*

4. **PR 4 — `feat(discord): Split-Focus Activity UI, Layout SDK, moderation, and review polish`**
   - Full `/discord` Activity UI with `ACTIVITY_LAYOUT_MODE_UPDATE` (Focused/Fullscreen 68/32 split, Compact drawer, PIP mini scoreboard).
   - Mandatory **Hide / Mute / Report Camera** controls + `POST /api/remote/[slug]/report-camera` + admin outbox alert + host kick/mute.
   - `DISCORD_ACTIVITY_CARD_ART=1|0` approval kill-switch (rich text/stats + camera-crop fallback).
   - Eliminate all unmapped third-party client requests inside `/discord` (zero CSP warnings in Discord DevTools).
   - Add e2e + unit tests covering JWT auth scoping, recording block, instance auto-spectate, Tier-2 overflow, and `DISCORD_ACTIVITY_CARD_ART=0`.
