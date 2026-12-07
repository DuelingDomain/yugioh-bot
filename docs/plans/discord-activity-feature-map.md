# DuelCam Activity — Remote Duels feature map

Date: 2026-12-01. Branch `feat/discord-activity-full` (on top of PR #739, `feat/discord-activity`).
Goal from the owner: the Activity gets every Remote Duels feature that the website has.

## How the Activity differs from the website

- No Clerk. The client holds the `dd_da_…` Bearer in memory and sends it as `Authorization`. `proxy.ts` accepts it
  only on an allow list (PR 1: `/api/remote/*`, `/api/cards/*`). Every other API answers 401 to a Bearer.
- A document load has no Bearer. So a page under `/discord` cannot know the user on the server. The page is a client
  shell; data comes from the APIs after sign-in.
- Discord frames only `/discord` and `/discord/*` (Caddy). A full document load to a website path (`/duels/...`) leaves
  the Activity shell. A full reload also loses the Bearer and the SDK launch query (`frame_id`). So navigation inside
  the Activity must be client-side (Next router) and stay under `/discord`.
- `location.origin` is `https://<client_id>.discordsays.com`. A link that a phone or a browser opens must use the
  public web origin (`WEB_URL`), not `location.origin`.
- `target="_blank"` links do not open from the Discord iframe. Use `discordSdk.commands.openExternalLink`.
- `getUserMedia` (camera, microphone) can be blocked in Discord Desktop and mobile. The SDK has no camera permission
  for Activities. Plan: try the in-iframe camera first; if it fails, use the companion `/cam` page (phone QR or PC
  browser) opened with `openExternalLink`.
- The iframe is not cross-origin isolated (Discord's parent page has no COEP), so threaded WASM (vision models with
  `SharedArrayBuffer`) runs single-threaded or not at all.
- An `<img>` request has no Bearer. Card images (`/api/cards/:id/image`) are behind Clerk today, so they need an
  anonymous GET path in the Activity.
- PR 1 refuses recording, Anthropic AI reads and vision-feedback uploads for Activity sessions. This stays.

Legend for the last column:

- **As is** — works in the Activity with no change (once the shell and fetch layer exist).
- **Bearer** — needs Bearer auth plumbing (an allow-list entry in `proxy.ts`, or a new Activity-safe API).
- **Companion** — needs the companion camera (`/cam` via phone QR, or PC browser via `openExternalLink`).
- **Route** — needs a route under `/discord` (page, link mapping or navigation change).
- **Not possible** — cannot work in Discord, with the reason. **Refused** — off on purpose for Activity sessions.

## Pages

| Website page | Code | Activity status |
|---|---|---|
| Remote tables list (live + open tables, in `/duels`) | `app/(app)/duels/page.tsx` → `components/duel/lobby.tsx` + `components/remote/ui/history-rows.tsx` (`useRemoteLive`, `RemoteLiveRow`) | **Route.** `/duels` is behind Clerk and carries online-duel parts. New `/discord/remote` list reuses `useRemoteLive`, `RemoteLiveRow`, `RemoteHistoryRow`. |
| Match history (remote rows) | `/api/duels` merges `listHistory` into the online history | **Bearer + Route.** `/api/duels` is not on the Bearer list (and carries online data). Add `GET /api/remote?scope=history` (calls `listHistory`), show it on `/discord/remote`. |
| New Remote Duel form | `/duels/new?type=remote` → `components/duel/creator.tsx` (`RemoteSetupSection`, `createRemoteRoom`) | **Route.** The creator is the online form too. Launch pad under `/discord` reuses `RemoteSetupSection` + `createRemoteRoom`. |
| Table page (lobby room + table + spectator) | `app/(app)/duels/remote/[slug]/page.tsx` → `components/remote/ui/table.tsx` `RemoteTableScreen` | **Route.** `/discord/remote/[slug]` renders the same `RemoteTableScreen`. Server props: `tournament` = null, `watchAsAdmin` = false, `hybridEnabled` = true unless `REMOTE_HYBRID_USER_IDS` is set. |
| Replay page | `app/(app)/duels/remote/[slug]/replay/page.tsx` → `components/remote/ui/replay.tsx` | **Route.** `/discord/remote/[slug]/replay` renders `RemoteReplayScreen`. API `/api/remote/[slug]/replay` is already on the Bearer list. |
| Phone / PC camera page `/cam` | `app/(phone)/duels/remote/[slug]/cam/page.tsx`, `components/remote/phone/*`, `lib/remote/phone-capture.ts` | **Companion.** It stays a top-level page on the web origin (no Discord). The Activity must build the pair URL from the public origin and open it with `openExternalLink` (PC) or show the QR (phone). |
| Tournament match table / result panel | `findRemoteTournamentLink`, `/api/tournaments/[slug]/matches/[tmId]/remote*` | **Not possible in v1.** Tournament pages and APIs are Clerk-only and out of Activity scope (plan §1). The table still plays; result confirm opens the website (`openExternalLink`). |
| Admin watch list (owner sees private tables) | `admin-watch-list.tsx` (`/api/admin/access`), `?watch=1` | **Not possible (by design).** Admin APIs never accept a Bearer. PR 1 already removes owner spectate powers for Activity sessions. Owner uses the website. |

## Table features (inside `RemoteTableScreen`)

| Feature | Code | Activity status |
|---|---|---|
| Load table, join seat, leave, ready, start | `use-remote-room.ts`, `/api/remote/[slug]`, `/seat`, `/leave`, `/ready`, `/start` | **As is** (Bearer list covers `/api/remote/`). After leave the hook does `router.push("/duels")` → **Route** (map to `/discord/remote`). |
| Live updates (Socket.IO `remote:join`) | `use-remote-room.ts` `io(NEXT_PUBLIC_WS_URL)`, `/api/remote/[slug]/connection` | **Route.** Must connect same-origin through Discord's proxy, never to `NEXT_PUBLIC_WS_URL` (another host is blocked). Polling (5 s) is the fallback. |
| Format, rules, best-of, match timer, Set-from-Deck, first player | `lobby.tsx`, `/api/remote/[slug]/format` | **As is.** |
| Setup checklist and zones/calibration step | `lobby-checklist.tsx` (`/setup`), `lobby-zones-step.tsx`, `field-calibration.tsx` | **As is.** Calibration needs a feed; with a companion feed it works. |
| Saved deck select | `create.ts` `useSavedDecks` → `GET /api/decks` | **Bearer.** Allow `GET /api/decks` (exact path, GET only). A Discord-only user has no decks; a linked web user sees theirs. |
| Deck import (paste list, .ydk, ydke://) | `lobby-deck-list.tsx` → `POST /api/decks/import/preview`, `POST /api/decks/import/bulk` | **Bearer.** Allow these two POST paths. The routes already use `requireWebAccess` (Bearer resolves there). |
| Seat a deck | `/api/remote/[slug]/deck` | **As is.** |
| Copy invite | `lobby.tsx` `CopyInvite` (`location.origin`) | **Route.** Use the public web origin. Clipboard can be blocked in the iframe; the manual copy box already exists. VC members join by the instance anyway. |
| In-iframe webcam (seat camera) | `video-hub.tsx`, `lib/remote/video.ts` `RemoteVideo.connect` (`getUserMedia` + LiveKit publish) | **Companion (fallback).** Try first. When `getUserMedia` fails, the lobby offers the phone/PC companion. Needs device tests (Desktop, Web, mobile). |
| Phone pairing (QR + 8-char code) | `lobby-camera-preview.tsx` `PhonePanel`, `phone/pairing.tsx`, `/api/remote/[slug]/phone` | **Companion + Route.** Pair URL from the public origin. "Open camera link" goes through `openExternalLink` (this is the PC USB webcam path, `?mode=desktop` later). |
| Desktop webcam companion (built 2026-12-02) | `lobby-camera-preview.tsx` `CompanionPanel`, `components/remote/desktop-camera/*`, `lib/remote/keep-alive.ts`, `lib/remote/camera-device-client.ts`, `phone-server.ts` (`kind`, `remote_camera_devices`), `/api/remote/camera-device(s)` | **Companion (primary in the Activity).** The lobby skips `getUserMedia` while the frame policy blocks `camera`. "Use webcam" (W) gets a one-use 2-minute `kind:"desktop"` pair and opens `/cam#pair=…&mode=desktop` (fragment: never in server logs) with `openExternalLink`; the page connects and starts the camera with no code or click. "Remember this PC" (opt-in) stores a revocable 30-day credential that only asks for a camera link to the player's seated Activity table (voice-channel, solo or code-joined; the one the Activity showed last, `remote_instance_members.viewed_at`), also while the camera is live, so it moves with the player (never a website table, never a seat on phone or No camera). It can be ticked before Start camera. The desktop companion publishes 720p30 H.264 (VP8 fallback) for low delay, and the virtual board is off by default on every Activity seat. Keep-alive: worker timers, Web Lock, Wake Lock; the LiveKit publish exempts the tab from heavy timer throttling. Owner test: 30 min with Discord covering the browser on Windows. Phone QR stays second (P). |
| Receive opponent and phone video (LiveKit) | `video.ts`, `spectator-video.ts`, `/api/remote/[slug]/livekit` | **Route.** LiveKit URL goes through the `/livekit` URL Mapping (`patchUrlMappings`). Media (ICE/UDP/TURN) is the open spike question from PR 1. |
| Tap mode (tap a card on a feed to read it) | `tap-*.ts`, `recognizer.ts`, `recognition-backend.ts`, `@yugidraft/vision` | **As is, slower.** Local reader on received frames. No `SharedArrayBuffer` in the iframe → single-thread. Hybrid reader on (off when `REMOTE_HYBRID_USER_IDS` is set). The worker has no session, so `/dev/vision-assets/*` is public while the Activity and Remote Duels are on; the Activity loads the worker and ONNX Runtime from there too. Needs a device test. |
| Auto-detect / field watcher (local vision) | `field-watcher.tsx`, `use-field-watcher.ts` | **As is, slower** (same reason). Best run on the companion page later (plan §6.1, PR 3). |
| AI recognition (Anthropic) | `/api/remote-vision/ai`, `lib/remote-vision-ai.ts` | **Refused** (PR 1, kept). |
| Vision feedback uploads, diagnostics, learning | `/api/remote-vision/*`, `vision-feedback-setting.tsx` | **Refused** (PR 1, kept). Not on the Bearer list → 401; UI hides on error. |
| Recording (test recordings) | `use-test-recording.ts`, `/api/remote/[slug]/recording` | **Refused** (PR 1, kept: 403 for Activity sessions). |
| Read check (card read limits) | `lib/remote/read-check.ts`, `/api/remote/[slug]/read-check` | **As is.** |
| Card search, card data, card art in inspector | `catalog.ts` (`/api/cards/resolve`), `/api/remote/[slug]/search`, `/api/cards/:id/artworks` | **As is** (fetch with Bearer). |
| Card images (`<img>`, SVG `<image>`) | `catalog.ts` `cardArt` → `/api/cards/:id/image` | **Bearer (special).** An image request cannot carry a Bearer. Make `GET /api/cards/:id/image` skip Clerk while `DISCORD_ACTIVITY_ENABLED=1`. The route already serves anonymous requests (anonymous fetch queue). Card-art kill switch (`DISCORD_ACTIVITY_CARD_ART`) is PR 4. |
| Board actions: place, move, flip, LP, phases, chain, think/OK, counters, tokens, coin/dice, opening roll, pile viewer, undo, surrender, match timer | `table.tsx` + `/api/remote/[slug]/actions` (`remoteActionSchema`) | **As is.** |
| Rematch | `/api/remote/[slug]/rematch`; `table.tsx` pushes `/duels/remote/<new>` | **Route.** Map the push to `/discord/remote/<new>`. (Rebinding the instance to the rematch table: later.) |
| End of match → leave / back to list / New table | `table.tsx` (`router.push("/duels")`, `href="/duels/new?type=remote"`), `chrome.tsx` logo link | **Route.** Map to `/discord/remote` and the launch pad. |
| Host closed table notice | `table.tsx` `router.replace("/duels?notice=closed")` | **Route.** Map to `/discord/remote`. |
| Spectating (public tables) | `spectator-table.tsx`, `/api/remote/[slug]/spectate` | **As is + Route.** Leave links use `/duels` and `window.location.assign` → map to `/discord/remote` with client navigation. Spectator video: same LiveKit question. |
| Solo with bots (solo test table) | `remote_tables.solo`, solo create in `createRemoteRoom` | **As is** (create from the launch pad, "Solo demo"). Solo uses a local camera preview, so it needs no LiveKit. |
| Table talk (LiveKit voice) and voice commands | `use-voice.ts`, `lib/remote/voice.ts`, `/livekit?voice=1`, `/voice-diagnostics` | **Not needed / not possible.** Needs the microphone (`getUserMedia`), often blocked, and the players already talk in the Discord voice channel. Off by its own user list (`REMOTE_VOICE_USERS`); keep it off for Activity sessions. |
| Keyboard shortcuts | `table.tsx` keys | **As is.** Discord can take some keys (Esc in fullscreen). |
| Local storage (camera choice, calibration, prefs) | `camera-choice.ts`, others (all in try/catch) | **As is.** Storage on the discordsays.com origin can be partitioned; every read is guarded. |
| Links to other website pages (tournament, settings, deck builder) | various `<a href>` | **Route.** Inside the Activity: open on the public origin with `openExternalLink`. |

## Platform parts

| Part | Activity status |
|---|---|
| `ClerkProvider`, Clerk JS, `MarketingSessionHint` | **Route.** Must not load on `/discord` (third-party script, blocked by Discord's CSP, and no Clerk session). Root layout skips them for Activity requests. |
| PostHog page views (`PageViews`) | **Route.** Skip on `/discord` (third-party host; Activity sends no analytics in v1). |
| `COOP`/`COEP` on `/duels/remote/:slug` | Not applied to `/discord/*` (an iframe cannot be isolated under Discord). |
| Instance routing (VC `instanceId` → table) | **New** (plan §5.2): `remote_tables.discord_instance_id/channel_id/guild_id` (labels only, one community) + `POST /api/discord/instance`. |

## Build order

1. Shell + fetch layer + links (this branch, built 2026-12-01; the in-iframe camera falls back to the phone/browser camera page): `/discord` launch pad, `/discord/remote`, `/discord/remote/[slug]`,
   `/discord/remote/[slug]/replay`; Bearer for decks, deck import and history; anonymous card images; same-origin
   Socket.IO; `/livekit` mapping; public origin for pairing and invites; `openExternalLink` for external links;
   instance binding.
2. Device tests (owner): in-iframe camera, LiveKit media, Socket.IO transport on Desktop, Web, mobile.
3. Companion `/cam` `?mode=desktop` (PC webcam), vision on `/cam`, digital seats (plan PR 3).
4. Moderation (hide/report camera), layout modes, card-art kill switch (plan PR 4).

## Voice-channel auto lobby (2026-12-01, branch `feat/discord-auto-lobby`)

- Opening DuelCam goes straight to the instance's table (`POST /api/discord/instance` with `enter`): the first person makes
  it (1v1, first open format, tap reading, public) and hosts; the next ones take an open seat, or watch (Take seat when one
  opens). Same in a DM or group DM. One table per instance: BEGIN IMMEDIATE plus the live-instance unique index.
- Lobby (Activity only, `ActivityTableSlot`): Invite = `openInviteDialog` (I), More menu (M) with the website link, join by
  code, solo demo and lists; host changes Players (2-4) and Public/Private (`POST /api/discord/instance/table`).
  Private = the voice channel's members (`remote_instance_members`) and people with the code.
- Leave seat keeps the person watching; a host with other players hands the table on; the last player ends it.
- Presence: a 20 s heartbeat. In a lobby a seat frees 90 s after the last check-in (the spectator slot rule); a running duel
  keeps every seat and shows "X disconnected · waiting". Reopening in the same channel returns to the seat; from another
  channel the launch pad offers "Return to your table". A rematch keeps the channel; watchers follow it.
