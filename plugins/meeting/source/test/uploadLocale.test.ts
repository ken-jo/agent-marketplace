import { generic, refusals } from "./uploadFailures.js";
import { afterEach, expect, it, vi } from "vitest";

// Exercise the shipped file input, MCP response reader and change watcher in Node.
const sdk = vi.hoisted(() => ({ callServerTool: vi.fn(), getHostContext: vi.fn() }));
vi.mock("@modelcontextprotocol/ext-apps", () => ({
  App: class {
    async connect() {}
    callServerTool = sdk.callServerTool;
    getHostContext = sdk.getHostContext;
  },
}));

class ElementStub {
  className = "";
  textContent = "";
  style = {};
  dataset = {};
  classList = { add() {}, remove() {}, toggle() {} };
  listeners = new Map<string, (event: unknown) => void>();
  addEventListener(name: string, listener: (event: unknown) => void) { this.listeners.set(name, listener); }
  setAttribute() {}
  replaceChildren() {}
  querySelector() { return null; }
  appendChild(child: unknown) { if (typeof child === "string") this.textContent += child; }
  remove() {}
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const messages = [
  ...refusals,
  ["ffmpeg-worker-unavailable", "Update Ave to process audio with FFmpeg. The upload was not transcribed.", "FFmpeg로 오디오를 처리하려면 Ave를 업데이트하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["ffmpeg-invalid-path", "Check the configured FFmpeg paths. The upload was not transcribed.", "FFmpeg 경로 설정을 확인하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["ffmpeg-invalid-segments", "FFmpeg returned an invalid audio segment list. The upload was not transcribed.", "FFmpeg가 잘못된 오디오 구간 목록을 반환했습니다. 업로드한 파일은 전사되지 않았습니다."],
  ["file-too-large", "The audio file is too large. Choose a smaller file.", "오디오 파일이 너무 큽니다. 더 작은 파일을 선택하세요."],
  ["duration-limit", "Choose a recording of four hours or less.", "재생 길이가 4시간 이하인 파일을 선택하세요."],
  ["stt-key-unavailable", "Check your speech-to-text API key in settings.", "설정에서 음성 전사 API 키를 확인하세요."],
  ["upload-failed", ...generic],
  ["ffmpeg-new-refusal", ...generic],
  [undefined, ...generic],
] as const;

const cases = messages.flatMap(([code, en, ko]) =>
  ["en-US", "ko-KR"].flatMap(locale =>
    [16, 26].flatMap(mib =>
      ["returned", "envelope", "thrown"].map(mode => ({
        locale, code, expected: locale === "en-US" ? en : ko, mib, mode,
      })),
    ),
  ),
);

cases.push(
  { locale: "en-US", code: undefined, expected: generic[0], mib: 16, mode: "unrelated toast" },
  { locale: "en-US", code: "file-too-large", expected: "The audio file is too large. Choose a smaller file.", mib: 16, mode: "legacy tag" },
);

async function mountView(locale: string, mode?: string, code?: string) {
  vi.useFakeTimers();
  const nodes: ElementStub[] = [];
  vi.stubGlobal("document", {
    body: new ElementStub(), getElementById: () => new ElementStub(), querySelectorAll: () => [],
    createTextNode: (text: string) => text,
    createElement: () => { const node = new ElementStub(); nodes.push(node); return node; },
  });
  vi.stubGlobal("window", new ElementStub());
  vi.stubGlobal("__MEETING_APP_VERSION__", "test");
  vi.stubGlobal("FileReader", class {
    result = "data:audio/wav;base64,AQ==";
    onload?: () => void;
    readAsDataURL() { this.onload?.(); }
  });
  sdk.getHostContext.mockReturnValue({ locale });
  let sessionId: string;
  let lastError: unknown = null;
  let wake: (result: unknown) => void;
  const change = new Promise(resolve => { wake = resolve; });
  function notify(value: unknown) {
    lastError = { sequence: 1, value };
    wake({ structuredContent: { cursor: "test:1", changes: [{ kind: "meeting.error" }] } });
  }
  sdk.callServerTool.mockImplementation(async ({ name, arguments: args }) => {
    if (name === "meeting_stage_upload_begin" || name === "meeting_upload_file") sessionId = args.sessionId;
    switch (name) {
      case "meeting_list_preps": return { structuredContent: [{ id: "prep" }] };
      case "meeting_view_state": return { structuredContent: { lastError, config: {}, activeSessions: [] } };
      case "meeting_wait_changes": return lastError ? { structuredContent: { closed: true } } : change;
      case "meeting_stage_upload_begin": return { structuredContent: { uploadId: "upload" } };
      case "meeting_stage_upload_chunk":
      case "meeting_stage_upload_cancel": return { structuredContent: { ok: true } };
      case "meeting_stage_upload_finish":
      case "meeting_upload_file": {
        const failure = mode === "legacy tag" ? { error: "file-too-large" }
          : { ...(code === undefined ? {} : { code }), error: "opaque detail /private/path" };
        notify(mode === "unrelated toast" ? { sessionId: "recording" } : { sessionId, mode: "upload", ...failure });
        if (mode === "thrown") throw Object.assign(new Error(failure.error), failure);
        const isError = mode === "envelope";
        const result = { ok: false, ...failure };
        return name === "meeting_upload_file" ? { isError, structuredContent: result }
          : { isError, content: [{ type: "text", text: JSON.stringify(result) }] };
      }
      default: throw new Error(name);
    }
  });
  const entry = "../src/ui/meeting-control.mjs";
  await import(entry);
  await vi.advanceTimersByTimeAsync(0);
  const input = nodes.find(node => node.listeners.has("change"))!;
  const status = nodes.find(node => node.className === "pm-status")!;
  const select = (file: unknown) => input.listeners.get("change")!({ target: { files: [file] } });
  const toast = () => nodes.find(node => node.className === "toast-error")?.textContent;
  return { select, status, toast, notify };
}

it("localizes a future upload error in an observing view", async () => {
  const { notify, toast } = await mountView("en-US");
  notify({ sessionId: "other-view", mode: "upload", code: "ffmpeg-new-refusal" });
  await vi.advanceTimersByTimeAsync(0);
  expect(toast()).toBe(generic[0]);
});

it("asks for a readable file when a staged chunk cannot be read", async () => {
  const { select, status } = await mountView("en-US");
  select({ name: "audio.wav", size: 26 * 1024 * 1024, slice: () => ({
    arrayBuffer: async () => { throw new Error("read failed"); },
  }) });
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe("Could not read the file. Please select a readable file again.");
});

it.each([
  ["en-US", "Could not read the file. Please select a readable file again."],
  ["ko-KR", "파일을 읽을 수 없습니다. 읽을 수 있는 파일을 다시 선택하세요."],
])("asks for a readable file in %s when a local read fails", async (locale, expected) => {
  const { select, status } = await mountView(locale);
  vi.stubGlobal("FileReader", class {
    onerror?: () => void;
    readAsDataURL() { this.onerror?.(); }
  });
  select({ name: "audio.wav", size: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe(expected);
});

it.each(cases)("renders $locale upload status and toast for $code ($mib MiB, $mode)", async (test) => {
  const { locale, code, expected, mib, mode } = test;
  const { select, status, toast } = await mountView(locale, mode, code);
  const size = mib * 1024 * 1024;
  const file = { name: "audio.wav", size, slice: (start: number, end: number) => ({
    arrayBuffer: async () => new ArrayBuffer(Math.min(size, end) - start),
  }) };
  select(file);
  await vi.advanceTimersByTimeAsync(13_000);
  expect.soft(status.textContent).toBe(expected);
  expect.soft(toast()).toBe(
    mode === "unrelated toast" ? "회의 처리 중 오류가 발생했습니다. 설정과 전사를 확인하세요." : expected,
  );
});
