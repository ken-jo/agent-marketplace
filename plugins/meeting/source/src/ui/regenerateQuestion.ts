const messages = {
  ko: {
    title: "회의록을 다시 생성할까요?",
    edited: "직접 고친 내용이 새 회의록으로 바뀌어 사라지며 되돌릴 수 없습니다. 녹취록은 그대로 남습니다.",
    unknown: "이전 버전에서 저장된 회의록이라 직접 고쳤는지 알 수 없습니다. 고친 내용이 있다면 사라지며 되돌릴 수 없습니다. 녹취록은 그대로 남습니다.",
    keep: "지금 회의록 유지", discard: "다시 생성",
  },
  en: {
    title: "Generate the minutes again?",
    edited: "Your own edits are replaced by the new minutes and cannot be restored. The transcript stays.",
    unknown: "These minutes were saved by an earlier version, so it is not known whether you edited them. Any edits are lost and cannot be restored. The transcript stays.",
    keep: "Keep these minutes", discard: "Generate again",
  },
};

/** Null when nothing written by hand is at stake. */
export function regenerateQuestion(locale: string, summary: { edited?: boolean } | null | undefined) {
  if (!summary || summary.edited === false) return null;
  const text = messages[locale.toLowerCase().startsWith("ko") ? "ko" : "en"];
  return {
    title: text.title,
    body: summary.edited === true ? text.edited : text.unknown,
    keep: text.keep,
    discard: text.discard,
  };
}
