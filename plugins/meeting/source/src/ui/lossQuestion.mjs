/**
 * A question inside the page, asked before something the user made is lost.
 * The safe answer comes first, has the focus and is what Escape gives.
 *
 * `text` is { title, body, keep, discard }, `className` names the same parts
 * plus `root` and `actions` in the page's own style.
 */
export function createLossQuestion({ text, className, onKeep, onDiscard }) {
  const make = (tag, name) => {
    const node = document.createElement(tag);
    node.className = name;
    return node;
  };
  const root = make("div", className.root);
  root.setAttribute("role", "alertdialog");
  root.setAttribute("aria-labelledby", "loss-question-title");
  root.setAttribute("aria-describedby", "loss-question-body");
  const title = make("div", className.title);
  title.setAttribute("id", "loss-question-title");
  const body = make("div", className.body);
  body.setAttribute("id", "loss-question-body");
  const actions = make("div", className.actions);
  const keep = make("button", className.keep);
  keep.setAttribute("type", "button");
  const discard = make("button", className.discard);
  discard.setAttribute("type", "button");
  actions.appendChild(keep);
  actions.appendChild(discard);
  root.appendChild(title);
  root.appendChild(body);
  root.appendChild(actions);

  const setText = (next) => {
    title.textContent = next.title;
    body.textContent = next.body;
    keep.textContent = next.keep;
    discard.textContent = next.discard;
  };
  setText(text);

  let answered = false;
  const answer = (callback) => {
    if (answered) return;
    answered = true;
    document.removeEventListener("keydown", onKeyDown, true);
    root.remove();
    callback();
  };
  // On the document: Escape must work when a click has moved the focus away.
  function onKeyDown(event) {
    if (!root.isConnected) {
      document.removeEventListener("keydown", onKeyDown, true);
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    answer(onKeep);
  }
  document.addEventListener("keydown", onKeyDown, true);
  keep.addEventListener("click", () => answer(onKeep));
  discard.addEventListener("click", () => answer(onDiscard));

  return { root, setText, focus: () => keep.focus() };
}
