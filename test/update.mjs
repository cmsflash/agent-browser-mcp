import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { WebSocket } from "ws";
import { Bridge } from "../server/bridge.mjs";

test("update detects old profiles, targets them separately and skips current versions", async t => {
  const hub = new Bridge(0);
  await hub.start();
  t.after(() => hub.stop());
  const expected = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url))).version;
  const calls = [];
  async function connect(email, version) {
    const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/ext`, { origin: "chrome-extension://test" });
    await once(socket, "open");
    socket.on("message", raw => {
      const { id, method } = JSON.parse(raw);
      if (method === "ping") return socket.send(JSON.stringify({ method: "pong" }));
      assert.ok(["status", "reload_self"].includes(method));
      const reload = method === "reload_self";
      const result = reload ? { reloading: true } : { extensionVersion: version };
      socket.send(JSON.stringify({ id, ok: true, result }));
      if (reload) {
        calls.push(email);
        socket.once("close", () => connect(email, expected));
        socket.close();
      }
    });
    socket.send(JSON.stringify({ event: "hello", instanceId: email, email, version }));
  }
  const env = { ...process.env, CHROME_AGENT_PORT: String(hub.port) };
  delete env.CHROME_AGENT_PROFILE_EMAIL;
  const run = (...args) => promisify(execFile)(process.execPath, ["server/update.mjs", ...args],
    { env, cwd: new URL("../", import.meta.url) });
  await connect("a@example.test", "1.0.0");
  await connect("b@example.test", "1.0.0");
  await assert.rejects(run("--check", "--profile", "a@example.test"), /Expected extension/);
  await assert.rejects(run(), /Multiple profiles/);
  assert.deepEqual(calls, []);
  await run("--profile", "a@example.test");
  assert.deepEqual(calls, ["a@example.test"]);
  await run("--all-profiles");
  await run("--check");
  assert.deepEqual(calls, ["a@example.test", "b@example.test"]);
});
