# Ave Meeting 0.11.2

Requires Ave 0.17.0 / host protocol 5. Views use the MCP Apps SDK and standard host-context theme variables.
Snapshot tools and the app-only, cursor-based `meeting_wait_changes` refresh views without a private channel.
Users or agents explicitly request prep, recording and summaries. Automatic calendar subscriptions are removed.
Copying minutes/links requests clipboard write permission; refused writes show an error. No clipboard reads.

회의 녹음·전사·준비·요약을 제공하는 MCP stdio 익스텐션입니다. 사이드바와 플로팅 녹음 카드는 자체 포함 HTML로 제공되며, `@modelcontextprotocol/ext-apps`의 `App.connect()`와 `callServerTool()`로 서버 도구를 호출합니다. 오디오 캡처, 업로드 임시 파일, STT host fetch, 비밀 임대 및 FFmpeg worker는 서버에 유지됩니다.

## 설치
```bash
bun install
```

빌드 산출물:
- ESM: `dist/index.js`
- CJS: `dist/index.cjs`
- 타입: `dist/index.d.ts`

## 개발 명령어
```bash
bun run typecheck
bun test
bun run build
bun run clean
```

## 대형 파일 업로드용 FFmpeg

Ave installs the pinned FFmpeg and FFprobe pair from `runtimeDependencies` during installation or update. The host verifies the archive size, SHA-256 and library layout. License files stay with the binaries in the sealed root.

Meeting leaves older installer caches in place. Upgrading does not scan or delete `vendor/ffmpeg`, `_downloads` or `_staging` under the plugin data directory.

| Platform | Builds for x64 and arm64 | Archive license |
| --- | --- | --- |
| Windows | [BtbN shared](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-09-30-13-08) | LGPL v3 |
| Linux | [Musetric static](https://github.com/musetric/ffmpeg-builds/releases/tag/ffmpeg-n8.1.2) | LGPL v2.1 |
| macOS | [dfloresc shared](https://github.com/dfloresc/ffmpeg-macos-builds/releases/tag/v9.0.1-1) | LGPL v2.1 or later |

With Ave #1131, Meeting uses the sealed FFmpeg and FFprobe pair by default on Windows, Linux and macOS. If Ave reports `dependency-seal-mismatch`, Meeting stops the upload and asks you to reinstall the FFmpeg dependency. It never retries or switches to a host program after a seal mismatch.

To opt into host programs, set `AVE_MEETING_FFMPEG_PATH` and `AVE_MEETING_FFPROBE_PATH` to absolute paths, or use the bare names `ffmpeg` and `ffprobe` to select system PATH. `AVE_MEETING_FFMPEG_DIR` selects a directory containing both tools directly or in `bin/`. Host policy still applies.

The worker reads staged input under Meeting data and writes WAV files in its private state directory. After FFmpeg exits successfully, Meeting calls `publishWorkerOutput` for each segment listed by that run. Ave atomically copies each file into the staged upload and leaves the source in worker state. Cancellation keeps the directory and worker slot reserved until any pending copy settles.

Before transcription, a host-supervised Node worker deletes numbered segment WAVs using only the slot's private state grant. It also runs after a failed decode or publication and after a cancelled copy settles.

Meeting reserves a worker slot when an upload starts finishing. Ave may still hold a probe or decode ID after cancellation, failure, timeout or a refused start. Meeting prefers a free slot with both IDs clear. If all free slots are pending, it tries the least recently reserved one. Only a successful probe on the same ID clears a pending probe. Each segmented upload retries pending WAV cleanup and waits only for its own slot before probing. If Ave refuses cleanup, that slot stays pending while the other slot can continue. Meeting has no background worker permission, so WAVs may remain until a later upload can clean the slot. The first segmented upload after restart checks both slots.

## 제공 Extension API

메서드 ID는 `meeting_start`, `meeting_push_chunk` 등의 underscore convention을 따릅니다. 두 패널은 `ui://meeting/control`, `ui://meeting/recorder` HTML 리소스를 사용합니다.

### 세션 제어
- `meeting_start` — 녹음 플로팅 윈도우 열기 및 회의 세션 시작
- `batch_processing_audio` — 내부/고급용 오디오 배치 처리 세션 시작
- `meeting_push_chunk` — 배치 세션에 PCM16LE 오디오 청크 전달
- `meeting_stop` — 회의 종료 및 최종 요약 반환
- `meeting_cancel` — 진행 중인 회의 세션 취소

### 전사 / 요약 조회
- `meeting_transcript` — 현재 세션 전사 조회
- `meeting_update_summary` — 세션 요약 수동 편집
- `meeting_regenerate_summary` — 요약 재생성

### 세션 목록 / 상세
- `meeting_sessions` — 최근 완료 세션 목록 조회
- `meeting_previous_sessions` — 이전 세션 목록 (페이지네이션)
- `meeting_sessions_by_category` — 카테고리별 세션 필터
- `meeting_session_detail` — 단일 세션 상세 조회
- `meeting_related_sessions` — 연관 세션 조회
- `meeting_link_sessions` — 세션 연결
- `meeting_unlink_sessions` — 세션 연결 해제
- `meeting_update_session_category` — 세션 카테고리 변경

### 카테고리
- `meeting_categories` — 카테고리 목록 조회
- `meeting_register_category` — 새 카테고리 등록

### 사전 등록(Prep)
- `meeting_open_prep` — 회의 사전 준비 화면 열기
- `meeting_register_manual_meeting` — 수동 회의 등록
- `meeting_register_scheduled_meeting` — 예약된 회의 단건 등록
- `meeting_register_scheduled_meetings` — 예약된 회의 일괄 등록
- `meeting_get_prep` — 특정 prep 조회
- `meeting_bulk_upsert_preps` — prep 일괄 upsert
- `meeting_list_preps` — prep 목록 조회
- `meeting_delete_prep` — prep 삭제

### 파일 / UI
- `meeting_upload_file` — 사전 녹음 파일(오디오/비디오) 업로드 후 STT + 요약
- `meeting_open_url` — 외부 URL 열기

## 화면 갱신

`meeting_view_state`로 초기화하고 `meeting_wait_changes` 결과의 cursor를 다음 요청에 전달합니다. 변경이 있으면 목록·상세·전사 snapshot을 다시 읽습니다. waitMs는 0–10000, 기록은 최대 256개, 동시 대기는 최대 16개입니다. 재시작·만료 cursor는 reset을 반환합니다.

## Capabilities
- `meeting-recorder`

## 빠른 사용 예시 (Electron Main Process)
```ts
import { MeetingPipeline, ElectronMeetingRecorder, MockSttProvider, MockSummaryProvider } from "@ave/plugin-meeting";

const pipeline = new MeetingPipeline({
  sttProvider: new MockSttProvider(),
  summaryProvider: new MockSummaryProvider(),
  intermediateEveryFinalSegments: 4,
});

const recorder = new ElectronMeetingRecorder(pipeline);
const sessionId = "meeting-2026-04-08";

recorder.on("intermediate-summary", (payload) => {
  process.stderr.write("meeting intermediate summary ready\n");
});

recorder.on("final-summary", (payload) => {
  process.stderr.write("meeting final summary ready\n");
});

recorder.start(sessionId, { locale: "ko", contextHint: "주간 제품 회의" });

await recorder.pushAudioChunk(sessionId, {
  pcm16leMono: Buffer.from([0x00, 0x01]),
  sampleRate: 16000,
  startSec: 0,
  endSec: 1.5,
});

await recorder.stop(sessionId);
```

## 모듈 구조
- `src/pipeline/meetingPipeline.ts`
  - 세션별 전사 누적
  - 중간 요약 트리거(세그먼트 단위)
  - 최종 요약 생성
- `src/recorder/electronMeetingRecorder.ts`
  - Electron 이벤트 중심 래퍼
  - `segment`, `intermediate-summary`, `final-summary`, `error` 이벤트 제공
- `src/providers.ts`
  - STT/요약 Provider 인터페이스
- `src/adapters/hostLlmSummaryProvider.ts`
  - 호스트 LLM을 통한 요약 Provider (`HostLlmSummaryProvider`). 모든 LLM
    egress 는 host (`hostApi.callLlm`) 를 경유한다.
- `src/adapters/summaryPrompts.ts`
  - 요약 프롬프트/파싱 공유 로직 (`HostLlmSummaryProvider` 사용)
- `src/adapters/openaiWhisperSttProvider.ts`
  - OpenAI Whisper 기반 STT Provider (`OpenAIWhisperSttProvider`)
- `src/adapters/mockProviders.ts`
  - 로컬 테스트용 Mock Provider
- `src/persistence/`
  - `sessionStore.ts` — 세션 데이터 영속화 (JSON)
  - `sessionMetadata.ts` — 세션 메타데이터 관리
  - `categoryStore.ts` — 카테고리 저장소
  - `prepStore.ts` — 회의 사전 등록(Prep) 저장소
- `src/utils/retry.ts`
  - STT/요약 호출용 지수 백오프 retry
- `src/types.ts`
  - 공유 타입 정의

## 요약 Provider 사용 (호스트 LLM 경유)
요약은 호스트에 주입된 `callLlm` 을 통해 현재 설정된 LLM 으로 위임한다 —
익스텐션이 자체 API 키를 들고 직접 vendor 로 egress 하지 않는다 (Tier A
host-mediated egress 계약).
```ts
import { MeetingPipeline, HostLlmSummaryProvider, MockSttProvider } from "@ave/plugin-meeting";

const summaryProvider = new HostLlmSummaryProvider({
  callLlm: context.hostApi.callLlm, // 호스트 주입 — 키/엔드포인트는 호스트가 관리
});

const pipeline = new MeetingPipeline({
  sttProvider: new MockSttProvider(), // 실제 구현으로 교체
  summaryProvider,
});
```

## OpenAI Whisper STT Provider 사용
```ts
import { MeetingPipeline, OpenAIWhisperSttProvider, MockSummaryProvider } from "@ave/plugin-meeting";

const sttProvider = new OpenAIWhisperSttProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  model: "gpt-4o-mini-transcribe",
  language: "ko",
});

const pipeline = new MeetingPipeline({
  sttProvider,
  summaryProvider: new MockSummaryProvider(), // 실제 구현으로 교체
});
```

## OpenAI Whisper 화자 분리(Diarization) 사용
```ts
import { MeetingPipeline, OpenAIWhisperSttProvider, toAudioDataUrl, MockSummaryProvider } from "@ave/plugin-meeting";

const sttProvider = new OpenAIWhisperSttProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  model: "gpt-4o-transcribe-diarize",
  chunkingStrategy: "auto",
  knownSpeakerNames: ["agent", "customer"],
  knownSpeakerReferences: [
    toAudioDataUrl(Buffer.from([0x01, 0x02]), "audio/wav"),
    toAudioDataUrl(Buffer.from([0x03, 0x04]), "audio/wav"),
  ],
});

const pipeline = new MeetingPipeline({
  sttProvider,
  summaryProvider: new MockSummaryProvider(),
});
```

`gpt-4o-transcribe-diarize` 사용 시 반환 세그먼트의 `speaker` 필드에 화자 라벨이 반영됩니다.

## Marketplace publishing

Extension builds do not create local sidecar signatures. Upload the build artifact
to the Ave marketplace; the marketplace validates and signs the final artifact,
and the host verifies that signed envelope during install.
