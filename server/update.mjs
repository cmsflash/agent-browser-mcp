// Use a fresh MCP client and pin each reload to the original device. Never
// retarget a request after disconnect or infer a profile from list position.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values: flags } = parseArgs({ options: {
  check: { type: "boolean" }, help: { type: "boolean" },
  "all-profiles": { type: "boolean" }, profile: { type: "string" },
  "restart-relay": { type: "boolean" },
}});
if (flags.help) {
  console.log("Usage: ./update.sh [--check] [--all-profiles | --profile EMAIL] [--restart-relay]");
  process.exit(0);
}
if (flags.profile !== undefined && (!flags.profile.trim() || flags["all-profiles"])) {
  throw new Error("Specify one exact email or --all-profiles.");
}
const configured = process.env.CHROME_AGENT_PROFILE_EMAIL?.trim().toLowerCase();
const device = process.env.CHROME_AGENT_UPDATE_DEVICE;
const email = flags.profile?.trim().toLowerCase() ?? configured;
if (configured && (flags["all-profiles"] || email !== configured)) {
  throw new Error("This environment restricts updates to CHROME_AGENT_PROFILE_EMAIL.");
}
const index = fileURLToPath(new URL("./index.mjs", import.meta.url));
const expected = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url))).version;
const client = new Client({ name: "chrome-agent-update", version: "1" });

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

async function inventory() {
  return (await call("list_connected_browsers")).browsers;
}

async function updateProfile(profile) {
  const { deviceId, extensionVersion } = profile;
  const threadTitle = "Update-" + deviceId;
  const { selected } = await call("select_browser", { deviceId, threadTitle });
  if (selected.deviceId !== deviceId || selected.email !== profile.email) throw new Error("Profile changed");
  if (!flags.check && extensionVersion !== expected) {
    if (extensionVersion.localeCompare(expected, "en", { numeric: true }) > 0) {
      throw new Error("Loaded extension is newer than this checkout. Update the checkout first.");
    }
    const result = await call("reload_extension", { threadTitle });
    if (!result.reloading) throw new Error("Reload was not acknowledged");
    let connected = false;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const current = (await inventory()).find(p => p.deviceId === deviceId);
      if (!current || current.connectedAt === profile.connectedAt) continue;
      if (current.email !== profile.email) throw new Error("Profile changed during reload");
      connected = true;
      break;
    }
    if (!connected) throw new Error("No reconnection after 20 seconds. Check chrome://extensions.");
  }
  const status = await call("get_status", { threadTitle });
  if (!status.ready || status.session.selectedBrowser !== deviceId || status.extensionVersion !== expected) {
    throw new Error(`Expected extension ${expected}, got ${status.extensionVersion ?? "offline"}. Check the unpacked extension path and permissions.`);
  }
  console.log(`${profile.email || deviceId}: ${extensionVersion} → ${expected} verified`);
}

// Inspect only local clients launched from this checkout. An older process
// might cache its tool list even when its bridge connection is healthy.
const newest = Math.max(...readdirSync(new URL(".", import.meta.url))
  .filter(name => name.endsWith(".mjs") && name !== "update.mjs")
  .map(name => statSync(new URL(name, import.meta.url)).mtimeMs));
function clients() {
  const ps = execFileSync("ps", ["-axo", "pid=,ppid=,lstart=,command="],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 32 * 1024 * 1024 });
  const processes = new Map();
  for (const line of ps.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/);
    if (!match) continue;
    const [, pid, parent, started, command] = match;
    processes.set(Number(pid), { pid: Number(pid), parent: Number(parent), started: Date.parse(started), command });
  }
  return [...processes.values()].filter(p => p.command.endsWith("node " + index))
    .map(p => ({ ...p, owner: processes.get(p.parent)?.command.split(" -")[0].split("/").pop().split(" ")[0] }));
}

async function refreshRelay() {
  // Only mcp-proxy supervises and respawns this stdio child. Killing an
  // editor's child can break the current conversation until the app quits.
  const targets = clients().filter(p => p.started < newest && p.owner === "mcp-proxy" && p.pid !== Number(process.env.CHROME_AGENT_UPDATE_CALLER));
  for (const target of targets) {
    if (!clients().some(p => p.pid === target.pid && p.parent === target.parent && p.started === target.started)) continue;
    console.log(`Restarting supervised Chrome Agent relay child ${target.pid}`);
    process.kill(target.pid, "SIGTERM");
    let replacement;
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      replacement = clients().find(p => p.parent === target.parent && p.pid !== target.pid && p.started >= newest);
      if (replacement) break;
    }
    if (!replacement) throw new Error("Relay did not launch a fresh Chrome Agent within 60 seconds");
    console.log(`Relay started fresh MCP pid ${replacement.pid}`);
  }
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [index], env: { ...process.env, CHROME_AGENT_AUTO_UPDATE: "0" } }));
  const names = new Set((await client.listTools()).tools.map(tool => tool.name));
  for (const tool of ["list_tabs", "get_dialog", "handle_dialog"]) {
    if (!names.has(tool)) throw new Error("Missing MCP tool " + tool);
  }
  console.log(`Fresh MCP ${client.getServerVersion().version}: popup and dialog tools available`);
  let profiles = [];
  for (let i = 0; i < 20; i++) {
    profiles = (await inventory()).filter(p => (!device || p.deviceId === device) && (!email || p.email?.toLowerCase() === email));
    if (profiles.length) {
      if (!email && !device) {
        // A freshly started hub may still be receiving other profiles.
        await sleep(3500);
        profiles = await inventory();
      }
      break;
    }
    await sleep(500);
  }
  if (!profiles.length) throw new Error("No matching Chrome profile connected. Open Chrome and check the extension.");
  if (profiles.length > 1 && !flags["all-profiles"] && (!flags.check || email)) {
    throw new Error("Multiple profiles connected. Use --profile EMAIL or --all-profiles.");
  }
  for (const profile of profiles) {
    try { await updateProfile(profile); }
    catch (error) {
      console.error(profile.email || profile.deviceId, error.message);
      process.exitCode = 1;
    }
  }
  if (flags["restart-relay"] && !flags.check && !process.exitCode) await refreshRelay();
} finally {
  await client.close();
  const stale = clients().filter(p => p.started < newest);
  for (const { pid, parent, owner } of stale) console.warn(`Older MCP pid ${pid}: refresh ${owner ?? "host"} (pid ${parent})`);
  if (stale.length && !process.exitCode) process.exitCode = 2;
}
