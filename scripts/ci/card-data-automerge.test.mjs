import assert from "node:assert/strict";
import { test } from "node:test";
import { BOT, runAutomerge } from "./card-data-automerge.mjs";

const repository = "Org/repo", sha = "a".repeat(40);
const branch = n => `chore/format-staples-${String(n).padStart(8, "0")}-deadbeef`;
const pull = (number, ref = branch(number), extra = {}) => ({ number, state: "open", draft: false, title: "chore(cards): refresh measured format staples", body: "Refresh", labels: [],
  base: { ref: "main" }, head: { ref, sha, repo: { full_name: repository } }, ...extra });
const botCommit = { sha: "b".repeat(40), commit: { author: { ...BOT }, committer: { ...BOT } } };
const files = [{ filename: "packages/shared/data/staples/usage.json" }, { filename: "packages/shared/data/staples/bridge-observations.json" }];

function fakeGh({ pr, commits = [botCommit], changed = files, open = [pr] }) {
  const calls = [];
  const gh = (...args) => {
    calls.push(args);
    if (args[0] !== "api") return "";
    const path = args.at(-1);
    if (path.includes("/commits")) return JSON.stringify([commits]);
    if (path.includes("/files")) return JSON.stringify([changed]);
    if (path.includes("head=")) return JSON.stringify([pr]);
    if (/pulls\/\d+$/.test(path)) return JSON.stringify(pr);
    return JSON.stringify([open]);
  };
  return { gh, calls };
}

test("merges only a bot-made card-data PR with the PAT, closes older staples PRs, and skips human or foreign changes", () => {
  const env = { GITHUB_REPOSITORY: repository, HEAD_BRANCH: branch(20), HEAD_SHA: sha, GH_TOKEN: "pat" };
  const pr = pull(20);
  const ok = fakeGh({ pr, open: [pull(10), pr] });
  assert.deepEqual(runAutomerge({ env, gh: ok.gh }), { status: "merged", number: 20, closed: [10] });
  const merge = ok.calls.find(args => args[0] === "pr" && args[1] === "merge");
  assert.ok(merge.includes("--match-head-commit") && merge.includes(sha) && merge.includes("--merge"));
  assert.ok(ok.calls.some(args => args[0] === "pr" && args[1] === "close" && args[2] === "10"));

  const newer = fakeGh({ pr, open: [pr, pull(30)] });
  assert.deepEqual(runAutomerge({ env, gh: newer.gh }), { status: "superseded", number: 20, by: 30 });
  assert.ok(!newer.calls.some(args => args[1] === "merge"));

  const human = fakeGh({ pr, commits: [botCommit, { sha: "c".repeat(40), commit: { author: { name: "Owner", email: "o@example.test" }, committer: { ...BOT } } }] });
  assert.equal(runAutomerge({ env, gh: human.gh }).status, "skipped");
  const foreign = fakeGh({ pr, changed: [...files, { filename: ".github/workflows/deploy.yml" }] });
  assert.match(runAutomerge({ env, gh: foreign.gh }).reason, /outside the staples allow-list/);
  const stopped = fakeGh({ pr: pull(20, branch(20), { labels: [{ name: "no-automerge" }] }) });
  assert.equal(runAutomerge({ env, gh: stopped.gh }).status, "skipped");
  const gate = fakeGh({ pr: pull(20, "chore/effect-tags", { body: "**Draft: bridge quality gate failed. Do not merge until fixed.**" }) });
  assert.match(runAutomerge({ env: { ...env, HEAD_BRANCH: "chore/effect-tags" }, gh: gate.gh }).reason, /do not merge/);
  for (const other of ["chore/engine-data-update", "feat/x"]) assert.equal(runAutomerge({ env: { ...env, HEAD_BRANCH: other }, gh: () => { throw new Error("no gh call"); } }).status, "skipped");
  assert.throws(() => runAutomerge({ env: { ...env, GH_TOKEN: "" }, gh: ok.gh }), /ENGINE_DATA_PR_TOKEN/);
});
