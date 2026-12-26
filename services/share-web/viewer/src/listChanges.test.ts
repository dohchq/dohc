// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ListChanges, type ListAnswer, type NewListChange } from "./listChanges";
import { jsonResponse } from "./testing";

// The store by itself, with no list on screen: what each answer, or none, does to a change.

let user: string | null,
  history: string | undefined,
  answers: (ListAnswer | number | "none" | Promise<ListAnswer>)[],
  operations: string[],
  tableMetadata: Record<string, unknown>,
  keys: string[],
  lists: ListChanges;

const change = (key: string, named: string | undefined = "1".repeat(64), recordId = "hotel") =>
  ({
    kind: "edit",
    accountId: "ana",
    workspaceId: "home",
    list: "Trip budget",
    field: "Amount",
    text: "1010",
    drafts: "1010",
    request: {
      datasetId: "budget",
      tableId: "costs",
      recordId,
      fieldId: "amount",
      value: 1010,
      expectedVersion: 4,
      revision: 1,
      revisionSha256: "a".repeat(64),
      ...(named === undefined ? {} : { history: named }),
      idempotencyKey: key,
    },
  }) satisfies NewListChange;
const state = (id: string) => lists.get(id)?.state;
const left = (id: string, was: string) => vi.waitFor(() => expect(state(id)).not.toBe(was));

beforeEach(() => {
  user = "ana";
  history = "1".repeat(64);
  answers = [];
  operations = [];
  tableMetadata = {};
  keys = [];
  lists = new ListChanges();
  lists.setAccount("ana");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/account/session"))
        return jsonResponse({ user: user && { id: user, name: user } });
      const { operation, args } = JSON.parse(String(init!.body));
      operations.push(operation);
      if (operation === "collection")
        return jsonResponse({
          ok: true,
          result: {
            datasetId: "budget",
            revision: 1,
            revisionSha256: "a".repeat(64),
            history,
            tables: [
              {
                tableId: "costs",
                fields: [{ fieldId: "amount", type: "number", editable: true }],
                ...tableMetadata,
              },
            ],
          },
        });
      keys.push(args.idempotencyKey);
      const answer = await answers.shift();
      if (answer === "none" || answer === undefined) throw new TypeError("fetch failed");
      return typeof answer === "number"
        ? jsonResponse({ ok: false }, answer)
        : jsonResponse({ ok: true, result: answer });
    }),
  );
});
afterEach(() => void vi.unstubAllGlobals());

it("keeps a change a 404 may have hidden the save of, and sends the same one again", async () => {
  answers = [404, { saved: { version: 5 } }];
  await lists.submit(change("a"));
  await left("a", "saving");
  expect(state("a")).toBe("unconfirmed");
  await lists.tryAgain("a");
  await left("a", "saving");
  expect(lists.count).toBe(0);
  expect(keys).toEqual(["a", "a"]);
  expect(operations).toEqual(["collectionEdit", "collection", "collectionEdit"]);
});

it("never says a change wasn't saved once an earlier send of it may have been", async () => {
  answers = ["none", { refused: { code: "stale_record", message: "" } }];
  await lists.submit(change("a"));
  await left("a", "saving");
  await lists.tryAgain("a");
  await left("a", "saving");
  expect(state("a")).toBe("check");
  await lists.tryAgain("a");
  expect(keys).toEqual(["a", "a"]);
});

it("ignores an answer that comes after the changes were cleared", async () => {
  let answer!: (value: ListAnswer) => void;
  answers = [new Promise((resolve) => (answer = resolve))];
  const heard = vi.fn();
  lists.onSettled(heard);
  await lists.submit(change("a"));
  await vi.waitFor(() => expect(keys).toEqual(["a"]));
  lists.clear();
  answer({ saved: { version: 5 } });
  await new Promise((resolve) => setTimeout(resolve));
  expect(heard).not.toHaveBeenCalled();
  expect(lists.count).toBe(0);
});

it("asks before it sends a change that names no history, and sends only after a yes", async () => {
  answers = ["none", { saved: { version: 5 } }];
  history = undefined;
  const old = change("a");
  delete (old.request as { history?: string }).history;
  await lists.submit(old);
  await left("a", "saving");
  expect(await lists.tryAgain("a")).toBe("ask");
  expect(state("a")).toBe("unconfirmed");
  expect(keys).toEqual(["a"]);
  await lists.tryAgain("a", true);
  await vi.waitFor(() => expect(lists.count).toBe(0));
  expect(keys).toEqual(["a", "a"]);
});

it.each([
  { name: {} },
  { fields: [{ fieldId: "amount", type: "number", editable: true, name: {} }] },
  { canRead: "false" },
  { canDelete: 1 },
  { canCreate: null },
  { fields: [{ fieldId: "amount", type: "number", editable: "true" }] },
  { fields: [{ fieldId: "amount", type: "number", editable: true, reversible: "false" }] },
  {
    fields: [
      { fieldId: "amount", type: "number", editable: true },
      { fieldId: "amount", type: "text", editable: false },
    ],
  },
])("keeps a legacy draft unconfirmed on malformed preflight %j", async (metadata) => {
  history = undefined;
  answers = ["none", { saved: { version: 5 } }];
  const old = change("a");
  delete old.request.history;
  await lists.submit(old);
  await left("a", "saving");
  tableMetadata = metadata;
  await lists.tryAgain("a", true);
  expect(keys).toEqual(["a"]);
  expect(lists.get("a")).toMatchObject({ state: "unconfirmed", text: "1010" });
  expect(lists.get("a")?.request).toBe(old.request);
  tableMetadata = {};
  await lists.tryAgain("a", true);
  await vi.waitFor(() => expect(lists.count).toBe(0));
  expect(keys).toEqual(["a", "a"]);
});

it.each(["before", "during"])(
  "protects an in-flight retry from an editor opened %s the retry",
  async (when) => {
    let finish!: (answer: ListAnswer) => void;
    answers = [
      "none",
      new Promise((resolve) => {
        finish = resolve;
      }),
    ];
    await lists.submit(change("a"));
    await left("a", "saving");
    const before = lists.get("a")!;
    await lists.tryAgain("a");
    await vi.waitFor(() => expect(keys).toEqual(["a", "a"]));
    const result = await lists.submit(change("b"), when === "before" ? before : lists.get("a"));
    finish({ saved: { version: 5 } });
    await left("a", "saving");
    expect(result).toBe("busy");
    expect(keys).toEqual(["a", "a"]);
    expect(lists.count).toBe(0);
  },
);

it("sends nothing to a server that stopped naming histories", async () => {
  answers = ["none"];
  await lists.submit(change("a"));
  await left("a", "saving");
  history = undefined;
  await lists.tryAgain("a");
  expect(state("a")).toBe("check");
  expect(keys).toEqual(["a"]);
});

it("protects a retry that starts while a new save waits for account verification", async () => {
  let resume!: (ready: boolean) => void, finish!: (answer: ListAnswer) => void;
  answers = [
    "none",
    new Promise((resolve) => {
      finish = resolve;
    }),
  ];
  await lists.submit(change("a"));
  await left("a", "saving");
  vi.spyOn(lists, "ready").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resume = resolve;
      }),
  );
  const save = lists.submit(change("b"), lists.get("a"));
  await lists.tryAgain("a");
  await vi.waitFor(() => expect(keys).toEqual(["a", "a"]));
  resume(true);
  expect(await save).toBe("busy");
  finish({ saved: { version: 5 } });
  await left("a", "saving");
  expect(keys).toEqual(["a", "a"]);
  expect(lists.count).toBe(0);
});

it("sends nothing under another account that signed in while the page slept", async () => {
  answers = ["none"];
  await lists.submit(change("a"));
  await left("a", "saving");
  lists.hide();
  user = "lee";
  // Out of view, nothing is sent or decided.
  await lists.tryAgain("a");
  expect(state("a")).toBe("unconfirmed");
  lists.back();
  await lists.tryAgain("a");
  expect(lists.count).toBe(0);
  expect(await lists.submit(change("b"))).toBe("account");
  expect(keys).toEqual(["a"]);
  expect(lists.snapshot().deleted).toBe(false);
});

it("holds one change for a record, and none in place of a change that moved on", async () => {
  answers = ["none", "none"];
  await lists.submit(change("a"));
  await left("a", "saving");
  const before = lists.get("a")!;
  expect(await lists.submit(change("b"))).toBe("busy");
  expect(await lists.submit(change("c", "1".repeat(64), "train"))).toEqual({ sent: "c" });
  lists.discard("a");
  expect(await lists.submit(change("d"), before)).toBe("moved");
});

const restored = {
  description: {
    revision: 1,
    revisionSha256: "a".repeat(64),
    history: "2".repeat(64),
    tables: [
      {
        tableId: "costs",
        fields: [{ fieldId: "amount", type: "number", editable: true }],
      },
    ],
  },
};
it.each(["first", "second"])(
  "stops a retry observed during the %s account check",
  async (which) => {
    answers = ["none"];
    const before = change("a");
    await lists.submit(before);
    await left("a", "saving");
    const ready = vi.spyOn(lists, "ready");
    if (which === "second") ready.mockResolvedValueOnce(true);
    let resume!: (value: boolean) => void;
    ready.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resume = resolve;
        }),
    );
    const retry = lists.tryAgain("a");
    await vi.waitFor(() => expect(resume).toBeDefined());
    lists.observe("home", "budget", restored);
    expect(state("a")).toBe("check");
    resume(true);
    await retry;
    expect(state("a")).toBe("check");
    expect(lists.get("a")?.request).toBe(before.request);
    expect(keys).toEqual(["a"]);
  },
);

it.each([
  null,
  { saved: { version: 5 } },
  { refused: { code: "stale_record", message: "Changed." } },
])("retains a superseded in-flight edit after %j", async (answer) => {
  let finish!: (response: ListAnswer) => void;
  answers = [
    new Promise((resolve) => {
      finish = resolve;
    }),
  ];
  const before = change("a");
  await lists.submit(before);
  lists.observe("home", "budget", restored);
  expect(state("a")).toBe("saving");
  finish(answer ?? {});
  await left("a", "saving");
  const kept = lists.get("a")!;
  expect(kept).toMatchObject({ state: "check", why: { kind: "history" }, text: "1010" });
  expect(kept.request).toBe(before.request);
  await lists.tryAgain("a", true);
  expect(keys).toEqual(["a"]);
  answers = ["none"];
  await lists.submit(change("new", "2".repeat(64)), kept);
  await left("a", "saving");
  expect(state("a")).toBe("unconfirmed");
  expect(keys).toEqual(["a", "new"]);
});

it("keeps an edit for review when records show another history, even if the first returns", async () => {
  const edit = change("a");
  await lists.submit(edit);
  await left("a", "saving");
  lists.observe("home", "budget", { recordsHistory: history });
  expect(state("a")).toBe("unconfirmed");
  lists.observe("home", "budget", { recordsHistory: "3".repeat(64) });
  lists.observe("home", "budget", { recordsHistory: history });
  await lists.tryAgain("a", true);
  expect(state("a")).toBe("check");
  expect(lists.get("a")?.request).toBe(edit.request);
  expect(keys).toEqual(["a"]);
});

it("ignores a different home or list but catches an observation just before sending", async () => {
  answers = ["none"];
  await lists.submit(change("a"));
  await left("a", "saving");
  lists.observe("another", "budget", restored);
  lists.observe("home", "plans", restored);
  expect(state("a")).toBe("unconfirmed");
  const off = lists.subscribe(() => {
    if (lists.get("a")?.sends === 2) {
      off();
      lists.observe("home", "budget", restored);
    }
  });
  await lists.tryAgain("a");
  expect(state("a")).toBe("check");
  expect(keys).toEqual(["a"]);
});
