#!/usr/bin/env node
/**
 * Starts every npx and uvx package the way the app does, with an empty home
 * and no secrets, and compares its tools with launcher-expected.json. Pins do
 * not freeze a server's own dependencies, so a published version can stop
 * working without a change here.
 *
 *   node tools/launcher-smoke.mjs [--write] [package...]
 *
 * --write records the current tools instead of comparing them: review the diff.
 * The "stops" message of a server that needs a setting is written by hand.
 * So is "skipOnWindows": a run of all packages on Windows leaves that one out and
 * says why. Naming the package starts it anyway; --write for another package or
 * version removes the entry's skip.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DESCRIPTOR, ROOT } from "./repo.mjs";

export const EXPECTED_PATH = "tools/launcher-expected.json";
const WINDOWS = process.platform === "win32";
/** Every start downloads into an empty cache. */
const START_MS = 240_000;
const REQUEST_MS = 60_000;
const MAX_PAGES = 20;

/** One read-only call per server, and the text its answer must contain. */
const CALLS = {
  "filesystem-mcp": (data) => ({ name: "list_directory", arguments: { path: data }, contains: "[FILE] sample.txt" }),
  "git-mcp": () => ({ name: "git_status", arguments: { repo_path: ROOT }, contains: "Repository status" }),
  "memory-mcp": () => ({ name: "read_graph", arguments: {}, contains: "\"entities\"" }),
};

/** `{ name: server }` for every package started through npx or uvx. */
export function launcherServers(root = ROOT) {
  const servers = {};
  for (const name of readdirSync(join(root, "mcp")).sort()) {
    const { server } = JSON.parse(readFileSync(join(root, "mcp", name, DESCRIPTOR), "utf8")).payload;
    if (["npx", "uvx"].includes(server.command)) servers[name] = server;
  }
  return servers;
}

/** The pinned package a launcher starts. */
export const pinned = (server) => server.args.find((arg) => !arg.startsWith("-"));

/** `{ tool: "required, optional? | marks" }`: what a person's rules and the app's approvals depend on. */
export function describeTools(tools) {
  const lines = tools.map(({ name, inputSchema = {}, annotations = {} }) => {
    const required = inputSchema.required ?? [];
    const args = Object.keys(inputSchema.properties ?? {}).sort().map((arg) => required.includes(arg) ? arg : `${arg}?`).join(", ");
    const marks = ["readOnlyHint", "destructiveHint"].filter((key) => annotations?.[key] !== undefined)
      .map((key) => `${key}=${annotations[key]}`).join(", ");
    return [name, `${args} | ${marks}`.trim()];
  });
  return Object.fromEntries(lines.sort(([a], [b]) => (a < b ? -1 : 1)));
}

const tail = (log) => log.trim().split("\n").slice(-12).join("\n").slice(-1500);

/** The differences between an expected entry and what the server did; empty when they agree. */
export function compare(expected, actual) {
  if (!expected) return ["no entry in the expected file"];
  if (expected.stops !== undefined) {
    if (actual.tools) return [`expected to stop at "${expected.stops}", but it lists ${Object.keys(actual.tools).length} tools`];
    if (!actual.exited) return [`did not stop by itself: ${actual.failure}\n${tail(actual.log)}`];
    return actual.log.includes(expected.stops) ? [] : [`stopped without "${expected.stops}": ${actual.failure}\n${tail(actual.log)}`];
  }
  if (!actual.tools) return [`${actual.failure}\n${tail(actual.log)}`];
  const problems = actual.failure ? [actual.failure] : [];
  for (const name of new Set([...Object.keys(expected.tools), ...Object.keys(actual.tools)])) {
    const was = expected.tools[name];
    const is = actual.tools[name];
    if (was === undefined) problems.push(`new tool ${name}: ${is}`);
    else if (is === undefined) problems.push(`missing tool ${name}`);
    else if (was !== is) problems.push(`changed tool ${name}: "${was}" is now "${is}"`);
  }
  return problems;
}

/** Text of a package for the log: without control characters, and never read as a workflow command. */
export function quote(text, token = randomUUID()) {
  const clean = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
  return `::stop-commands::${token}\n${clean}\n::${token}::`;
}

/** Why a run of all packages leaves this one out on Windows, and until when; undefined when it does not. */
export function windowsSkip(name, entry) {
  if (entry?.skipOnWindows === undefined) return undefined;
  const { reason, until } = entry.skipOnWindows ?? {};
  for (const text of [reason, until]) {
    if (typeof text !== "string" || !text.trim()) throw new Error(`${name}: skipOnWindows needs a "reason" and an "until" text`);
  }
  return `${reason}. Until: ${until}`;
}

let running;

function stop(child) {
  if (child.pid !== undefined) {
    try {
      if (WINDOWS) execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      else process.kill(-child.pid, "SIGKILL");
    } catch { /* already gone */ }
  }
  // A surviving grandchild may still hold the pipes.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
}

/**
 * PATH as servers get it. The WindowsApps folder stays out: its python command
 * installs Python into the developer's profile when a launcher tries it.
 */
export function searchPath(path = "", separator = delimiter) {
  return [dirname(process.execPath), ...path.split(separator).filter((dir) => !/[\\/]WindowsApps[\\/]?$/i.test(dir))].join(separator);
}

/** What the app passes on, with every folder inside `work`, and no token of the runner or the developer. */
function environment(work, home) {
  const temp = join(work, "tmp");
  const appData = join(home, "AppData");
  for (const dir of [temp, join(appData, "Roaming"), join(appData, "Local")]) mkdirSync(dir, { recursive: true });
  // npm looks for a project from the working directory upwards.
  writeFileSync(join(home, "package.json"), "{}\n");
  return {
    PATH: searchPath(process.env.PATH), HOME: home, USERPROFILE: home, APPDATA: join(appData, "Roaming"), LANG: "en_US.UTF-8",
    // Node on Windows adds the caller's values of these when they are missing.
    TEMP: temp, TMP: temp, TMPDIR: temp, LOCALAPPDATA: join(appData, "Local"),
    ...(WINDOWS ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
    // Without these uv uses the developer's own folders and Python.
    UV_CACHE_DIR: join(work, "uv-cache"), UV_TOOL_DIR: join(work, "uv-tools"), UV_PYTHON_INSTALL_DIR: join(work, "uv-python"),
    UV_PYTHON_PREFERENCE: "only-managed", UV_PYTHON_INSTALL_BIN: "0", UV_PYTHON_INSTALL_REGISTRY: "0", UV_NO_CONFIG: "1",
    // This server ends other running copies when it starts; a developer may be using them.
    CONTEXT_MODE_STARTUP_SWEEP: "0",
  };
}

/** Starts one server, lists its tools and makes its call, if it has one. */
export async function start(name, server, startMs = START_MS) {
  // A server may compare paths as text: no short Windows name and no link in them.
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-launcher-")));
  const home = join(work, "home");
  const data = join(work, "data");
  mkdirSync(data);
  writeFileSync(join(data, "sample.txt"), "sample\n");
  const env = environment(work, home);
  const fill = (value) => value.replaceAll("$DATA_DIR", data);
  for (const [key, value] of Object.entries(server.env ?? {})) env[key] = fill(value);
  // On Windows npx is a batch file, which Node does not start directly.
  let launcher = [server.command];
  if (server.command === "uvx") launcher = ["uv", "tool", "run"];
  else if (server.command === "npx" && WINDOWS) launcher = [process.execPath, join(dirname(process.execPath), "node_modules/npm/bin/npx-cli.js")];
  const child = spawn(launcher[0], [...launcher.slice(1), ...server.args.map(fill)], { cwd: home, env, detached: !WINDOWS, windowsHide: true });
  running = child;

  let log = "";
  let buffer = "";
  let ended;
  let exited = false;
  let timedOut = false;
  let nextId = 0;
  const waiting = new Map();
  const end = (reason) => {
    ended ??= reason;
    for (const { reject } of waiting.values()) reject(new Error(ended));
    waiting.clear();
  };
  child.on("error", (error) => end(`did not start: ${error.message}`));
  child.on("close", (code) => { exited = true; end(`exited with code ${code}`); });
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { log += `${line}\n`; continue; }
      const pending = message?.method === undefined ? waiting.get(message?.id) : undefined;
      if (!pending) continue;
      waiting.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = async (method, params, ms = REQUEST_MS) => {
    let timer;
    try {
      return await new Promise((resolveAnswer, reject) => {
        if (ended) { reject(new Error(ended)); return; }
        const id = ++nextId;
        waiting.set(id, { resolve: resolveAnswer, reject });
        timer = setTimeout(() => { timedOut = true; waiting.delete(id); reject(new Error(`no answer in ${ms / 1000} s`)); }, ms);
        send({ id, method, params });
      });
    } catch (error) { throw new Error(`${method}: ${error.message}`); }
    finally { clearTimeout(timer); }
  };

  const result = {};
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "launcher-smoke", version: "1" } }, startMs);
    send({ method: "notifications/initialized" });
    const tools = [];
    let cursor;
    let pages = 0;
    do {
      if (++pages > MAX_PAGES) throw new Error(`tools/list: more than ${MAX_PAGES} pages`);
      const page = await request("tools/list", cursor ? { cursor } : {});
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    result.tools = describeTools(tools);
    const call = CALLS[name]?.(data);
    if (call) {
      const answer = await request("tools/call", { name: call.name, arguments: call.arguments });
      const text = (answer.content ?? []).map((part) => part.text ?? "").join("\n");
      if (answer.isError || !text.includes(call.contains)) result.failure = `${call.name} answered: ${text.slice(0, 500)}`;
    }
  } catch (error) { result.failure = error.message; }
  Object.assign(result, { exited, timedOut });
  stop(child);
  running = undefined;
  try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
  catch (error) { console.warn(`${name}: could not remove ${work}: ${error.message}`); }
  return { ...result, log };
}

/** `run`, with a signal ending the server that is running; the listeners go when it is over. */
async function stoppedBySignals(run) {
  const listeners = [["SIGINT", 130], ["SIGTERM", 143]].map(([signal, code]) => [signal, () => {
    if (running) stop(running);
    process.exit(code);
  }]);
  for (const [signal, listener] of listeners) process.once(signal, listener);
  try { return await run(); }
  finally { for (const [signal, listener] of listeners) process.removeListener(signal, listener); }
}

export const main = (argv, options) => stoppedBySignals(() => check(argv, options));

async function check(argv, {
  startServer = start,
  windows = WINDOWS,
  expected = JSON.parse(readFileSync(join(ROOT, EXPECTED_PATH), "utf8")),
  save = (text) => writeFileSync(join(ROOT, EXPECTED_PATH), text),
} = {}) {
  const write = argv.includes("--write");
  const chosen = argv.filter((arg) => arg !== "--write");
  const servers = launcherServers();
  const unknown = chosen.filter((name) => !servers[name]);
  if (unknown.length > 0) throw new Error(`Not an npx or uvx package: ${unknown.join(", ")}`);
  const skips = new Map(Object.keys(servers).map((name) => [name, windowsSkip(name, expected[name])]));
  const skipped = [];
  let failed = 0;
  for (const name of chosen.length > 0 ? chosen : Object.keys(servers)) {
    if (windows && chosen.length === 0 && skips.get(name)) {
      skipped.push(`${name}: SKIPPED on Windows: ${skips.get(name)}`);
      console.log(skipped.at(-1));
      continue;
    }
    const before = expected[name];
    const began = Date.now();
    let actual;
    let problems;
    for (let attempt = 1; attempt <= 2; attempt += 1) { // one hiccup of a registry is not a finding
      actual = await startServer(name, servers[name]);
      if (write && actual.tools && !actual.failure) expected[name] = { package: pinned(servers[name]), tools: actual.tools };
      problems = compare(expected[name], actual);
      if (problems.length === 0 || actual.timedOut) break;
    }
    const seconds = Math.round((Date.now() - began) / 1000);
    if (problems.length > 0) {
      failed += 1;
      console.log(`${name}: FAILED (${seconds} s)\n${quote(problems.join("\n"))}`);
      continue;
    }
    if (write) {
      const { package: _, skipOnWindows: __, ...result } = expected[name];
      const same = before?.skipOnWindows && before.package === pinned(servers[name]);
      expected[name] = { package: pinned(servers[name]), ...(same ? { skipOnWindows: before.skipOnWindows } : {}), ...result };
    }
    console.log(`${name}: ${actual.tools ? `${Object.keys(actual.tools).length} tools` : `stops at "${expected[name].stops}"`} (${seconds} s)`);
  }
  if (write) {
    const names = Object.keys(servers).filter((name) => expected[name]);
    save(`${JSON.stringify(Object.fromEntries(names.map((name) => [name, expected[name]])), null, 2)}\n`);
  }
  if (skipped.length > 0) {
    console.log(`${skipped.length} package(s) skipped, not checked`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${skipped.map((line) => `- ${line}`).join("\n")}\n`);
  }
  if (failed > 0) {
    console.log(`${failed} package(s) differ from ${EXPECTED_PATH}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
