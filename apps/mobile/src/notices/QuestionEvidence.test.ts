// @vitest-environment jsdom
import { formatChatWorkReferenceToken as token } from "@dohc/workspace-contracts/chat-mentions";
import { act, createElement as h, type ReactNode, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { MAX_WORKSPACE_UPLOAD_BYTES } from "../server/binaryFiles";
import { DecisionCard, RoomEvidence } from "../conversation/DecisionCard";
import { createPollDraftStore, PollDrafts } from "../conversation/pollDrafts";
import { deferred, testServer, type Answer } from "../server/testServer";
import type { ChatAttachment } from "../server/workspaceReads";
import { NoticeAnswer } from "./NoticeAnswer";
import type { NoticeAnswerView } from "./phoneNotice";
import { linkedQuestion } from "./QuestionEvidence";

vi.mock("react-native", () => {
  const Pass = ({
    children,
    onLayout,
    "aria-hidden": hidden,
  }: {
    children: ReactNode;
    onLayout?(event: unknown): void;
    "aria-hidden"?: boolean;
  }) => {
    useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width: 320 } } }), [onLayout]);
    return h("span", { "aria-hidden": hidden }, children);
  };
  return {
    Text: Pass,
    ScrollView: ({ children }: { children: ReactNode }) => h("article", null, children),
    Image: ({ source, onError }: { source: { uri: string }; onError(): void }) =>
      h("img", { src: source.uri, onError }),
    Modal: ({ children, onRequestClose }: { children: ReactNode; onRequestClose(): void }) =>
      h("dialog", { onCancel: onRequestClose }, children),
    TextInput: ({ value }: { value: string }) => h("textarea", { value, readOnly: true }),
    View: Pass,
    Platform: { OS: "ios" },
    StyleSheet: { create: (s: unknown) => s },
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
const swipe = vi.hoisted(() => ({
  pan: null as null | {
    onActivate(event: unknown): void;
    onUpdate(event: unknown): void;
    onDeactivate(event: unknown): void;
  },
  reduced: false,
  tick: vi.fn(),
  spring: vi.fn((value: number) => value),
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children: ReactNode }) => children,
  GestureDetector: ({ children }: { children: ReactNode }) => children,
  usePanGesture: (config: typeof swipe.pan) => (swipe.pan = config),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children: ReactNode }) => children },
  useSharedValue: (value: number) => useRef({ value }).current,
  useAnimatedStyle: (style: () => unknown) => style(),
  useReducedMotion: () => swipe.reduced,
  withSpring: swipe.spring,
  cancelAnimation: vi.fn(),
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (index: number) => void, index: number) => fn(index),
}));
vi.mock("../motion", () => ({ SETTLE: {} }));
vi.mock("../files/ZoomableImage", () => ({
  ZoomableImage: ({ uri, title }: { uri: string; title: string }) =>
    h("img", { src: uri, alt: title }),
}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-file-system", () => ({}));
const removed = vi.hoisted(() => vi.fn());
vi.mock("../server/binaryFiles", async (original) => ({
  ...(await original<typeof import("../server/binaryFiles")>()),
  writeCachedBinary: async (name: string, bytes: Uint8Array) => ({
    uri: `file:///cache/${bytes[0]}/${name}`,
    file: { size: bytes.length, exists: true },
    remove: () => removed(name),
  }),
}));
vi.mock("../icons", () => ({
  FileText: () => null,
  Link2: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
  ZoomIn: () => null,
  ZoomOut: () => null,
}));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../RipplePressable", () => ({
  RipplePressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    onPress(): void;
    accessibilityLabel?: string;
  }) => h("button", { onClick: onPress, "aria-label": accessibilityLabel }, children),
}));
const account = vi.hoisted(() => ({ signIn: {} }));
vi.mock("../account/AccountProvider", () => ({ useSignIn: () => account.signIn }));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("../SpringPressable", () => ({ WIDE_GIVE: 0 }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { dismiss: vi.fn() } }));
const back = vi.hoisted(() => new Set<() => void>());
vi.mock("../backCloses", () => ({
  useBackCloses: (open: boolean, close: () => void) => {
    const latest = useRef(close);
    latest.current = close;
    useLayoutEffect(() => {
      if (!open) return;
      const handle = () => latest.current();
      back.add(handle);
      return () => {
        back.delete(handle);
      };
    }, [open]);
  },
}));
vi.mock("../haptics", () => ({ haptics: { tick: swipe.tick, landed: vi.fn() } }));
vi.mock("../Landed", () => ({}));
vi.mock("../symbolFallback", () => ({ symbolFallback: () => null }));
vi.mock("../conversation/MessageRow", () => ({}));
vi.mock("../conversation/WakeState", () => ({}));
vi.mock("../conversation/ReplyContext", () => ({ replyLabel: () => "" }));
vi.mock("../conversation/Composer", () => ({
  Composer: ({ initialText }: { initialText: string }) => h("input", { defaultValue: initialText }),
}));

const tea = "a".repeat(43);
const dinner = "b".repeat(43);
const work = "/sync/trip/ops/workReferences";
const table = "/sync/trip/ops/collection";
const rows = "/sync/trip/ops/collectionRecords";
const booking = {
  kind: "record",
  name: "Bookings",
  datasetId: "travel",
  tableId: "bookings",
  recordId: 0,
};
const ok = (result: object): Answer => ({ status: 200, body: { ok: true, result } });
const linked = (target: object | null) => ok({ ok: true, references: { [tea]: target } });
const targets = ok({
  ok: true,
  references: {
    [tea]: booking,
    [dinner]: { kind: "file", path: "Dinner.pdf" },
  },
});
const history = "1".repeat(64);
const description = ok({
  datasetId: "travel",
  name: "Travel",
  history,
  revision: 3,
  revisionSha256: "2".repeat(64),
  tables: [
    {
      tableId: "bookings",
      name: "Bookings",
      primaryFieldId: "title",
      fields: [
        { fieldId: "title", name: "Booking", type: "text" },
        { fieldId: "when", name: "Arrival", type: "text" },
        { fieldId: "status", name: "Status", type: "select", options: ["Confirmed"] },
        { fieldId: "policy", name: "Cancellation", type: "text" },
      ].map((field) => ({ ...field, editable: false, reversible: false })),
      createFields: [],
      canRead: true,
      canCreate: false,
      canDelete: false,
    },
  ],
});
const record = {
  id: 0,
  version: 1,
  values: {
    title: "Camellia Flower",
    when: "May 14, 11:50",
    status: "Confirmed",
    policy: "Free until May 12",
  },
};
const page = (...rows: object[]) =>
  ok({ status: "ready", history, rows, nextCursor: null, files: {}, relations: {} });

let close = async () => {};
afterEach(async () => {
  await close();
  removed.mockClear();
  swipe.pan = null;
  swipe.reduced = false;
  swipe.tick.mockClear();
  swipe.spring.mockClear();
  vi.unstubAllGlobals();
});

async function mount(body = `Keep ${token(tea)} or ${token(dinner)}?`) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const server = testServer();
  const session = new AbortController();
  account.signIn = {
    client: createServerClient({ ...server, token: "sample", signal: session.signal }),
    isCurrent: () => !session.signal.aborted,
  };
  const screen = document.createElement("div");
  const root = createRoot(screen);
  close = () => act(async () => root.unmount());
  const answer: NoticeAnswerView = {
    question: { id: "ask", authorName: "Nova", body },
    decision: { state: { kind: "open" }, options: [], details: [] },
    marks: [],
    editing: 1,
    current: true,
    answerable: true,
    sendable: true,
    draft: () => "Let's keep",
    keepDraft: vi.fn(),
    cancel: vi.fn(),
    submit: vi.fn(),
    actions: {
      blocked: false,
      problems: new Map(),
      send: vi.fn(),
      discard: vi.fn(),
      discardReaction: vi.fn(),
      discardUnreadable: vi.fn(),
      copy: vi.fn(),
    },
  };
  const drafts = createPollDraftStore();
  const onInspect = vi.fn();
  const show = (
    asOf: number,
    workspaceId = "trip",
    view = answer,
    attachments?: ChatAttachment[],
  ) =>
    act(async () =>
      root.render(
        h(
          PollDrafts,
          { value: drafts, key: JSON.stringify(view.decision.options) },
          h(NoticeAnswer, {
            answer: view,
            stackedAs: "ask",
            onInspect,
            attachments,
            evidence: asOf ? { workspaceId, asOf } : null,
          }),
        ),
      ),
    );
  const tap = (label: string) =>
    act(async () => {
      const button = [...screen.querySelectorAll("button")].find((b) => b.textContent === label);
      expect(button).toBeDefined();
      button!.click();
    });
  server.on("POST", work, targets);
  server.on("POST", table, description);
  await show(1);
  return { root, server, screen, tap, show, session, answer, drafts, onInspect };
}

it("keeps the same custom poll input without Send while verifying the thread again", async () => {
  const { answer, screen, show, drafts } = await mount("Which day?");
  const poll: NoticeAnswerView = {
    ...answer,
    decision: { state: { kind: "open" }, options: ["Friday", "Saturday"], details: [] },
  };
  drafts.set("ask", { selection: { kind: "other" }, otherText: "Sunday" });
  await show(1, "trip", poll);
  const field = screen.querySelector("textarea");
  expect(field?.value).toBe("Sunday");
  expect(screen.textContent).toContain("Send answer");
  await show(0, "trip", { ...poll, current: false, answerable: false, sendable: false });
  expect(screen.querySelector("textarea")).toBe(field);
  expect(screen.textContent).not.toContain("Send answer");
  expect(screen.textContent).not.toContain("Let's keep");
  await show(2, "trip", poll);
  expect(screen.querySelector("textarea")).toBe(field);
  expect(screen.textContent).toContain("Send answer");
  expect(answer.submit).not.toHaveBeenCalled();
});

it("replaces only explicit work tokens, numbering distinct links in reading order", () => {
  expect(linkedQuestion("Lunch? @[work:typo] @[photo.jpg]")).toBeNull();
  expect(linkedQuestion("`" + token(tea) + "`")).toBeNull();
  expect(linkedQuestion(`Keep ${token(tea)}?`)?.text).toBe("Keep Link?");
  const both = linkedQuestion(
    `Compare ${token(dinner)} with ${token(tea)}. Keep ${token(dinner)}?`,
  );
  expect(both?.text).toBe("Compare Link 1 with Link 2. Keep Link 1?");
  expect(both?.links.map((link) => link.reference)).toEqual([dinner, tea]);
});

const a = { pathHint: "Light/Plan.png", objectId: "light" };
const b = { pathHint: "Dark/Plan.png", objectId: "dark" };
const light = "/sync/trip/ops/fileBytes?path=Light%2FPlan.png&expectedObjectId=light";
const dark = "/sync/trip/ops/fileBytes?path=Dark%2FPlan.png&expectedObjectId=dark";
const image = (id: number): Answer => ({
  status: 200,
  bytes: new Uint8Array([id]),
  headers: { etag: `"${id}"` },
});

const preview = (screen: HTMLElement) =>
  [...screen.querySelectorAll("img[alt]")].find((img) => !img.closest('[aria-hidden="true"]'));

const drag = (translationX: number, velocityX = 0, canceled = false) =>
  act(async () => {
    const pan = swipe.pan;
    expect(pan).toMatchObject({ maxPointers: 1, activeOffsetX: [-14, 14], failOffsetY: [-10, 10] });
    pan!.onActivate({ translationX: 0 });
    pan!.onUpdate({ translationX });
    pan!.onDeactivate({ translationX, velocityX, canceled });
  });

it("inspects a bound Room pair without changing the staged choice, note or single send", async () => {
  const { root, server, screen, drafts, tap } = await mount("Which one?");
  const message = {
    id: "ask",
    threadId: "room",
    author: { id: "nova", name: "Nova", kind: "agent" as const },
    body: [],
    at: "",
    minute: 0,
    attachments: [
      { ...a, attachmentId: "one" },
      { ...b, attachmentId: "two" },
    ],
  };
  const card = {
    id: "867839c8-a89e-4f31-9917-5d9c72673c86",
    reference: "decision",
    z: 0,
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    decision: {
      threadId: "room",
      messageId: "ask",
      images: [
        { option: "B", attachmentId: "one" },
        { option: "A", attachmentId: "two" },
      ],
    },
  };
  const choose = vi.fn();
  drafts.set("ask", {
    selection: { kind: "option", option: "B" },
    notes: [{ option: "B", text: "Keep the type from A" }],
    otherText: "",
  });
  const showRoom = (confirmed: boolean) =>
    act(async () =>
      root.render(
        h(
          PollDrafts,
          { value: drafts },
          h(
            RoomEvidence,
            { value: confirmed ? { workspaceId: "trip", asOf: 1, cards: [card] } : null },
            h(DecisionCard, {
              message,
              decision: { options: ["A", "B"], details: [], state: { kind: "open" } },
              answers: {
                blocked: false,
                problems: new Map(),
                choose,
                answer: vi.fn(),
                answerFreeForm: vi.fn(),
                decline: vi.fn(),
              },
            }),
          ),
        ),
      ),
    );
  server.on("GET", light, image(1));
  server.on("GET", dark, image(2));
  await showRoom(false);
  expect(server.calls).toHaveLength(0);
  const note = screen.querySelector("textarea");
  expect(note?.value).toBe("Keep the type from A");
  await showRoom(true);
  expect(screen.textContent).toContain("Compare pictures");
  expect(screen.querySelector('[aria-label="Preview B. Light/Plan.png"]')).not.toBeNull();
  expect(server.calls.map((call) => call.path)).toEqual([dark, light]);
  await tap("B" + a.pathHint);
  expect(screen.querySelector('[aria-label="Close preview of B. Light/Plan.png"]')).not.toBeNull();
  expect(preview(screen)?.getAttribute("src")).toContain("/1/");
  await drag(-140);
  await drag(18);
  await drag(140, 0, true);
  expect(swipe.tick).not.toHaveBeenCalled();
  await drag(140);
  expect(preview(screen)?.getAttribute("src")).toContain("/2/");
  expect(preview(screen)?.getAttribute("alt")).toBe("A. Dark/Plan.png");
  expect(swipe.tick).toHaveBeenCalledTimes(1);
  await drag(-32, -1100);
  expect(preview(screen)?.getAttribute("src")).toContain("/1/");
  await tap("A" + b.pathHint);
  expect(preview(screen)?.getAttribute("src")).toContain("/2/");
  expect(server.calls).toHaveLength(2);
  expect(screen.querySelector("textarea")).toBe(note);
  expect(choose).not.toHaveBeenCalled();
  // Stage the choice again after opening the viewer. Android Back still belongs to the viewer.
  await tap("B");
  await tap("B");
  const restored = screen.querySelector("textarea");
  expect(restored?.value).toBe("Keep the type from A");
  await act(async () => [...back].at(-1)!());
  expect(preview(screen)).toBeUndefined();
  expect(screen.querySelector("textarea")).toBe(restored);
  await showRoom(false);
  expect(screen.querySelector("img")).toBeNull();
  expect(removed).toHaveBeenCalledTimes(2);
  expect(screen.querySelector("textarea")).toBe(restored);
  await tap("Send answer");
  expect(choose).toHaveBeenCalledExactlyOnceWith(message, "B", "B\n\nKeep the type from A");
});

it("shows numbered alternatives in filename order even when attachments come back reversed", async () => {
  const { screen, show } = await mount("Which one?");
  await show(1, "trip", undefined, [
    { pathHint: "Ideas/10.png", objectId: null },
    { pathHint: "Ideas/2.png", objectId: null },
  ]);
  expect(screen.textContent).toMatch(/2\.png.*10\.png/);
});

it("compares full screen with motion reduced, leaving the question and custom answer in place", async () => {
  swipe.reduced = true;
  const { screen, server, show, answer, drafts, tap, onInspect } = await mount("Which one?");
  const poll: NoticeAnswerView = {
    ...answer,
    decision: { state: { kind: "open" }, options: ["First", "Second"], details: [] },
  };
  drafts.set("ask", { selection: { kind: "other" }, otherText: "Neither" });
  server.on("GET", light, image(1));
  server.on("GET", dark, image(2));
  await show(1, "trip", poll, [a, b]);
  const field = screen.querySelector("textarea");
  await tap(a.pathHint);
  expect(onInspect).toHaveBeenCalledWith(true);
  await tap("Full screen");
  expect(screen.querySelector("dialog")).not.toBeNull();
  await drag(-150);
  expect(preview(screen)?.getAttribute("alt")).toBe(b.pathHint);
  await tap("Previous picture");
  expect(preview(screen)?.getAttribute("alt")).toBe(a.pathHint);
  await tap("Next picture");
  await tap("Close");
  expect(screen.querySelector("dialog")).toBeNull();
  expect(preview(screen)?.getAttribute("alt")).toBe(b.pathHint);
  expect(swipe.spring).not.toHaveBeenCalled();
  expect(swipe.tick).toHaveBeenCalledTimes(3);
  expect(server.calls).toHaveLength(2);
  expect(onInspect).toHaveBeenCalledTimes(1);
  await tap(b.pathHint);
  expect(onInspect).toHaveBeenLastCalledWith(false);
  expect(screen.querySelector("textarea")).toBe(field);
  expect(field?.value).toBe("Neither");
  expect(answer.submit).not.toHaveBeenCalled();
  expect(answer.cancel).not.toHaveBeenCalled();
});

it("switches between the actual Room pictures inline without replacing the poll draft", async () => {
  const { screen, server, show, answer, drafts, tap } = await mount("Which one?");
  const poll: NoticeAnswerView = {
    ...answer,
    decision: { state: { kind: "open" }, options: ["Light", "Dark"], details: [] },
  };
  drafts.set("ask", { selection: { kind: "other" }, otherText: "Another plan" });
  server.on("GET", light, image(1), { status: 304 });
  server.on("GET", dark, image(2), { status: 403 });
  await show(0, "trip", poll, [a, b]);
  expect(server.calls).toHaveLength(0);
  expect(screen.textContent).not.toContain(a.pathHint);
  const field = screen.querySelector("textarea");
  await show(1, "trip", poll, [a, b]);
  expect(screen.textContent).toContain("Compare pictures");
  expect(screen.querySelector('[aria-label="Preview Light/Plan.png"]')).not.toBeNull();
  expect(server.calls.map((c) => c.path)).toEqual([light, dark]);
  expect(screen.querySelectorAll("img")).toHaveLength(2);
  await tap(a.pathHint);
  expect(screen.querySelector("dialog")).toBeNull();
  expect(screen.querySelector("img[alt]")?.getAttribute("src")).toContain("/1/");
  await tap(b.pathHint);
  expect(preview(screen)?.getAttribute("src")).toContain("/2/");
  expect(preview(screen)?.getAttribute("alt")).toBe(b.pathHint);
  expect(server.calls).toHaveLength(2);
  expect(screen.querySelector("textarea")).toBe(field);
  await tap(b.pathHint);
  expect(screen.querySelector("img[alt]")).toBeNull();
  await tap(b.pathHint);
  await tap("Full screen");
  const old = swipe.pan!;
  await show(2, "trip", poll, [a, b]);
  await act(async () => old.onDeactivate({ translationX: 160, velocityX: 0, canceled: false }));
  expect(screen.querySelector("dialog")).toBeNull();
  expect(server.calls[2]?.headers["if-none-match"]).toBe('"1"');
  expect(screen.querySelector("img[alt]")).toBeNull();
  expect(screen.querySelectorAll("img")).toHaveLength(1);
  expect(screen.textContent).toContain("Unavailable");
  await show(0, "trip", poll, [a, b]);
  expect(screen.querySelector("img")).toBeNull();
  expect(removed).toHaveBeenCalledTimes(2);
  expect(screen.querySelector("textarea")).toBe(field);
  expect(field?.value).toBe("Another plan");
  expect(answer.submit).not.toHaveBeenCalled();
  expect(answer.cancel).not.toHaveBeenCalled();
});

it("keeps an unbound or missing alternative neutral and never reads a bare path", async () => {
  const { screen, server, show, answer, tap } = await mount("Which one?");
  const poll: NoticeAnswerView = {
    ...answer,
    decision: { state: { kind: "open" }, options: ["Light", "Dark"], details: [] },
  };
  server.on("GET", light, image(1), image(2));
  await show(1, "trip", poll, [{ ...b, objectId: null }, a]);
  expect(server.calls.map((c) => c.path)).toEqual([light]);
  expect(screen.textContent).toContain("Unavailable");
  await tap(a.pathHint);
  expect(swipe.pan).toBeNull();
  expect(screen.textContent).not.toContain("Swipe to compare");
  expect(screen.querySelector("img[alt]")?.getAttribute("alt")).toBe(a.pathHint);
  await show(2, "trip", poll, [a]);
  expect(screen.textContent).not.toContain("Compare pictures");
  expect(screen.querySelector("img[alt]")).toBeNull();
  await tap("Plan.png");
  expect(screen.querySelector("img[alt]")?.getAttribute("alt")).toBe("Plan.png");
  expect(screen.querySelector("dialog")).toBeNull();
  expect(answer.submit).not.toHaveBeenCalled();
});

it("reads just the visible pair, never an unbound path, a mention in the text or a non-picture", async () => {
  const { server, show, screen, tap } = await mount("Which one? @[draft.png]");
  server.on("GET", light, image(1));
  server.on("GET", dark, image(2));
  await show(1, "trip", undefined, [
    { objectId: "doc", pathHint: "Notes.pdf" },
    { objectId: "unsafe", pathHint: "../draft.png" },
    { objectId: "hidden", pathHint: ".dohc/draft.png" },
    { objectId: "external", pathHint: "https://example.org/plan.jpg" },
    { objectId: "unknown", pathHint: null },
    a,
    { objectId: null, pathHint: "Trip/Old.png" },
    b,
  ]);
  expect(server.calls.map((c) => c.path)).toEqual([light]);
  expect(screen.textContent).toContain("Old.png");
  expect(screen.textContent).toContain("Unavailable");
  await tap("Next page");
  expect(server.calls.map((c) => c.path)).toEqual([light, dark]);
  expect(removed).toHaveBeenCalledTimes(1);
  expect(screen.querySelector("img")?.getAttribute("src")).toContain("/2/");
  await tap("Previous page");
  expect(server.calls.map((c) => c.path)).toEqual([light, dark, light]);
});

it("aborts a pending refresh across workspaces and drops an open picture on lost access", async () => {
  const { server, show, screen, tap } = await mount("Which one?");
  const late = deferred<Answer>();
  server.on("GET", light, image(1), () => late.promise);
  server.on("GET", light.replace("/trip/", "/home/"), image(3));
  await show(1, "trip", undefined, [a]);
  await tap("Plan.png");
  await show(2, "trip", undefined, [a]);
  expect(screen.querySelector("img")).toBeNull();
  const refreshing = server.calls.at(-1)!;
  await show(2, "home", undefined, [a]);
  expect(refreshing.signal.aborted).toBe(true);
  expect(server.calls.at(-1)?.headers["if-none-match"]).toBeUndefined();
  await act(async () => late.resolve(image(2)));
  expect(screen.querySelector("dialog")).toBeNull();
  expect(screen.querySelector("img")?.getAttribute("src")).toContain("/3/");
  await tap("Plan.png");
  await show(0, "home", undefined, [a]);
  expect(screen.querySelector("dialog")).toBeNull();
  expect(screen.querySelector("img")).toBeNull();
  expect(removed).toHaveBeenCalledTimes(2);
});

it("rejects oversized pictures, clears failed decodes and never falls back to an offline copy", async () => {
  const { server, show, screen, tap } = await mount("Which one?");
  server.on(
    "GET",
    light,
    {
      status: 200,
      headers: { "content-length": String(MAX_WORKSPACE_UPLOAD_BYTES + 1) },
      bytes: new Uint8Array([9]),
    },
    image(1),
    image(2),
    "offline",
    image(3),
  );
  await show(1, "trip", undefined, [a]);
  expect(screen.querySelector("img")).toBeNull();
  await tap("Try again");
  await act(async () => {
    screen.querySelector("img")!.dispatchEvent(new Event("error"));
  });
  expect(screen.querySelector("img")).toBeNull();
  await tap("Try again");
  expect(server.calls.at(-1)?.headers["if-none-match"]).toBeUndefined();
  await tap("Plan.png");
  await show(2, "trip", undefined, [a]);
  expect(screen.querySelector("dialog")).toBeNull();
  expect(screen.querySelector("img")).toBeNull();
  expect(removed).toHaveBeenCalledTimes(2);
  await show(3, "trip", undefined, [a]);
  expect(screen.querySelector("dialog")).toBeNull();
  expect(screen.querySelector("img")?.getAttribute("src")).toContain("/3/");
});

it("doesn't apply an attachment read after sign-out", async () => {
  const { server, show, screen, session } = await mount("Which one?");
  const late = deferred<Answer>();
  server.on("GET", light, () => late.promise);
  await show(1, "trip", undefined, [a]);
  await act(async () => {
    session.abort();
    late.resolve(image(1));
  });
  expect(screen.querySelector("img")).toBeNull();
});

it("holds the same composer through refresh and access loss without copying any linked text", async () => {
  const { screen, server, show, tap, answer } = await mount(`Keep ${token(tea)}?`);
  server.on("POST", rows, page(record));
  const field = screen.querySelector("input")!;
  field.value += " tea";
  await tap("Linked work");
  expect(screen.textContent).not.toContain("@[work:");
  expect(screen.textContent).toContain("Camellia");
  const slow = deferred<Answer>();
  server.on("POST", work, () => slow.promise);
  await show(2);
  expect(screen.textContent).not.toContain("Camellia");
  await act(async () => slow.resolve({ status: 403 }));
  expect(screen.textContent).toContain("Unavailable");
  await show(0);
  expect(screen.querySelector("button")).toBeNull();
  expect(screen.querySelector("input")).toBe(field);
  expect(field.value).toBe("Let's keep tea");
  expect(answer.submit).not.toHaveBeenCalled();
  expect(answer.keepDraft).not.toHaveBeenCalled();
  expect(answer.cancel).not.toHaveBeenCalled();
});

it("reads only the chosen reference and its exact typed row in the question's workspace", async () => {
  const { server, screen, tap, show } = await mount();
  server.on("POST", rows, page(record));
  expect(server.calls).toHaveLength(0);
  await tap("Link 1");
  expect(server.calls.map(({ path, body }) => [path, body])).toEqual([
    [work, { references: [tea], canvas: true }],
    [table, { datasetId: "travel" }],
    [rows, { datasetId: "travel", tableId: "bookings", recordId: 0 }],
  ]);
  for (const value of Object.values(record.values)) expect(screen.textContent).toContain(value);
  await show(1);
  expect(server.calls).toHaveLength(3);
  await tap("Link 2");
  expect(screen.textContent).toContain("Dinner.pdf");
  expect(screen.textContent).not.toContain("Camellia");
  await tap("Link 2");
  expect(screen.textContent).not.toContain("Dinner.pdf");
  await show(2);
  expect(server.calls).toHaveLength(4);
});

it.each([
  { to: { kind: "file", path: "Bookings/Tea.md" }, label: "Bookings/Tea.md" },
  { to: { kind: "documentCollection", path: "Trip/Bookings" }, label: "Trip/Bookings" },
  { to: { kind: "thread", threadId: "plans", messageId: "idea" }, label: "Thread" },
  { to: { kind: "chat" }, label: "Chat" },
])(
  "shows $label through the question's chat read when canvas filters it out",
  async ({ to, label }) => {
    const { server, screen, tap } = await mount();
    server.on("POST", work, linked(null), linked(to));
    await tap("Link 1");
    expect(screen.textContent).toContain(label);
    expect(server.calls.map(({ path, body }) => [path, body])).toEqual([
      [work, { references: [tea], canvas: true }],
      [work, { references: [tea] }],
    ]);
  },
);

it.each([linked(null), { status: 403 }])(
  "drops a chat target when access ends (%#)",
  async (lost) => {
    const { server, screen, tap, show } = await mount();
    server.on(
      "POST",
      work,
      linked(null),
      linked({ kind: "file", path: "Bookings/Tea.md" }),
      linked(null),
      lost,
    );
    await tap("Link 1");
    expect(screen.textContent).toContain("Bookings/Tea.md");
    await show(2);
    expect(screen.textContent).toContain("Unavailable");
    expect(screen.textContent).not.toContain("Bookings/Tea.md");
    expect(server.calls).toHaveLength(4);
  },
);

it("never substitutes the chat link's containing table for a missing record", async () => {
  const { server, screen, tap, show } = await mount();
  server.on("POST", rows, page(record));
  await tap("Link 1");
  expect(screen.textContent).toContain("Camellia");
  server.on(
    "POST",
    work,
    linked(null),
    linked({ kind: "collection", datasetId: "travel", tableId: "bookings" }),
  );
  await show(2);
  expect(screen.textContent).toContain("Unavailable");
  expect(screen.textContent).not.toContain("Camellia");
  expect(server.calls.map(({ path }) => path)).toEqual([work, table, rows, work, work]);
});

it("aborts the chat lookup on refresh and stops at a denied canvas read", async () => {
  const { server, screen, tap, show } = await mount();
  const late = deferred<Answer>();
  server.on("POST", work, linked(null), () => late.promise, { status: 403 });
  await tap("Link 1");
  const chat = server.calls.at(-1)!;
  expect(chat.body).toEqual({ references: [tea] });
  await show(2);
  expect(chat.signal.aborted).toBe(true);
  await act(async () => late.resolve(linked({ kind: "file", path: "Bookings/Tea.md" })));
  expect(screen.textContent).toContain("Unavailable");
  expect(screen.textContent).not.toContain("Bookings/Tea.md");
  expect(server.calls).toHaveLength(3);
});

it.each([page(), page({ ...record, id: "0" }), { status: 403 }])(
  "drops the last value when a refresh loses the row (%#), and retries the reference",
  async (lost) => {
    const { server, screen, tap, show } = await mount();
    server.on("POST", rows, page(record), lost, page(record));
    await tap("Link 1");
    expect(screen.textContent).toContain("Camellia");
    await show(2);
    expect(screen.textContent).toContain("Unavailable");
    expect(screen.textContent).not.toContain("Camellia");
    await tap("Try again");
    expect(screen.textContent).toContain("Camellia");
    expect(server.calls.filter((call) => call.path === work)).toHaveLength(3);
  },
);

it("doesn't carry a matching reference or a late answer across workspaces or Skip", async () => {
  const { server, screen, tap, show } = await mount();
  const late = deferred<Answer>();
  server.on("POST", rows, () => late.promise);
  await tap("Link 1");
  expect(server.calls.at(-1)?.path).toBe(rows);
  await show(0);
  expect(server.calls.at(-1)?.signal.aborted).toBe(true);
  await show(1, "other");
  await tap("Link 1");
  expect(server.calls.at(-1)?.path).toBe("/sync/other/ops/workReferences");
  await act(async () => late.resolve(page(record)));
  expect(screen.textContent).toContain("Unavailable");
  expect(screen.textContent).not.toContain("Camellia");
  expect(server.calls).toHaveLength(4);
});

it("reads the attached pages without sending the note or revealing a replacement at the same path", async () => {
  const { server, screen, show, answer, drafts, tap } = await mount("Which train?");
  const submit = vi.fn().mockResolvedValue({ kind: "kept" });
  const poll: NoticeAnswerView = {
    ...answer,
    decision: { state: { kind: "open" }, options: ["Early", "Late"], details: [] },
    submit,
  };
  drafts.set("ask", {
    selection: { kind: "option", option: "Late" },
    notes: [{ option: "Late", text: "Only with seats" }],
    otherText: "",
  });
  const late = { pathHint: "Late/Plan.md", objectId: "late" };
  const early = { pathHint: "Early/Plan.md", objectId: "early" };
  const copy = (objectId: string, markdown: string): Answer => ({
    status: 200,
    body: { ok: true, cursor: "1.0.0", result: { ok: true, objectId, markdown } },
  });
  const refresh = deferred<Answer>();
  server.on(
    "POST",
    "/sync/trip/ops/documentRead",
    copy("early", "No seats"),
    copy("late", "Two seats"),
    () => refresh.promise,
  );
  await show(1, "trip", poll, [late, early]);
  const note = screen.querySelector("textarea");
  expect(note?.value).toBe("Only with seats");
  expect(server.calls).toHaveLength(0);
  await tap(early.pathHint);
  expect(screen.textContent).toContain("No seats");
  await tap(late.pathHint);
  expect(screen.textContent).toContain("Two seats");
  expect(screen.textContent).not.toContain("No seats");
  const reading = screen.querySelector("article");
  await show(2, "trip", poll, [late, early]);
  expect(screen.textContent).not.toContain("Two seats");
  expect(screen.querySelector("article")).toBe(reading);
  await act(async () => refresh.resolve(copy("different", "Private replacement")));
  expect(screen.textContent).toContain("Unavailable");
  expect(screen.textContent).not.toMatch(/Two seats|Private replacement/);
  expect(server.calls.map((call) => call.body)).toEqual([
    { path: early.pathHint },
    { path: late.pathHint },
    { path: late.pathHint },
  ]);
  expect(screen.querySelector("textarea")).toBe(note);
  expect(submit).not.toHaveBeenCalled();
  await tap("Send answer");
  expect(submit).toHaveBeenCalledExactlyOnceWith("Late\n\nOnly with seats", "Late");
});

it("stops at the reference if the session ends mid-read", async () => {
  const { server, tap, screen, session } = await mount();
  const late = deferred<Answer>();
  server.on("POST", work, () => late.promise);
  await tap("Link 1");
  await act(async () => {
    session.abort();
    late.resolve(targets);
  });
  expect(screen.textContent).not.toContain("Camellia");
  expect(server.calls).toHaveLength(1);
});
