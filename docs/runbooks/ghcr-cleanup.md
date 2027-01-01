# Clean GHCR images

Workflow: `.github/workflows/ghcr-cleanup.yml`. Setup notes: [GHCR owner setup and retention](../deployment/vm-runbook.md#ghcr-owner-setup-and-retention).

## Purpose

Deletes old container image versions so registry storage stays small. Rollback keeps working.

## Schedule & triggers

| Trigger | When |
|---|---|
| Schedule | `17 5 * * 0` = Sunday 05:17 UTC |
| Manual | `workflow_dispatch`, no inputs |

Shares group `deploy-production` with [Deploy](deploy.md). It waits for a running deploy.

## What it changes

Deletes versions of `yugioh-bot-{duel,web,worker,ws,bot}` in GHCR. It keeps:

- all GHCR digests for the running application images
- all digests from the last ten distinct healthy SHAs in the VM receipt, including old or untagged images reused recently
- the newest 10 old plain-SHA versions made before 2026-10-21
- every version with a name tag such as `production`, `production-prev` or a cache tag
- anything younger than 7 days.

## Depends on

Cleanup sends the workflow revision’s inspection helper over pinned SSH using the production VM secrets. Under the deploy lock it reads `/var/backups/yugioh-bot/confirmed.json` and inspects Docker. A busy lock, missing predecessor, unresolved cutover, different running IDs or unreadable evidence blocks deletion. The Actions token needs repository read and package write access. The packages must be public. If a kept manifest cannot be read, the job stops and deletes nothing.

## Run it by hand

```bash
gh workflow run ghcr-cleanup.yml -R DuelingDomain/yugioh-bot
```

Local checks: `node --test scripts/ci/release-safety.test.mjs`.

## Check it worked

```bash
gh run list -R DuelingDomain/yugioh-bot --workflow ghcr-cleanup.yml --limit 3
```

Open the run. The log lists the deleted versions per package.

## When it fails

| Sign | Action |
|---|---|
| Cleanup suspended | Inspect the latest deployment and `/var/backups/yugioh-bot/cutover-pending`. Confirm a healthy deployment or rollback before retrying. Leave the marker for Deploy to clear. |
| 403 or 404 on a package | Package is not public or not linked to the repo. Fix in package settings. |
| Stops on a manifest | A retained version is damaged. Do not delete by hand. Ask the owner. |
| Rollback tag missing later | Check the VM receipt. Recorded SHAs can roll back by digest even if a tag is missing. |

Health: last scheduled run 10-18, success. The next run is due Sunday 10-25.

## Cost/limits

Free. About 20 minutes at most.
