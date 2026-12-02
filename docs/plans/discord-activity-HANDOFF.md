# Discord Activity (DuelCam) — handoff for the new chat (2026-12-01)

Plan: `docs/plans/discord-activity-remote-duels.md`. Branch `feat/discord-activity` (from main 06733ed5a + plan commit).
Status: **owner APPROVED smaller v1 on 2026-12-01.** Building PR 1 (auth + framing + `/discord` diagnostics) first.

## Owner wishes (2026-12-01)
- Keep the standalone website working as now (Clerk sign-in + waitlist unchanged).
- Discord Activity users: sign up with Discord, no waitlist, use the app at once, added to our system.
- Website keeps the waitlist for now (remove later). If the split is not possible, remove the waitlist.
- Get to Discord App Verification fast and stay compliant.
- See the UI inside Discord; test solo with a bot, then with a real person.
- Owner has a private Discord server with the DuelCam Activity set up. Offered to add the Domain bot — not needed (plan keeps apps separate).
- Workers = Opus 5.5 medium (`opus-medium`); Fable 5.2 advisor reviews each part. No Sonnet 5.5 workers.

## Review findings (told to the owner)
- Split is possible: Activity sign-in creates a `users` row by `discord_user_id` without Clerk (schema allows null email + null clerk id). Web waitlist unchanged.
- Gap: a Discord-only user who opens the website hits the Clerk waitlist. Fix: link via existing `/welcome-back` Discord recovery flow (verify it works for users with no email / no Clerk id).
- `REMOTE_DUELS_USERS` on prod is a list — admit `source === 'discord_activity'` when `DISCORD_ACTIVITY_ENABLED=1` (plan §2).
- Proposed smaller v1 for review: Discord sign-in, join by voice-channel instance, Solo Demo with bot, spectating, hide/mute/report per camera, recording block, disclaimer, card-art switch. After approval: manual digital seats, vision on `/cam` (COOP/COEP), Tier-2 overflow, PIP, mobile.
- Proposed: keep all Discord servers in the one community (`DISCORD_GUILD_ID`); store `discord_guild_id` only as a label (plan §5.1 multi-guild scoping is large/risky).
- Plan says CAX11 4 GB; prod is 3.8 GB with LiveKit on the same box. Montreal media VM decision (marketing worktree `data/briefs/marketing/strategy/capacity-decision.md`) must come before the 3,000-member launch.
- PR #738 (privacy/terms) still OPEN — merge before submit.
- Caddy framing change must touch only Activity routes; login flow must never break.

## Owner portal steps (asked, not confirmed done)
1. OAuth2 Client Secret → owner puts it in `packages/web/.env.local` as `DISCORD_ACTIVITY_CLIENT_SECRET` (never paste in chat).
2. OAuth2 Redirects: add `https://127.0.0.1`.
3. Activities → URL Mappings: `/` → cloudflared tunnel to local :3000 for testing (later `app.duelingdomain.com`).
4. Activities → Settings: enable, Desktop + Web first.

## Test plan
1. Local :3000 via tunnel; `/discord` diagnostics page (SDK ready, auth, Socket.IO, LiveKit video, openExternalLink).
2. Solo Demo vs bot. 3. Partner joins VC + Activity, takes a seat; third account spectates.
4. Desktop → Web → phone. 5. Prod on owner's go, repeat, submit with Discovery OFF.
Owner sends screenshots (Discord Desktop DevTools Ctrl+Shift+I for console).

## Open questions for the owner
- Approve smaller v1 + single community scope?
- "A5.5" was read as Sonnet 5.5 — confirm.

## Owner decisions (2026-12-01, after review)
- Smaller v1 approved.
- One community: every Discord server's players go into our single `DISCORD_GUILD_ID` community. `discord_guild_id` is a label only. No multi-guild scoping (plan §5.1 multi-server part is dropped).
- Discord-only users get in with no waitlist — in the Activity AND when they later open the website. Goal: collect as many users as possible so matchmaking can come later.
- Workers = Opus 5.5 medium (the "A5.5" question is closed).
- 2026-12-01: Owner wants to test against PROD directly — no cloudflared tunnel. PR 1 ships to main behind DISCORD_ACTIVITY_ENABLED (default 0); owner adds the secret to the VM .env and we turn the flag on.
