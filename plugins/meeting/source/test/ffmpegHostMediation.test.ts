import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  MediatedSpawnStartError,
  resolveFfmpegExecutable,
  runMediatedCommand,
} from "../src/ffmpegRuntime.js";
import type { PluginWorkerSpec, SpawnedPluginWorker } from "@ave/plugin-contract";
import {
  STAGED_UPLOAD_MAX_ACTIVE,
  ffmpegWorkerId,
  runFfmpegSegmenter,
  runFfprobeDurationSec,
  takeFfmpegWorkerSlot,
} from "../src/hostPlugin.js";

type Handle = SpawnedPluginWorker & {
  emitStdout(chunk: string): void;
  emitExit(code: number | null): void;
};

/** A worker handle whose exit the test decides. */
function makeHandle(): Handle {
  const stdout: Array<(chunk: string) => void> = [];
  const exit: Array<(info: { code: number | null; signal: NodeJS.Signals | null; reason: "exited" }) => void> = [];
  return {
    control: "output-only-v1",
    pid: 4242,
    stop: vi.fn(() => { stdout.length = exit.length = 0; }),
    onStdout: (listener) => { stdout.push(listener); },
    onStderr: () => {},
    onExit: (listener) => { exit.push(listener); },
    emitStdout: (chunk) => { for (const listener of stdout) listener(chunk); },
    emitExit: (code) => { for (const listener of exit) listener({ code, signal: null, reason: "exited" }); },
  } as Handle;
}

function stubSpawn(drive: (handle: Handle) => void) {
  const specs: PluginWorkerSpec[] = [];
  const handle = makeHandle();
  const spawnWorker = vi.fn(async (spec: PluginWorkerSpec) => {
    specs.push(spec);
    if (spec.command === process.execPath) {
      const cleanup = makeHandle();
      setTimeout(() => cleanup.emitExit(0), 0);
      return cleanup;
    }
    // A macrotask, NOT a microtask. The caller subscribes in the continuation
    // of its own `await` on this promise, and that continuation is a microtask
    // queued after anything scheduled from inside here — so a `queueMicrotask`
    // would emit into a handle nobody is listening to yet, and every case would
    // fail as a timeout that says nothing about the code under test.
    setTimeout(() => drive(handle), 0);
    return handle;
  });
  return { spawnWorker, specs, handle };
}

const originalProbePath = process.env.AVE_MEETING_FFPROBE_PATH;
const originalFfmpegPath = process.env.AVE_MEETING_FFMPEG_PATH;
afterEach(() => {
  if (originalProbePath === undefined) delete process.env.AVE_MEETING_FFPROBE_PATH;
  else process.env.AVE_MEETING_FFPROBE_PATH = originalProbePath;
  if (originalFfmpegPath === undefined) delete process.env.AVE_MEETING_FFMPEG_PATH;
  else process.env.AVE_MEETING_FFMPEG_PATH = originalFfmpegPath;
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("worker slots", () => {
  it("hands out the lowest free slot and refuses when the pool is exhausted", () => {
    expect(takeFfmpegWorkerSlot(new Set())).toBe(0);
    expect(takeFfmpegWorkerSlot(new Set([0]))).toBe(1);
    const full = new Set(Array.from({ length: STAGED_UPLOAD_MAX_ACTIVE }, (_u, i) => i));
    // A throw, not a wait. The pool is sized to the active-upload cap, so an
    // exhausted pool means the two numbers have drifted apart — and queueing
    // would hide that behind a hang.
    expect(() => takeFfmpegWorkerSlot(full)).toThrow(/drifted apart/u);
  });

  it("gives the two tools different ids within one slot", () => {
    // They run one after the other on the same upload, and the host releases a
    // worker's reservation when the process is definitively gone — not
    // necessarily by the time the first call resolves. Different ids make that
    // ordering irrelevant rather than a race that shows up under load.
    expect(ffmpegWorkerId("ffprobe", 1)).not.toBe(ffmpegWorkerId("ffmpeg", 1));
    expect(ffmpegWorkerId("ffmpeg", 0)).not.toBe(ffmpegWorkerId("ffmpeg", 1));
    for (const id of [ffmpegWorkerId("ffmpeg", 0), ffmpegWorkerId("ffprobe", 9)]) {
      // The host sanitizes ids into one path segment; anything outside this
      // shape fails closed there instead of here.
      expect(id).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/u);
    }
  });
});

describe("runFfprobeDurationSec", () => {
  it("asks the host to spawn it, and reads the duration off stdout", async () => {
    process.env.AVE_MEETING_FFPROBE_PATH = fileURLToPath(import.meta.url);
    const { spawnWorker, specs } = stubSpawn((handle) => {
      handle.emitStdout("12.5\n");
      handle.emitExit(0);
    });

    await expect(
      runFfprobeDurationSec(join(tmpdir(), "audio.m4a"), { workerId: "meeting-ffprobe-0", dataDir: tmpdir(), spawnWorker }),
    ).resolves.toBe(12.5);

    expect(specs).toHaveLength(1);
    const spec = specs[0]!;
    expect(spec.workerId).toBe("meeting-ffprobe-0");
    expect(spec.args).toContain(join(tmpdir(), "audio.m4a"));
    // Declared, not inferred: the host does not read argv to decide filesystem
    // grants, so an input the plugin did not name is an input the tool cannot
    // open.
    expect(spec.allowReadPaths).toContain(tmpdir());
    expect(spec.allowReadPaths).toContain(process.env.AVE_MEETING_FFPROBE_PATH);
    // Reading a duration writes nothing.
    expect(spec.allowWritePaths).toEqual([]);
  });

  it("refuses an unusable duration rather than passing it on", async () => {
    process.env.AVE_MEETING_FFPROBE_PATH = fileURLToPath(import.meta.url);
    const { spawnWorker } = stubSpawn((handle) => {
      handle.emitStdout("N/A\n");
      handle.emitExit(0);
    });
    // Exit code 0 with an unparseable duration. The cap on upload length is
    // enforced against this number, so accepting `NaN` would remove the cap
    // rather than fail.
    await expect(
      runFfprobeDurationSec(join(tmpdir(), "audio.m4a"), { workerId: "meeting-ffprobe-0", dataDir: tmpdir(), spawnWorker }),
    ).rejects.toThrow(/could not determine audio duration/u);
  });

  it("stops the worker when the run fails, instead of leaving it running", async () => {
    process.env.AVE_MEETING_FFPROBE_PATH = fileURLToPath(import.meta.url);
    const { spawnWorker, handle } = stubSpawn(() => {});
    const pending = runFfprobeDurationSec(join(tmpdir(), "audio.m4a"), {
      workerId: "meeting-ffprobe-0", dataDir: tmpdir(),
      spawnWorker,
      timeoutMs: 5,
    });
    await expect(pending).rejects.toThrow(/timed out/u);
    // The assertion that makes the rejection worth anything: a timeout that
    // left the process alive would be a leak the caller cannot see.
    expect(handle.stop).toHaveBeenCalled();
  });

  it("rejects an already-aborted run without spawning anything", async () => {
    const { spawnWorker } = stubSpawn(() => {});
    const controller = new AbortController();
    controller.abort();
    await expect(
      runFfprobeDurationSec(join(tmpdir(), "audio.m4a"), {
        workerId: "meeting-ffprobe-0", dataDir: tmpdir(),
        spawnWorker,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/u);
    expect(spawnWorker).not.toHaveBeenCalled();
  });
});

describe("dependency workers", () => {
  it("requests a reinstall on a probe seal mismatch regardless of the host message", async () => {
    vi.stubEnv("AVE_MEETING_FFPROBE_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFMPEG_DIR", undefined);
    const spawnWorker = vi.fn().mockRejectedValue(Object.assign(new Error("unexpected image"), {
      code: "dependency-seal-mismatch",
    }));
    await expect(runFfprobeDurationSec("source", {
      dataDir: tmpdir(), workerId: "meeting-ffprobe-0", spawnWorker,
    })).rejects.toMatchObject({
      code: "dependency-seal-mismatch",
      message: "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed.",
    });
    expect(spawnWorker).toHaveBeenCalledOnce();
  });

  it("ends a decode on a seal mismatch before publication or another launch", async () => {
    vi.stubEnv("AVE_MEETING_FFMPEG_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFMPEG_DIR", undefined);
    const spawnWorker = vi.fn().mockRejectedValue({ code: "dependency-seal-mismatch", message: "changed" });
    const publishWorkerOutput = vi.fn();
    await expect(runFfmpegSegmenter("source", "segments", {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker, publishWorkerOutput,
    })).rejects.toMatchObject({
      code: "dependency-seal-mismatch",
      message: "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed.",
    });
    expect(spawnWorker).toHaveBeenCalledOnce();
    expect(publishWorkerOutput).not.toHaveBeenCalled();
  });

  it("keeps a different refusal code even if the message mentions dependency-seal-mismatch", async () => {
    const spawnWorker = vi.fn().mockRejectedValue(Object.assign(new Error("dependency-seal-mismatch"), {
      code: "worker-already-running",
    }));
    await expect(runFfprobeDurationSec("source", {
      dataDir: tmpdir(), workerId: "meeting-ffprobe-0", spawnWorker,
    })).rejects.toMatchObject({ code: "worker-already-running", message: "ffprobe failed to start" });
    expect(spawnWorker).toHaveBeenCalledOnce();
  });

  it("reports a relative FFmpeg override before launch", async () => {
    vi.stubEnv("AVE_MEETING_FFPROBE_PATH", "./ffprobe");
    const spawnWorker = vi.fn();
    await expect(runFfprobeDurationSec("source", {
      dataDir: tmpdir(), workerId: "meeting-ffprobe-0", spawnWorker,
    })).rejects.toMatchObject({ code: "ffmpeg-invalid-path", message: "Expected an absolute ffprobe path" });
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("requests the sealed probe by name and supports an explicit system PATH choice", async () => {
    vi.stubEnv("AVE_MEETING_FFPROBE_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFMPEG_DIR", undefined);
    const { spawnWorker, specs } = stubSpawn((h) => { h.emitStdout("42"); h.emitExit(0); });
    await runFfprobeDurationSec(join(tmpdir(), "source"), { dataDir: tmpdir(), workerId: "meeting-ffprobe-0", spawnWorker });
    expect(specs[0]).toMatchObject({
      command: { dependency: "ffmpeg", executable: "ffprobe" },
      allowReadPaths: [tmpdir()], allowWritePaths: [], stateDirectory: false,
    });
    vi.stubEnv("AVE_MEETING_FFPROBE_PATH", "ffprobe");
    expect(resolveFfmpegExecutable("ffprobe")).toBe("ffprobe");
  });

  it("publishes only this run's listed segments through the host after exit", async () => {
    vi.stubEnv("AVE_MEETING_FFMPEG_PATH", undefined);
    vi.stubEnv("AVE_MEETING_FFMPEG_DIR", undefined);
    const root = mkdtempSync(join(tmpdir(), "meeting-state-"));
    try {
      const dataDir = join(root, "data");
      const dest = join(dataDir, "staged-uploads", "upload-test", "segments");
      const workerId = "meeting-ffmpeg-0";
      const state = join(root, "workers", workerId);
      mkdirSync(state, { recursive: true });
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(state, "segment-00002.wav"), "previous");
      const publishWorkerOutput = vi.fn(async (relPath: string, id: string, fileName: string) => {
        copyFileSync(join(root, "workers", id, fileName), join(dataDir, relPath));
      });
      const { spawnWorker, specs } = stubSpawn((handle) => {
        const pattern = specs[0]!.args!.at(-1)!;
        expect(dirname(pattern)).toBe(state);
        writeFileSync(pattern.replace("%05d", "00000"), "first");
        writeFileSync(pattern.replace("%05d", "00001"), "second");
        handle.emitStdout("segment-00000.wav\r\nsegment-");
        handle.emitStdout("00001.wav\r\n");
        expect(publishWorkerOutput).not.toHaveBeenCalled();
        handle.emitExit(0);
      });
      await runFfmpegSegmenter(join(dataDir, "source"), dest, { dataDir, workerId, spawnWorker, publishWorkerOutput });
      expect(specs[0]).toMatchObject({
        command: { dependency: "ffmpeg", executable: "ffmpeg" },
        allowReadPaths: [dataDir], allowWritePaths: [], stateDirectory: true,
      });
      expect(specs[0]!.args!.slice(-5, -1)).toEqual(["-segment_list_type", "flat", "-segment_list", "pipe:1"]);
      expect(publishWorkerOutput.mock.calls).toEqual([
        ["staged-uploads/upload-test/segments/segment-00000.wav", workerId, "segment-00000.wav"],
        ["staged-uploads/upload-test/segments/segment-00001.wav", workerId, "segment-00001.wav"],
      ]);
      expect(specs.at(-1)).toMatchObject({
        workerId, command: process.execPath, allowReadPaths: [], allowWritePaths: [], stateDirectory: true,
      });
      expect(readFileSync(join(dest, "segment-00000.wav"), "utf8")).toBe("first");
      expect(readFileSync(join(dest, "segment-00001.wav"), "utf8")).toBe("second");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a cancelled decode without waiting for an exit after stop", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { spawnWorker, specs, handle } = stubSpawn(() => controller.abort());
    const pending = runFfmpegSegmenter("in.m4a", "segments", {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker,
      publishWorkerOutput: vi.fn(), signal: controller.signal,
    });
    const result = vi.fn();
    void pending.catch(result);
    await vi.advanceTimersByTimeAsync(1);
    expect(handle.stop).toHaveBeenCalledOnce();
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ message: "ffmpeg aborted" }));
    expect(specs).toHaveLength(1);
  });

  it.each(["publication", "cleanup"])("preserves cancellation during %s when cleanup is refused", async (phase) => {
    const controller = new AbortController();
    const { spawnWorker } = stubSpawn((h) => { h.emitStdout("segment-00000.wav\n"); h.emitExit(0); });
    const pending = runFfmpegSegmenter("in.m4a", "segments", {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker, signal: controller.signal,
      publishWorkerOutput: async () => {
        spawnWorker.mockImplementationOnce(async () => {
          if (phase === "cleanup") controller.abort();
          throw new Error("worker-already-running");
        });
        if (phase === "publication") controller.abort();
      },
    });
    await expect(pending).rejects.toThrow(/abort/i);
    expect(spawnWorker).toHaveBeenCalledTimes(2);
  });

  it("rejects an invalid list before publishing even its first segment", async () => {
    const { spawnWorker } = stubSpawn((h) => { h.emitStdout("segment-00000.wav\n../other.wav\n"); h.emitExit(0); });
    const publishWorkerOutput = vi.fn();
    await expect(runFfmpegSegmenter("in.m4a", join(tmpdir(), "segments"), {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker, publishWorkerOutput,
    })).rejects.toMatchObject({ code: "ffmpeg-invalid-segments", message: "Invalid FFmpeg segment list" });
    expect(publishWorkerOutput).not.toHaveBeenCalled();
  });

  it("stops publication at the first host refusal", async () => {
    const { spawnWorker } = stubSpawn((h) => { h.emitStdout("segment-00000.wav\nsegment-00001.wav\n"); h.emitExit(0); });
    const publishWorkerOutput = vi.fn().mockRejectedValue(new Error("Worker output publication refused"));
    await expect(runFfmpegSegmenter("in.m4a", join(tmpdir(), "segments"), {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker, publishWorkerOutput,
    })).rejects.toThrow(/publication refused/u);
    expect(publishWorkerOutput).toHaveBeenCalledTimes(1);
  });

  it("propagates a failed segmenter exit", async () => {
    const { spawnWorker } = stubSpawn((handle) => handle.emitExit(1));
    await expect(runFfmpegSegmenter("in.m4a", "segments", {
      workerId: "meeting-ffmpeg-0", dataDir: tmpdir(), spawnWorker, publishWorkerOutput: vi.fn(),
    })).rejects.toThrow(/exited with code 1/u);
  });
});

describe("runMediatedCommand", () => {
  it("returns what the tool printed", async () => {
    const { spawnWorker } = stubSpawn((handle) => {
      handle.emitStdout("ffmpeg version 6.1.1\n");
      handle.emitExit(0);
    });

    const { stdout } = await runMediatedCommand({
      spawnWorker,
      workerId: "w",
      command: "ffmpeg",
      args: ["-version"],
      timeoutMs: 1_000,
    });

    expect(stdout).toContain("ffmpeg version 6.1.1");
  });

  it("carries a non-zero exit into the error and stops the worker", async () => {
    const { spawnWorker, handle } = stubSpawn((h) => h.emitExit(2));

    await expect(runMediatedCommand({
      spawnWorker,
      workerId: "w",
      command: "ffmpeg",
      args: ["-i", "source"],
      timeoutMs: 1_000,
      label: "ffmpeg",
    })).rejects.toThrow(/ffmpeg exited with code 2/u);

    expect(handle.stop).toHaveBeenCalled();
  });

  it("distinguishes a failure to START from a failure to RUN", async () => {
    const spawnWorker = vi.fn(async () => {
      throw new Error("ENOENT");
    });

    const failure = await runMediatedCommand({
      spawnWorker: spawnWorker as never,
      workerId: "w",
      command: "ffprobe",
      args: ["source"],
      timeoutMs: 1_000,
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(MediatedSpawnStartError);
    expect(String(failure)).toMatch(/ffprobe failed to start/u);
  });

  it("refuses an already-aborted run without asking the host at all", async () => {
    const { spawnWorker, specs } = stubSpawn((handle) => handle.emitExit(0));

    await expect(runMediatedCommand({
      spawnWorker,
      workerId: "w",
      command: "ffmpeg",
      args: [],
      timeoutMs: 1_000,
      signal: AbortSignal.abort(),
    })).rejects.toThrow(/aborted/u);

    // The control. Spawning and then killing would still have started a
    // process, which is the thing an aborted run is supposed to avoid.
    expect(specs).toEqual([]);
  });

  it("stops the worker when the run outlives its timeout", async () => {
    // Never exits: this is the case the timer exists for.
    const { spawnWorker, handle } = stubSpawn(() => {});

    await expect(runMediatedCommand({
      spawnWorker,
      workerId: "w",
      command: "ffmpeg",
      args: [],
      timeoutMs: 10,
      label: "ffmpeg",
    })).rejects.toThrow(/ffmpeg timed out after 10ms/u);

    expect(handle.stop).toHaveBeenCalled();
  });
});

describe("the recorder card does not capture", () => {
  const card = readFileSync(new URL("../src/ui/recorder-card.js", import.meta.url), "utf8");

  // This is the axis with no runtime signal at all. A reintroduced
  // `getUserMedia` here would WORK — the card is a renderer, it has the API,
  // and nothing in this suite would go red. What it would cost is the
  // confinement argument: a plugin renderer that captures is a renderer
  // outside the sandbox, which is the whole reason the host took the capture.
  it.each(["getUserMedia", "getDisplayMedia", "AudioContext", "audioWorklet", "AudioWorkletNode"])(
    "does not use %s",
    (api) => {
      expect(card).not.toContain(api);
    },
  );

  it("carries no audio to its plugin", () => {
    // There is no preload bridge left to check — the card reaches its plugin
    // over the host's ordinary tool bridge, and `pushChunk` was the one
    // channel of the twelve that carried a payload. Its absence from the card
    // is what makes "it exchanges UI state, not audio" a fact rather than a
    // description, so the assertion moves here rather than disappearing.
    expect(card).not.toContain("push_chunk");
    expect(card).not.toContain("push-chunk");
    expect(card).not.toContain("enable-loopback-audio");
  });

  it("asks the host for the things it used to take", () => {
    // The positive half: deleting the recorder outright would satisfy every
    // assertion above while removing the feature.
    expect(card).toContain('callTool("meeting_recorder_microphones"');
    expect(card).toContain('callTool("meeting_recorder_levels"');
    expect(card).toContain("host.listMicrophones()");
  });
});
