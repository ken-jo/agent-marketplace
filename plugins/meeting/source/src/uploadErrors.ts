// Shared by the host and the control view. Only the code crosses the tool boundary.
const messages = {
  en: {
    "dependency-seal-mismatch": "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed.",
    "ffmpeg-worker-unavailable": "Update Ave to process audio with FFmpeg. The upload was not transcribed.",
    "ffmpeg-invalid-path": "Check the configured FFmpeg paths. The upload was not transcribed.",
    "ffmpeg-invalid-segments": "FFmpeg returned an invalid audio segment list. The upload was not transcribed.",
  },
  ko: {
    "dependency-seal-mismatch": "FFmpeg 무결성 검사에 실패했습니다. 회의 플러그인을 다시 설치하세요. 업로드한 파일은 전사되지 않았습니다.",
    "ffmpeg-worker-unavailable": "FFmpeg로 오디오를 처리하려면 Ave를 업데이트하세요. 업로드한 파일은 전사되지 않았습니다.",
    "ffmpeg-invalid-path": "FFmpeg 경로 설정을 확인하세요. 업로드한 파일은 전사되지 않았습니다.",
    "ffmpeg-invalid-segments": "FFmpeg가 잘못된 오디오 구간 목록을 반환했습니다. 업로드한 파일은 전사되지 않았습니다.",
  },
};

export type UploadErrorCode = keyof typeof messages.en;

export function isUploadErrorCode(code: unknown): code is UploadErrorCode {
  return typeof code === "string" && Object.hasOwn(messages.en, code);
}

export function uploadErrorText(locale: string, code: UploadErrorCode): string {
  return messages[locale.toLowerCase().startsWith("ko") ? "ko" : "en"][code];
}
