/**
 * Stopping Local Indexer while it works. Ave gives a stop 2 seconds. The plugin,
 * its scanner and its worker client are the real ones; only the worker handle is
 * scripted, and it never answers the work or the shutdown request (a worker
 * busy with one long write).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createPlugin from "../src/hostPlugin.js";
import { FakeStdioWorker, readyWorker, spawnSequence } from "./support/fakeStdioWorker";

const STOP_LIMIT_MS = 2_000;
const never = () => new Promise<never>(() => {});
const noDrift = { checked: true, drifted_docs: [], drifted_doc_count: 0, orphan_vectors_deleted: 0 };

let root: string;
let docs: string;
let logs: string[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-indexer-stop-")));
  docs = join(root, "docs");
  await mkdir(docs);
  for (const name of ["a.md", "b.md", "c.md"]) await writeFile(join(docs, name), `# ${name}`);
  logs = [];
  vi.spyOn(console, "error").mockImplementation((level, event) => { logs.push(`${String(level)}:${String(event)}`); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function busyWorker(responders: Parameters<typeof readyWorker>[0]): FakeStdioWorker {
  return readyWorker({
    documents_list: () => ({ documents: [], next_after: null }),
    runtime_allowed_roots: () => ({ roots: [docs], count: 1 }),
    indexer_set_image_captioning: () => ({ enabled: false, provider: "openai", model: "" }),
    indexer_set_embedding_egress: () => ({ embeddingEgress: true }),
    indexer_reconcile: () => noDrift,
    worker_shutdown: never,
    ...responders,
  });
}

async function publish(worker: FakeStdioWorker) {
  const userHome = join(root, "home");
  const plugin = await createPlugin({
    pluginId: "local-indexer",
    pluginRoot: root,
    hostRoot: root,
    pluginDataDir: join(root, "data"),
    userHome,
    aveHome: join(userHome, ".ave"),
    config: { scanFolders: [docs], pythonExecutable: "/runtime/venv/bin/python" },
    hostApi: {
      spawnWorker: spawnSequence(worker).spawnWorker,
      listApprovedDirectoryReads: async () => null,
      resolveMappedDriveRoot: async () => null,
      addTask: () => {},
      config: { get: () => undefined, set: async () => {}, onChange: () => () => {} },
      getSecret: () => null,
      resolveApiKey: async () => ({
        ok: true, exposure: "lease", leaseId: "lease-test", vendor: "openai", release: async () => {}, onClosed: () => () => {},
      }),
      hostFetch: async () => new Response("{}", { status: 200 }),
    },
  } as never);
  await plugin.onPublished?.();
  return plugin;
}

async function stopTime(plugin: Awaited<ReturnType<typeof publish>>): Promise<number> {
  const startedAt = performance.now();
  await plugin.stop?.();
  return performance.now() - startedAt;
}

it("ends a running scan, and counts the file it cut off as no failure", async () => {
  const worker = busyWorker({ indexer_reindex: never });
  const plugin = await publish(worker);
  await vi.waitFor(() => expect(worker.callsOf("indexer_reconcile")).toHaveLength(1));
  const scan = (plugin.handlers as Record<string, (input?: unknown) => Promise<unknown>>).index_scan({});
  await vi.waitFor(() => expect(worker.callsOf("indexer_reindex")).toHaveLength(1));

  expect(await stopTime(plugin)).toBeLessThan(STOP_LIMIT_MS);

  expect(JSON.stringify(await scan)).toMatch(/\\?"failed\\?":0.*\\?"canceled\\?":true/);
  expect(worker.callsOf("indexer_reindex")).toHaveLength(1);
  expect(worker.stopCalls).toBe(1);
});

it("starts and searches while the former default folder is being cleared, and a stop leaves that for the next start", async () => {
  const row = { doc_id: "old", type: "md", path: join(root, "fixtures", "old.md"), doc_name: "old", status: "indexed" };
  const worker = busyWorker({
    documents_list: () => ({ documents: [row], next_after: null }),
    documents_delete: never,
    search_bm25: () => [],
  });
  const plugin = await publish(worker);
  await vi.waitFor(() => expect(worker.callsOf("documents_delete")).toHaveLength(1));
  expect(await plugin.handlers.index_search({ query: "harvest", mode: "bm25" })).toMatchObject({ results: [] });

  expect(await stopTime(plugin)).toBeLessThan(STOP_LIMIT_MS);

  expect(worker.stopCalls).toBe(1);
  const written = await readdir(root, { recursive: true });
  expect(written.filter((path) => path.endsWith("former-default-folder-cleared"))).toEqual([]);
});

it("ends a running reconcile pass", async () => {
  const worker = busyWorker({ indexer_reconcile: never });
  const plugin = await publish(worker);
  await vi.waitFor(() => expect(worker.callsOf("indexer_reconcile")).toHaveLength(1));

  expect(await stopTime(plugin)).toBeLessThan(STOP_LIMIT_MS);

  expect(worker.stopCalls).toBe(1);
  expect(logs).not.toContain("warn:local_indexer.reconcile_failed");
});

it("ends the repair after a reconcile pass, and counts the document it cut off as no failure", async () => {
  const drifted = ["a.md", "b.md", "c.md"].map((name) => ({ doc_id: name, path: join(docs, name) }));
  const worker = busyWorker({
    indexer_reconcile: () => ({ ...noDrift, drifted_docs: drifted, drifted_doc_count: drifted.length }),
    indexer_reindex: never,
  });
  const plugin = await publish(worker);
  await vi.waitFor(() => expect(worker.callsOf("indexer_reindex")).toHaveLength(1));

  expect(await stopTime(plugin)).toBeLessThan(STOP_LIMIT_MS);

  expect(worker.callsOf("indexer_reindex")).toHaveLength(1);
  const ledger = join(root, "data", "heal-attempts.json");
  expect(existsSync(ledger) ? JSON.parse(await readFile(ledger, "utf8")) : {}).toEqual({});
});
