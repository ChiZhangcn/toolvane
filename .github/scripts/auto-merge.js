#!/usr/bin/env node
"use strict";

const { spawnSync } = require("child_process");

const ALLOWED_DATA_FILE_RE = /^data\/(tools\/[a-z0-9-]+\.json|verified-badges\.json)$/;

function isAllowedDataFile(filePath) {
  return ALLOWED_DATA_FILE_RE.test(String(filePath || "").replace(/\\/g, "/"));
}

function allFilesAllowed(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every((f) => isAllowedDataFile(typeof f === "string" ? f : f && f.path));
}

function checksAllPassed(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return false;
  return rollup.every((item) => {
    if (!item) return false;
    if (item.__typename === "CheckRun" || item.status !== undefined) {
      return item.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(item.conclusion);
    }
    if (item.__typename === "StatusContext" || item.state !== undefined) {
      return item.state === "SUCCESS";
    }
    return false;
  });
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: res.status === null ? 1 : res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function hasLabel(pr, labelName) {
  return Array.isArray(pr.labels) && pr.labels.some((l) => (l.name || "").toLowerCase() === labelName.toLowerCase());
}

function tryMergePR(pr) {
  const num = pr.number;
  if (pr.isDraft) {
    console.log(`Skip #${num}: PR is a draft.`);
    return "skipped";
  }
  if (pr.mergeable !== "MERGEABLE") {
    console.log(`Skip #${num}: mergeable=${pr.mergeable}.`);
    return "skipped";
  }
  if (!allFilesAllowed(pr.files)) {
    const names = (pr.files || []).map((f) => f.path).join(", ");
    console.log(`Skip #${num}: touches non-data file(s): ${names}`);
    return "skipped";
  }
  if (!checksAllPassed(pr.statusCheckRollup)) {
    console.log(`Skip #${num}: CI checks have not all passed.`);
    return "skipped";
  }

  const args = ["pr", "merge", String(num), "--squash"];
  if (!pr.isCrossRepository) {
    args.push("--delete-branch");
  }
  let res = run("gh", args);
  if (res.status !== 0 && args.includes("--delete-branch")) {
    // Fallback if branch deletion fails (e.g., already deleted or protected).
    res = run("gh", ["pr", "merge", String(num), "--squash"]);
  }
  if (res.status !== 0) {
    console.error(`Failed to merge #${num}: ${(res.stderr || res.stdout).trim()}`);
    return "failed";
  }
  console.log(`Merged PR #${num} (${pr.title}).`);
  return "merged";
}

function cleanupBranches() {
  const repo = process.env.GITHUB_REPOSITORY || "raihaninfo/toolvane";
  const openRes = run("gh", [
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "headRefName",
  ]);
  if (openRes.status !== 0) {
    throw new Error(`Failed to list open PRs: ${openRes.stderr.trim()}`);
  }
  const openHeads = new Set(JSON.parse(openRes.stdout || "[]").map((p) => p.headRefName));

  const refsRes = run("gh", [
    "api",
    "--paginate",
    `repos/${repo}/git/matching-refs/heads/tool/`,
    "--jq",
    ".[].ref",
  ]);
  if (refsRes.status !== 0) {
    throw new Error(`Failed to list tool/* refs: ${refsRes.stderr.trim()}`);
  }
  const refs = refsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let deleted = 0;
  let kept = 0;
  for (const ref of refs) {
    const branch = ref.replace(/^refs\/heads\//, "");
    if (!branch.startsWith("tool/")) continue;
    if (openHeads.has(branch)) {
      kept++;
      continue;
    }
    const delRes = run("gh", ["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`]);
    if (delRes.status === 0) {
      deleted++;
      console.log(`Deleted stale branch: ${branch}`);
    } else {
      console.warn(`Could not delete ${branch}: ${delRes.stderr.trim()}`);
    }
  }
  console.log(`Branch cleanup complete: deleted=${deleted}, kept_open_pr=${kept}`);
}

function main() {
  const mode = (process.env.MERGE_MODE || "approved").trim();
  const singlePR = (process.env.EVENT_PR_NUMBER || "").trim();

  if (mode === "cleanup-branches") {
    cleanupBranches();
    return;
  }

  let prs = [];
  if (singlePR) {
    const res = run("gh", [
      "pr",
      "view",
      singlePR,
      "--json",
      "number,title,isDraft,mergeable,isCrossRepository,headRefName,author,labels,files,statusCheckRollup",
    ]);
    if (res.status !== 0) {
      throw new Error(`Failed to view PR #${singlePR}: ${res.stderr.trim()}`);
    }
    const pr = JSON.parse(res.stdout);
    if (pr.isCrossRepository) {
      console.log(`Skipping cross-repository PR #${singlePR} in labeled event; use workflow_dispatch approved mode.`);
      return;
    }
    if (!hasLabel(pr, "approved")) {
      console.log(`Skipping PR #${singlePR}: missing approved label.`);
      return;
    }
    prs = [pr];
  } else {
    const res = run("gh", [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,isDraft,mergeable,isCrossRepository,headRefName,author,labels,files,statusCheckRollup",
    ]);
    if (res.status !== 0) {
      throw new Error(`Failed to list open PRs: ${res.stderr.trim()}`);
    }
    const all = JSON.parse(res.stdout || "[]");
    if (mode === "fast-track-verified") {
      prs = all.filter(
        (pr) =>
          !pr.isCrossRepository &&
          (pr.headRefName || "").startsWith("tool/") &&
          pr.author &&
          /^(github-actions\[bot\]|app\/github-actions)$/i.test(pr.author.login || "") &&
          hasLabel(pr, "fast-track") &&
          hasLabel(pr, "verified-badge")
      );
    } else {
      prs = all.filter((pr) => hasLabel(pr, "approved"));
    }
  }

  if (prs.length === 0) {
    console.log(`No matching PRs found for mode "${mode}".`);
    return;
  }

  let merged = 0;
  let skipped = 0;
  let failed = 0;
  for (const pr of prs) {
    const outcome = tryMergePR(pr);
    if (outcome === "merged") merged++;
    else if (outcome === "skipped") skipped++;
    else failed++;
  }
  console.log(`Auto-merge summary (${mode}): merged=${merged}, skipped=${skipped}, failed=${failed}`);
  if (failed > 0 && singlePR) {
    process.exit(1);
  }
}

module.exports = { isAllowedDataFile, allFilesAllowed, checksAllPassed };

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}
