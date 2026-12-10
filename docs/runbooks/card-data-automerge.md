# Card data auto-merge

Workflow: `.github/workflows/card-data-automerge.yml`. Script: `scripts/ci/card-data-automerge.mjs`.

## Purpose

Merges the bot-made card-data PRs after their Test run passes. Then the push Test on `main` runs and Deploy sends the data to production. No person must merge these PRs.

## Which PRs

| Branch | Made by | Auto-merge |
|---|---|---|
| `chore/format-staples-<base>-<hash>` | [Format staples](format-staples.md) | Yes |
| `chore/effect-tags` | [Effect tagging](effect-tagging.md) `publish` | Yes |
| `chore/engine-data-update` | [Engine data update](engine-data-update.md) | **No.** Engine data changes card scripts. A person reviews it. |
| All other branches | People | **Never** |

The script merges a PR only when all of these are true:

- The Test run for the PR head commit has the conclusion `success`.
- The PR is open, not a draft, has base `main` and comes from this repository.
- The PR head is still the commit that Test checked (`--match-head-commit`).
- Each commit has the author and committer `github-actions[bot]` (the identity that the publish scripts use). One commit by a person stops auto-merge.
- The PR changes only the allowed data files for its branch.
- The PR does not have the label `no-automerge`, and its body does not say "do not merge" (a failed bridge quality gate writes this).

## Superseded staples PRs

A newer staples PR replaces an older one.

- If a newer open staples PR exists, the script closes the older PR when its Test passes. It does not merge it.
- After a merge, the script closes all older open staples PRs.
- Closed branches stay. The publish script uses them to not make the same PR again.

## Schedule & triggers

`workflow_run` after each completed `Test` run (events `pull_request` and `workflow_dispatch`). Runs once at a time (group `card-data-automerge`). It uses the `main` copy of the workflow and script. It does not check out PR code.

## Depends on

| Need | Note |
|---|---|
| `ENGINE_DATA_PR_TOKEN` | The merge must use this token. A merge with `GITHUB_TOKEN` does not start the push Test, so Deploy does not run. If the secret is missing, the job fails and merges nothing. The token needs Contents and Pull requests write. |
| Repository setting `allow_auto_merge` | **Not needed.** The script merges directly after Test passes. `main` has no required checks, so GitHub auto-merge would merge before CI. |

## Stop it

- For one PR: add the label `no-automerge`, or push your own commit to the branch.
- For all PRs: disable the workflow: `gh workflow disable card-data-automerge.yml -R DuelingDomain/yugioh-bot`.

## Run it by hand

Re-run the merge for a PR: re-run its passed Test run, or run Test on the branch:

```bash
gh workflow run test.yml -R DuelingDomain/yugioh-bot --ref chore/format-staples-<base>-<hash> -f nightly=false
```

## Check it worked

```bash
gh run list -R DuelingDomain/yugioh-bot --workflow card-data-automerge.yml --limit 5
gh pr list -R DuelingDomain/yugioh-bot --state merged --search "head:chore/format-staples" --limit 3
gh run list -R DuelingDomain/yugioh-bot --workflow test.yml --branch main --event push --limit 3
```

The log says `Merged #N`, `Closed #N: superseded by #M` or `Skip #N: <reason>`. After a merge, a push Test on `main` must start, then Deploy.

## When it fails

| Sign | Cause | Action |
|---|---|---|
| `ENGINE_DATA_PR_TOKEN is missing` | Secret missing or empty | Add the secret. Then re-run the PR's Test. |
| `Skip #N: commit ... is not from the publish bot` | A person pushed to the branch | Merge by hand after review. |
| `Skip #N: PR head moved after this Test run` | New commit on the branch | Normal. The next Test run merges it. |
| `Skip #N: changes files outside the ... allow-list` | Publish script changed more files | Check the PR by hand. Update the allow-list in the script only for a real new data file. |
| `gh pr merge` error: merge conflict | `main` changed the same file | Close the PR. The next scheduled run makes a new one. |
| Merged, but no push Test on `main` | Merge did not use the PAT | Check the job env. Run Deploy by hand after a green Test (see [deploy](deploy.md)). |

## Cost/limits

Free. Each merge starts a production deploy. Deploy waits for live duels and drafts (up to 60 minutes).
