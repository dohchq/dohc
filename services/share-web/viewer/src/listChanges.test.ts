// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ListChanges, type ListAnswer, type NewListChange } from "./listChanges";
import { jsonResponse } from "./testing";

// The store by itself, with no list on screen: what each answer, or none, does to a change.

let user: string | null,
  history: string | undefined,
  answers: (ListAnswer | number | "none" | Promise<ListAnswer>)[],
  operations: string[],
  keys: string[],
  lists: ListChanges;

const change = (key: string, named: string | undefined = "h1", recordId = "hotel") =>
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
  history = "h1";
  answers = [];
  operations = [];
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
        return jsonResponse({ ok: true, result: history === undefined ? {} : { history } });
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

it("sends nothing to a server that stopped naming histories", async () => {
  answers = ["none"];
  await lists.submit(change("a"));
  await left("a", "saving");
  history = undefined;
  await lists.tryAgain("a");
  expect(state("a")).toBe("check");
  expect(keys).toEqual(["a"]);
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
  expect(await lists.submit(change("c", "h1", "train"))).toEqual({ sent: "c" });
  lists.discard("a");
  expect(await lists.submit(change("d"), before)).toBe("moved");
});
