import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { EXPECTED_PATH, compare, describeTools, launcherServers, main, pinned, quote, searchPath, start, windowsSkip } from "../launcher-smoke.mjs";
import { ROOT } from "../repo.mjs";

test("every npx and uvx package has an expected result for its pinned version", () => {
  const expected = JSON.parse(readFileSync(join(ROOT, EXPECTED_PATH), "utf8"));
  assert.deepEqual(
    Object.fromEntries(Object.entries(expected).map(([name, entry]) => [name, entry.package])),
    Object.fromEntries(Object.entries(launcherServers()).map(([name, server]) => [name, pinned(server)])),
    "run node tools/launcher-smoke.mjs --write <package> and review the diff; write \"stops\" by hand for a server that needs a setting",
  );
});

test("a changed name, argument or mark is reported", () => {
  const tool = (name, required, annotations) => ({ name, inputSchema: { properties: { path: {}, limit: {} }, required }, annotations });
  const expected = { tools: describeTools([tool("read", ["path"], { readOnlyHint: true }), tool("list", []), tool("same", [])]) };
  const now = { log: "", tools: describeTools([tool("read", ["path"], { readOnlyHint: false }), tool("find", []), tool("same", [])]) };
  assert.deepEqual(compare(expected, { log: "", tools: expected.tools }), []);
  assert.deepEqual(compare(expected, now), [
    "missing tool list",
    'changed tool read: "limit?, path | readOnlyHint=true" is now "limit?, path | readOnlyHint=false"',
    "new tool find: limit?, path? |",
  ]);
  assert.match(compare(expected, { log: "Traceback", failure: "initialize: exited with code 1" })[0], /exited with code 1\nTraceback/);
});

test("a server that needs a setting has to stop at that setting", () => {
  const expected = { stops: "API_KEY is required" };
  assert.deepEqual(compare(expected, { log: "Error: API_KEY is required", failure: "initialize: exited with code 1", exited: true }), []);
  assert.match(compare(expected, { log: "module not found", failure: "initialize: exited with code 1", exited: true })[0], /module not found/);
  assert.match(compare(expected, { log: "API_KEY is required", failure: "initialize: no answer in 240 s", exited: false })[0], /did not stop by itself/);
  assert.match(compare(expected, { log: "", tools: { a: "|" } })[0], /it lists 1 tools/);
});

test("a run of all packages leaves out only a package marked for it, only on Windows, and says why in log and summary", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "ave-launcher-test-"));
  const summary = join(base, "summary.md");
  const before = process.env.GITHUB_STEP_SUMMARY;
  t.after(() => {
    if (before === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = before;
    rmSync(base, { recursive: true, force: true });
  });
  process.env.GITHUB_STEP_SUMMARY = summary;
  const name = "mongodb-atlas-mcp";
  const skipOnWindows = { reason: "no answer", until: "the next version" };
  const recorded = JSON.parse(readFileSync(join(ROOT, EXPECTED_PATH), "utf8"));
  const expected = { ...recorded, [name]: { ...recorded[name], skipOnWindows } };
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  const run = async (argv, windows) => {
    const started = [];
    lines.length = 0;
    writeFileSync(summary, "");
    await main(argv, { windows, expected, startServer: async (name) => {
      started.push(name);
      const { tools, stops } = expected[name];
      return tools ? { tools, log: "" } : { log: stops, failure: "exited", exited: true };
    } });
    return started;
  };
  const all = Object.keys(launcherServers());
  const line = `${name}: SKIPPED on Windows: ${skipOnWindows.reason}. Until: ${skipOnWindows.until}`;

  assert.deepEqual(await run([], true), all.filter((other) => other !== name));
  assert.ok(lines.includes(line));
  assert.equal(lines.at(-1), "1 package(s) skipped, not checked");
  assert.equal(readFileSync(summary, "utf8"), `- ${line}\n`);

  assert.deepEqual(await run([], false), all);
  assert.equal(readFileSync(summary, "utf8"), "");
  assert.deepEqual(await run([name], true), [name]);
});

test("a skip without a reason or an end fails the run before anything starts", async () => {
  const good = { reason: "slow", until: "the next version" };
  assert.equal(windowsSkip("a", { skipOnWindows: good }), "slow. Until: the next version");
  for (const skipOnWindows of [true, null, {}, { ...good, reason: " " }, { ...good, until: undefined }]) {
    for (const windows of [true, false]) {
      await assert.rejects(main([], { windows, expected: { "mongodb-atlas-mcp": { skipOnWindows } }, startServer: () => assert.fail("started") }),
        /mongodb-atlas-mcp: skipOnWindows needs a "reason" and an "until" text/);
    }
  }
});

test("--write keeps a skip for the same package version and drops it for another", async (t) => {
  t.mock.method(console, "log", () => {});
  const name = "mongodb-atlas-mcp";
  const skipOnWindows = { reason: "slow", until: "the next version" };
  const other = { package: "other@1.0.0", tools: { a: "|" } };
  const write = async (argv, windows, entry) => {
    let saved;
    await main([...argv, "--write"], {
      windows,
      expected: { "memory-mcp": other, [name]: entry },
      startServer: async () => ({ tools: { b: "|" }, log: "" }),
      save: (text) => { saved = JSON.parse(text); },
    });
    return saved;
  };
  const current = { package: pinned(launcherServers()[name]), skipOnWindows, tools: { a: "|" } };

  for (const windows of [true, false]) {
    assert.deepEqual(await write([name], windows, current), { "memory-mcp": other, [name]: { ...current, tools: { b: "|" } } });
  }
  assert.deepEqual((await write([], true, current))[name], current, "a run of all packages on Windows leaves the entry as it is");
  assert.deepEqual((await write([], false, current))[name], { ...current, tools: { b: "|" } });
  assert.deepEqual((await write([name], true, { ...current, package: "renamed@1.0.0" }))[name], { package: current.package, tools: { b: "|" } });
});

test("a run listens for signals only while it lasts", async (t) => {
  t.mock.method(console, "log", () => {});
  const signals = ["SIGINT", "SIGTERM"];
  const count = () => signals.map((signal) => process.listenerCount(signal));
  const before = count();
  const during = [];
  const expected = { "memory-mcp": { tools: {} } };
  const run = (startServer) => main(["memory-mcp"], { expected, startServer });

  await run(async () => { during.push(count()); return { tools: {}, log: "" }; });
  assert.deepEqual(during, [before.map((listeners) => listeners + 1)]);
  assert.deepEqual(count(), before);
  await assert.rejects(run(() => { throw new Error("no process"); }), /no process/);
  assert.deepEqual(count(), before);
});

/** Answers over two pages; the second tool is named after what the server can see. */
const SERVER = `
const { existsSync } = require("node:fs");
const seen = [existsSync(process.argv[1]), process.env.DATA === process.argv[1], process.env.LAUNCHER_TEST_TOKEN].join("_");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const result = method === "initialize" ? {} : params?.cursor ? { tools: [{ name: seen }] } : { tools: [{ name: "first" }], nextCursor: "2" };
  if (id) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

test("a server gets its data folder but none of the caller's variables, and every page of tools is read", async () => {
  process.env.LAUNCHER_TEST_TOKEN = "secret";
  try {
    const result = await start("made-up", { command: process.execPath, args: ["-e", SERVER, "$DATA_DIR"], env: { DATA: "$DATA_DIR" } });
    assert.deepEqual(result, { tools: { first: "|", true_true_: "|" }, log: "", exited: false, timedOut: false });
  } finally { delete process.env.LAUNCHER_TEST_TOKEN; }
});

test("Memory MCP uses its own data file and tells existing users when to defer the update", async () => {
  const descriptor = JSON.parse(readFileSync(join(ROOT, "mcp/memory-mcp/ave-package.json"), "utf8"));
  const { env } = descriptor.payload.server;
  assert.deepEqual(env, { MEMORY_FILE_PATH: "$DATA_DIR/memory.jsonl" });
  assert.match(descriptor.description, /before updating/i);
  assert.match(descriptor.description, /empty/i);
  const probe = `
    const path = require("node:path");
    const file = process.env.MEMORY_FILE_PATH;
    require("node:assert/strict").equal(path.resolve(file), path.join(process.argv[1], "memory.jsonl"));
    require("node:fs").writeFileSync(file, "sample", { flag: "wx" });
    process.env.DATA = path.dirname(file);
  `;
  const result = await start("made-up", { command: process.execPath, args: ["-e", probe + SERVER, "$DATA_DIR"], env });
  assert.deepEqual(result, { tools: { first: "|", true_true_: "|" }, log: "", exited: false, timedOut: false });
});

test("a server that ends or hangs fails with its output", async () => {
  const ended = await start("made-up", { command: process.execPath, args: ["-e", "console.error('no module'); process.exitCode = 3"] });
  assert.deepEqual(ended, { failure: "initialize: exited with code 3", log: "no module\n", exited: true, timedOut: false });
  const hung = await start("made-up", { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, 500);
  assert.deepEqual(hung, { failure: "initialize: no answer in 0.5 s", log: "", exited: false, timedOut: true });
});

test("every folder a server is told about lies in its own work folder, by its real path", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-launcher-test-")));
  const variables = ["TEMP", "TMP", "TMPDIR"];
  const before = variables.map((key) => process.env[key]);
  t.after(() => {
    variables.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(base, "real"));
  symlinkSync(join(base, "real"), join(base, "alias"), "junction");
  for (const key of variables) process.env[key] = join(base, "alias");
  const script = "const e = process.env; console.error(JSON.stringify({ cwd: process.cwd(), tmpdir: require('node:os').tmpdir(), home: require('node:os').homedir(),"
    + " drive: process.platform === 'win32' ? e.HOMEDRIVE + e.HOMEPATH : e.HOME, ...Object.fromEntries(['TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE',"
    + " 'UV_CACHE_DIR', 'UV_TOOL_DIR', 'UV_PYTHON_INSTALL_DIR'].map((key) => [key, e[key]])) }))";
  const folders = JSON.parse((await start("made-up", { command: process.execPath, args: ["-e", script] })).log);
  const work = dirname(folders.TEMP);
  assert.equal(dirname(work), join(base, "real"));
  for (const [key, folder] of Object.entries(folders)) assert.ok(folder?.startsWith(work + sep), `${key} is ${folder}`);
});

test("text of a package cannot give the workflow a command", () => {
  assert.equal(quote("a\u001b[31m\r::error::x\nb", "T"), "::stop-commands::T\na[31m::error::x\nb\n::T::");
});

test("the Windows app alias folder is not searched", () => {
  const path = searchPath("C:\\bin;C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps;C:\\tools", ";");
  assert.deepEqual(path.split(";").slice(1), ["C:\\bin", "C:\\tools"]);
});
