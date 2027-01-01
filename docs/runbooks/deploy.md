# Deploy

Workflow: `.github/workflows/deploy.yml`. Full guide: [VM runbook](../deployment/vm-runbook.md#automatic-production). Rollback: [Image rollback](../deployment/vm-runbook.md#image-rollback).

## Purpose

Deploy consumes a complete artifact set from one successful main Test attempt or rebuilds that SHA in Actions. The VM only pulls.

## Schedule & triggers

| Trigger | Detail |
|---|---|
| Automatic | After a green **Test** push run on `main`. Waits up to 3600 s for idle duels. Skips a run if a newer one is queued |
| Manual | Inputs `ref` (required), `force` (deploy during live games), `rollback` (older SHA) |

Main push Test runs finish; only the newest pending push waits. Deploy uses group `deploy-production`, queue max. [GHCR cleanup](ghcr-cleanup.md) uses the same group.

## What it changes

- Images `yugioh-bot-{duel,web,worker,ws,bot}` in GHCR (tag `release-<sha>`; `production` and `production-prev` move).
- `/opt/yugioh-bot` on the VM, the running containers, a database backup, and database migrations.
- A Sentry release (if `SENTRY_AUTH_TOKEN` exists).

Automatic jobs: `prepare`, `deploy`, `retain`, `report-release`, `indexnow`. Fallback builds and manual non-rollback runs also use `voice-assets` and `build`.

## Depends on

`VM_HOST`, `VM_USER`, `VM_PORT`, `VM_SSH_KNOWN_HOSTS`, `VM_SSH_PRIVATE_KEY` (`production` environment). Optional `SENTRY_AUTH_TOKEN`. Public GHCR packages. Variable `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`. Docker Compose, HTTPS-capable curl and `ca-certificates` on the VM.

## Run it by hand

```bash
R=DuelingDomain/yugioh-bot
# Deploy main
gh workflow run deploy.yml -R $R --ref main -f ref=main
# Deploy during live games (engine preflight still runs)
gh workflow run deploy.yml -R $R --ref main -f ref=main -f force=true
# Roll back: choose a confirmed main SHA from /var/backups/yugioh-bot/confirmed.json with a green push Test
gh workflow run deploy.yml -R $R --ref main -f ref=<full-sha> -f rollback=true
```

Image rollback does not undo database changes. Read the rollback section before an incompatible schema change.

## Check it worked

```bash
gh run list -R DuelingDomain/yugioh-bot --workflow deploy.yml --limit 5
curl -s -o /dev/null -w '%{http_code}\n' https://app.duelingdomain.com/sign-in   # expect 200
```

The run log prints `Production deployed SHA`. When Deploy completes, **Full Suite** checks the target of that attempt if `Deploy over SSH` succeeded. This includes manual releases, rollbacks and releases where retention or Sentry later failed. A skipped Deploy or a retry of reporting alone starts no tests. See [Test and nightly](test-and-nightly.md#schedule--triggers).

On the VM: `docker compose -f docker-compose.yml ps`.

## When it fails

| Sign | Action |
|---|---|
| Run `skipped` | A newer release replaced it. Normal. |
| Waits a long time | Live duels. Wait, or use `force=true`. |
| Engine preflight fails | See [engine bundle checks](../deployment/vm-runbook.md#before-a-deploy-that-changes-the-engine-bundle). |
| SSH step fails | Check the VM secrets and `VM_SSH_KNOWN_HOSTS`. |
| Health check fails | Read the VM logs. Use the rollback command. |

Before the first cutover, look for `Recorded live predecessor`. If the VM cannot verify the running images and digests, Deploy warns and continues. Keep the protected backup and `:prev` images for [local recovery](../deployment/vm-runbook.md#image-rollback). Deploy skips pruning and registry tag updates until a receipt includes a predecessor. A pre-cutover refusal restores the checkout and the original `:latest` IDs.

Partial deploys restart changed services and retire a removed bot. Unchanged web must still pass the login/session checks. Caddy is recreated only for changed configuration or a stopped container on this path. Bot health is required within 180 seconds when declared. After the parallel waits, each HTTPS probe through local Caddy gets six attempts of up to ten seconds with a one-second delay between attempts. Deploy rechecks container health, identity and start times before writing the receipt. A failed cutover leaves `cutover-pending` in the backup directory and suspends GHCR cleanup until a successful deployment. A receipt transfer warning leaves the deploy healthy and skips tag updates. SQLite lock/startup failures remain deployment failures.

## Cost/limits

Up to 180 minutes per run. Free runner time. GHCR storage is trimmed weekly by [Clean GHCR images](ghcr-cleanup.md).
