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
  ["en-US", "dependency-seal-mismatch", "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed."],
  ["ko-KR", "dependency-seal-mismatch", "FFmpeg 무결성 검사에 실패했습니다. 회의 플러그인을 다시 설치하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["en", "ffmpeg-worker-unavailable", "Update Ave to process audio with FFmpeg. The upload was not transcribed."],
  ["ko", "ffmpeg-worker-unavailable", "FFmpeg로 오디오를 처리하려면 Ave를 업데이트하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["en", "ffmpeg-invalid-path", "Check the configured FFmpeg paths. The upload was not transcribed."],
  ["ko", "ffmpeg-invalid-path", "FFmpeg 경로 설정을 확인하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["en", "ffmpeg-invalid-segments", "FFmpeg returned an invalid audio segment list. The upload was not transcribed."],
  ["ko", "ffmpeg-invalid-segments", "FFmpeg가 잘못된 오디오 구간 목록을 반환했습니다. 업로드한 파일은 전사되지 않았습니다."],
] as const;

const cases = messages.flatMap(([locale, code, expected]) =>
  [16, 26].map(mib => ({ locale, code, expected, mib, isError: false })),
);
for (const row of cases.filter(row => row.code === "dependency-seal-mismatch")) {
  cases.push({ ...row, isError: true });
}

it.each(cases)("renders $locale upload status and toast for $code ($mib MiB, isError=$isError)", async (test) => {
  const { locale, code, expected, mib, isError } = test;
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
  let lastError: unknown = null;
  let wake: (result: unknown) => void;
  const change = new Promise(resolve => { wake = resolve; });
  sdk.callServerTool.mockImplementation(async ({ name }) => {
    switch (name) {
      case "meeting_list_preps": return { structuredContent: [{ id: "prep" }] };
      case "meeting_view_state": return { structuredContent: { lastError, config: {}, activeSessions: [] } };
      case "meeting_wait_changes": return lastError ? { structuredContent: { closed: true } } : change;
      case "meeting_stage_upload_begin": return { structuredContent: { uploadId: "upload" } };
      case "meeting_stage_upload_chunk":
      case "meeting_stage_upload_cancel": return { structuredContent: { ok: true } };
      case "meeting_stage_upload_finish":
      case "meeting_upload_file": {
        lastError = { sequence: 1, value: { code } };
        wake({ structuredContent: { cursor: "test:1", changes: [{ kind: "meeting.error" }] } });
        const result = { ok: false, code, error: "opaque detail" };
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
  const size = mib * 1024 * 1024;
  const file = { name: "audio.wav", size, slice: (start: number, end: number) => ({
    arrayBuffer: async () => new ArrayBuffer(Math.min(size, end) - start),
  }) };
  input.listeners.get("change")!({ target: { files: [file] } });
  await vi.advanceTimersByTimeAsync(13_000);
  expect.soft(status.textContent).toBe(expected);
  expect.soft(nodes.find(node => node.className === "toast-error")?.textContent).toBe(expected);
});
