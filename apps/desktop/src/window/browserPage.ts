// What an agent reads from a canvas browser's page and the fixed actions it may take there, apart from the protocol
// that carries them. Nothing here runs code of the agent's choosing in the page or reads a password.
export type BrowserSnapshotNode = {
  ref?: string;
  role: string;
  name?: string;
  value?: string;
  states?: string[];
  depth: number;
};
type AXValue = { value?: unknown } | undefined;
export type AXNode = {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
};
export type FrameTree = {
  frame: { id: string; url: string; securityOrigin?: string };
  childFrames?: FrameTree[];
};
export type DomNode = {
  backendNodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
};

const SKIPPED_ROLES = new Set(["none", "generic", "InlineTextBox", "LineBreak"]);
const STATES = ["checked", "disabled", "expanded", "focused", "selected", "required", "pressed"];
// The Windows key codes Chrome acts on, as when Enter submits a form.
const KEYS = new Map(Object.entries({ Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46 }));
for (const [index, key] of ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].entries())
  KEYS.set(key, 37 + index);
// CDP expects a Windows virtual key, not a character code. Use the US
// keyboard positions for punctuation and leave other Unicode text unmapped.
const punctuation = new Map<string, number>();
for (const [key, pair] of [
  [186, ";:"],
  [187, "=+"],
  [188, ",<"],
  [189, "-_"],
  [190, ".>"],
  [191, "/?"],
  [192, "`~"],
  [219, "[{"],
  [220, "\\|"],
  [221, "]}"],
  [222, "'\""],
] as const) {
  for (const char of pair) punctuation.set(char, key);
}
for (const [index, char] of [...")!@#$%^&*("].entries()) punctuation.set(char, 48 + index);

/** The name Electron gives each mouse event the protocol sends. */
export const MOUSE_EVENTS = {
  mouseMoved: "mouseMove",
  mousePressed: "mouseDown",
  mouseReleased: "mouseUp",
  mouseWheel: "mouseWheel",
} as const;
// Fixed functions, run on an element the snapshot named or on the document. The agent supplies only their values.
export const SELECT_TEXT = `function () { if (typeof this.select === "function") return this.select(); getSelection().selectAllChildren(this); }`;
/** Chooses options on a list as a person can, or answers why it cannot. */
export const CHOOSE = `function (values) {
  if (!(this instanceof HTMLSelectElement)) return "Choose options on a list; take a fresh snapshot.";
  if (this.matches(":disabled")) return "This list is disabled.";
  if (!this.multiple && values.length !== 1) return "Choose exactly one option on this list.";
  const chosen = values.map((v) => [...this.options].find((o) => o.value === v || o.label === v));
  if (!chosen.every(Boolean)) return "This list has no such option; take a fresh snapshot.";
  if (chosen.some((option) => option.matches(":disabled"))) return "That option is disabled.";
  for (const option of this.options) option.selected = chosen.includes(option);
  for (const type of ["input", "change"]) this.dispatchEvent(new Event(type, { bubbles: true }));
  return "";
}`;
export const HAS_TEXT =
  "function (text) { return !!this.body && this.body.innerText.includes(text); }";

/** The protocol's key down and up for one key or character, or null for a key dohc does not press. */
export function keyEvents(name: string) {
  const named = KEYS.get(name);
  if (named === undefined && [...name].length !== 1) return null;
  const typed = named === undefined || name === "Enter";
  const key = {
    key: name,
    windowsVirtualKeyCode:
      named ??
      punctuation.get(name) ??
      (/^[a-zA-Z0-9 ]$/.test(name) ? name.toUpperCase().charCodeAt(0) : 0),
    ...(named !== undefined && { code: name }),
  };
  const text = typed ? { text: name === "Enter" ? "\r" : name } : {};
  return {
    down: { type: typed ? "keyDown" : "rawKeyDown", ...key, ...text },
    up: { type: "keyUp", ...key },
  };
}

/** Each frame's address and the origin it runs as, which an about:blank or blob: frame takes from its parent. */
export const frameAddresses = (tree: FrameTree): string[] => [
  tree.frame.url,
  tree.frame.securityOrigin ?? "",
  ...(tree.childFrames ?? []).flatMap(frameAddresses),
];

/** Every password field, in shadow roots and same-process frames too. */
export function passwordFields(node: DomNode, found = new Set<number>()): Set<number> {
  const at = node.attributes?.findIndex((name, i) => i % 2 === 0 && name.toLowerCase() === "type");
  const type = at === undefined || at < 0 ? "" : node.attributes?.[at + 1];
  if (node.nodeName === "INPUT" && type?.toLowerCase() === "password")
    found.add(node.backendNodeId);
  const { children = [], shadowRoots = [], contentDocument } = node;
  for (const next of [...children, ...shadowRoots, ...(contentDocument ? [contentDocument] : [])])
    passwordFields(next, found);
  return found;
}

const text = (value: AXValue) =>
  typeof value?.value === "string" || typeof value?.value === "number"
    ? String(value.value).slice(0, 200)
    : "";

/** Chrome's accessibility tree in page order, without any password or another frame's field values. */
export function snapshotNodes(
  nodes: readonly AXNode[],
  options: {
    mainFrameId: string;
    passwords: ReadonlySet<number>;
    maxNodes: number;
    ref(backendNodeId: number): string;
  },
): { nodes: BrowserSnapshotNode[]; truncated: boolean } {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const out: BrowserSnapshotNode[] = [];
  let truncated = false;
  const visit = (node: AXNode, frame: string, depth: number) => {
    const at = node.frameId ?? frame;
    const role = text(node.role);
    const name = text(node.name);
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (
      !node.ignored &&
      !SKIPPED_ROLES.has(role) &&
      (role !== "StaticText" || (name && name !== text(parent?.name)))
    ) {
      if (out.length >= options.maxNodes) return void (truncated = true);
      const id = node.backendDOMNodeId;
      // Another frame's field might hold a password too.
      const secret = at !== options.mainFrameId || (id !== undefined && options.passwords.has(id));
      const value = secret ? "" : text(node.value);
      const states = STATES.filter((state) =>
        node.properties?.some(
          (p) => p.name === state && p.value?.value && p.value.value !== "false",
        ),
      );
      out.push({
        ...(id !== undefined && { ref: options.ref(id) }),
        role,
        ...(name && { name }),
        ...(value && { value }),
        ...(states.length > 0 && { states }),
        depth: depth++,
      });
    }
    for (const child of node.childIds ?? []) {
      const next = byId.get(child);
      if (next) visit(next, at, depth);
    }
  };
  for (const node of nodes)
    if (!node.parentId || !byId.has(node.parentId)) visit(node, options.mainFrameId, 0);
  return { nodes: out, truncated };
}
