// @vitest-environment jsdom
import { formatChatWorkReferenceToken as token } from "@dohc/workspace-contracts/chat-mentions";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { createPollDraftStore, PollDrafts } from "../conversation/pollDrafts";
import { deferred, testServer, type Answer } from "../server/testServer";
import { NoticeAnswer } from "./NoticeAnswer";
import type { NoticeAnswerView } from "./phoneNotice";
import { linkedQuestion } from "./QuestionEvidence";

vi.mock("react-native", () => {
  const Pass = ({ children }: { children: ReactNode }) => h("span", null, children);
  return {
    Text: Pass,
    TextInput: ({ value }: { value: string }) => h("textarea", { value, readOnly: true }),
    View: Pass,
    Platform: { OS: "ios" },
    StyleSheet: { create: (s: unknown) => s },
  };
});
vi.mock("../icons", () => ({
  Link2: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
}));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../RipplePressable", () => ({
  RipplePressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) =>
    h("button", { onClick: onPress }, children),
}));
const account = vi.hoisted(() => ({ signIn: {} }));
vi.mock("../account/AccountProvider", () => ({ useSignIn: () => account.signIn }));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("../SpringPressable", () => ({ WIDE_GIVE: 0 }));
vi.mock("react-native-keyboard-controller", () => ({}));
vi.mock("../backCloses", () => ({ useBackCloses: () => {} }));
vi.mock("../haptics", () => ({}));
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
  const show = (asOf: number, workspaceId = "trip", view = answer) =>
    act(async () =>
      root.render(
        h(
          PollDrafts,
          { value: drafts, key: JSON.stringify(view.decision.options) },
          h(NoticeAnswer, {
            answer: view,
            stackedAs: "ask",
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
  return { server, screen, tap, show, session, answer, drafts };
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

it("leaves unrelated questions alone", async () => {
  const { screen, server, show } = await mount("Keep tea?");
  await show(2);
  expect(screen.querySelector("button")).toBeNull();
  expect(server.calls).toHaveLength(0);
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
