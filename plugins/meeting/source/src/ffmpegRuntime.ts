import { existsSync, lstatSync, opendirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PluginWorkerSpec, SpawnedPluginWorker } from "@ave/plugin-contract";

type Tool = "ffmpeg" | "ffprobe";

export type MediatedSpawn = (spec: PluginWorkerSpec) => Promise<SpawnedPluginWorker>;

export function resolveFfmpegExecutable(tool: Tool): PluginWorkerSpec["command"] {
  const path = tool === "ffmpeg" ? process.env.AVE_MEETING_FFMPEG_PATH : process.env.AVE_MEETING_FFPROBE_PATH;
  const exe = process.platform === "win32" ? tool + ".exe" : tool;
  if (path === tool || path === exe) return path; // explicitly use system PATH
  if (path) {
    if (!isAbsolute(path)) throw new Error("Expected an absolute " + tool + " path");
    return path;
  }
  const dir = process.env.AVE_MEETING_FFMPEG_DIR;
  if (dir) {
    if (!isAbsolute(dir)) throw new Error("Expected an absolute FFmpeg directory");
    const direct = join(dir, exe);
    return existsSync(direct) ? direct : join(dir, "bin", exe);
  }
  // Never retry on PATH after a host refusal, including a failed seal.
  return { dependency: "ffmpeg", executable: tool };
}

/** One successful sweep per data root. A failed or interrupted pass can resume next start. */
export function cleanupFfmpegCache(data: string): void {
  const marker = join(data, ".ffmpeg-cache-cleaned-v1");
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  if (!stat(data)?.isDirectory()) throw new Error("Invalid Meeting data directory");
  if (stat(marker)?.isFile()) return;

  let remaining = 4096;
  function remove(path: string, depth: number): void {
    if (--remaining < 0 || depth > 16) throw new Error("FFmpeg cleanup limit");
    const entry = stat(path);
    if (!entry) return;
    if (entry.isSymbolicLink() || entry.isFile()) {
      unlinkSync(path);
      return;
    }
    if (!entry.isDirectory()) throw new Error("Unexpected FFmpeg cache entry");
    const dir = opendirSync(path);
    try {
      for (let child = dir.readSync(); child; child = dir.readSync()) {
        remove(join(path, child.name), depth + 1);
      }
    } finally {
      dir.closeSync();
    }
    rmdirSync(path);
  }

  const vendor = join(data, "vendor");
  if (stat(vendor)?.isDirectory()) remove(join(vendor, "ffmpeg"), 0);
  remove(join(data, "_downloads"), 0);
  remove(join(data, "_staging"), 0);
  writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
}

// Only the worker can write its state. Run fixed code under the same host
// supervisor, with no upload input, data grant, shell, or caller-supplied path.
// Windows container arguments must be single-line strings.
const DISPOSE_SEGMENTS = [
  'const fs = require("node:fs"), path = require("node:path");',
  'const root = process.env.AVE_WORKER_STATE_DIR;',
  'if (!root || !path.isAbsolute(root)) throw Error("Missing worker state");',
  'for (const name of fs.readdirSync(root)) {',
  'if (/^segment-[0-9]{5,}\\.wav$/.test(name)) fs.unlinkSync(path.join(root, name));',
  '}',
].join(" ");

export async function disposeFfmpegSegments(spawnWorker: MediatedSpawn, workerId: string): Promise<void> {
  await runMediatedCommand({
    spawnWorker, workerId, stateDirectory: true,
    command: process.execPath,
    env: { ELECTRON_RUN_AS_NODE: "1" },
    args: ["-e", DISPOSE_SEGMENTS],
    timeoutMs: 30_000,
    label: "FFmpeg segment cleanup",
  });
}

export class MediatedSpawnStartError extends Error {
  constructor(command: string, cause: unknown) {
    super(`${command} failed to start: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "MediatedSpawnStartError";
  }
}

/** One mediated run: what to start, what it may touch, and how long it gets. */
export interface MediatedCommandRun {
  readonly spawnWorker: MediatedSpawn;
  /** Unique among RUNNING workers — the host refuses a duplicate id. */
  readonly workerId: string;
  readonly command: PluginWorkerSpec["command"];
  readonly args: readonly string[];
  /** Paths the child may read. The host grants nothing from argv. */
  readonly readPaths?: readonly string[];
  readonly stateDirectory?: boolean;
  readonly env?: PluginWorkerSpec["env"];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Name used in errors; defaults to the command. */
  readonly label?: string;
}

export async function runMediatedCommand(
  run: MediatedCommandRun,
): Promise<{ stdout: string; stderr: string }> {
  const label = run.label ?? (typeof run.command === "string" ? run.command : run.command.executable);
  if (run.signal?.aborted) throw new Error(`${label} aborted`);

  let handle: SpawnedPluginWorker;
  try {
    handle = await run.spawnWorker({
      control: "output-only-v1",
      workerId: run.workerId,
      command: run.command,
      args: [...run.args],
      ...(run.env && { env: run.env }),
      stateDirectory: run.stateDirectory ?? false,
      allowReadPaths: [...(run.readPaths ?? [])],
      allowWritePaths: [],
    });
  } catch (err) {
    throw new MediatedSpawnStartError(label, err);
  }

  return await new Promise<{ stdout: string; stderr: string }>((settle, fail) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", abort);
      if (err) {
        // Stopped rather than left running: a rejection that leaves the
        // process alive turns a timeout into a leak the caller cannot see.
        if (!stopping) {
          try { handle.stop(); } catch { /* already gone */ }
        }
        fail(err);
        return;
      }
      settle({ stdout, stderr });
    };
    const abort = () => stop(new Error(`${label} aborted`));
    // stop() only requests termination. A disposer that reuses the same
    // state directory must wait for exit before it can acquire the slot.
    let stopping: Error | undefined;
    function stop(reason: Error): void {
      if (settled || stopping) return;
      if (!run.stateDirectory) return finish(reason);
      stopping = reason;
      clearTimeout(timer);
      timer = setTimeout(() => finish(reason), 10_000);
      try { handle.stop(); } catch { finish(reason); }
    }
    let timer = setTimeout(
      () => stop(new Error(`${label} timed out after ${run.timeoutMs}ms`)),
      run.timeoutMs,
    );
    if (handle.control !== "output-only-v1") { finish(new Error("Unexpected worker control mode")); return; }
    handle.onStdout((chunk) => { stdout = `${stdout}${chunk}`.slice(-10_000); });
    handle.onStderr((chunk) => { stderr = `${stderr}${chunk}`.slice(-10_000); });
    handle.onExit(({ code }) => {
      if (stopping) finish(stopping);
      else if (code === 0) finish();
      else finish(new Error(`${label} exited with code ${code}: ${stderr.trim().slice(0, 500)}`));
    });
    if (!settled) {
      run.signal?.addEventListener("abort", abort, { once: true });
      if (run.signal?.aborted) abort();
    }
  });
}
