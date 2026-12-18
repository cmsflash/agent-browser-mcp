// First titled tool call per MCP session. Keep titles in memory only.
import { execFile } from "node:child_process";
import { mkdir, stat, writeFile, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const hour = 3600000;
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = join(homedir(), ".cache", "chrome-agent");
const log = message => process.stderr.write(`[chrome-agent] update: ${message}\n`);

export function firstUse(check = checkForUpdates) {
  const seen = new Set();
  return (title, deviceId) => {
    if (typeof title !== "string") return;
    const key = title.trim().slice(0, 60).toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    void check({ deviceId }).catch(error => log(error.message));
  };
}

async function age(path) {
  try { return Date.now() - (await stat(path)).mtimeMs; }
  catch (error) { if (error.code !== "ENOENT") throw error; return Infinity; }
}

export async function checkForUpdates({ dir = root, state = cache, deviceId } = {}) {
  const stamp = join(state, "last-fetch");
  const lock = join(state, "checking");
  if (await age(stamp) < hour) return;
  await mkdir(state, { recursive: true, mode: 0o700 });
  // Recover an abandoned lock. The fetch and installer have shorter timeouts.
  const lockAge = await age(lock);
  if (Number.isFinite(lockAge) && lockAge > 15 * 60000) {
    await rmdir(lock).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  try { await mkdir(lock); }
  catch (error) { if (error.code === "EEXIST") return; throw error; }

  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", CHROME_AGENT_AUTO_UPDATE: "0" };
  const git = async (...args) => (await run("git", args, { cwd: dir, env, timeout: 15000 })).stdout.trim();
  try {
    // A competitor may have finished between the first stat and mkdir.
    if (await age(stamp) < hour) return;
    if (await git("branch", "--show-current") !== "main") return;
    if (await git("rev-parse", "--show-prefix")) return;
    const pending = await git("rev-parse", "--path-format=absolute", "--git-path", "chrome-agent-pending");
    // Charge failures to the same budget so offline agents never retry in a loop.
    await writeFile(stamp, "");
    await git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin",
      "refs/heads/main:refs/remotes/origin/main");
    const head = await git("rev-parse", "HEAD");
    const target = await git("rev-parse", "refs/remotes/origin/main");
    if (head === target && !Number.isFinite(await age(pending))) return;
    if (await git("status", "--porcelain") || await git("branch", "--show-current") !== "main") {
      log("local changes or branch switch, skipping installation");
      return;
    }
    if (head !== target) {
      await git("merge-base", "--is-ancestor", head, target);
      await writeFile(pending, target);
      await git("merge", "--ff-only", target);
    }
    try {
      if (deviceId) env.CHROME_AGENT_UPDATE_DEVICE = deviceId;
      env.CHROME_AGENT_UPDATE_CALLER = String(process.pid);
      await run("./update.sh", ["--restart-relay"], { cwd: dir, env, timeout: 120000 });
    } catch (error) {
      // update.sh returns 2 when only existing client caches remain stale.
      if (error.code !== 2) throw error;
      log("older clients need an MCP reconnect");
    }
    await unlink(pending);
    log(`installed ${target.slice(0, 12)}`);
  } finally {
    await rmdir(lock);
  }
}
