import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import createPlugin from "../src/hostPlugin.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Same rule as the host: one capture, and the slot is taken before the device opens. */
function makeHost() {
  let active: object | null = null;
  let first = true;
  const live: string[] = [];
  const startAudioCapture = async (request: { microphoneDeviceId?: string }) => {
    if (active) throw new Error("a capture is already running; stop it before starting another");
    const me = {};
    active = me;
    await sleep(first ? 1 : 60);
    first = false;
    const device = request.microphoneDeviceId ?? "default";
    live.push(device);
    return {
      captureId: "c",
      opened: { microphone: true, systemAudio: false },
      onFrame: () => {},
      onEnd: () => {},
      stop: async () => { if (active === me) { active = null; live.splice(live.indexOf(device), 1); } },
    };
  };
  return { startAudioCapture, live };
}

it.each([0, 20, 200])("a second microphone change %i ms after the first keeps a microphone", async (gap) => {
  const host = makeHost();
  root = mkdtempSync(join(tmpdir(), "microphone-changes-"));
  mkdirSync(join(root, "sessions"));
  const plugin = await createPlugin({
    pluginId: "meeting", pluginRoot: root, hostRoot: root, pluginDataDir: root, log: () => {},
    hostApi: {
      getSecret: () => null,
      callLlm: async () => "{}",
      startAudioCapture: host.startAudioCapture,
      attachFloatingPanel: async () => ({ height: 180, resize: async (height: number) => height, detach: async () => {}, onDetached: () => {} }),
    },
  } as unknown as Parameters<typeof createPlugin>[0]);
  await plugin.handlers.meeting_start({ sessionId: "s" });
  await expect(plugin.handlers.meeting_recorder_begin_capture({})).resolves.toMatchObject({ ok: true });

  const first = plugin.handlers.meeting_recorder_restart_capture({ micId: "B" });
  if (gap) await sleep(gap);
  const second = plugin.handlers.meeting_recorder_restart_capture({ micId: "C" });
  await Promise.all([first, second]);
  await sleep(150);
  expect(host.live).toHaveLength(1);
});
