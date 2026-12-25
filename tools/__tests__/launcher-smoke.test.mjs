import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXPECTED_PATH, compare, describeTools, launcherServers, pinned } from "../launcher-smoke.mjs";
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
    'changed tool read: "limit?, path | readOnlyHint=true" is now "limit?, path | readOnlyHint=false"',
    "missing tool list",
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
