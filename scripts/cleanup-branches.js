const { spawnSync } = require("node:child_process");

const DATA_DIR = process.env.DATA_DIR || ".";
const REPO = process.env.GITHUB_REPOSITORY;
const BASE_BRANCH = process.env.BASE_BRANCH || "main";
const PREFIX = "submission/";
const DRY_RUN = process.env.DRY_RUN === "true";

function exec(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

const git = (...args) => exec("git", ["-C", DATA_DIR, ...args]);
const lines = (out) => out.split("\n").filter(Boolean);

function listBranches() {
  return lines(git("ls-remote", "--heads", "origin", `refs/heads/${PREFIX}*`)).map((line) => {
    const [sha, ref] = line.split("\t");
    return { sha, name: ref.replace("refs/heads/", "") };
  });
}

function listPulls(branch) {
  const head = encodeURIComponent(`${REPO.split("/")[0]}:${branch}`);
  const out = exec("gh", [
    "api", `repos/${REPO}/pulls?state=all&head=${head}&per_page=100`, "--paginate",
    "--jq", ".[] | {number, state, merged_at, sha: .head.sha, base: .base.ref}",
  ]);
  return lines(out).map((line) => JSON.parse(line));
}

function submissionIds(prNumber) {
  const out = exec("gh", [
    "api", `repos/${REPO}/pulls/${prNumber}/files`, "--paginate",
    "--jq", '.[] | select(.status != "removed") | .filename',
  ]);
  return [...new Set(lines(out).map((f) => f.match(/^pending\/([^/]+)\//)?.[1]).filter(Boolean))];
}

function pendingOnBase() {
  git("fetch", "--depth=1", "origin", BASE_BRANCH);
  const out = git("ls-tree", "-d", "--name-only", "FETCH_HEAD", "--", "pending/");
  return new Set(lines(out).map((p) => p.replace(/^pending\//, "")));
}

function main() {
  if (!REPO) throw new Error("GITHUB_REPOSITORY is not set");

  const candidates = [];
  let failures = 0;

  for (const branch of listBranches()) {
    try {
      const pulls = listPulls(branch.name);
      if (pulls.some((p) => p.state === "open")) continue;
      const merged = pulls.find((p) => p.merged_at && p.base === BASE_BRANCH && p.sha === branch.sha);
      if (!merged) continue;
      const ids = submissionIds(merged.number);
      if (ids.length) candidates.push({ ...branch, ids });
    } catch (err) {
      failures++;
      console.warn(`keep ${branch.name}: ${err.message}`);
    }
  }

  if (candidates.length) {
    const pending = pendingOnBase();
    for (const { name, sha, ids } of candidates) {
      if (ids.some((id) => pending.has(id))) {
        console.log(`keep ${name}: not published yet`);
        continue;
      }
      if (DRY_RUN) {
        console.log(`would delete ${name} (${sha})`);
        continue;
      }
      try {
        git("push", `--force-with-lease=refs/heads/${name}:${sha}`, "origin", `:refs/heads/${name}`);
        console.log(`deleted ${name} (${sha})`);
      } catch (err) {
        failures++;
        console.warn(`keep ${name}: ${err.message}`);
      }
    }
  }

  if (failures) process.exitCode = 1;
}

main();