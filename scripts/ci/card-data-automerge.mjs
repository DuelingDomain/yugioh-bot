/**
 * Merge a bot-made card-data PR after its Test run passed (called from the
 * card-data-automerge workflow on Test workflow_run). Node builtins and gh only.
 *
 * The merge must use ENGINE_DATA_PR_TOKEN: a merge made with GITHUB_TOKEN does not
 * start the push Test on main, so Deploy would never run.
 *
 * Only these PRs are eligible: same-repository branches chore/format-staples-* and
 * chore/effect-tags, base main, not draft, every commit authored and committed by the
 * publish scripts' github-actions[bot] identity, and only allow-listed data files.
 * A person can stop it with the `no-automerge` label or any own commit on the branch.
 */
import { gh as runGh, releaseIdle } from "./release-idle.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BRIDGE_FILES, BRIDGE_PIN_FILE } from "./bridge-artifacts.mjs";
import { BRIDGE_JUDGEMENT_FILE } from "./bridge-judgements.mjs";
import { EFFECT_FILES } from "./publish-effect-tags.mjs";

export const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };
export const STAPLES_PREFIX = "chore/format-staples-";
export const EFFECT_BRANCH = "chore/effect-tags";
export const STOP_LABEL = "no-automerge";
const EFFECT_PIN_FILE = "packages/shared/src/cards/effects/artifact.ts";
/** Source files that may change only in their 64-hex pin values. */
export const PIN_FILES = new Set([EFFECT_PIN_FILE, BRIDGE_PIN_FILE]);
/** Allowed file statuses; removals, renames, copies and mode-only changes never auto-merge. */
const FILE_STATUSES = new Set(["modified", "added"]);
const STAPLES_FILES = ["packages/shared/data/staples/usage.json", "packages/shared/data/staples/bridge-observations.json"];

/** Which allow-list applies to a branch, or null when the branch never auto-merges. */
export function cardDataKind(branch) {
  if (typeof branch !== "string") return null;
  if (branch === EFFECT_BRANCH) return "effects";
  if (branch.startsWith(STAPLES_PREFIX) && /^[a-f0-9]{8}-[a-f0-9]{8}$/.test(branch.slice(STAPLES_PREFIX.length))) return "staples";
  return null;
}

export function allowedFiles(kind) {
  if (kind === "staples") return new Set(STAPLES_FILES);
  if (kind === "effects") return new Set([...EFFECT_FILES, ...BRIDGE_FILES, BRIDGE_JUDGEMENT_FILE]);
  return new Set();
}

/** Pure check of one PR. Returns null when it may merge, else the reason to skip. */
export function automergeBlocker({ repository, headSha, pr, commits, files }) {
  const kind = cardDataKind(pr?.head?.ref);
  if (!kind) return "branch is not a card-data branch";
  if (pr.state !== "open") return "PR is not open";
  if (pr.draft) return "PR is a draft";
  if (pr.base?.ref !== "main") return "base is not main";
  if (pr.head?.repo?.full_name !== repository) return "head is in another repository";
  if (pr.head.sha !== headSha) return "PR head moved after this Test run";
  if (hasStopLabel(pr)) return `label ${STOP_LABEL}`;
  // stage-bridges marks a failed bridge quality gate in the body; a person must decide.
  if (/do not merge/i.test(pr.body ?? "")) return "PR body says do not merge";
  if (!Array.isArray(commits) || commits.length === 0) return "no commits";
  if (commits.length !== pr.commits) return `listed ${commits.length} of ${pr.commits} commits`;
  for (const commit of commits) {
    const { author, committer } = commit.commit ?? {};
    if (author?.name !== BOT.name || author?.email !== BOT.email || committer?.name !== BOT.name || committer?.email !== BOT.email) {
      return `commit ${String(commit.sha).slice(0, 8)} is not from the publish bot`;
    }
  }
  if (!Array.isArray(files) || files.length === 0) return "no changed files";
  if (files.length !== pr.changed_files) return `listed ${files.length} of ${pr.changed_files} changed files`;
  const allowed = allowedFiles(kind);
  const outside = files.filter(file => !allowed.has(file.filename) || (file.previous_filename && !allowed.has(file.previous_filename)));
  if (outside.length) return `changes files outside the ${kind} allow-list: ${outside.map(file => file.filename).join(", ")}`;
  const status = files.find(file => !FILE_STATUSES.has(file.status) || file.previous_filename);
  if (status) return `file ${status.filename} has status ${status.status}`;
  return null;
}

export function hasStopLabel(pull) { return (pull.labels ?? []).some(label => label.name === STOP_LABEL); }

/** Only the quoted 64-hex pin values may differ between base and head. */
export function onlyPinsDiffer(before, after) {
  const mask = text => text.replace(/"[a-f0-9]{64}"/g, '"<pin>"');
  return typeof before === "string" && typeof after === "string" && mask(before) === mask(after);
}

/** Null when every Test run for the head commit completed with success; else the reason. */
export function testRunsBlocker(runs) {
  if (!runs.length) return "no Test run for the head commit";
  const bad = runs.find(run => run.status !== "completed" || run.conclusion !== "success");
  return bad ? `Test run ${bad.id} is ${bad.status === "completed" ? bad.conclusion : bad.status}` : null;
}

/** Open staples PRs other than `number`, split by age. Newer PRs replace older ones. */
export function staplesSiblings(openPulls, repository, number) {
  // A draft or stopped PR cannot replace an older one: it may never merge.
  const staples = openPulls.filter(pull => cardDataKind(pull.head?.ref) === "staples" && pull.head?.repo?.full_name === repository && pull.base?.ref === "main"
    && !pull.draft && !hasStopLabel(pull));
  return { older: staples.filter(pull => pull.number < number), newer: staples.filter(pull => pull.number > number) };
}

/** Head tree modes must be regular files (100644); pin files may change only pin values. */
export function fileContentBlocker({ repository, headSha, pr, files, api, raw }) {
  const trees = new Map();
  const tree = sha => { if (!trees.has(sha)) trees.set(sha, api(`repos/${repository}/git/trees/${sha}`).tree); return trees.get(sha); };
  const root = api(`repos/${repository}/git/commits/${headSha}`).tree.sha;
  for (const file of files) {
    const parts = file.filename.split("/");
    let entry, sha = root;
    for (const part of parts) {
      entry = tree(sha).find(item => item.path === part);
      if (!entry) return `file ${file.filename} is missing in the head tree`;
      sha = entry.sha;
    }
    if (entry.type !== "blob" || entry.mode !== "100644") return `file ${file.filename} has mode ${entry.mode}`;
  }
  const pins = files.filter(file => PIN_FILES.has(file.filename));
  if (pins.length) {
    const base = api(`repos/${repository}/compare/${pr.base.sha}...${headSha}`).merge_base_commit.sha;
    for (const file of pins) {
      if (file.status !== "modified") return `pin file ${file.filename} has status ${file.status}`;
      if (!onlyPinsDiffer(raw(file.filename, base), raw(file.filename, headSha))) return `pin file ${file.filename} changes more than pin values`;
    }
  }
  return null;
}

export function runAutomerge({ env = process.env, gh = runGh } = {}) {
  const repository = env.GITHUB_REPOSITORY, branch = env.HEAD_BRANCH, headSha = env.HEAD_SHA;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid GitHub repository");
  if (!/^[a-f0-9]{40}$/.test(headSha ?? "")) throw new Error("Invalid head SHA");
  if (!env.GH_TOKEN) throw new Error("ENGINE_DATA_PR_TOKEN is missing. A GITHUB_TOKEN merge would not start Test/Deploy on main, so nothing is merged.");
  const log = message => console.log(message);
  if (!cardDataKind(branch)) { log(`Skip: ${branch} is not a card-data branch`); return { status: "skipped" }; }
  const api = (path, ...extra) => JSON.parse(gh("api", "-H", "Accept: application/vnd.github+json", ...extra, path));
  const owner = repository.split("/")[0];
  const candidates = api(`repos/${repository}/pulls?state=open&base=main&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  if (candidates.length !== 1) { log(`Skip: ${candidates.length} open PRs for ${branch}`); return { status: "skipped" }; }
  const number = candidates[0].number;
  const pr = api(`repos/${repository}/pulls/${number}`);
  const pages = path => api(path, "--paginate", "--slurp").flat();
  const commits = pages(`repos/${repository}/pulls/${number}/commits?per_page=100`);
  const files = pages(`repos/${repository}/pulls/${number}/files?per_page=100`);
  const skip = reason => { log(`Skip #${number}: ${reason}`); return { status: "skipped", reason }; };
  const blocker = automergeBlocker({ repository, headSha, pr, commits, files });
  if (blocker) return skip(blocker);
  const contentBlocker = fileContentBlocker({ repository, headSha, pr, files, api, raw: (path, ref) => gh("api", "-H", "Accept: application/vnd.github.raw", `repos/${repository}/contents/${path}?ref=${ref}`) });
  if (contentBlocker) return skip(contentBlocker);
  // Every Test run for this commit (PR and dispatch) must be finished and green.
  const runs = api(`repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`).workflow_runs
    .filter(run => run.path === ".github/workflows/test.yml");
  const runsBlocker = testRunsBlocker(runs);
  if (runsBlocker) return skip(runsBlocker);
  const runUrl = env.RUN_URL ?? "";
  let older = [];
  if (cardDataKind(branch) === "staples") {
    const siblings = staplesSiblings(pages(`repos/${repository}/pulls?state=open&base=main&per_page=100`), repository, number);
    if (siblings.newer.length) {
      const newest = Math.max(...siblings.newer.map(pull => pull.number));
      gh("pr", "close", String(number), "--repo", repository, "--comment", `Superseded by #${newest} (newer measured staples). Closed by card-data auto-merge.`);
      log(`Closed #${number}: superseded by #${newest}`);
      return { status: "superseded", number, by: newest };
    }
    older = siblings.older;
  }
  if (!releaseIdle(path => api(`repos/${repository}/${path}`))) return skip("main release changed or is not deployed");
  // --match-head-commit refuses the merge if anyone pushed after the checked commit.
  gh("pr", "merge", String(number), "--repo", repository, "--merge", "--delete-branch", "--match-head-commit", headSha,
    "--subject", `Merge pull request #${number} from ${repository.split("/")[0]}/${branch}`,
    "--body", `${pr.title}\n\nAuto-merged after Test passed: ${runUrl}`);
  log(`Merged #${number} (${branch} @ ${headSha.slice(0, 8)})`);
  for (const pull of older) {
    // Another branch's run may close the same PR at the same time; the merge already happened.
    try {
      gh("pr", "close", String(pull.number), "--repo", repository, "--comment", `Superseded by #${number}, which was merged after Test passed. Closed by card-data auto-merge.`);
      log(`Closed #${pull.number}: superseded by #${number}`);
    } catch (error) { console.log(`::warning::Could not close superseded #${pull.number}: ${error instanceof Error ? error.message : error}`); }
  }
  return { status: "merged", number, closed: older.map(pull => pull.number) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { runAutomerge(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
