import { refusals } from "./uploadFailures.js";
import * as diagnostics from "../src/diagnostic.js";
import { ChangeStream } from "../src/changeStream.js";
/**
 * STT key resolution unit tests — apiKeySource SOT + SDK v5.13 resolveApiKey contract.
 *
 * Validates the meeting plugin's two supported STT key paths:
 *   - apiKeySource=plugin reads plugin.<id>.sttApiKey from host keychain
 *   - apiKeySource=host uses host resolveApiKey, key is bearer()'d into fetch
 *   - resolveApiKey absent (v5.4 host) + host mode → hard fail (no MockSttProvider)
 *   - resolveApiKey ok:false → meeting.error emitted with reason
 *   - signal wired into Whisper fetch (abort propagates)
 *   - release() called when meeting finalizes
 *   - sttDiagnostic shape — no key material or secret paths
 *
 * Note: createPlugin selects OpenAIWhisperSttProvider when a key resolves
 * (plugin sttApiKey or resolveApiKey). MockSttProvider is no longer auto-selected;
 * pipeline-level instance fixtures still use it explicitly.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import createPlugin from "../src/hostPlugin.js";
import { SessionStore } from "../src/persistence/sessionStore.js";
import type { HostFetchInit, PluginHostApi, PluginWorkerSpec, ResolveApiKeyResult, SpawnedPluginWorker } from "@ave/plugin-contract";

type HostApi = {
  observeChange: (type: string, data?: unknown) => void;

  getSecret: (key: string) => string | null | Promise<string | null>;
  diagnostic?: (level: "error" | "info" | "warn", message: string, data?: unknown) => void;

  config?: {
    get: (key: string) => unknown;
    onChange?: <T = unknown>(key: string, callback: (value: T | undefined) => void) => () => void;
  };
  resolveApiKey?: PluginHostApi["resolveApiKey"];
  callLlm?: (prompt: string, options?: { maxTokens?: number; systemPrompt?: string }) => Promise<string>;
  hostFetch?: PluginHostApi["hostFetch"];
  spawnWorker?: PluginHostApi["spawnWorker"];
  publishWorkerOutput?: PluginHostApi["publishWorkerOutput"];
};

function makeContext(opts: {
  config?: Record<string, unknown>;
  resolveApiKey?: HostApi["resolveApiKey"];
  observeChange?: (type: string, data?: unknown) => void;
  secrets?: Record<string, string>;
  /**
   * Model the host resolving the keychain asynchronously. The plugin must read
   * the same value either way — reading without awaiting yields a Promise,
   * which the `typeof value === "string"` guard silently discards as "no key".
   */
  asyncSecrets?: boolean;
  callLlm?: (prompt: string, options?: { maxTokens?: number; systemPrompt?: string }) => Promise<string>;
  logSink?: (msg: string) => void;
  spawnWorker?: PluginHostApi["spawnWorker"];
}) {
  const root = mkdtempSync(join(tmpdir(), "ave-meeting-resolveApiKey-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  const diagnostic = vi.fn<(level: "error" | "info" | "warn", message: string, data?: unknown) => void>();
  vi.spyOn(diagnostics, "diagnostic").mockImplementation(diagnostic);
  const diagnosticFn: (level: "error" | "info" | "warn", message: string, data?: unknown) => void =
    (level, message, data) => diagnostic(level, message, data);
  const observeChange = opts.observeChange ?? (() => {});
  vi.spyOn(ChangeStream.prototype, "publish").mockImplementation(observeChange);

  const hostApi: HostApi = {
    observeChange,

    getSecret: (key) =>
      opts.asyncSecrets
        ? Promise.resolve(opts.secrets?.[key] ?? null)
        : (opts.secrets?.[key] ?? null),
    diagnostic: diagnosticFn,

    config: {
      get: (key: string) => opts.config?.[key],
      onChange: () => () => {},
    },
    ...(opts.resolveApiKey ? { resolveApiKey: opts.resolveApiKey } : {}),
    ...(opts.callLlm ? { callLlm: opts.callLlm } : {}),
    ...(opts.spawnWorker ? { spawnWorker: opts.spawnWorker } : {}),
    // Tier A: STT egresses ONLY through hostApi.hostFetch (no direct net). The
    // real host backs this with Electron net; here it delegates to the spied
    // globalThis.fetch so existing url/init/bearer assertions still observe the
    // STT request. Read globalThis.fetch at call time so per-test spies apply.
    hostFetch: (input, init) =>
      globalThis.fetch(input as Parameters<typeof fetch>[0], init),
  };

  return {
    root,
    diagnostic,
    shutdown: async () => { const handler = process.stdin.listeners("end").at(-1); if (handler) await handler(); },
    context: {
      pluginId: "meeting",
      pluginRoot: root,
      hostRoot: root,
      pluginDataDir: root,
      log: opts.logSink ?? ((_msg: string) => {}),
      hostApi,
    },
  };
}

function uploadWorker(root: string, count: number, decode: "exit" | "fail" | "hold" = "exit", duration = 1) {
  return vi.fn(async (spec: PluginWorkerSpec): Promise<SpawnedPluginWorker> => {
    const stdout: Array<(chunk: string) => void> = [];
    const exit: Array<(info: { code: number | null; signal: NodeJS.Signals | null; reason: "exited" }) => void> = [];
    const worker: SpawnedPluginWorker = {
      control: "output-only-v1", pid: 12345,
      stop: () => { stdout.length = exit.length = 0; },
      onStdout: (listener) => { stdout.push(listener); },
      onStderr: () => {},
      onExit: (listener) => { exit.push(listener); },
    };
    const cleanup = spec.command === process.execPath;
    if (cleanup) {
      expect(spec).toMatchObject({
        control: "output-only-v1", stateDirectory: true, allowReadPaths: [], allowWritePaths: [],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });
      expect(spec.args?.[0]).toBe("-e");
      expect(spec.args?.[1]).not.toMatch(/[\r\n]/);
      const dir = join(root, "workers", spec.workerId);
      mkdirSync(dir, { recursive: true });
      runInNewContext(spec.args![1]!, {
        require: createRequire(import.meta.url), process: { env: { AVE_WORKER_STATE_DIR: dir } },
      });
    }
    setTimeout(() => {
      if (cleanup) {
        for (const listener of exit) listener({ code: 0, signal: null, reason: "exited" });
        return;
      }
      if (spec.workerId.includes("ffprobe")) {
        for (const listener of stdout) listener(duration + "\n");
      } else {
        const pattern = spec.args!.at(-1)!;
        mkdirSync(dirname(pattern), { recursive: true });
        const wav = Buffer.alloc(46);
        wav.write("RIFF", 0, "ascii");
        wav.writeUInt32LE(38, 4);
        wav.write("WAVEfmt ", 8, "ascii");
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(16_000, 24);
        wav.writeUInt32LE(32_000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write("data", 36, "ascii");
        wav.writeUInt32LE(2, 40);
        for (let index = 0; index < count; index++) {
          const number = String(index).padStart(5, "0");
          writeFileSync(pattern.replace("%05d", number), wav);
          for (const listener of stdout) listener("segment-" + number + ".wav\n");
        }
      }
      if (decode === "hold" && spec.workerId.includes("ffmpeg")) return;
      const code = decode === "fail" && spec.workerId.includes("ffmpeg") ? 1 : 0;
      for (const listener of exit) listener({ code, signal: null, reason: "exited" });
    }, 0);
    return worker;
  });
}

describe("STT key resolution — resolveApiKey contract", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("attaches one host lease without a caller credential header", async () => {
    const requests: HostFetchInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init) requests.push(init);
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "host" }] }),
      } as Response;
    });

    const resolveApiKey = vi.fn(async (_opts: { purpose: string; vendor?: string; signal?: AbortSignal }): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "openai",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-host" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-host",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(resolveApiKey).toHaveBeenCalledTimes(1);
    expect(resolveApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: "stt" }),
    );
    // vendor MUST NOT be passed — host defaults to user's active LLM
    // provider so Azure-only users aren't silently routed to OpenAI public.
    const callArg = resolveApiKey.mock.calls[0]?.[0] as { vendor?: string; signal?: AbortSignal } | undefined;
    expect(callArg?.vendor).toBeUndefined();
    expect(callArg?.signal).toBeInstanceOf(AbortSignal);

    expect(requests[0]?.auth).toEqual({ lease: "lease-test" });
    expect(requests[0]?.headers).toBeUndefined();
  }, 20_000);

  it.each(["cancel", "refuse"] as const)("cleans staged audio on %s during publication before STT", async (action) => {
    const resolveApiKey = vi.fn();
    const { root, context } = makeContext({ resolveApiKey });
    context.hostApi.spawnWorker = uploadWorker(root, 3);
    context.pluginDataDir = join(root, "data");
    const fetch = vi.fn();
    context.hostApi.hostFetch = fetch;
    const plugin = await createPlugin(context);
    try {
      const { uploadId } = await plugin.handlers.meeting_stage_upload_begin({
        sessionId: "publish-" + action, file: { name: "audio.wav", size: 1 },
      }) as { uploadId: string };
      await plugin.handlers.meeting_stage_upload_chunk({ uploadId, offset: 0, bytesBase64: "AQ==" });
      let held = false;
      const publish = vi.fn(async (relPath: string, workerId: string, fileName: string) => {
        const target = join(context.pluginDataDir, relPath);
        if (fileName === "segment-00001.wav") {
          if (action === "refuse") throw new Error("publication refused");
          await plugin.handlers.meeting_stage_upload_cancel({ uploadId });
          held = existsSync(dirname(target));
          // Model an in-flight host copy completing after cancellation.
          mkdirSync(dirname(target), { recursive: true });
        }
        copyFileSync(join(root, "workers", workerId, fileName), target);
      });
      context.hostApi.publishWorkerOutput = publish;
      const finish = plugin.handlers.meeting_stage_upload_finish({ uploadId });
      if (action === "cancel") await expect(finish).rejects.toThrow(/abort/i);
      else await expect(finish).resolves.toEqual({ ok: false, code: "upload-failed", error: "upload-failed" });
      expect(publish).toHaveBeenCalledTimes(2);
      expect(resolveApiKey).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(readdirSync(join(context.pluginDataDir, "staged-uploads"))).toEqual([]);
      if (action === "cancel") expect(held).toBe(true);
      expect(readdirSync(join(root, "workers", "meeting-ffmpeg-0"))).toEqual([]);
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  function stagedWorkerContext() {
    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true, exposure: "lease", leaseId: "lease-upload", vendor: "openai",
      release: async () => {}, onClosed: () => () => {},
    }));
    const { root, context } = makeContext({ resolveApiKey });
    context.pluginDataDir = join(root, "data");
    const fetch = vi.fn(async () => new Response(JSON.stringify({ text: "transcribed" })));
    const publish = vi.fn(async (relPath: string, workerId: string, fileName: string) => {
      copyFileSync(join(root, "workers", workerId, fileName), join(context.pluginDataDir, relPath));
    });
    context.hostApi.hostFetch = fetch;
    context.hostApi.publishWorkerOutput = publish;
    const spawn = uploadWorker(root, 1);
    return { root, context, spawn, publish, resolveApiKey, fetch };
  }

  async function stagedUploads(context: ReturnType<typeof makeContext>["context"]) {
    const plugin = await createPlugin(context);
    async function stage(sessionId: string, size = 1) {
      const { uploadId } = await plugin.handlers.meeting_stage_upload_begin({
        sessionId, file: { name: "audio.wav", size },
      }) as { uploadId: string };
      await plugin.handlers.meeting_stage_upload_chunk({ uploadId, offset: 0, bytesBase64: "AQ==" });
      return { uploadId };
    }
    const finish = plugin.handlers.meeting_stage_upload_finish;
    return { plugin, stage, finish };
  }

  it("cancels a staged upload that is still receiving by its session id", async () => {
    const { root, context } = stagedWorkerContext();
    const { plugin, stage } = await stagedUploads(context);
    const append = (uploadId: string) => plugin.handlers.meeting_stage_upload_chunk({
      uploadId, offset: 1, bytesBase64: "AQ==",
    });
    try {
      const cancelled = await stage("cancelled", 2);
      const other = await stage("other", 2);
      await plugin.handlers.batch_processing_audio({ sessionId: "cancelled" });
      expect((await plugin.handlers.meeting_view_state()).activeSessions).toContain("cancelled");
      await expect(plugin.handlers.meeting_cancel({ sessionId: "cancelled" })).resolves.toEqual({ ok: true });
      expect((await plugin.handlers.meeting_view_state()).activeSessions).not.toContain("cancelled");
      await expect(append(cancelled.uploadId)).rejects.toThrow("staged upload not found");
      await expect(append(other.uploadId)).resolves.toMatchObject({ complete: true });
      await expect(stage("cancelled", 2)).resolves.toMatchObject({ uploadId: expect.any(String) });
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["direct", "staged"])("reserves the failed %s session until lease cleanup finishes", async route => {
    const { root, context, spawn, resolveApiKey, fetch } = stagedWorkerContext();
    context.hostApi.spawnWorker = spawn;
    let unblock!: () => void;
    const release = vi.fn(() => new Promise<void>(resolve => { unblock = resolve; }));
    resolveApiKey.mockResolvedValueOnce({
      ok: true, exposure: "lease", leaseId: "held", vendor: "openai", release, onClosed: () => () => {},
    });
    fetch.mockRejectedValueOnce(new Error("transport aborted"));
    const { plugin, stage, finish } = await stagedUploads(context);
    const upload = (sessionId: string) => plugin.handlers.meeting_upload_file({
      sessionId, file: { name: "audio.wav", bytesBase64: "AQ==" },
    });
    const id = "held-upload";
    try {
      // The initial save is best effort. Admission must work without a persisted session.
      vi.spyOn(SessionStore.prototype, "save").mockImplementationOnce(() => { throw new Error("write failed"); });
      const pending = route === "direct" ? upload(id) : finish(await stage(id));
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      expect(await plugin.handlers.meeting_session_detail({ sessionId: id })).toBeNull();
      expect.soft((await plugin.handlers.meeting_view_state()).activeSessions).toContain(id);
      await expect(upload("independent")).resolves.toMatchObject({ mode: "upload" });
      resolveApiKey.mockResolvedValue({ ok: false, reason: "no-host-vendor" });
      const retry = upload(id);
      unblock();
      await expect(retry).resolves.toEqual({ ok: false, error: "session-busy" });
      await expect(pending).resolves.toMatchObject({ code: "upload-failed" });
      await expect(upload(id)).resolves.toMatchObject({ code: "stt-key-unavailable" });
    } finally {
      unblock?.();
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a direct upload cancelled during STT and reports upload-cancelled", async () => {
    const { root, context } = stagedWorkerContext();
    let signal: AbortSignal | null | undefined;
    let rejectFetch!: (error: Error) => void;
    context.hostApi.hostFetch = async (_, init) => {
      signal = init?.signal;
      return new Promise<Response>((_, reject) => { rejectFetch = reject; });
    };
    const { plugin } = await stagedUploads(context);
    const sessionId = "cancel-direct";
    try {
      const pending = plugin.handlers.meeting_upload_file({
        sessionId, file: { name: "audio.wav", bytesBase64: "AQ==" },
      });
      await vi.waitFor(() => expect(signal).toBeDefined());
      await plugin.handlers.meeting_cancel({ sessionId });
      expect(signal?.aborted).toBe(true);
      expect.soft((await plugin.handlers.meeting_view_state()).activeSessions).toContain(sessionId);
      rejectFetch(new Error("aborted"));
      await expect(pending).rejects.toThrow(/abort/i);
      expect(await plugin.handlers.meeting_view_state()).toMatchObject({
        activeSessions: [], lastError: { value: { sessionId, code: "upload-cancelled", mode: "upload" } },
      });
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps staging write paths out of upload failures", async () => {
    const { root, context } = stagedWorkerContext();
    const { plugin, stage } = await stagedUploads(context);
    const sessionId = "chunk-write";
    try {
      const { uploadId } = await stage(sessionId, 2);
      const staging = join(context.pluginDataDir, "staged-uploads");
      const [dir] = readdirSync(staging);
      // A directory in place of the staged file makes the next append fail.
      const input = join(staging, dir!, "source");
      rmSync(input);
      mkdirSync(input);
      await expect(plugin.handlers.meeting_stage_upload_chunk({ uploadId, offset: 1, bytesBase64: "AQ==" }))
        .resolves.toEqual({ ok: false, error: "upload-failed", code: "upload-failed" });
      expect(await plugin.handlers.meeting_view_state()).toMatchObject({ lastError: { value: { sessionId, code: "upload-failed", mode: "upload" } } });
      await plugin.handlers.meeting_stage_upload_cancel({ uploadId });
      expect(readdirSync(staging)).toEqual([]);
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const workerCases = [
    ...refusals.map(([code]) => ({ hostCode: code, code })),
    ...["ffmpeg-new-refusal", undefined, "/private/path", "constructor", "file-too-large", 42].map(
      hostCode => ({ hostCode, code: "upload-failed" }),
    ),
  ];
  it.each([
    ...workerCases.flatMap(row => ["ffprobe", "ffmpeg"].map(failure => ({ ...row, failure }))),
    ...["publishWorkerOutput", "spawnWorker"].map(failure => ({
      failure, hostCode: undefined, code: "ffmpeg-worker-unavailable",
    })),
  ])("returns a portable upload failure for $failure ($hostCode) without retry or STT", async ({ failure, hostCode, code }) => {
    const { root, context, spawn, publish, resolveApiKey, fetch } = stagedWorkerContext();
    // Observe the actual diagnostic and invalidation paths stubbed by makeContext.
    vi.mocked(diagnostics.diagnostic).mockRestore();
    vi.mocked(ChangeStream.prototype.publish).mockRestore();
    const launches: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("AVE_MEETING_FFMPEG_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFPROBE_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFMPEG_DIR", undefined);
    if (failure === "publishWorkerOutput") delete context.hostApi.publishWorkerOutput;
    if (failure !== "spawnWorker") {
      context.hostApi.spawnWorker = async (spec) => {
        if (spec.command !== process.execPath) {
          const tool = typeof spec.command === "string" ? spec.command : spec.command.executable;
          launches.push(tool);
          if (tool === failure) {
            const detail = "file-too-large: host detail /private/path";
            const fields = hostCode === undefined ? {} : { code: hostCode };
            throw tool === "ffprobe" ? { ...fields, message: detail } : Object.assign(new Error(detail), fields);
          }
        }
        return spawn(spec);
      };
    }
    const { plugin, stage, finish } = await stagedUploads(context);
    try {
      const sessionId = "failed-upload";
      const { cursor } = await plugin.handlers.meeting_wait_changes({ cursor: "", waitMs: 0 });
      const result = failure === "ffmpeg"
        ? await plugin.handlers.meeting_upload_file({
            sessionId, file: { name: "audio.wav", bytesBase64: Buffer.alloc(16 * 1024 * 1024).toString("base64") },
          })
        : await finish(await stage(sessionId));
      expect(JSON.parse(JSON.stringify(result))).toEqual({ ok: false, error: code, code });
      const state = JSON.parse(JSON.stringify(await plugin.handlers.meeting_view_state()));
      const { changes } = await plugin.handlers.meeting_wait_changes({ cursor, waitMs: 0 });
      expect(changes).toContainEqual({ kind: "meeting.error" });
      expect(state.lastError.value).toEqual({ sessionId, code, mode: "upload" });
      expect(write).toHaveBeenCalledWith(JSON.stringify({ plugin: "meeting", level: "warn", code }) + "\n");
      expect(JSON.stringify(write.mock.calls)).not.toMatch(/host detail|private|ffmpeg-new-refusal|constructor/);
      expect(state.activeSessions).toEqual([]);
      expect(await plugin.handlers.meeting_session_detail({ sessionId })).toBeNull();
      expect(launches).toEqual(failure === "ffmpeg" ? ["ffprobe", "ffmpeg"] : failure === "ffprobe" ? ["ffprobe"] : []);
      expect(publish).not.toHaveBeenCalled();
      expect(resolveApiKey).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(readdirSync(join(context.pluginDataDir, "staged-uploads"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["duration-limit", "staged"],
    ["stt-key-unavailable", "staged"],
    ["stt-key-unavailable", "inline"],
  ])("keeps the specific %s upload remedy (%s)", async (code, route) => {
    const { root, context, fetch, resolveApiKey } = stagedWorkerContext();
    resolveApiKey.mockResolvedValue({ ok: false, reason: "no-host-vendor" });
    context.hostApi.spawnWorker = uploadWorker(root, 1, "exit", code === "duration-limit" ? 14401 : 1);
    vi.mocked(ChangeStream.prototype.publish).mockRestore();
    const { plugin, stage, finish } = await stagedUploads(context);
    const sessionId = "specific-failure";
    try {
      const result = route === "staged" ? await finish(await stage(sessionId)) :
        await plugin.handlers.meeting_upload_file({ sessionId, file: { name: "audio.wav", bytesBase64: "AQ==" } });
      expect(result).toEqual({ ok: false, error: code, code });
      expect(await plugin.handlers.meeting_view_state()).toMatchObject({ lastError: { value: { sessionId, code, mode: "upload" } } });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "failed exit", "rejected start"])("uses probe 1 while Ave holds probe 0 after %s", async (end) => {
    const { root, context, spawn, publish, resolveApiKey, fetch } = stagedWorkerContext();
    const probes: string[] = [];
    const stop = vi.fn();
    let exit: ((info: { code: number; signal: null; reason: "exited" }) => void) | undefined;
    context.hostApi.spawnWorker = async (spec) => {
      if (!spec.workerId.includes("ffprobe")) return spawn(spec);
      probes.push(spec.workerId);
      if (spec.workerId === "meeting-ffprobe-0") {
        if (end === "rejected start" || probes.length > 1) throw Object.assign(new Error("busy"), { code: "worker-already-running" });
        return {
          control: "output-only-v1", pid: 12345, stop,
          onStdout() {}, onStderr() {}, onExit(listener) { exit = listener; },
        };
      }
      expect(existsSync(spec.args!.at(-1)!)).toBe(true);
      return spawn(spec);
    };
    const { plugin, stage, finish } = await stagedUploads(context);
    try {
      const a = await stage("probe-a");
      const pending = finish(a);
      if (end === "rejected start") {
        await expect(pending).resolves.toMatchObject({ ok: false, code: "worker-already-running" });
      } else {
        await vi.waitFor(() => expect(exit).toBeDefined());
      }
      const b = await stage("probe-b");
      if (end === "cancel") {
        await plugin.handlers.meeting_stage_upload_cancel(a);
        await expect(pending).rejects.toThrow("ffprobe aborted");
        expect(stop).toHaveBeenCalledOnce();
      } else if (end === "failed exit") {
        exit!({ code: 1, signal: null, reason: "exited" });
        await expect(pending).resolves.toMatchObject({ ok: false, code: "upload-failed" });
      }
      expect(publish).not.toHaveBeenCalled();
      expect(resolveApiKey).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      await expect(finish(b)).resolves.toMatchObject({ sessionId: "probe-b", mode: "upload" });
      expect(probes).toEqual(["meeting-ffprobe-0", "meeting-ffprobe-1"]);
      expect(publish.mock.calls.map(([, id]) => id)).toEqual(["meeting-ffmpeg-1"]);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("propagates refusal with both probes held and reuses a released probe", async () => {
    const { root, context, spawn, fetch, publish } = stagedWorkerContext();
    const held = new Set(["meeting-ffprobe-0", "meeting-ffprobe-1"]);
    const probes: string[] = [];
    context.hostApi.spawnWorker = async (spec) => {
      if (spec.workerId.includes("ffprobe")) probes.push(spec.workerId);
      if (held.has(spec.workerId)) throw Object.assign(new Error("busy"), { code: "worker-already-running" });
      return spawn(spec);
    };
    const { plugin, stage, finish } = await stagedUploads(context);
    try {
      for (const session of ["first", "second", "both-held"]) {
        await expect(finish(await stage(session))).resolves.toMatchObject({ ok: false, code: "worker-already-running" });
      }
      expect(probes).toEqual(["meeting-ffprobe-0", "meeting-ffprobe-1", "meeting-ffprobe-0"]);
      expect(publish).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      held.delete("meeting-ffprobe-1");
      await expect(finish(await stage("released"))).resolves.toMatchObject({ sessionId: "released" });
      // Successful admission clears probe 1. Prefer it over the older, still-held probe 0.
      await expect(finish(await stage("again"))).resolves.toMatchObject({ sessionId: "again" });
      expect(probes.slice(3)).toEqual(["meeting-ffprobe-1", "meeting-ffprobe-1"]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps slot 1 usable while a cancelled decode in slot 0 awaits cleanup", async () => {
    const { root, context, spawn, publish, resolveApiKey, fetch } = stagedWorkerContext();
    const hold = uploadWorker(root, 1, "hold");
    const partial = join(root, "workers", "meeting-ffmpeg-0", "segment-00000.wav");
    let slot: "free" | "reserved" | "recovering" | "released" = "free";
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let finishA!: () => void;
    const allowA = new Promise<void>((resolve) => { finishA = resolve; });
    const probes: string[] = [];
    let recoveries = 0;
    context.hostApi.spawnWorker = async (spec) => {
      if (spec.workerId.includes("ffprobe")) {
        probes.push(spec.workerId);
        if (spec.workerId === "meeting-ffprobe-1") await allowA;
        if (spec.workerId === "meeting-ffprobe-0") expect(existsSync(partial)).toBe(false);
      }
      if (spec.workerId === "meeting-ffmpeg-0") {
        if (slot === "reserved") throw Object.assign(new Error("busy"), { code: "worker-already-running" });
        if (slot === "recovering") {
          expect(spec.command).toBe(process.execPath);
          recoveries++;
          await released;
        }
        if (slot === "free" && spec.command !== process.execPath) {
          slot = "reserved";
          return hold(spec);
        }
      }
      return spawn(spec);
    };
    const { plugin, stage, finish } = await stagedUploads(context);
    try {
      const upload = await stage("cancel-decode");
      const other = await stage("already-staged");
      const pending = finish(upload);
      await vi.waitFor(() => expect(existsSync(partial)).toBe(true));
      await plugin.handlers.meeting_stage_upload_cancel(upload);
      await expect(pending).rejects.toThrow("ffmpeg aborted");
      expect(probes).toEqual(["meeting-ffprobe-0"]);
      expect(publish).not.toHaveBeenCalled();
      expect(resolveApiKey).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      // A holds slot 1. A second finish can only try the still-reserved slot 0.
      const a = finish(other);
      await vi.waitFor(() => expect(probes.at(-1)).toBe("meeting-ffprobe-1"));
      await expect(finish(await stage("busy"))).resolves.toMatchObject({ ok: false, code: "worker-already-running" });
      expect(probes).toHaveLength(2);

      // B starts sending chunks while A is running, but finishes after A frees slot 1.
      const b = await stage("later", 2);
      finishA();
      await expect(a).resolves.toMatchObject({ sessionId: "already-staged", mode: "upload" });
      await plugin.handlers.meeting_stage_upload_chunk({ ...b, offset: 1, bytesBase64: "Ag==" });
      await expect(finish(b)).resolves.toMatchObject({ sessionId: "later", mode: "upload" });
      expect(probes).toEqual(["meeting-ffprobe-0", "meeting-ffprobe-1", "meeting-ffprobe-1"]);
      expect(existsSync(partial)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);

      // With both slots idle, prefer clean slot 1. Slot 0 must wait for its own disposer.
      const clean = await stage("clean");
      const retryUpload = await stage("retry");
      slot = "recovering";
      const cleanFinish = finish(clean);
      const retry = finish(retryUpload);
      await expect(cleanFinish).resolves.toMatchObject({ sessionId: "clean", mode: "upload" });
      expect(recoveries).toBe(1);
      expect(existsSync(partial)).toBe(true);
      expect(probes.slice(3)).toEqual(["meeting-ffprobe-1"]);
      expect(fetch).toHaveBeenCalledTimes(3);

      slot = "released";
      release();
      await expect(retry).resolves.toMatchObject({ sessionId: "retry", mode: "upload" });
      expect(probes.slice(3)).toEqual(["meeting-ffprobe-1", "meeting-ffprobe-0"]);
      expect(publish.mock.calls.map(([, id]) => id)).toEqual([
        "meeting-ffmpeg-1", "meeting-ffmpeg-1", "meeting-ffmpeg-1", "meeting-ffmpeg-0",
      ]);
      expect(existsSync(partial)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(readdirSync(join(context.pluginDataDir, "staged-uploads"))).toEqual([]);
    } finally {
      finishA();
      release();
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("disposes partial output when FFmpeg fails without a usable list", async () => {
    const { root, context } = makeContext({});
    context.pluginDataDir = join(root, "data");
    context.hostApi.spawnWorker = uploadWorker(root, 2, "fail");
    const publish = vi.fn();
    context.hostApi.publishWorkerOutput = publish;
    const plugin = await createPlugin(context);
    try {
      const { uploadId } = await plugin.handlers.meeting_stage_upload_begin({
        sessionId: "decode-error", file: { name: "audio.wav", size: 1 },
      }) as { uploadId: string };
      await plugin.handlers.meeting_stage_upload_chunk({ uploadId, offset: 0, bytesBase64: "AQ==" });
      await expect(plugin.handlers.meeting_stage_upload_finish({ uploadId })).resolves.toMatchObject({ ok: false, code: "upload-failed" });
      expect(publish).not.toHaveBeenCalled();
      expect(readdirSync(join(root, "workers", "meeting-ffmpeg-0"))).toEqual([]);
    } finally {
      await plugin.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("segments direct and staged uploads for leased STT and recovers both slots after restart", async () => {
    const priorFfmpeg = process.env.AVE_MEETING_FFMPEG_PATH;
    const priorFfprobe = process.env.AVE_MEETING_FFPROBE_PATH;
    process.env.AVE_MEETING_FFMPEG_PATH = fileURLToPath(import.meta.url);
    process.env.AVE_MEETING_FFPROBE_PATH = fileURLToPath(import.meta.url);
    try {
      const requests: HostFetchInit[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        if (init) requests.push(init);
        return new Response(JSON.stringify({ text: "transcribed" }), { status: 200 });
      });
      const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
        ok: true, exposure: "lease", leaseId: "lease-upload", vendor: "openai",
        release: async () => {}, onClosed: () => () => {},
      }));
      const { root, context } = makeContext({ resolveApiKey });
      context.hostApi.spawnWorker = uploadWorker(root, 3);
      const state = join(root, "workers", "meeting-ffmpeg-0");
      context.pluginDataDir = join(context.pluginRoot, "data");
      context.hostApi.publishWorkerOutput = async (relPath, workerId, fileName) => {
        copyFileSync(join(context.pluginRoot, "workers", workerId, fileName), join(context.pluginDataDir, relPath));
      };
      const plugin = await createPlugin(context);
      const result = await plugin.handlers.meeting_upload_file({
        sessionId: "direct-17mb",
        file: { name: "recording.wav", bytesBase64: Buffer.alloc(17 * 1024 * 1024).toString("base64") },
      });
      expect(result).toMatchObject({ sessionId: "direct-17mb", mode: "upload" });
      expect.soft(readdirSync(state)).toEqual([]);
      expect(resolveApiKey).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(3);
      expect(requests[0]?.auth).toEqual({ lease: "lease-upload" });
      expect(requests[0]?.headers).toBeUndefined();
      const body = requests[0]?.body;
      expect(body).toBeInstanceOf(FormData);
      expect((body as FormData).get("file")).toBeInstanceOf(Blob);
      expect(((body as FormData).get("file") as Blob).size).toBeLessThan(15 * 1024 * 1024);

      await plugin.stop();
      // A previous incarnation was interrupted mid-decode, leaving both slots dirty.
      const other = join(root, "workers", "meeting-ffmpeg-1");
      mkdirSync(other, { recursive: true });
      for (const slot of [state, other]) {
        writeFileSync(join(slot, "segment-00479.wav"), "previous audio");
        writeFileSync(join(slot, "notes.txt"), "keep");
      }
      context.hostApi.spawnWorker = uploadWorker(root, 1);
      const restarted = await createPlugin(context);
      const stagedBytes = Buffer.alloc(26 * 1024 * 1024);
      const begin = await restarted.handlers.meeting_stage_upload_begin({
        sessionId: "staged-26mb", file: { name: "long.wav", size: stagedBytes.length },
      });
      expect(begin).toMatchObject({ ok: true });
      const uploadId = (begin as { uploadId: string }).uploadId;
      for (let offset = 0; offset < stagedBytes.length; offset += 2 * 1024 * 1024) {
        await restarted.handlers.meeting_stage_upload_chunk({
          uploadId, offset,
          bytesBase64: stagedBytes.subarray(offset, offset + 2 * 1024 * 1024).toString("base64"),
        });
      }
      const staged = await restarted.handlers.meeting_stage_upload_finish({ uploadId });
      expect(staged).toMatchObject({ sessionId: "staged-26mb", mode: "upload" });
      for (const slot of [state, other]) expect(readdirSync(slot)).toEqual(["notes.txt"]);
      await restarted.stop();
      expect(resolveApiKey).toHaveBeenCalledTimes(2);
      expect(requests).toHaveLength(4);
      expect(requests[3]?.auth).toEqual({ lease: "lease-upload" });
    } finally {
      if (priorFfmpeg === undefined) delete process.env.AVE_MEETING_FFMPEG_PATH;
      else process.env.AVE_MEETING_FFMPEG_PATH = priorFfmpeg;
      if (priorFfprobe === undefined) delete process.env.AVE_MEETING_FFPROBE_PATH;
      else process.env.AVE_MEETING_FFPROBE_PATH = priorFfprobe;
    }
  }, 30_000);

  it("apiKeySource=plugin uses plugin.<id>.sttApiKey and never calls host resolveApiKey", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers) capturedHeaders.push(headers);
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "plugin" }] }),
      } as Response;
    });

    // resolveApiKey would succeed but must not be called in plugin key mode.
    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "openai",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({
      config: { apiKeySource: "plugin" },
      resolveApiKey,
      secrets: { "plugin.meeting.sttApiKey": "plugin-stt-key-abc" },
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-plugin" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-plugin",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(resolveApiKey).not.toHaveBeenCalled();
    const authHeader = capturedHeaders[0]?.["Authorization"] ?? capturedHeaders[0]?.["authorization"];
    expect(authHeader).toBe("Bearer plugin-stt-key-abc");
  });

  it("apiKeySource=plugin resolves sttApiKey when the host returns it asynchronously", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers) capturedHeaders.push(headers);
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "async" }] }),
      } as Response;
    });

    const { context, diagnostic } = makeContext({
      config: { apiKeySource: "plugin" },
      asyncSecrets: true,
      secrets: { "plugin.meeting.sttApiKey": "async-plugin-stt-key" },
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-plugin-async-secret" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-plugin-async-secret",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    const authHeader = capturedHeaders[0]?.["Authorization"] ?? capturedHeaders[0]?.["authorization"];
    expect(authHeader).toBe("Bearer async-plugin-stt-key");

    // The boot-time diagnostic reads the same secret; an unawaited Promise
    // would report the key as absent even though the session start found it.
    const detail = diagnostic.mock.calls.find(
      ([, message]) => message === "meeting_stt_provider_selection",
    )?.[2] as { pluginSttKeyPresent?: boolean } | undefined;
    expect(detail?.pluginSttKeyPresent).toBe(true);
  });

  it("apiKeySource=plugin rejects endpoint URLs saved as sttApiKey before upload", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ segments: [] }),
    } as Response);
    const emitted: Array<{ type: string; data?: unknown }> = [];
    const { context } = makeContext({
      config: { apiKeySource: "plugin" },
      observeChange: (type, data) => emitted.push({ type, data }),
      secrets: {
        "plugin.meeting.sttApiKey": "https://example.openai.azure.com/openai/deployments/gpt-4o-transcribe/audio/transcriptions",
      },
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-plugin-url-secret" });
    await expect(
      plugin.handlers.meeting_push_chunk({
        sessionId: "s-plugin-url-secret",
        chunk: {
          pcm16leMono: Array.from({ length: 320 }, () => 0),
          sampleRate: 16000,
          startSec: 0,
          endSec: 0.02,
        },
      }),
    ).rejects.toThrow(/sttApiKey contains an endpoint URL/);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(emitted.find((e) => e.type === "meeting.error")?.data).toMatchObject({
      sessionId: "s-plugin-url-secret",
      reason: "stt-key-unavailable:plugin-stt-key-is-url",
    });
  });
  it("apiKeySource=plugin reads sttApiKey at session start so a just-saved secret works without restart", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers) capturedHeaders.push(headers);
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "late" }] }),
      } as Response;
    });

    const secrets: Record<string, string> = {};
    const { context } = makeContext({
      config: { apiKeySource: "plugin" },
      secrets,
    });
    const plugin = await createPlugin(context);
    secrets["plugin.meeting.sttApiKey"] = "late-saved-plugin-key";

    await plugin.handlers.batch_processing_audio({ sessionId: "s-plugin-late-secret" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-plugin-late-secret",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    const authHeader = capturedHeaders[0]?.["Authorization"] ?? capturedHeaders[0]?.["authorization"];
    expect(authHeader).toBe("Bearer late-saved-plugin-key");
  });

  it("apiKeySource=host ignores plugin sttApiKey and uses host resolver", async () => {
    const requests: HostFetchInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init) requests.push(init);
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "host" }] }),
      } as Response;
    });

    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "openai",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({
      config: { apiKeySource: "host" },
      resolveApiKey,
      secrets: { "plugin.meeting.sttApiKey": "must-not-be-used" },
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-host-explicit" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-host-explicit",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(resolveApiKey).toHaveBeenCalledTimes(1);
    expect(requests[0]?.auth).toEqual({ lease: "lease-test" });
    expect(requests[0]?.headers).toBeUndefined();
  });

  it("apiKeySource=plugin fails without plugin sttApiKey and does not fall back to host", async () => {
    const emitted: Array<{ type: string; data?: unknown }> = [];
    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "openai",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({
      config: { apiKeySource: "plugin" },
      resolveApiKey,
      observeChange: (type, data) => emitted.push({ type, data }),
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-plugin-missing" });
    await expect(
      plugin.handlers.meeting_push_chunk({
        sessionId: "s-plugin-missing",
        chunk: {
          pcm16leMono: Array.from({ length: 320 }, () => 0),
          sampleRate: 16000,
          startSec: 0,
          endSec: 0.02,
        },
      }),
    ).rejects.toThrow(/plugin sttApiKey is not configured/);

    expect(resolveApiKey).not.toHaveBeenCalled();
    expect(emitted.find((e) => e.type === "meeting.error")?.data).toMatchObject({
      sessionId: "s-plugin-missing",
      reason: "stt-key-unavailable:plugin-stt-key-missing",
    });
  });

  it("hard-fails on invalid configured sttBaseUrl instead of falling back to OpenAI public", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const emitted: Array<{ type: string; data?: unknown }> = [];
    const { context } = makeContext({
      config: { apiKeySource: "plugin", sttBaseUrl: "http://localhost/v1" },
      secrets: { "plugin.meeting.sttApiKey": "plugin-key" },
      observeChange: (type, data) => emitted.push({ type, data }),
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-invalid-stt-url" });
    await expect(
      plugin.handlers.meeting_push_chunk({
        sessionId: "s-invalid-stt-url",
        chunk: {
          pcm16leMono: Array.from({ length: 320 }, () => 0),
          sampleRate: 16000,
          startSec: 0,
          endSec: 0.02,
        },
      }),
    ).rejects.toThrow(/STT endpoint invalid/);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(emitted.find((e) => e.type === "meeting.error")?.data).toMatchObject({
      sessionId: "s-invalid-stt-url",
      reason: "stt-base-url-invalid:disallowed-protocol",
    });
  });

  it("emits meeting.error and throws when resolveApiKey returns ok:false", async () => {
    const emitted: Array<{ type: string; data?: unknown }> = [];

    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: false,
      reason: "no-host-vendor",
    }));

    const { context } = makeContext({
      resolveApiKey,
      observeChange: (type, data) => emitted.push({ type, data }),
    });

    const plugin = await createPlugin(context);
    await plugin.handlers.batch_processing_audio({ sessionId: "s-fail" });

    await expect(
      plugin.handlers.meeting_push_chunk({
        sessionId: "s-fail",
        chunk: {
          pcm16leMono: Array.from({ length: 320 }, () => 0),
          sampleRate: 16000,
          startSec: 0,
          endSec: 0.02,
        },
      }),
    ).rejects.toThrow(/stt-key-unavailable.*no-host-vendor|STT key unavailable.*no-host-vendor/i);

    const errorEvents = emitted.filter((e) => e.type === "meeting.error");
    expect(errorEvents.length).toBeGreaterThan(0);
    expect(errorEvents[0]?.data).toMatchObject({
      sessionId: "s-fail",
      reason: "stt-key-unavailable:no-host-vendor",
    });
  });

  it("hard-fails on v5.4 host when apiKeySource is host and resolveApiKey is missing — no MockSttProvider fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const emitted: Array<{ type: string; data?: unknown }> = [];

    // No resolveApiKey on hostApi at all (legacy v5.4 host).
    const { context } = makeContext({
      resolveApiKey: undefined,
      observeChange: (type, data) => emitted.push({ type, data }),
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-v54" });
    await expect(
      plugin.handlers.meeting_push_chunk({
        sessionId: "s-v54",
        chunk: {
          pcm16leMono: Array.from({ length: 320 }, () => 0),
          sampleRate: 16000,
          startSec: 0,
          endSec: 0.02,
        },
      }),
    ).rejects.toThrow(/STT key unavailable/);

    // No Whisper fetch ever fired.
    expect(fetchSpy).not.toHaveBeenCalled();
    // meeting.error surfaced to UI (no silent fallback).
    expect(emitted.some((e) => e.type === "meeting.error")).toBe(true);
  });

  it("AbortSignal threaded into resolveApiKey is the same one fed to the session — meeting_stop aborts it", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({
      ok: true,
      json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "x" }] }),
    } as Response));

    const releaseFn = vi.fn(async () => {});
    const resolveApiKey = vi.fn(async (opts: { signal?: AbortSignal }): Promise<ResolveApiKeyResult> => {
      capturedSignal = opts.signal;
      return {
        ok: true,
        vendor: "openai",
        exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
        release: releaseFn,
      };
    });

    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-abort" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-abort",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    expect(releaseFn).not.toHaveBeenCalled();

    // meeting_stop should abort the session — fire release listener via the
    // AbortController held in MeetingPipeline.abortSession.
    await plugin.handlers.meeting_stop({ sessionId: "s-abort" });

    expect(capturedSignal?.aborted).toBe(true);
    expect(releaseFn).toHaveBeenCalledTimes(1);
  });

  it("shares one lease across concurrent first chunks", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({
      ok: true,
      json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "x" }] }),
    } as Response));
    let resumeResolve!: () => void;
    const resolveGate = new Promise<void>((resolve) => { resumeResolve = resolve; });
    const releaseFn = vi.fn(async () => {});
    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => {
      await resolveGate;
      return {
        ok: true, vendor: "openai", exposure: "lease", leaseId: "lease-once",
        onClosed: () => () => {}, release: releaseFn,
      };
    });
    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);
    const sessionId = "s-concurrent-first";
    await plugin.handlers.batch_processing_audio({ sessionId });
    const chunk = { pcm16leMono: Array.from({ length: 320 }, () => 0), sampleRate: 16000, startSec: 0, endSec: 0.02 };
    const first = plugin.handlers.meeting_push_chunk({ sessionId, chunk });
    const second = plugin.handlers.meeting_push_chunk({ sessionId, chunk });
    await vi.waitFor(() => expect(resolveApiKey).toHaveBeenCalledTimes(1));
    resumeResolve();
    await Promise.all([first, second]);
    expect(resolveApiKey).toHaveBeenCalledTimes(1);
    await plugin.handlers.meeting_stop({ sessionId });
    expect(releaseFn).toHaveBeenCalledTimes(1);
  });

  it("waits for a late lease resolution before cancel completes", async () => {
    let finishResolve!: (result: ResolveApiKeyResult) => void;
    const releaseFn = vi.fn(async () => {});
    const resolveApiKey = vi.fn(() => new Promise<ResolveApiKeyResult>((resolve) => { finishResolve = resolve; }));
    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);
    const sessionId = "s-cancel-pending-resolve";
    await plugin.handlers.batch_processing_audio({ sessionId });
    const pendingChunk = plugin.handlers.meeting_push_chunk({
      sessionId,
      chunk: { pcm16leMono: Array.from({ length: 320 }, () => 0), sampleRate: 16000, startSec: 0, endSec: 0.02 },
    });
    await vi.waitFor(() => expect(resolveApiKey).toHaveBeenCalledTimes(1));
    let cancelSettled = false;
    const cancelling = plugin.handlers.meeting_cancel({ sessionId }).then(() => { cancelSettled = true; });
    expect(cancelSettled).toBe(false);
    finishResolve({
      ok: true, vendor: "openai", exposure: "lease", leaseId: "lease-after-cancel",
      onClosed: () => () => {}, release: releaseFn,
    });
    await expect(pendingChunk).rejects.toThrow("Meeting STT session aborted");
    await cancelling;
    expect(releaseFn).toHaveBeenCalledTimes(1);
  });

  it("releases a lease after failed final summary and again guards shutdown failure", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({
      ok: true,
      json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "x" }] }),
    } as Response));
    const signals: AbortSignal[] = [];
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    let finishSecondRelease!: () => void;
    const secondReleaseGate = new Promise<void>((resolve) => { finishSecondRelease = resolve; });
    const resolveApiKey = vi.fn(async (opts: { signal?: AbortSignal }): Promise<ResolveApiKeyResult> => {
      signals.push(opts.signal!);
      const leaseIndex = releases.length;
      const release = vi.fn(async () => { if (leaseIndex === 1) await secondReleaseGate; });
      releases.push(release);
      return {
        ok: true, vendor: "openai", exposure: "lease", leaseId: `lease-${releases.length}`,
        onClosed: () => () => {}, release,
      };
    });
    const { context, shutdown } = makeContext({
      resolveApiKey,
      callLlm: async () => { throw new Error("summary failed"); },
    });
    const plugin = await createPlugin(context);
    const chunk = { pcm16leMono: Array.from({ length: 320 }, () => 0), sampleRate: 16000, startSec: 0, endSec: 0.02 };

    await plugin.handlers.batch_processing_audio({ sessionId: "s-summary-fails" });
    await plugin.handlers.meeting_push_chunk({ sessionId: "s-summary-fails", chunk });
    await expect(plugin.handlers.meeting_stop({ sessionId: "s-summary-fails" })).rejects.toThrow("summary failed");
    expect(signals[0]?.aborted).toBe(true);
    await vi.waitFor(() => expect(releases[0]).toHaveBeenCalledTimes(1));
    await plugin.handlers.meeting_cancel({ sessionId: "s-summary-fails" });

    await plugin.handlers.batch_processing_audio({ sessionId: "s-shutdown-fails" });
    await plugin.handlers.meeting_push_chunk({ sessionId: "s-shutdown-fails", chunk });
    let shutdownSettled = false;
    const closing = shutdown().then(() => { shutdownSettled = true; });
    await vi.waitFor(() => expect(releases[1]).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(shutdownSettled).toBe(false);
    finishSecondRelease();
    await closing;
    expect(signals[1]?.aborted).toBe(true);
    expect(releases[0]).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("sttDiagnostic exposes only redacted fields (no key material or paths)", async () => {
    const { context, diagnostic } = makeContext({
      config: { apiKeySource: "plugin" },
      resolveApiKey: undefined,
      secrets: { "plugin.meeting.sttApiKey": "secret-key-xyz" },
    });
    await createPlugin(context);

    const diagCalls = diagnostic.mock.calls.filter(
      (call) => call[1] === "meeting_stt_provider_selection",
    );
    expect(diagCalls.length).toBeGreaterThan(0);
    const diagData = diagCalls[0]?.[2] as unknown as Record<string, unknown>;

    // Sensitive fields must NEVER appear in the diagnostic.
    expect(diagData).not.toHaveProperty("sttApiKeyLen");
    expect(diagData).not.toHaveProperty("secretStorePresent");
    expect(diagData).not.toHaveProperty("legacySecretPresent");
    expect(diagData).not.toHaveProperty("sidecarPath");
    expect(diagData).not.toHaveProperty("sidecarExists");
    expect(diagData).not.toHaveProperty("sttApiKey");

    // Required redacted fields.
    expect(diagData).toHaveProperty("pluginSttKeyPresent");
    expect(diagData).toHaveProperty("sttKeySource");
    expect(diagData).toHaveProperty("resolveApiKeyAvailable");
    expect(diagData).toHaveProperty("sttModel");
    expect(diagData.pluginSttKeyPresent).toBe(true);
    expect(diagData.sttKeySource).toBe("plugin");
    expect(diagData.resolveApiKeyAvailable).toBe(false);
  });
});

describe("host vendor inherit (#955)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // L1 — resolveApiKey contract: the meeting plugin MUST NOT hardcode
  // vendor when requesting an STT key. The host then defaults to the
  // user's active LLM provider (e.g. Azure AI Foundry) instead of
  // silently forcing OpenAI public.
  it("calls hostApi.resolveApiKey WITHOUT a vendor argument so host can map to active provider", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({
      ok: true,
      json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "x" }] }),
    } as Response));

    const resolveApiKey = vi.fn(async (_opts: { purpose: string; vendor?: string; signal?: AbortSignal }): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "azure",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-no-vendor" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-no-vendor",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(resolveApiKey).toHaveBeenCalledTimes(1);
    const callArg = resolveApiKey.mock.calls[0]?.[0] as
      | { purpose?: string; vendor?: string }
      | undefined;
    // Contract: vendor key is OMITTED entirely (not undefined-set, not
    // "openai"). resolve-api-key.ts:204 maps an omitted vendor to the
    // user's active LLM provider.
    expect(callArg?.purpose).toBe("stt");
    expect(callArg?.vendor).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(callArg ?? {}, "vendor")).toBe(false);
  });

  // L3 — Summary fallback removal: when host does NOT expose callLlm AND
  // a plugin-local STT key IS present, the plugin MUST select
  // MockSummaryProvider, NOT the deleted OpenAISummaryProvider path. The
  // manifest declares `llmKeySource: "host"`, so reusing the BYO STT key
  // for summary calls against OpenAI public is a user-consent violation.
  it("selects Mock summary when callLlm is absent — does NOT reuse plugin STT key for summary", async () => {
    const logs: string[] = [];
    const { context, diagnostic } = makeContext({
      config: { apiKeySource: "plugin" },
      secrets: { "plugin.meeting.sttApiKey": "plugin-stt-only" },
      // callLlm intentionally NOT provided.
      logSink: (msg) => logs.push(msg),
    });
    await createPlugin(context);

    expect(diagnostic).toHaveBeenCalledWith("warn", "meeting_summary_degraded", expect.anything());
  });

  it("uses HostLlmSummaryProvider when callLlm is exposed (regardless of plugin STT key)", async () => {
    const logs: string[] = [];
    const callLlm = vi.fn(async () => "ok");
    const { context, diagnostic } = makeContext({
      config: { apiKeySource: "plugin" },
      secrets: { "plugin.meeting.sttApiKey": "plugin-stt-only" },
      callLlm,
      logSink: (msg) => logs.push(msg),
    });
    await createPlugin(context);

    expect(diagnostic.mock.calls.some(call => call[1] === "meeting_summary_degraded")).toBe(false);
  });

  // ralph round-1 follow-up — M1: Mock summary fallback was a silent UX
  // degradation. When the host does NOT expose callLlm the plugin must:
  //   1) log a warning so on-disk logs reflect the degraded state
  //   2) emit a structured event (`meeting.summary.degraded`) so the host UI
  //      / proactive engine can surface it instead of users receiving a
  //      placeholder summary without realising real LLM access is missing.
  it("emits meeting.summary.degraded when callLlm is missing (M1 — round-1)", async () => {
    const emitted: Array<{ type: string; data?: unknown }> = [];
    const { context, diagnostic } = makeContext({
      // callLlm intentionally omitted — triggers Mock summary path.
      observeChange: (type, data) => emitted.push({ type, data }),
    });
    await createPlugin(context);

    const degraded = emitted.filter((e) => e.type === "meeting.summary.degraded");
    expect(degraded.length).toBe(1);
    expect(degraded[0]?.data).toMatchObject({
      reason: "host-callLlm-unavailable",
    });
    // Timestamp present and ISO-8601 shaped.
    const data = degraded[0]?.data as { at?: string; title?: string; body?: string };
    expect(typeof data?.at).toBe("string");
    expect(data?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // ralph round-2 (architect Minor): title/body fields back the
    // the summary-degraded alert payload is ready for the host notification path.
    expect(typeof data?.title).toBe("string");
    expect(data?.title?.length).toBeGreaterThan(0);
    expect(typeof data?.body).toBe("string");
    expect(data?.body?.length).toBeGreaterThan(0);

    // diagnostic records the degradation at warn severity for host log sinks.
    const warnCalls = diagnostic.mock.calls.filter(
      (call) => call[0] === "warn" && call[1] === "meeting_summary_degraded",
    );
    expect(warnCalls.length).toBe(1);
    expect(warnCalls[0]?.[2]).toMatchObject({
      reason: "host-callLlm-unavailable",
    });
  });

  it("does NOT emit meeting.summary.degraded when callLlm is exposed (M1 — round-1)", async () => {
    const emitted: Array<{ type: string; data?: unknown }> = [];
    const callLlm = vi.fn(async () => "ok");
    const { context } = makeContext({
      callLlm,
      observeChange: (type, data) => emitted.push({ type, data }),
    });
    await createPlugin(context);

    expect(emitted.find((e) => e.type === "meeting.summary.degraded")).toBeUndefined();
  });

  // L2 — handle.baseUrl host inherit: when plugin sttBaseUrl is not
  // configured but the host resolveApiKey handle exposes a baseUrl (e.g.
  // Azure AI Foundry endpoint), the plugin derives the transcriptions URL
  // automatically via normalizeKnownSttEndpoint.
  it("uses handle.baseUrl to derive Azure transcriptions URL when no plugin sttBaseUrl is set", async () => {
    const capturedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, _init) => {
      capturedUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "azure" }] }),
      } as Response;
    });

    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "azure",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      baseUrl: "https://myresource.services.ai.azure.com/models",
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-azure-inherit" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-azure-inherit",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    // The fetch URL must be the Azure transcriptions path derived from the handle baseUrl.
    expect(capturedUrls.length).toBeGreaterThan(0);
    const fetchedUrl = capturedUrls[0] ?? "";
    expect(fetchedUrl).toContain("myresource.openai.azure.com");
    expect(fetchedUrl).toContain("/audio/transcriptions");
    expect(fetchedUrl).toContain("api-version=2025-01-01-preview");
  });

  it("host handle.baseUrl takes priority over configured sttBaseUrl in host mode", async () => {
    const capturedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, _init) => {
      capturedUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "host-url" }] }),
      } as Response;
    });

    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "azure",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      // handle.baseUrl would produce a different Azure endpoint.
      baseUrl: "https://handle-resource.openai.azure.com/",
      release: vi.fn(async () => {}),
    }));

    // In host mode the host-provided endpoint should win over configured plugin STT URL.
    const { context } = makeContext({
      resolveApiKey,
      config: { sttBaseUrl: "https://plugin-resource.openai.azure.com/" },
    });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-host-url-priority" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-host-url-priority",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    expect(capturedUrls.length).toBeGreaterThan(0);
    const fetchedUrl = capturedUrls[0] ?? "";
    // Must use host handle URL, not the stale plugin-configured URL.
    expect(fetchedUrl).toContain("handle-resource.openai.azure.com");
    expect(fetchedUrl).not.toContain("plugin-resource.openai.azure.com");
  });

  it("falls back to provider default when handle.baseUrl is absent", async () => {
    const capturedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, _init) => {
      capturedUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({ segments: [{ id: 1, start: 0, end: 1, text: "default" }] }),
      } as Response;
    });

    // handle has no baseUrl — provider default should be used (undefined → OpenAI default).
    const resolveApiKey = vi.fn(async (): Promise<ResolveApiKeyResult> => ({
      ok: true,
      vendor: "openai",
      exposure: "lease", leaseId: "lease-test", onClosed: () => () => {},
      release: vi.fn(async () => {}),
    }));

    const { context } = makeContext({ resolveApiKey });
    const plugin = await createPlugin(context);

    await plugin.handlers.batch_processing_audio({ sessionId: "s-no-baseurl" });
    await plugin.handlers.meeting_push_chunk({
      sessionId: "s-no-baseurl",
      chunk: {
        pcm16leMono: Array.from({ length: 320 }, () => 0),
        sampleRate: 16000,
        startSec: 0,
        endSec: 0.02,
      },
    });

    // Fetch was made — no crash. baseUrl resolution did not throw.
    expect(capturedUrls.length).toBeGreaterThan(0);
  });
});
