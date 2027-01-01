import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function covers(proof, { tree, parent, diffHash, attempt }) {
  // The selector uses both the baseline's sources and the changed path list.
  // Matching the tree alone could miss changes from an undeployed main push.
  return /^[a-f0-9]{40}$/.test(tree) && /^[a-f0-9]{40}$/.test(parent) &&
    /^[a-f0-9]{64}$/.test(diffHash) && proof?.tree === tree && proof.parent === parent &&
    proof.diffHash === diffHash && proof.attempt === String(attempt);
}

export function readTreeProof(zipBytes) {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "pr-proof-"));
  try {
    const zip = join(dir, "proof.zip");
    writeFileSync(zip, zipBytes);
    return JSON.parse(execFileSync("unzip", ["-p", zip, "proof.json"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024,
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = ref => execFileSync("git", ["rev-parse", ref], { encoding: "utf8" }).trim();
  const { EVENT, GITHUB_OUTPUT, PREBUILD } = process.env;
  if (EVENT === "pull_request") {
    appendFileSync(GITHUB_OUTPUT, `tree=${git("HEAD^{tree}")}\nparent=${git("HEAD^1")}\n`);
  } else if (EVENT === "push" && PREBUILD) {
    console.log("Using the identical tree verified by the trusted PR gate.");
    appendFileSync(GITHUB_OUTPUT, "reused=true\n");
  }
}
