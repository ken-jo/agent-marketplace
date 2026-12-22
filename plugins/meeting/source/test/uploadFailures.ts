// Expectations are independent of the plugin's lookup table.
export const generic = ["Upload failed. Please try again.", "업로드에 실패했습니다. 다시 시도하세요."] as const;
export const refusals = [
  ["dependency-seal-mismatch", "FFmpeg failed its integrity check. Reinstall the Meeting plugin. The upload was not transcribed.", "FFmpeg 무결성 검사에 실패했습니다. 회의 플러그인을 다시 설치하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["dependency-not-ready", "FFmpeg is not ready. Check the Meeting plugin installation.", "FFmpeg가 준비되지 않았습니다. 회의 플러그인 설치 상태를 확인하세요."],
  ["dependency-executable-unknown", "The Meeting plugin is missing a required FFmpeg command. Update the plugin.", "회의 플러그인에 필요한 FFmpeg 명령이 없습니다. 플러그인을 업데이트하세요."],
  ["dependency-platform-unsupported", "FFmpeg is unavailable on this platform.", "이 플랫폼에서는 FFmpeg를 사용할 수 없습니다."],
  ["dependency-origin-review", "Review the FFmpeg download source in Ave before uploading.", "업로드하기 전에 Ave에서 FFmpeg 다운로드 출처를 검토하세요."],
  ["worker-already-running", "The audio worker is busy. Wait a moment and try again.", "오디오 작업이 진행 중입니다. 잠시 후 다시 시도하세요."],
  ["worker-transport-unsupported", "Update Ave to process audio with FFmpeg. The upload was not transcribed.", "FFmpeg로 오디오를 처리하려면 Ave를 업데이트하세요. 업로드한 파일은 전사되지 않았습니다."],
  ["worker-control-failed", ...generic],
  ["managed-python-unverified", ...generic],
  ["effect-boundary-denied", ...generic],
  ["plugin-directory-read-refused", ...generic],
  ["dependency-unknown", ...generic],
  ["dependency-confined-unsupported", ...generic],
  ["dependency-declaration-invalid", ...generic],
  ["dependency-archive-limit", ...generic],
  ["dependency-archive-invalid", ...generic],
  ["dependency-not-relocatable", ...generic],
  ["dependency-size-mismatch", ...generic],
  ["dependency-digest-mismatch", ...generic],
] as const;
