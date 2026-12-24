import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import createPlugin from "../src/hostPlugin.js";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Frame = { pcm: Uint8Array; peak: number };

async function record() {
  root = mkdtempSync(join(tmpdir(), "paused-change-"));
  mkdirSync(join(root, "sessions"));
  let listener: ((frame: Frame) => void) | null = null;
  const uploads: Promise<ArrayBuffer>[] = [];
  const plugin = await createPlugin({
    pluginId: "meeting", pluginRoot: root, hostRoot: root, pluginDataDir: root, log: () => {},
    hostApi: {
      config: { get: (key: string) => (key === "apiKeySource" ? "plugin" : undefined) },
      getSecret: () => "test-key",
      callLlm: async () => JSON.stringify({ title: "t", summary: "s", highlights: [], actionItems: [] }),
      hostFetch: async (_url: string, init: { body: FormData }) => {
        uploads.push((init.body.get("file") as Blob).arrayBuffer());
        return new Response(JSON.stringify({ text: "words", segments: [] }), { headers: { "content-type": "application/json" } });
      },
      startAudioCapture: async () => ({
        captureId: "c",
        opened: { microphone: true, systemAudio: false },
        onFrame: (next: (frame: Frame) => void) => { listener = next; },
        onEnd: () => {},
        stop: async () => { listener = null; },
      }),
      attachFloatingPanel: async () => ({ height: 180, resize: async (height: number) => height, detach: async () => {}, onDetached: () => {} }),
    },
  } as unknown as Parameters<typeof createPlugin>[0]);
  await plugin.handlers.meeting_start({ sessionId: "s" });
  await plugin.handlers.meeting_recorder_begin_capture({});
  return {
    plugin,
    /** Three seconds in which every sample has this value. */
    speak: (value: number) => {
      const pcm = new Uint8Array(new Int16Array(800).fill(value).buffer);
      for (let i = 0; i < 60; i += 1) listener!({ pcm, peak: 0.5 });
    },
    /** The sample values that reached the transcriber. */
    heard: async () => {
      const values = new Set<number>();
      for (const wav of await Promise.all(uploads)) for (const value of new Int16Array(wav.slice(44))) values.add(value);
      return [...values].sort((a, b) => a - b);
    },
  };
}

it("keeps no audio of a pause when the microphone is changed meanwhile", async () => {
  const { plugin, speak, heard } = await record();
  speak(1000);
  await plugin.handlers.meeting_recorder_set_paused({ paused: true });
  speak(2000);
  await expect(plugin.handlers.meeting_recorder_restart_capture({ micId: "B" })).resolves.toMatchObject({ ok: true });
  await expect(plugin.handlers.meeting_recorder_state()).resolves.toMatchObject({ paused: true });
  speak(3000);
  await plugin.handlers.meeting_recorder_set_paused({ paused: false });
  speak(4000);
  await plugin.handlers.meeting_stop({ sessionId: "s" });
  expect(await heard()).toEqual([1000, 4000]);
});

it("does not carry a pause into the next recording", async () => {
  const { plugin } = await record();
  await plugin.handlers.meeting_recorder_set_paused({ paused: true });
  await plugin.handlers.meeting_cancel({ sessionId: "s" });
  await plugin.handlers.meeting_start({ sessionId: "s" });
  await plugin.handlers.meeting_recorder_begin_capture({});
  await expect(plugin.handlers.meeting_recorder_state()).resolves.toMatchObject({ paused: false });
});
