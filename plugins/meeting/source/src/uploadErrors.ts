const generic = ["Upload failed. Please try again.", "업로드에 실패했습니다. 다시 시도하세요."] as const;
const updateAve = [
  "Update Ave to process audio with FFmpeg. The upload was not transcribed.",
  "FFmpeg로 오디오를 처리하려면 Ave를 업데이트하세요. 업로드한 파일은 전사되지 않았습니다.",
] as const;

// Only exact host refusal codes cross the worker boundary. Never use a host
// message or an arbitrary string (even a plausible future code) as a log key.
const refusals = {
  "dependency-seal-mismatch": [
    "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed.",
    "FFmpeg 무결성 검사에 실패했습니다. 회의 플러그인을 다시 설치하세요. 업로드한 파일은 전사되지 않았습니다.",
  ],
  "dependency-not-ready": [
    "FFmpeg is not ready. Check the Meeting plugin installation.",
    "FFmpeg가 준비되지 않았습니다. 회의 플러그인 설치 상태를 확인하세요.",
  ],
  "dependency-executable-unknown": [
    "The Meeting plugin is missing a required FFmpeg command. Update the plugin.",
    "회의 플러그인에 필요한 FFmpeg 명령이 없습니다. 플러그인을 업데이트하세요.",
  ],
  "dependency-platform-unsupported": [
    "FFmpeg is unavailable on this platform.",
    "이 플랫폼에서는 FFmpeg를 사용할 수 없습니다.",
  ],
  "dependency-origin-review": [
    "Review the FFmpeg download source in Ave before uploading.",
    "업로드하기 전에 Ave에서 FFmpeg 다운로드 출처를 검토하세요.",
  ],
  "worker-already-running": [
    "The audio worker is busy. Wait a moment and try again.",
    "오디오 작업이 진행 중입니다. 잠시 후 다시 시도하세요.",
  ],
  "worker-transport-unsupported": updateAve,
  "worker-control-failed": generic,
  "managed-python-unverified": generic,
  "effect-boundary-denied": generic,
  "plugin-directory-read-refused": generic,
  "dependency-unknown": generic,
  "dependency-confined-unsupported": generic,
  "dependency-declaration-invalid": generic,
  "dependency-archive-limit": generic,
  "dependency-archive-invalid": generic,
  "dependency-not-relocatable": generic,
  "dependency-size-mismatch": generic,
  "dependency-digest-mismatch": generic,
} as const;

const messages = {
  ...refusals,
  "upload-failed": generic,
  "ffmpeg-worker-unavailable": updateAve,
  "ffmpeg-invalid-path": [
    "Check the configured FFmpeg paths. The upload was not transcribed.",
    "FFmpeg 경로 설정을 확인하세요. 업로드한 파일은 전사되지 않았습니다.",
  ],
  "ffmpeg-invalid-segments": [
    "FFmpeg returned an invalid audio segment list. The upload was not transcribed.",
    "FFmpeg가 잘못된 오디오 구간 목록을 반환했습니다. 업로드한 파일은 전사되지 않았습니다.",
  ],
  "file-too-large": ["The audio file is too large. Choose a smaller file.", "오디오 파일이 너무 큽니다. 더 작은 파일을 선택하세요."],
  "file-read-failed": ["Could not read the file. Please select a readable file again.", "파일을 읽을 수 없습니다. 읽을 수 있는 파일을 다시 선택하세요."],
  "duration-limit": ["Choose a recording of four hours or less.", "재생 길이가 4시간 이하인 파일을 선택하세요."],
  "stt-key-unavailable": ["Check your speech-to-text API key in settings.", "설정에서 음성 전사 API 키를 확인하세요."],
  "stt-key-is-url": ["Move the endpoint URL to sttBaseUrl and re-enter the API key.", "엔드포인트 URL을 sttBaseUrl로 옮기고 API 키를 다시 입력하세요."],
  "stt-endpoint-invalid": ["Check the speech-to-text endpoint in settings.", "설정에서 음성 전사 엔드포인트를 확인하세요."],
  "session-busy": ["This meeting is busy. Try again later.", "이 회의가 진행 중입니다. 잠시 후 다시 시도하세요."],
  "session-exists": ["This meeting already exists. Start a new upload.", "이미 존재하는 회의입니다. 새로 업로드하세요."],
  "too-many-active-uploads": ["Wait for an upload to finish and try again.", "진행 중인 업로드가 끝난 후 다시 시도하세요."],
  "upload-cancelled": ["Upload cancelled.", "업로드가 취소되었습니다."],
} as const;

export type UploadErrorCode = keyof typeof messages;

export function workerRefusalCode(error: unknown): keyof typeof refusals | "upload-failed" {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && Object.hasOwn(refusals, code) ? code as keyof typeof refusals : "upload-failed";
}

export function isUploadErrorCode(code: unknown): code is UploadErrorCode {
  return typeof code === "string" && Object.hasOwn(messages, code);
}

export function uploadErrorText(locale: string, code: unknown): string {
  const pair = isUploadErrorCode(code) ? messages[code] : generic;
  return pair[locale.toLowerCase().startsWith("ko") ? 1 : 0];
}

export class UploadError extends Error {
  constructor(readonly code: UploadErrorCode, message = uploadErrorText("en", code)) {
    super(message);
  }
}
