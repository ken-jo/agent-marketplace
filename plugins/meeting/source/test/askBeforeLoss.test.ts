import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import createPlugin from "../src/hostPlugin.js";
import { SessionStore, type PersistedSession } from "../src/persistence/sessionStore.js";
import { installPage } from "./pageDom.js";

const sdk = vi.hoisted(() => ({ callServerTool: vi.fn(), locale: "ko-KR" }));
vi.mock("@modelcontextprotocol/ext-apps", () => ({
  App: class {
    async connect() {}
    async close() {}
    callServerTool = sdk.callServerTool;
    getHostContext = () => ({ locale: sdk.locale });
  },
}));

type Call = { name: string; arguments: Record<string, unknown> };
let calls: Call[];
let page: ReturnType<typeof installPage>;

/** Tools of a stand-in host. The change stream stays silent. */
function serve(tools: Record<string, unknown>) {
  calls = [];
  sdk.callServerTool.mockImplementation(async (call: Call) => {
    calls.push(call);
    if (call.name === "meeting_wait_changes") return new Promise(() => {});
    const answer = call.name in tools ? tools[call.name] : { ok: true };
    return { structuredContent: typeof answer === "function" ? answer() : answer };
  });
}
const called = (name: string) => calls.filter(call => call.name === name);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  sdk.locale = "ko-KR";
  page = installPage();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("cancel on the recorder card", () => {
  async function open(state: Record<string, unknown> = {}, begin: unknown = { ok: true, mode: "mic" }, more: Record<string, unknown> = {}) {
    serve({
      meeting_recorder_state: { sessionId: "s", recording: false, paused: false, ...state },
      meeting_recorder_begin_capture: begin,
      meeting_recorder_levels: { peaks: [] },
      meeting_recorder_microphones: { ok: true, devices: [] },
      ...more,
    });
    // @ts-ignore a page script has no types
    await import("../src/ui/recorder-card.js");
    await settle();
  }
  const question = () => page.root.querySelector(".question");

  it("asks once something was recorded, and says what goes", async () => {
    await open();
    await vi.advanceTimersByTimeAsync(83_000);
    page.click(page.button("취소"));
    await settle();
    expect(called("meeting_cancel")).toEqual([]);
    expect(question()?.textContent).toContain("녹음을 버릴까요?");
    expect(question()?.textContent).toContain("01:23");
    expect(question()?.textContent).toContain("녹취록");
    expect(question()?.querySelectorAll("button").map(button => button.textContent)).toEqual(["녹음 유지", "녹음 버리기"]);
    expect(page.focused()?.textContent).toBe("녹음 유지");
  });

  it("goes on recording while it asks", async () => {
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    page.click(page.button("취소"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(question()?.textContent).toContain("00:09");
    expect(called("meeting_recorder_set_paused")).toEqual([]);
    expect(called("meeting_stop")).toEqual([]);
  });

  it.each(["button", "Escape"])("keeps everything on the safe answer (%s)", async (way) => {
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    page.click(page.button("취소"));
    expect(question()).not.toBeNull();
    if (way === "Escape") page.press("Escape"); else page.click(page.button("녹음 유지"));
    await settle();
    expect(question()).toBeNull();
    expect(called("meeting_cancel")).toEqual([]);
    expect(called("meeting_recorder_close")).toEqual([]);
    expect(page.focused()?.textContent.trim()).toBe("취소");
    page.click(page.button("취소"));
    expect(question()).not.toBeNull();
  });

  it("discards on the other answer", async () => {
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    page.click(page.button("취소"));
    page.click(page.button("녹음 버리기"));
    await settle();
    expect(called("meeting_cancel")).toMatchObject([{ arguments: { sessionId: "s" } }]);
    expect(called("meeting_recorder_close")).toHaveLength(1);
  });

  it.each([
    ["capture was refused", { ok: false, fallbackReason: "refused" }, 5_000],
    ["capture has just begun", { ok: true, mode: "mic" }, 0],
  ])("does not ask when nothing was recorded: %s", async (_, begin, wait) => {
    await open({}, begin);
    await vi.advanceTimersByTimeAsync(wait);
    page.click(page.button("취소"));
    await settle();
    expect(question()).toBeNull();
    expect(called("meeting_cancel")).toHaveLength(1);
  });

  it("says that nothing is recorded after a failed device change, until one works", async () => {
    let answer: unknown = { ok: false, error: "device busy" };
    await open({}, undefined, { meeting_recorder_restart_capture: () => answer });
    await vi.advanceTimersByTimeAsync(5_000);
    page.click(page.button("마이크만"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(page.root.textContent).toContain("녹음이 멈췄습니다 — device busy");
    expect(page.root.textContent).toContain("00:05");
    page.click(page.button("취소"));
    expect(question()?.textContent).toContain("00:05");
    expect(question()?.textContent).not.toContain("녹음은 계속됩니다");
    page.click(page.button("녹음 유지"));

    answer = { ok: true, mode: "loopback" };
    page.click(page.button("혼합"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.root.textContent).not.toContain("녹음이 멈췄습니다");
    expect(page.root.textContent).toContain("00:07");
  });

  it("claims no length on a card that joined a running recording", async () => {
    await open({ recording: true });
    page.click(page.button("취소"));
    expect(question()?.textContent).toContain("지금까지 녹음한 내용과 녹취록");
    expect(question()?.textContent).not.toMatch(/\d\d:\d\d/);
  });

  it("asks in English too", async () => {
    sdk.locale = "en-US";
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    page.click(page.button("Cancel"));
    expect(question()?.textContent).toContain("Discard this recording?");
    expect(question()?.textContent).toContain("00:05");
  });
});

describe("a new summary on the meeting page", () => {
  const summary = {
    title: "주간 회의", summary: "본문", highlights: ["a"], actionItems: [],
    createdAt: "2026-01-01T00:00:00.000Z", lengthTier: "short",
  };
  async function open(edited?: boolean, tools: Record<string, unknown> = {}) {
    const finalSummary = { ...summary, ...(edited === undefined ? {} : { edited }) };
    const session = {
      sessionId: "s", title: "주간 회의", finalized: true, finalSummary, intermediateSummaries: [],
      transcript: [{ id: "1", speaker: "A", original: "안녕", startSec: 0, endSec: 1, isFinal: true }],
      createdAt: summary.createdAt, updatedAt: summary.createdAt, context: { title: "주간 회의" }, relatedSessions: [],
    };
    const store = (next: object) => { session.finalSummary = { ...session.finalSummary, ...next }; return session.finalSummary; };
    serve({
      meeting_view_state: { config: {}, activeSessions: [], recorder: null, lastError: null },
      meeting_sessions: [session],
      meeting_session_detail: () => structuredClone(session),
      meeting_categories: { categories: [] },
      meeting_list_preps: [],
      meeting_regenerate_summary: () => store({ title: "새 회의록", edited: false }),
      meeting_update_summary: () => store({ title: "고친 제목", edited: true }),
      ...tools,
    });
    // @ts-ignore a page script has no types
    await import("../src/ui/meeting-control.mjs");
    await settle();
    page.click(page.button("회의록"));
    await settle();
    page.click(page.root.querySelector(".session-card"));
    await settle();
    expect(page.root.querySelector(".summary")).not.toBeNull();
    return { store };
  }
  const question = () => page.root.querySelector(".summary-question");
  const lengthMenu = () => {
    page.click(page.button("🔄 다시 생성"));
    page.click(page.button("길게 (5-10문장)"));
  };
  const promptMenu = () => {
    page.click(page.button("⋯"));
    page.click(page.button("이 프롬프트로 다시 생성"));
  };
  const ways = [["the length menu", "long", lengthMenu], ["the prompt menu", "short", promptMenu]] as const;

  it.each(ways)("asks before edits are lost: %s", async (_, lengthTier, start) => {
    await open(true);
    start();
    await settle();
    expect(called("meeting_regenerate_summary")).toEqual([]);
    expect(question()?.textContent).toContain("직접 고친 내용이");
    expect(page.root.querySelector(".summary")?.textContent).toContain("본문");
    expect(page.focused()?.textContent).toBe("지금 회의록 유지");
    page.press("Escape");
    await settle();
    expect(question()).toBeNull();
    expect(called("meeting_regenerate_summary")).toEqual([]);

    start();
    await settle();
    page.click(question()?.querySelectorAll("button")[1]);
    await settle();
    expect(called("meeting_regenerate_summary")).toMatchObject([{ arguments: { sessionId: "s", lengthTier } }]);

    // Nobody has edited the new summary: no question any more.
    start();
    await settle();
    expect(called("meeting_regenerate_summary")).toHaveLength(2);
  });

  it.each(ways)("does not ask about an untouched summary: %s", async (_, __, start) => {
    await open(false);
    start();
    await settle();
    expect(question()).toBeNull();
    expect(called("meeting_regenerate_summary")).toHaveLength(1);
  });

  it("asks after an edit made on this page", async () => {
    await open(false);
    page.click(page.button("✏️ 편집"));
    page.click(page.button("저장"));
    await settle();
    lengthMenu();
    await settle();
    expect(question()?.textContent).toContain("직접 고친 내용이");
  });

  it.each(ways)("asks after an edit made elsewhere that this page has not seen: %s", async (_, __, start) => {
    const { store } = await open(false);
    store({ summary: "다른 창에서 고친 본문", edited: true });
    start();
    await settle();
    expect(question()?.textContent).toContain("직접 고친 내용이");
    expect(page.root.querySelector(".summary")?.textContent).toContain("다른 창에서 고친 본문");
    expect(called("meeting_regenerate_summary")).toEqual([]);
  });

  it("generates nothing when the stored minutes cannot be read", async () => {
    await open(false);
    const answer = sdk.callServerTool.getMockImplementation()!;
    sdk.callServerTool.mockImplementation(async (call: Call) => {
      if (call.name === "meeting_session_detail") throw new Error("no answer");
      return answer(call);
    });
    lengthMenu();
    await settle();
    expect(called("meeting_regenerate_summary")).toEqual([]);
    expect(page.root.querySelector(".summary")?.textContent).toContain("본문");
  });

  it("shows the edited minutes and says so when they were edited during the generation", async () => {
    await open(false, {
      meeting_regenerate_summary: {
        ok: false, code: "summary-edited", message: "kept", finalSummary: { ...summary, summary: "그사이 고친 본문", edited: true },
      },
    });
    lengthMenu();
    await settle();
    expect(question()?.textContent).toContain("수정된 회의록을 그대로 두었습니다");
    expect(page.root.querySelector(".summary")?.textContent).toContain("그사이 고친 본문");
    page.click(page.button("지금 회의록 유지"));
    await settle();
    expect(question()).toBeNull();
    expect(called("meeting_regenerate_summary")).toHaveLength(1);
  });

  it("says that it is not known for a summary of an earlier version", async () => {
    await open();
    promptMenu();
    await settle();
    expect(question()?.textContent).toContain("알 수 없습니다");
    expect(called("meeting_regenerate_summary")).toEqual([]);
  });

  it("asks in English too", async () => {
    sdk.locale = "en-US";
    await open(true);
    promptMenu();
    await settle();
    expect(question()?.textContent).toContain("Your own edits are replaced");
  });
});

describe("the host side", () => {
  let root: string;
  let store: SessionStore;
  let plugin: Awaited<ReturnType<typeof createPlugin>>;
  let detached: (reason: string) => void;
  const attach = vi.fn(async () => ({
    height: 360, onDetached: (listener: typeof detached) => { detached = listener; }, detach: async () => {},
  }));
  const stopCapture = vi.fn(async () => {});
  let callLlm: () => Promise<string>;
  const start = () => createPlugin({
    pluginId: "meeting", pluginRoot: root, hostRoot: root, pluginDataDir: root, log: () => {},
    hostApi: {
      getSecret: (): string | null => null,
      callLlm: () => callLlm(),
      attachFloatingPanel: attach,
      startAudioCapture: async () => ({
        opened: { microphone: true, systemAudio: true }, onFrame: () => {}, onEnd: () => {}, stop: stopCapture,
      }),
    },
  } as unknown as Parameters<typeof createPlugin>[0]);
  const file = () => readFileSync(join(root, "sessions", "done.json"), "utf8");
  const finished = (over: Partial<PersistedSession> = {}): PersistedSession => ({
    sessionId: "done",
    finalized: true,
    intermediateSummaries: [],
    transcript: [{
      id: "1", speaker: "A", original: "hello", startSec: 0, endSec: 1, isFinal: true, source: "live",
      createdAt: "2026-01-01T00:00:00.000Z",
    }] as unknown as PersistedSession["transcript"],
    finalSummary: { title: "t", summary: "s", highlights: ["h"], actionItems: [], createdAt: "2026-01-01T00:00:00.000Z", edited: false },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });

  beforeEach(async () => {
    vi.useRealTimers();
    root = mkdtempSync(join(tmpdir(), "ave-meeting-test-loss-"));
    mkdirSync(join(root, "sessions"), { recursive: true });
    attach.mockClear();
    stopCapture.mockClear();
    callLlm = async () => JSON.stringify({ title: "new", summary: "new", highlights: [], actionItems: [] });
    plugin = await start();
    store = new SessionStore(join(root, "sessions"));
  });
  afterEach(async () => {
    await plugin.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["with minutes", {}],
    ["with only a transcript", { finalSummary: undefined }],
  ])("refuses to cancel a finished session %s", async (_, over) => {
    store.save(finished(over));
    const before = file();
    await expect(plugin.handlers.meeting_cancel({ sessionId: "done" }))
      .rejects.toThrow(/already finished, its content was kept/);
    expect(file()).toBe(before);
  });

  describe.each([
    ["with minutes", {}],
    ["with only a transcript", { finalSummary: undefined }],
  ])("a finished session %s", (_, over) => {
    it.each(["batch_processing_audio", "meeting_start", "meeting_open_floating_window"] as const)(
      "is not started again by %s",
      async (tool) => {
        store.save(finished(over));
        const before = file();
        await expect(plugin.handlers[tool]({ sessionId: "done" })).rejects.toThrow(/already finished.*new sessionId/);
        expect(file()).toBe(before);
        expect(attach).not.toHaveBeenCalled();
      },
    );
  });

  it("does not record over a session that finished while its card was open", async () => {
    await plugin.handlers.meeting_start({ sessionId: "done" });
    store.save(finished());
    const before = file();
    await expect(plugin.handlers.meeting_recorder_begin_capture({}))
      .resolves.toMatchObject({ ok: false, fallbackReason: expect.stringMatching(/already finished/) });
    expect(file()).toBe(before);
  });

  it("does not start a meeting again that just ended", async () => {
    await plugin.handlers.batch_processing_audio({ sessionId: "done" });
    await plugin.handlers.meeting_stop({ sessionId: "done" });
    await expect(plugin.handlers.batch_processing_audio({ sessionId: "done" })).rejects.toThrow(/already finished/);
    expect(store.load("done")?.finalSummary?.title).toBe("new");
  });

  it("still resumes a recording that was interrupted, with its transcript", async () => {
    await plugin.stop();
    store.save(finished({ finalized: false, finalSummary: undefined }));
    plugin = await start();
    await expect(plugin.handlers.meeting_start({ sessionId: "done" })).resolves.toMatchObject({ ok: true });
    await expect(plugin.handlers.batch_processing_audio({ sessionId: "done" })).resolves.toMatchObject({ started: true });
    expect(store.load("done")?.transcript).toHaveLength(1);
  });

  it("ends a capture that still runs for a finished session, and keeps its minutes", async () => {
    await plugin.handlers.meeting_start({ sessionId: "done" });
    await expect(plugin.handlers.meeting_recorder_begin_capture({})).resolves.toMatchObject({ ok: true });
    detached("requested");
    store.save(finished());
    const before = file();
    await expect(plugin.handlers.meeting_cancel({ sessionId: "done" })).resolves.toEqual({ ok: true });
    expect(stopCapture).toHaveBeenCalledTimes(1);
    expect(file()).toBe(before);
    await expect(plugin.handlers.meeting_cancel({ sessionId: "done" })).rejects.toThrow(/already finished/);
  });

  it("keeps an edit made while the new minutes are generated", async () => {
    store.save(finished());
    const answer = callLlm;
    callLlm = async () => {
      await plugin.handlers.meeting_update_summary({ sessionId: "done", summary: "mine" });
      return answer();
    };
    await expect(plugin.handlers.meeting_regenerate_summary({ sessionId: "done" })).resolves.toMatchObject({
      ok: false, code: "summary-edited", message: expect.stringMatching(/edited minutes were kept/), finalSummary: { summary: "mine", edited: true },
    });
    expect(store.load("done")?.finalSummary).toMatchObject({ summary: "mine", edited: true });
  });

  it("keeps other changes made while the new minutes are generated", async () => {
    store.save(finished());
    const answer = callLlm;
    callLlm = async () => {
      store.save({ ...store.load("done")!, relatedSessionIds: ["other"] });
      return answer();
    };
    await expect(plugin.handlers.meeting_regenerate_summary({ sessionId: "done" })).resolves.toMatchObject({ title: "new" });
    expect(store.load("done")).toMatchObject({ relatedSessionIds: ["other"], finalSummary: { title: "new", edited: false } });
  });

  it("still discards a session in progress", async () => {
    await plugin.handlers.batch_processing_audio({ sessionId: "live" });
    expect(store.load("live")).not.toBeNull();
    await expect(plugin.handlers.meeting_cancel({ sessionId: "live" })).resolves.toEqual({ ok: true });
    expect(store.load("live")).toBeNull();
  });

  it("stores a meeting that just ended as not edited, and keeps it from then on", async () => {
    await plugin.handlers.batch_processing_audio({ sessionId: "done" });
    await plugin.handlers.meeting_stop({ sessionId: "done" });
    expect(store.load("done")?.finalSummary).toMatchObject({ title: "new", edited: false });
    await expect(plugin.handlers.meeting_cancel({ sessionId: "done" })).rejects.toThrow(/already finished/);
    expect(store.load("done")?.finalSummary?.title).toBe("new");
  });

  it("records an edit, not a save without a change, and clears it on a new summary", async () => {
    store.save(finished());
    const same = { sessionId: "done", title: "t", summary: "s", highlights: ["h"], actionItems: [] };
    await plugin.handlers.meeting_update_summary(same);
    expect(store.load("done")?.finalSummary?.edited).toBe(false);
    await plugin.handlers.meeting_update_summary({ ...same, title: "mine" });
    await expect(plugin.handlers.meeting_update_summary({ ...same, title: "mine" })).resolves.toMatchObject({ edited: true });
    expect(store.load("done")?.finalSummary?.edited).toBe(true);
    await expect(plugin.handlers.meeting_regenerate_summary({ sessionId: "done" })).resolves.toMatchObject({ edited: false });
    expect(store.load("done")?.finalSummary?.edited).toBe(false);
  });
});
