import { ChangeStream } from "../src/changeStream.js";
/**
 * The recorder's slot in the host's floating dock.
 *
 * What this is really testing is a REDUCTION. The recorder used to build its
 * own frameless, transparent, always-on-top `BrowserWindow` through a
 * variable-held `require("electron")`, and drive it over twelve private
 * `ipcMain` channels. The suite's fake for that was a `Module._load` stub — it
 * had to reproduce Electron to reach the feature at all.
 *
 * A fake host API is enough now, and that is the argument: everything the
 * plugin can no longer reach is everything it no longer has to be handed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DetachReason } from "@ave/plugin-contract";
import createPlugin from "../src/hostPlugin.js";
import { SessionStore, type PersistedSession } from "../src/persistence/sessionStore.js";

type EventHandler = (data: unknown) => void;
type DetachListener = (reason: DetachReason) => void;

/** One attached slot, as the host would hand it back. */
function makeFakeDock() {
  const attached: Array<{ extensionId: string; height?: number }> = [];
  const detached: string[] = [];
  let listener: DetachListener | null = null;
  let panelId = 0;
  const attachFloatingPanel = vi.fn(async (request: { extensionId: string; height?: number }) => {
    attached.push(request);
    panelId += 1;
    const id = `panel-${panelId}`;
    return {
      panelId: id,
      // Deliberately NOT the requested height: the dock clamps, and a caller
      // that assumed its request was honoured would read the wrong number.
      height: 180,
      resize: vi.fn(async (h: number) => Math.min(h, 300)),
      detach: vi.fn(async () => { detached.push(id); }),
      onDetached: (fn: DetachListener) => { listener = fn; },
    };
  });
  return {
    attachFloatingPanel,
    attached,
    detached,
    /** Drive the host's side of a teardown the plugin did not ask for. */
    fireDetached: (reason: DetachReason) => listener?.(reason),
  };
}

/** A host capture that opens and produces nothing. */
function makeFakeCapture() {
  return vi.fn(async () => ({
    captureId: "capture-1",
    opened: { microphone: true, systemAudio: false },
    onFrame: (_l: unknown) => () => { /* no frames — the transcript stays empty */ },
    onEnd: (_l: unknown) => () => { /* never ends on its own */ },
    stop: vi.fn(async () => { /* no-op */ }),
  }));
}

function makeContext(dock: ReturnType<typeof makeFakeDock>, extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ave-meeting-test-dock-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  const events: Array<{ type: string; data: unknown }> = [];
  vi.spyOn(ChangeStream.prototype, "publish").mockImplementation((type, data) => { events.push({ type, data }); });
  return {
    events,
    context: {
      pluginId: "meeting",
      pluginRoot: root,
      hostRoot: root,
      pluginDataDir: root,
      log: (_msg: string) => { /* no-op */ },
      hostApi: {
        getSecret: (_key: string): string | null => null,
        attachFloatingPanel: dock.attachFloatingPanel,
        startAudioCapture: makeFakeCapture(),
        ...extra,
      },
    },
  };
}

describe("meeting_start attaches a dock slot", () => {
  let dock: ReturnType<typeof makeFakeDock>;
  beforeEach(() => { dock = makeFakeDock(); });

  it("asks for its own declared floating surface by id", async () => {
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });

    expect(dock.attachFloatingPanel).toHaveBeenCalledTimes(1);
    // The id has to match plugin.json's `ui` entry or the host refuses. It is
    // a NAME, not a path — nothing here chooses what gets loaded.
    expect(dock.attached[0]?.extensionId).toBe("meeting-recorder-card");
    expect(dock.attached[0]?.height).toBeGreaterThan(0);
  });

  it("is idempotent for the same session", async () => {
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    const again = await plugin.handlers.meeting_start({ sessionId: "dock-a" });

    expect(again).toEqual({ ok: true, reused: true });
    expect(dock.attachFloatingPanel).toHaveBeenCalledTimes(1);
  });

  it("refuses a second session rather than replacing the first", async () => {
    // The host permits one audio capture at a time, so the second card would
    // watch a recording that cannot start — and it would do so with the first
    // meeting's card gone from the screen. Ending that recording is a
    // decision, and it is not this function's to make.
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });

    await expect(plugin.handlers.meeting_start({ sessionId: "dock-b" }))
      .rejects.toThrow(/already open for session dock-a/);
    expect(dock.attachFloatingPanel).toHaveBeenCalledTimes(1);
  });

  it("refuses loudly on a host with no dock", async () => {
    // No fallback: a sidebar-only degradation would leave a recording running
    // with nothing on screen driving it, which is the failure the user cannot
    // see and cannot act on.
    const root = mkdtempSync(join(tmpdir(), "ave-meeting-test-nodock-"));
    mkdirSync(join(root, "sessions"), { recursive: true });
    const plugin = await createPlugin({
      pluginId: "meeting",
      pluginRoot: root,
      hostRoot: root,
      pluginDataDir: root,
      hostApi: {
        getSecret: (): string | null => null,
      },
    });

    await expect(plugin.handlers.meeting_start({ sessionId: "dock-a" }))
      .rejects.toThrow(/attachFloatingPanel/);
  });
});

describe("the recorder's tools act on the attached slot, not on their arguments", () => {
  let dock: ReturnType<typeof makeFakeDock>;
  beforeEach(() => { dock = makeFakeDock(); });

  it("reports the attached session and refuses when nothing is attached", async () => {
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);

    expect(await plugin.handlers.meeting_recorder_state()).toBeNull();
    await plugin.handlers.meeting_start({ sessionId: "dock-a", context: { title: "주간 회의" } });

    expect(await plugin.handlers.meeting_recorder_state())
      .toEqual({ sessionId: "dock-a", context: { title: "주간 회의" }, recording: false, paused: false });
  });

  it("refuses every recorder tool while no slot is attached", async () => {
    // The old handlers resolved the caller from the sender's webContents id
    // and returned "unauthorized" when it matched no window. A tool call has
    // no sender, so the same refusal has to come from there being no panel —
    // otherwise these would act on whatever session was named.
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);

    expect(await plugin.handlers.meeting_recorder_levels()).toEqual({ peaks: [] });
    expect(await plugin.handlers.meeting_recorder_microphones()).toEqual({ ok: false, error: "microphone-list-unavailable", reason: "no-recorder" });
    expect(await plugin.handlers.meeting_recorder_set_paused({ paused: true }))
      .toEqual({ ok: false, error: "unauthorized" });
    expect(await plugin.handlers.meeting_recorder_restart_capture({}))
      .toEqual({ ok: false, error: "unauthorized" });

  });

  it("pauses the attached session even when told a different one", async () => {
    // The ACL, stated where it could be broken. Honouring a sessionId argument
    // is exactly what the sender-keyed handlers refused to do.
    const { context } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });

    expect(await plugin.handlers.meeting_recorder_set_paused({
      paused: true,
      sessionId: "somebody-elses-meeting",
    })).toEqual({ ok: true, paused: true });
  });


});

describe("detach reason decides whether the recording was orphaned", () => {
  let dock: ReturnType<typeof makeFakeDock>;
  beforeEach(() => { dock = makeFakeDock(); });

  it("treats a close the plugin asked for as deliberate", async () => {
    const { context, events } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });

    expect(await plugin.handlers.meeting_recorder_close()).toEqual({ ok: true });
    dock.fireDetached("requested");

    expect(events.filter((e) => e.type === "meeting.ended")).toHaveLength(0);
    // And the slot is free again, which the refusal test above proves is the
    // difference between one recording and none.
    await expect(plugin.handlers.meeting_start({ sessionId: "dock-b" })).resolves.toBeTruthy();
  });

  it("cancels the session when the user closes the dock", async () => {
    const { context, events } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    // ACTUALLY recording. `cancelOrphanedSession` returns early for a session
    // that is not active, so without this the assertion would pass on a
    // recording that never started — and keep passing if the orphan path broke.
    await plugin.handlers.meeting_recorder_begin_capture({});

    dock.fireDetached("user-closed");

    const ended = events.filter((e) => e.type === "meeting.ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]?.data).toMatchObject({ sessionId: "dock-a", cancelled: true, reason: "user-closed" });
  });

  it("cancels the session when the card's renderer dies", async () => {
    const { context, events } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    await plugin.handlers.meeting_recorder_begin_capture({});

    dock.fireDetached("renderer-gone");

    expect(events.filter((e) => e.type === "meeting.ended")[0]?.data)
      .toMatchObject({ cancelled: true, reason: "renderer-gone" });
  });

  it("leaves plugin-stopped and host-shutdown to the runtime teardown", async () => {
    // Those paths choose between finalizing an active recording and cancelling
    // it, with context this handler does not have. Cancelling here as well
    // would throw away a meeting that was about to be summarised.
    const { context, events } = makeContext(dock);
    const plugin = await createPlugin(context);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    await plugin.handlers.meeting_recorder_begin_capture({});

    dock.fireDetached("host-shutdown");

    expect(events.filter((e) => e.type === "meeting.ended")).toHaveLength(0);
    // The control: `meeting.started` DID fire, so an empty `meeting.ended`
    // filter means "not cancelled" rather than "no events were recorded".
    expect(events.filter((e) => e.type === "meeting.started")).toHaveLength(1);
  });
});

describe("a recording that ends while the host still opens something for it", () => {
  let dock: ReturnType<typeof makeFakeDock>;
  beforeEach(() => { dock = makeFakeDock(); });

  /** A host that opens one capture at a time, each when the test says so. */
  function slowCapture() {
    const opening: Array<{ open: () => Promise<void>; stop: ReturnType<typeof vi.fn> }> = [];
    const startAudioCapture = vi.fn(() => new Promise((resolve) => {
      const stop = vi.fn(async () => {});
      opening.push({
        stop,
        open: async () => {
          resolve({ captureId: "c", opened: { microphone: true, systemAudio: false }, onFrame: () => {}, onEnd: () => {}, stop });
          await new Promise((done) => setTimeout(done, 0));
        },
      });
    }));
    return { opening, startAudioCapture };
  }
  const transcript = [{
    id: "1", speaker: "A", original: "hello", startSec: 0, endSec: 1, isFinal: true, source: "live", createdAt: "2026-01-01T00:00:00.000Z",
  }] as unknown as PersistedSession["transcript"];
  /** Begin to record; `resumed` continues an interrupted recording that has a transcript. */
  async function begin(extra: Record<string, unknown> = {}, resumed = false) {
    const host = slowCapture();
    const { context } = makeContext(dock, {
      startAudioCapture: host.startAudioCapture,
      callLlm: async () => JSON.stringify({ title: "t", summary: "s", highlights: [], actionItems: [] }),
      ...extra,
    });
    const at = "2026-01-01T00:00:00.000Z";
    const store = new SessionStore(join(context.pluginDataDir, "sessions"));
    if (resumed) store.save({ sessionId: "dock-a", transcript, intermediateSummaries: [], finalized: false, createdAt: at, updatedAt: at });
    const plugin = await createPlugin(context as unknown as Parameters<typeof createPlugin>[0]);
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    const started = plugin.handlers.meeting_recorder_begin_capture({});
    return { ...host, plugin, started, store };
  }

  it.each([
    ["cancel", (plugin: Awaited<ReturnType<typeof createPlugin>>) => plugin.handlers.meeting_cancel({ sessionId: "dock-a" })],
    ["stop", (plugin: Awaited<ReturnType<typeof createPlugin>>) => plugin.handlers.meeting_stop({ sessionId: "dock-a" })],
    ["closing the dock", async () => dock.fireDetached("user-closed")],
  ])("turns the microphone off again after %s", async (_, end) => {
    const { opening, plugin, started } = await begin();
    await end(plugin);
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: false });
    expect(opening[0]!.stop).toHaveBeenCalledTimes(1);

    // The next recording gets the microphone and keeps it.
    await plugin.handlers.meeting_start({ sessionId: "dock-b" });
    const next = plugin.handlers.meeting_recorder_begin_capture({});
    await opening[1]!.open();
    await expect(next).resolves.toMatchObject({ ok: true });
    expect(opening[1]!.stop).not.toHaveBeenCalled();
  });

  it("does not disturb the summary of a stop that is still running", async () => {
    let answer!: (text: string) => void;
    const callLlm = vi.fn(() => new Promise<string>((resolve) => { answer = resolve; }));
    const { opening, plugin, started, store } = await begin({ callLlm }, true);
    const stopped = plugin.handlers.meeting_stop({ sessionId: "dock-a" });
    await vi.waitFor(() => expect(callLlm).toHaveBeenCalled());
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: false });
    expect(opening[0]!.stop).toHaveBeenCalledTimes(1);
    answer(JSON.stringify({ title: "t", summary: "s", highlights: [], actionItems: [] }));
    await expect(stopped).resolves.toMatchObject({ title: "t" });
    expect(store.load("dock-a")).toMatchObject({ finalized: true, transcript, finalSummary: { title: "t" } });
  });

  it("leaves a new start of the same session alone", async () => {
    const { opening, plugin, started } = await begin();
    await plugin.handlers.meeting_cancel({ sessionId: "dock-a" });
    await plugin.handlers.meeting_start({ sessionId: "dock-a" });
    const again = plugin.handlers.meeting_recorder_begin_capture({});
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: false });
    await opening[1]!.open();
    await expect(again).resolves.toMatchObject({ ok: true });
    expect(opening[0]!.stop).toHaveBeenCalledTimes(1);
    expect(opening[1]!.stop).not.toHaveBeenCalled();
    await expect(plugin.handlers.meeting_recorder_state()).resolves.toMatchObject({ sessionId: "dock-a", recording: true });
  });

  it("turns the new microphone off when the recording is cancelled during a device change", async () => {
    const { opening, plugin, started } = await begin();
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: true });
    const changed = plugin.handlers.meeting_recorder_restart_capture({ micId: "other" });
    await vi.waitFor(() => expect(opening).toHaveLength(2));
    await plugin.handlers.meeting_cancel({ sessionId: "dock-a" });
    await opening[1]!.open();
    await expect(changed).resolves.toMatchObject({ ok: false });
    expect(opening[1]!.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["cancel", (plugin: Awaited<ReturnType<typeof createPlugin>>) => plugin.handlers.meeting_cancel({ sessionId: "dock-a" })],
    ["stop", (plugin: Awaited<ReturnType<typeof createPlugin>>) => plugin.handlers.meeting_stop({ sessionId: "dock-a" })],
    ["closing the dock", async () => dock.fireDetached("user-closed")],
    ["cancel and a new start", async (plugin: Awaited<ReturnType<typeof createPlugin>>) => {
      await plugin.handlers.meeting_cancel({ sessionId: "dock-a" });
      await plugin.handlers.meeting_start({ sessionId: "dock-a" });
      void plugin.handlers.meeting_recorder_begin_capture({});
    }],
  ])("drops a device change that still waits after %s", async (how, end) => {
    const { opening, plugin, started, startAudioCapture } = await begin();
    await opening[0]!.open();
    await started;
    const first = plugin.handlers.meeting_recorder_restart_capture({ micId: "B" });
    await vi.waitFor(() => expect(opening).toHaveLength(2));
    const second = plugin.handlers.meeting_recorder_restart_capture({ micId: "C" });
    // The first change is still opening: ending does not wait for it.
    await end(plugin);
    await opening[1]!.open();
    await expect(first).resolves.toMatchObject({ ok: false });
    await expect(second).resolves.toMatchObject({ ok: false });
    expect(opening[1]!.stop).toHaveBeenCalledTimes(1);
    expect(startAudioCapture).toHaveBeenCalledTimes(how === "cancel and a new start" ? 3 : 2);
    expect(startAudioCapture).not.toHaveBeenCalledWith(expect.objectContaining({ microphoneDeviceId: "C" }));
  });

  it("applies device changes made while the recording still opens, the last one last", async () => {
    const { opening, plugin, started, startAudioCapture } = await begin();
    const first = plugin.handlers.meeting_recorder_restart_capture({ micId: "B" });
    const second = plugin.handlers.meeting_recorder_restart_capture({ micId: "C" });
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(opening).toHaveLength(2));
    expect(opening[0]!.stop).toHaveBeenCalledTimes(1);
    await opening[1]!.open();
    await expect(first).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(opening).toHaveLength(3));
    expect(opening[1]!.stop).toHaveBeenCalledTimes(1);
    await opening[2]!.open();
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(startAudioCapture).toHaveBeenLastCalledWith(expect.objectContaining({ microphoneDeviceId: "C" }));
    expect(opening[2]!.stop).not.toHaveBeenCalled();
  });

  it("keeps the longer transcript when the user closes the dock", async () => {
    const { opening, started, store } = await begin({}, true);
    await opening[0]!.open();
    await started;
    // The stored copy is behind the one in memory.
    store.save({ ...store.load("dock-a")!, transcript: [] });
    dock.fireDetached("user-closed");
    expect(store.load("dock-a")).toMatchObject({ finalized: true, transcript });
  });

  it("turns a running microphone off when the user closes the dock", async () => {
    const { opening, started } = await begin();
    await opening[0]!.open();
    await expect(started).resolves.toMatchObject({ ok: true });
    dock.fireDetached("user-closed");
    expect(opening[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("takes the card down again when it was cancelled before the dock had it", async () => {
    let attach!: () => void;
    const ready = new Promise<void>((resolve) => { attach = resolve; });
    const { context } = makeContext(dock, {
      attachFloatingPanel: async (request: { extensionId: string }) => { await ready; return dock.attachFloatingPanel(request); },
    });
    const plugin = await createPlugin(context as unknown as Parameters<typeof createPlugin>[0]);
    const started = plugin.handlers.meeting_start({ sessionId: "dock-a" });
    const refused = expect(started).rejects.toThrow(/cancelled/);
    await expect(plugin.handlers.meeting_start({ sessionId: "dock-b" })).rejects.toThrow(/already open/);
    await plugin.handlers.meeting_cancel({ sessionId: "dock-a" });
    attach();
    await refused;
    expect(dock.detached).toEqual(["panel-1"]);
    await expect(plugin.handlers.meeting_recorder_state()).resolves.toBeNull();
  });

  it("generates no new minutes for a recording that is still running", async () => {
    const { opening, plugin, started } = await begin({}, true);
    await opening[0]!.open();
    await started;
    await expect(plugin.handlers.meeting_regenerate_summary({ sessionId: "dock-a" })).rejects.toThrow(/still recording/);
  });
});
