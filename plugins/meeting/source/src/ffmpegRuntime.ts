import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PluginWorkerSpec, SpawnedPluginWorker } from "@ave/plugin-contract";
import { uploadErrorText, type UploadErrorCode } from "./uploadErrors.js";

type Tool = "ffmpeg" | "ffprobe";

export type MediatedSpawn = (spec: PluginWorkerSpec) => Promise<SpawnedPluginWorker>;

export function resolveFfmpegExecutable(tool: Tool): PluginWorkerSpec["command"] {
  const path = tool === "ffmpeg" ? process.env.AVE_MEETING_FFMPEG_PATH : process.env.AVE_MEETING_FFPROBE_PATH;
  const exe = process.platform === "win32" ? tool + ".exe" : tool;
  if (path === tool || path === exe) return path; // explicitly use system PATH
  if (path) {
    if (!isAbsolute(path)) throw new FfmpegUploadError("ffmpeg-invalid-path", "Expected an absolute " + tool + " path");
    return path;
  }
  const dir = process.env.AVE_MEETING_FFMPEG_DIR;
  if (dir) {
    if (!isAbsolute(dir)) throw new FfmpegUploadError("ffmpeg-invalid-path", "Expected an absolute FFmpeg directory");
    const direct = join(dir, exe);
    return existsSync(direct) ? direct : join(dir, "bin", exe);
  }
  // Never retry on PATH after a host refusal, including a failed seal.
  return { dependency: "ffmpeg", executable: tool };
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

// Ave drops the exit subscription on stop. The worker ID may still be reserved.
export class MediatedCommandStoppedError extends Error {}

export class FfmpegUploadError extends Error {
  constructor(readonly code: UploadErrorCode, message = uploadErrorText("en", code)) {
    super(message);
    this.name = "FfmpegUploadError";
  }
}

export class FfmpegSealMismatchError extends FfmpegUploadError {
  constructor() {
    super("dependency-seal-mismatch");
    this.name = "FfmpegSealMismatchError";
  }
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
    if (run.signal?.aborted) throw new Error(`${label} aborted`);
    if (typeof run.command !== "string" && err && typeof err === "object"
      && "code" in err && err.code === "dependency-seal-mismatch") {
      throw new FfmpegSealMismatchError();
    }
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
        try { handle.stop(); } catch { /* already gone */ }
        fail(err);
        return;
      }
      settle({ stdout, stderr });
    };
    const abort = () => finish(new MediatedCommandStoppedError(`${label} aborted`));
    const timer = setTimeout(
      () => finish(new MediatedCommandStoppedError(`${label} timed out after ${run.timeoutMs}ms`)),
      run.timeoutMs,
    );
    if (handle.control !== "output-only-v1") { finish(new Error("Unexpected worker control mode")); return; }
    handle.onStdout((chunk) => { stdout = `${stdout}${chunk}`.slice(-10_000); });
    handle.onStderr((chunk) => { stderr = `${stderr}${chunk}`.slice(-10_000); });
    handle.onExit(({ code }) => {
      if (code === 0) finish();
      else finish(new Error(`${label} exited with code ${code}: ${stderr.trim().slice(0, 500)}`));
    });
    if (!settled) {
      run.signal?.addEventListener("abort", abort, { once: true });
      if (run.signal?.aborted) abort();
    }
  });
}
