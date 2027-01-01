import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const shaPattern = "[0-9a-f]{40}";
const automaticTitle = new RegExp(`^Deploy (${shaPattern}) \\(Test success\\)$`);
const manualTitle = new RegExp(`^Deploy (${shaPattern})$`);

// The Deploy run's head_sha is the workflow revision. The run title records
// the automatic target (or manual SHA input), and the healthy artifact records
// the resolved target when the operator dispatched a symbolic ref.
export function deployedCommit(run, jobs, artifacts = []) {
  const deploy = jobs.find(job => job.name === "Deploy to Production VM");
  if (!deploy?.steps?.some(step => step.name === "Deploy over SSH" && step.conclusion === "success")) {
    return undefined;
  }
  if (run.event === "workflow_run") return automaticTitle.exec(run.display_title)?.[1] ?? "";
  if (run.event !== "workflow_dispatch") return "";
  const recorded = new RegExp(`^production-deployed-(${shaPattern})-${run.run_attempt}$`);
  const matches = artifacts.flatMap(artifact => recorded.exec(artifact.name)?.[1] ?? []);
  return matches.length === 1 ? matches[0] : manualTitle.exec(run.display_title)?.[1] ?? "";
}

export function confirmedDeployment(api, run) {
  const path = `actions/runs/${run.id}`;
  const { jobs } = api(`${path}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const vm = jobs.find(job => job.name === "Deploy to Production VM");
  const ssh = vm?.steps?.find(step => step.name === "Deploy over SSH" && step.conclusion === "success");
  if (!ssh) return;
  const time = ssh.completed_at;
  // The validation step records the resolved SHA even for manual symbolic refs.
  // Older workflow revisions only have the run title and the one-day artifact.
  const validation = vm.steps.find(step => step.name.startsWith("Validate prepare commit output ") && step.conclusion === "success");
  let sha = validation ? /^Validate prepare commit output ([0-9a-f]{40})$/.exec(validation.name)?.[1] : deployedCommit(run, jobs);
  if (!validation && !sha && run.event === "workflow_dispatch") {
    sha = deployedCommit(run, jobs, api(`${path}/artifacts?per_page=100`).artifacts);
  }
  if (!sha || !time) throw new Error(`Cannot identify confirmed deployment ${run.id}/${run.run_attempt}`);
  return { sha, time };
}

// Reruns retain their original creation date. Page through Deploy itself and
// inspect only runs that could have cut over since the latest known SSH success.
// GitHub permits reruns for 30 days. Older runs cannot be newer deployments, and
// log expiry after 90 days refreshes their updated_at, so that date proves nothing.
const rerunWindow = 31 * 86_400_000;
export function latestDeployment(api) {
  let latest;
  for (let page = 1; ; page++) {
    const { workflow_runs: runs } = api(`actions/workflows/deploy.yml/runs?per_page=100&page=${page}`);
    for (const run of runs) {
      if (run.head_branch !== "main") continue;
      if (latest && Date.parse(run.created_at) < Date.parse(latest.time) - rerunWindow) return latest; // newest first
      if (latest && run.status === "completed" && run.updated_at < latest.time) continue;
      // A retry of just Sentry or retention has no SSH job of its own.
      for (let attempt = run.run_attempt; attempt > 0; attempt--) {
        const deployment = confirmedDeployment(api, { ...run, run_attempt: attempt });
        if (!deployment) continue;
        if (!latest || deployment.time > latest.time) latest = { ...deployment, run: run.id, attempt };
        break;
      }
    }
    if (runs.length < 100) return latest;
  }
}

// Never fall back to an older successful run when the most recent receipt is missing.
export function deployedArtifact(api, deployment, repositoryId) {
  const { sha, run, attempt } = deployment;
  if (![run, attempt, repositoryId].every(n => Number.isSafeInteger(n) && n > 0) ||
      !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid deployment");
  const { artifacts, total_count } = api(`actions/runs/${run}/artifacts?per_page=100`);
  const matches = artifacts.filter(a => a.name === `production-deployed-${sha}-${attempt}`);
  const [artifact] = matches;
  if (artifacts.length !== total_count || matches.length !== 1 || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.id) || artifact.id < 1 || artifact.workflow_run?.id !== run ||
      artifact.workflow_run.repository_id !== repositoryId || artifact.workflow_run.head_repository_id !== repositoryId) {
    throw new Error("No unique healthy deployment artifact");
  }
  const maps = artifacts.filter(a => a.name === `production-maps-${sha}-${attempt}`);
  const result = { sha, run, attempt, artifact: artifact.id };
  if (maps.length === 1 && maps[0].expired === false && Number.isSafeInteger(maps[0].id) &&
      maps[0].id > 0 && maps[0].workflow_run?.id === run) result.maps = maps[0].id;
  return result;
}

export function resolveTestedMainBase(api, head, fetchBase, deployment = latestDeployment(api)) {
  const base = deployment?.sha;
  if (!base || base === head || api(`compare/${base}...${head}?per_page=1`).status !== "ahead") return "";
  fetchBase(base);
  return base;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let base = "";
  try {
    const deadline = Date.now() + 45_000;
    const api = path => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Deployment lookup timed out");
      return JSON.parse(execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, timeout: Math.min(remaining, 10000),
      }));
    };
    const deployment = latestDeployment(api);
    if (deployment) {
      try {
        const receipt = deployedArtifact(api, deployment, Number(process.env.GITHUB_REPOSITORY_ID));
        appendFileSync(process.env.GITHUB_OUTPUT, `deployment=${JSON.stringify(receipt)}\n`);
      } catch (error) {
        console.warn(`No deployment receipt for image reuse: ${error.message}`);
      }
      base = resolveTestedMainBase(api, process.env.GITHUB_SHA, sha =>
        execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", sha], { stdio: "inherit" }), deployment);
    }
  } catch (error) {
    console.warn(`Could not resolve the deployed main baseline: ${error.message}`);
  }
  console.log(base ? `Deployed main baseline: ${base}` : "No usable deployed main baseline; running every test group.");
  appendFileSync(process.env.GITHUB_OUTPUT, `base=${base}\n`);
}
