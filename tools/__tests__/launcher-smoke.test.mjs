import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXPECTED_PATH, compare, describeTools, launcherServers, pinned, searchPath, start } from "../launcher-smoke.mjs";
import { ROOT } from "../repo.mjs";

test("every npx and uvx package has an expected result for its pinned version", () => {
  const expected = JSON.parse(readFileSync(join(ROOT, EXPECTED_PATH), "utf8"));
  assert.deepEqual(
    Object.fromEntries(Object.entries(expected).map(([name, entry]) => [name, entry.package])),
    Object.fromEntries(Object.entries(launcherServers()).map(([name, server]) => [name, pinned(server)])),
    "run node tools/launcher-smoke.mjs --write <package> and review the diff",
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
  assert.deepEqual(compare(expected, { log: "Error: API_KEY is required", failure: "initialize: exited with code 1" }), []);
  assert.match(compare(expected, { log: "module not found", failure: "initialize: exited with code 1" })[0], /module not found/);
  assert.match(compare(expected, { log: "", tools: { a: "|" } })[0], /it lists 1 tools/);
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
    assert.deepEqual(result, { tools: { first: "|", true_true_: "|" }, log: "" });
  } finally { delete process.env.LAUNCHER_TEST_TOKEN; }
});

test("a server that ends or hangs fails with its output", async () => {
  const ended = await start("made-up", { command: process.execPath, args: ["-e", "console.error('no module'); process.exitCode = 3"] });
  assert.deepEqual(ended, { failure: "initialize: exited with code 3", log: "no module\n" });
  const hung = await start("made-up", { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, 500);
  assert.equal(hung.failure, "initialize: no answer in 0.5 s");
});

test("the Windows app alias folder is not searched", () => {
  const path = searchPath("C:\\bin;C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps;C:\\tools", ";");
  assert.deepEqual(path.split(";").slice(1), ["C:\\bin", "C:\\tools"]);
});
