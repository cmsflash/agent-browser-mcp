import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, utimesSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { checkForUpdates } from "../server/auto-update.mjs";

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "chrome-agent-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const origin = join(base, "origin"), dir = join(base, "client"), state = join(base, "cache");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgSign=false", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.test", ...args], { cwd, encoding: "utf8" }).trim();
  git(base, "init", "-q", "-b", "main", origin);
  writeFileSync(join(origin, "update.sh"), `#!/bin/sh
echo "$CHROME_AGENT_AUTO_UPDATE $CHROME_AGENT_UPDATE_DEVICE $*" >> ../installed
test ! -e ../fail
`, { mode: 0o755 });
  git(origin, "add", "update.sh");
  git(origin, "commit", "-qm", "initial");
  git(base, "clone", "-q", origin, dir);
  const release = version => {
    writeFileSync(join(origin, "release"), version);
    git(origin, "add", "release");
    git(origin, "commit", "-qm", version);
  };
  const expire = () => utimesSync(join(state, "last-fetch"), 1, 1);
  return { base, dir, state, release, expire, git, check: () => checkForUpdates({ dir, state, deviceId: "fixture" }) };
}

test("concurrent processes fetch once, install once, and respect the rolling hour", async t => {
  const { base, dir, state, release, expire, check } = fixture(t);
  const trace = join(base, "git.trace");
  release("one");
  const code = `import { checkForUpdates } from "${new URL("../server/auto-update.mjs", import.meta.url)}";
    await checkForUpdates(${JSON.stringify({ dir, state, deviceId: "fixture" })});`;
  await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code],
    { env: { ...process.env, GIT_TRACE: trace } })));
  assert.equal(readFileSync(trace, "utf8").split("built-in: git fetch ").length - 1, 1);
  assert.equal(readFileSync(join(base, "installed"), "utf8"), "0 fixture --restart-relay\n");
  release("two");
  await check();
  assert.equal(readFileSync(join(dir, "release"), "utf8"), "one");
  expire();
  await check();
  assert.equal(readFileSync(join(dir, "release"), "utf8"), "two");
  expire();
  await check();
  assert.equal(readFileSync(join(base, "installed"), "utf8").trim().split("\n").length, 2);
});

test("skips feature branches, local edits and diverged history", async t => {
  const { dir, state, release, expire, check, git } = fixture(t);
  release("new");
  git(dir, "switch", "-qc", "work");
  await check();
  assert.ok(!existsSync(join(state, "last-fetch")));
  git(dir, "switch", "-q", "main");
  writeFileSync(join(dir, "local"), "untouched");
  await check();
  assert.equal(readFileSync(join(dir, "local"), "utf8"), "untouched");
  assert.ok(!existsSync(join(dir, "release")));
  git(dir, "add", "local");
  git(dir, "commit", "-qm", "local");
  expire();
  await assert.rejects(check(), /merge-base/);
  assert.equal(git(dir, "log", "-1", "--format=%s"), "local");
});

test("recovers stale locks, throttles offline failures and retries failed installs", async t => {
  const { base, dir, state, release, expire, check, git } = fixture(t);
  const lock = join(state, "checking");
  mkdirSync(lock, { recursive: true });
  utimesSync(lock, 1, 1);
  git(dir, "remote", "set-url", "origin", join(base, "missing"));
  await assert.rejects(check(), /fetch/);
  await check();
  git(dir, "remote", "set-url", "origin", join(base, "origin"));
  release("retry");
  expire();
  writeFileSync(join(base, "fail"), "");
  await assert.rejects(check(), /update.sh/);
  rmSync(join(base, "fail"));
  expire();
  await check();
  assert.equal(readFileSync(join(base, "installed"), "utf8").trim().split("\n").length, 2);
});
