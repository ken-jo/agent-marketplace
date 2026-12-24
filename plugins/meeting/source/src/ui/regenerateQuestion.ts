const messages = {
  ko: {
    title: "회의록을 다시 생성할까요?",
    edited: "직접 고친 내용이 새 회의록으로 바뀌어 사라지며 되돌릴 수 없습니다. 녹취록은 그대로 남습니다.",
    unknown: "이전 버전에서 저장된 회의록이라 직접 고쳤는지 알 수 없습니다. 고친 내용이 있다면 사라지며 되돌릴 수 없습니다. 녹취록은 그대로 남습니다.",
    changedTitle: "그사이 회의록이 수정되었습니다",
    changed: "새 회의록을 만드는 동안 회의록이 수정되어 수정된 회의록을 그대로 두었습니다. 다시 생성하면 수정한 내용이 사라지며 되돌릴 수 없습니다.",
    keep: "지금 회의록 유지", discard: "다시 생성",
  },
  en: {
    title: "Generate the minutes again?",
    edited: "Your own edits are replaced by the new minutes and cannot be restored. The transcript stays.",
    unknown: "These minutes were saved by an earlier version, so it is not known whether you edited them. Any edits are lost and cannot be restored. The transcript stays.",
    changedTitle: "The minutes were edited meanwhile",
    changed: "They were edited while new minutes were generated, so the edited minutes were kept. If you generate again, the edits are lost and cannot be restored.",
    keep: "Keep these minutes", discard: "Generate again",
  },
};

/** Null when nothing written by hand is at stake. */
export function regenerateQuestion(
  locale: string,
  summary: { edited?: boolean } | null | undefined,
  changedMeanwhile = false,
) {
  if (!summary || summary.edited === false) return null;
  const text = messages[locale.toLowerCase().startsWith("ko") ? "ko" : "en"];
  if (changedMeanwhile) return { title: text.changedTitle, body: text.changed, keep: text.keep, discard: text.discard };
  return {
    title: text.title,
    body: summary.edited === true ? text.edited : text.unknown,
    keep: text.keep,
    discard: text.discard,
  };
}
