import { vi } from "vitest";

/** The part of a document that the two pages use, enough to click through them in Node. */
type Listener = (event: PageEvent) => void;
export interface PageEvent {
  type: string;
  target?: PageNode;
  key?: string;
  preventDefault(): void;
  stopPropagation(): void;
}
interface Page { active: PageNode | null; root: PageNode | null }

export class PageNode {
  className = "";
  value = "";
  title = "";
  disabled = false;
  selected = false;
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  dataset: Record<string, string> = {};
  children: PageNode[] = [];
  parentNode: PageNode | null = null;
  attributes = new Map<string, string>();
  private text = "";
  private listeners = new Map<string, Set<Listener>>();
  constructor(readonly tagName: string, private readonly page: Page) {}

  get textContent(): string {
    return this.children.length ? this.children.map(child => child.textContent).join("") : this.text;
  }
  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.text = String(value);
  }
  get lastChild(): PageNode | null { return this.children.at(-1) ?? null; }
  get firstChild(): PageNode | null { return this.children[0] ?? null; }
  get options() { return this.children; }
  get isConnected(): boolean { return this === this.page.root || (this.parentNode?.isConnected ?? false); }
  get classList() {
    const change = (update: (names: Set<string>) => void) => {
      const names = new Set(this.className.split(/\s+/).filter(Boolean));
      update(names);
      this.className = [...names].join(" ");
    };
    return {
      add: (...names: string[]) => change(set => { for (const name of names) set.add(name); }),
      remove: (...names: string[]) => change(set => { for (const name of names) set.delete(name); }),
      contains: (name: string) => this.className.split(/\s+/).includes(name),
      toggle: (name: string, on?: boolean) => change(set => {
        if (on ?? !set.has(name)) set.add(name); else set.delete(name);
      }),
    };
  }
  appendChild(child: PageNode) { return this.insertBefore(child, null); }
  append(...nodes: PageNode[]) { for (const node of nodes) this.appendChild(node); }
  insertBefore(child: PageNode, before: PageNode | null) {
    child.remove();
    const at = before ? this.children.indexOf(before) : -1;
    this.children.splice(at < 0 ? this.children.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  replaceChildren(...nodes: PageNode[]) { this.textContent = ""; this.append(...nodes); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  contains(node: PageNode | null | undefined): boolean {
    return !!node && (node === this || this.children.some(child => child.contains(node)));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "class") this.className = String(value);
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, set.add(listener));
  }
  removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
  dispatchEvent(event: PageEvent) {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
    return true;
  }
  focus() { this.page.active = this; }
  scrollIntoView() {}
  getContext() { return { clearRect() {}, fillRect() {} }; }
  /** Lists of tag, class and data-attribute selectors, no combinators. */
  matches(selector: string) {
    return selector.split(",").some(part => {
      const tag = /^[a-z]+/i.exec(part.trim())?.[0];
      const classes = [...part.matchAll(/\.([\w-]+)/g)].map(match => match[1]!);
      const data = [...part.matchAll(/\[data-([\w-]+)="([^"]*)"\]/g)].map(match =>
        [match[1]!.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()), match[2]!] as const);
      return (tag !== undefined || classes.length > 0 || data.length > 0)
        && (tag === undefined || tag === this.tagName)
        && classes.every(name => this.classList.contains(name))
        && data.every(([key, value]) => this.dataset[key] === value);
    });
  }
  querySelectorAll(selector: string): PageNode[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): PageNode | null {
    return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null;
  }
}

export function installPage() {
  const page: Page = { active: null, root: null };
  const make = (tag: string) => new PageNode(tag, page);
  const root = make("div");
  page.root = root;
  const events = make("#document");
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  vi.stubGlobal("__MEETING_APP_VERSION__", "test");
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("DOMParser", class { parseFromString() { return { documentElement: make("svg") }; } });
  vi.stubGlobal("getComputedStyle", () => ({ color: "black" }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("CustomEvent", class { constructor(readonly type: string) {} });
  vi.stubGlobal("window", {
    addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1,
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
  });
  vi.stubGlobal("document", {
    documentElement: make("html"), body: root, head: make("head"),
    getElementById: () => root,
    createElement: make,
    createElementNS: (_: string, tag: string) => make(tag),
    createTextNode: (text: string) => { const node = make("#text"); node.textContent = text; return node; },
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  const event = (type: string, extra = {}): PageEvent => ({ type, preventDefault() {}, stopPropagation() {}, ...extra });
  return {
    root,
    focused: () => page.active,
    press: (key: string) => events.dispatchEvent(event("keydown", { key })),
    button: (text: string) => root.querySelectorAll("button").find(button => button.textContent.trim() === text),
    click(node: PageNode | null | undefined) {
      if (!node) throw new Error("nothing to click");
      events.dispatchEvent(event("click", { target: node }));
      node.dispatchEvent(event("click", { target: node }));
    },
  };
}
