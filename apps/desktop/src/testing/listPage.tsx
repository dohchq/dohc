import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import type { BoardViewProps } from "@dohc/collection-views";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { WindowAccountAnswer } from "../ipc/bridgeContract";
import { MOVED, notTheirs, OTHER_ACCOUNT } from "../ipc/changeAccount";
import type {
  OfflineCollectionWritesChange,
  PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { AccountGate } from "../renderer/AccountGate";
import {
  admitCollectionChanges,
  openCollectionChangeShell,
} from "../renderer/collectionChangeShells";
import type { CollectionTableView } from "../renderer/collectionTableViews";
import { ConnectedTransactionalCollection } from "../renderer/ConnectedTransactionalCollection";
import { resetAccountNoticesForTests } from "../renderer/accountNotices";
import { resetCollectionFieldWritesForTests } from "../renderer/collections/recordFieldWrites";
import { resetKeptRecordsForTests } from "../renderer/keptRecords";
import { resetListAccountForTests } from "../renderer/listAccount";
import { resetWriteQueuesForTests } from "../renderer/transactionalWriteQueue";
import { WorkspaceSessionProvider } from "../renderer/workspace/workspaceSession";

// A list as a window shows it: the real page, under the gate, over a stand-in for main that knows who is signed in,
// where the list is, and what each request asked for.
const HOST = "relay.test";
const op = (kind: "read" | "edit" | "create", fieldIds: string[]) => ({
  operationId: kind,
  name: kind,
  label: kind,
  kind,
  access: "owner" as const,
  readOnly: kind === "read",
  ...(kind === "edit" ? { reversible: true } : {}),
  tableId: "people",
  fieldIds,
});
const field = (fieldId: string, type: string, more: object = {}) => ({
  fieldId,
  name: fieldId,
  type,
  required: false,
  unique: false,
  ...more,
});
const shown = ["Name", "Amount", "Tags", "Day", "Friend", "Code", "Status", "File"];

/** `panel`: a new record needs a field the table doesn't show, so it opens in the panel. */
export const listRules = ({ panel = false, creates = true } = {}): DatasetDescription =>
  ({
    datasetId: "list",
    name: "Trips",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [
      {
        tableId: "people",
        name: "People",
        fields: [
          field("Name", "text"),
          field("Amount", "number"),
          field("Tags", "multi-select", { options: ["Red", "Blue"] }),
          field("Day", "date"),
          field("Friend", "relation", {
            relation: { datasetId: "list", tableId: "people", fieldId: "Code", many: false },
          }),
          field("Code", "text"),
          field("Status", "select", { options: ["Todo", "Done"] }),
          field("File", "attachment"),
          field("Hidden", "text", { required: panel }),
        ],
      },
    ],
    operations: [
      op("read", shown),
      op("edit", shown),
      ...(creates ? [op("create", panel ? [...shown, "Hidden"] : shown)] : []),
    ],
  }) as unknown as DatasetDescription;

type Row = { id: number; version: number; values: Record<string, AppBackendJson> };
interface Asked {
  action: string;
  account?: string | null;
  onlyHere?: true;
  operationId?: string;
  idempotencyKey?: string;
  input?: { values?: Record<string, AppBackendJson>; group?: { fieldId: string; value: unknown } };
  /** Of an upload. */
  name?: string;
  bytes?: Uint8Array;
  /** Of an import. */
  rows?: Pick<Asked, "input" | "idempotencyKey">[];
}

/** Main, for one window. Another computer's window would have its own. */
export function listMain(place: "here" | "server", rules = listRules()) {
  const rows: Row[] = [
    { id: 1, values: { Name: "Alice", Amount: 5, Day: "2026-12-01", Code: "c1" } },
    { id: 2, values: { Name: "Bea", Amount: 7, Code: "c2" } },
  ].map(({ id, values }) => ({
    id,
    version: 1,
    values: { Tags: [], Friend: null, Status: "Todo", ...(values as Row["values"]) },
  }));
  let now = { account: null as string | null, expired: false, relay: HOST as string | null };
  let changes = 0,
    answers = 0,
    owner: string | null = null;
  const heard = new Map<string, Set<(event: unknown) => void>>();
  const listen = (event: string) => (listener: (event: unknown) => void) => {
    const listeners = heard.get(event) ?? new Set();
    heard.set(event, listeners.add(listener));
    return () => void listeners.delete(listener);
  };
  const answer = (): WindowAccountAnswer => ({ ...now, changes, answer: ++answers });
  const disk = new Map<string, PersistedOfflineWrite>();
  const main = {
    place,
    rules,
    rows,
    disk,
    /** Every change that ran, and whose window asked. */
    ran: [] as Asked[],
    /** Every change the window asked for. */
    asked: [] as Asked[],
    /** What a request waits for before main looks at it, by its action. */
    gate: undefined as ((asked: Asked) => Promise<unknown> | undefined) | undefined,
    /** What the list's own rules say of a change. */
    refuse: undefined as ((asked: Asked) => string | undefined) | undefined,
    status: undefined as (() => Promise<unknown>) | undefined,
    copyToken: "copy-1",
    now: () => now,
    signed: (): boolean => now.account !== null && !now.expired,
    answer,
    /** Main tells the window of its account, in a sign-in's two steps or as one, and perhaps of the next at once. */
    tell: (phase: "changing" | "ready" = "ready", rightAfter?: string | null): Promise<void> =>
      act(async () => {
        const send = () => {
          const settled = phase === "ready";
          const event = { sessionKey: null, phase, settled, account: answer() };
          for (const listener of heard.get("onCloudSessionChanged") ?? []) listener(event);
        };
        send();
        if (rightAfter === undefined) return;
        main.set(rightAfter);
        send();
      }),
    /** Something else main tells its windows, such as that the list's copy came up to date. */
    say: (event: string) =>
      act(async () => {
        for (const listener of heard.get(event) ?? [])
          listener({ workspaceId: "home", datasetId: "list" });
      }),
    /** Who main has from now on, before it tells anyone. */
    set(account: string | null, more: { expired?: boolean; relay?: string } = {}): void {
      // Signing in as someone else deletes what this computer kept for the account before.
      if (account !== null && owner !== null && account !== owner) disk.clear();
      owner = account ?? owner;
      if (account !== now.account) changes++;
      now = { account, expired: false, relay: HOST, ...more };
    },
    async become(
      account: string | null,
      more?: { expired?: boolean; relay?: string },
    ): Promise<void> {
      main.set(account, more);
      await main.tell();
    },
    created: (): Asked["input"][] =>
      main.ran.filter(({ operationId }) => operationId === "create").map(({ input }) => input),
  };
  const copy = () => ({
    offline: !main.signed(),
    ...(main.signed() ? {} : { signedOut: true as const }),
    savedAtMs: 1_700_000_000_000,
    host: HOST,
  });
  const dataset = async (asked: Asked) => {
    const sends = asked.action === "upload" || asked.action === "invokeMany",
      changesIt = sends || (asked.action === "invoke" && asked.operationId !== "read");
    if (changesIt) main.asked.push(asked);
    await main.gate?.(asked);
    const there = main.place === "server" ? { place: { kind: "server", host: HOST } } : {};
    if (asked.action === "describe")
      return {
        kind: "description",
        dataset: main.rules,
        ...there,
        ...(main.place === "server" ? { copy: copy() } : {}),
      };
    if (!sends && asked.action !== "invoke") return { kind: "none" };
    if (!changesIt) {
      const group = asked.input?.group;
      return {
        kind: "invoked",
        result: {
          rows: group ? main.rows.filter((row) => row.values.Status === group.value) : main.rows,
          nextCursor: null,
          ...(group ? { group } : {}),
        },
        ...(main.place === "server" ? { copy: copy() } : {}),
      };
    }
    // A page hears of a refused file or import as an error.
    const no = (code: string, message = code, own?: { nothingSent: true }) => {
      if (sends) throw new Error(message);
      return { kind: "refused", code, message: code, ...own };
    };
    const own = { nothingSent: true } as const;
    if (asked.onlyHere && main.place === "server") return no(MOVED.code, MOVED.message, own);
    if (notTheirs(asked, main.signed() ? now.account : null))
      return no(OTHER_ACCOUNT.code, OTHER_ACCOUNT.message, own);
    const refused = main.refuse?.(asked);
    if (refused) return no(refused);
    const again = main.ran.findIndex(
      ({ idempotencyKey }) => idempotencyKey === asked.idempotencyKey,
    );
    if (again < 0) main.ran.push(asked);
    if (asked.action === "upload")
      return {
        kind: "uploaded",
        file: {
          fileId: "file-0000000000001",
          name: asked.name,
          contentType: "text/plain",
          byteLength: asked.bytes!.byteLength,
          sha256: "a".repeat(64),
        },
        replayed: false,
      };
    if (asked.action === "invokeMany") {
      for (const { input } of asked.rows!)
        main.rows.push({ id: main.rows.length + 1, version: 1, values: input!.values! });
      return {
        kind: "invoked-many",
        rows: asked.rows!.map(() => ({
          kind: "saved",
          result: { id: 1, version: 1 },
          revision: 1,
          replayed: false,
        })),
      };
    }
    const values = asked.input?.values ?? {};
    const { id } = asked.input as { id?: number };
    const row = main.rows.find((entry) => entry.id === id);
    if (!row) {
      const made = { id: main.rows.length + 1, version: 1, values: values as Row["values"] };
      if (again < 0) main.rows.push(made);
      return { kind: "invoked", result: { id: made.id, version: 1 } };
    }
    const priorValues = Object.fromEntries(
      Object.keys(values).map((key) => [key, row.values[key] ?? null]),
    );
    row.version++;
    Object.assign(row.values, values);
    return { kind: "invoked", result: { id: row.id, version: row.version, priorValues } };
  };
  const api: Record<string, unknown> = {
    dataset: vi.fn(dataset),
    cloudStatus: vi.fn(async () =>
      main.status ? main.status() : { connected: true, settled: true, account: answer() },
    ),
    readOfflineCollectionWrites: async (asked: { account: string | null }) => ({
      writes: main.signed() && asked.account !== now.account ? [] : [...disk.values()],
      serverOnline: main.signed(),
      otherEpoch: [],
      gone: [],
      ...(main.signed() ? {} : { copyToken: main.copyToken, ...(owner && { copyOf: owner }) }),
    }),
    saveOfflineCollectionWrites: async (asked: {
      account: string | null;
      copyToken?: string;
      change: OfflineCollectionWritesChange;
    }) => {
      const { put, remove } = asked.change;
      const mine = main.signed() && asked.account === now.account,
        asCopy = !main.signed() && put.length === 0 && asked.copyToken === main.copyToken;
      if (!mine && !asCopy) throw new Error("other_account");
      for (const key of remove) disk.delete(key);
      for (const entry of put) disk.set(entry.key, structuredClone(entry));
      return { notKept: [], gone: [] };
    },
    listCollections: async () => ({ collections: [] }),
    listWorkspaceFiles: async () => ({ files: [] }),
    readWorkspaceText: async () => {
      throw new Error("missing");
    },
    createWorkspaceFile: async ({ relativePath }: { relativePath: string }) => ({
      path: relativePath,
    }),
    findDatasetCollection: async () => ({ status: "unavailable" }),
    listAutomationHolds: async () => ({ holds: [], stops: [], unreadable: false }),
  };
  const bridge = new Proxy(api, {
    get: (from, key: string) =>
      from[key] ?? (key.startsWith("on") ? listen(key) : async () => ({})),
  });
  Object.defineProperty(window, "dohcDesktop", { configurable: true, value: bridge });
  return main;
}
export type ListMain = ReturnType<typeof listMain>;

const board: CollectionTableView = {
  viewId: "board",
  name: "Board",
  kind: "board",
  groupBy: "Status",
  search: "",
  filters: [],
  sort: null,
};

/** Notices, as a person sees them: what is there now, by identity. */
export function listShell() {
  const notices = new Map<
    string,
    { words: string; retry: (() => void) | null; dismiss?(): void }
  >();
  const reports = {
    onError: vi.fn(
      (
        words: string,
        _error: unknown,
        retry: (() => void) | null = null,
        identity = words,
        _quiet?: boolean,
        dismiss?: () => void,
      ) => void notices.set(identity, { words, retry, ...(dismiss ? { dismiss } : {}) }),
    ),
    onSettled: vi.fn((identity: string) => void notices.delete(identity)),
    onNotice: vi.fn(),
  };
  return { notices, reports };
}
export type ListShell = ReturnType<typeof listShell>;

/** One place that shows the list, such as a widget or a tab. */
export function listPlace(
  shell: ListShell,
  { shows = "table" }: { shows?: "table" | "board" } = {},
): ReactNode {
  return (
    <AccountGate pending={<p>waiting for the account</p>}>
      <ConnectedTransactionalCollection
        workspaceId="home"
        datasetPath="trips/dataset.json"
        tableId="people"
        {...shell.reports}
        {...(shows === "board" ? { placementView: { value: board, change: () => {} } } : {})}
        onFormCreated={() => {}}
        onOpenFile={() => {}}
        onOpenScheduleSettings={() => {}}
      />
    </AccountGate>
  );
}
export function openListWindow(shell: ListShell, places: ReactNode) {
  openCollectionChangeShell("home", shell.reports);
  admitCollectionChanges("home");
  return render(<WorkspaceSessionProvider workspaceId="home">{places}</WorkspaceSessionProvider>);
}

/** What a person can read in the window, typing included. */
export const onScreen = (within: Element = document.body) =>
  [
    within.textContent,
    ...[...within.querySelectorAll<HTMLInputElement>("input, textarea")].map(({ value }) => value),
  ].join(" | ");

/** Turns what the board shows into plain parts. jsdom has no layout for the real one. */
export const plainBoard = {
  BoardView: (props: BoardViewProps) => (
    <div data-testid="board">
      {props.groups.map((group, index) => (
        <section key={index} aria-label={String(group.value)}>
          {group.records.map((record) => (
            <button key={record.id} onClick={() => props.onOpenRecord?.(record)}>
              {String(record.values.find((value) => value.field === "Name")?.value)}
            </button>
          ))}
          {props.groupFooter?.(group, index)}
        </section>
      ))}
      {props.onNewRecord && (
        <button onClick={() => props.onNewRecord?.("Done")}>New in Done</button>
      )}
    </div>
  ),
};

/** One place on screen, driven as a person would. */
export function listHand(place: () => Element = () => document.body) {
  const on = () => within(place() as HTMLElement);
  const grid = () => {
    const found = place().querySelector<HTMLElement>('[role="grid"]:not([aria-label="Day"])');
    if (!found) throw new Error("no table");
    return found;
  };
  const cell = (name: string, row = 0) => {
    const at = [...grid().querySelectorAll('[role="columnheader"]')].findIndex(
      (head) => head.textContent === name,
    );
    return grid().querySelectorAll<HTMLElement>(
      `[role="row"][data-index="${row}"] [role="gridcell"]`,
    )[at]!;
  };
  const input = (within_: () => Element | null) =>
    waitFor(() => {
      const found = within_()?.querySelector<HTMLInputElement>("[data-cell-editor] input");
      if (!found) throw new Error("no editor");
      return found;
    });
  const panel = () => on().getByRole("complementary");
  const hand = {
    cell,
    panel,
    /** Opens the editor of the cell the table is on, by a key. */
    openEditor: (by: string) => {
      fireEvent.keyDown(grid(), { key: by });
      return input(grid);
    },
    editorInput: () => grid().querySelector<HTMLInputElement>("[data-cell-editor] input")!,
    mark: (name: string, row = 0) =>
      cell(name, row).querySelector("[data-cell-status]")?.getAttribute("data-cell-status") ?? null,
    async editCell(name: string, row = 0) {
      fireEvent.click(cell(name, row));
      fireEvent.keyDown(grid(), { key: "F2" });
      return input(grid);
    },
    async startRow() {
      fireEvent.click(on().getAllByRole("button", { name: "New record" })[0]!);
      return input(grid);
    },
    async startPanel() {
      fireEvent.click(on().getAllByRole("button", { name: "New record" })[0]!);
      await on().findByRole("complementary");
    },
    /** Opens a field's editor in the record panel. */
    async editField(name: string) {
      // The record's own name is its heading, and opens as a plain input.
      const heading = within(panel()).queryByTitle(`Edit ${name}`);
      if (heading?.closest("[data-property]") === null) {
        fireEvent.click(heading);
        return within(panel()).findByRole<HTMLInputElement>("textbox", { name });
      }
      fireEvent.click(
        panel().querySelector(`[data-property="${name}"] [data-cell-value]`) ?? heading!,
      );
      return input(panel);
    },
    async chooseTag(option: string) {
      fireEvent.click(await on().findByRole("option", { name: option }));
    },
    async chooseFriend(friend: string) {
      const box = await waitFor(() => {
        const found = place().querySelector<HTMLElement>('fieldset[aria-label="Friend"]');
        if (!found) throw new Error("no relation editor");
        return found;
      });
      const choice = await within(box).findByRole("button", { name: friend });
      fireEvent.click(choice);
    },
    press: (name: string, at: HTMLElement = place() as HTMLElement) =>
      fireEvent.click(within(at).getAllByRole("button", { name })[0]!),
  };
  return hand;
}
export type ListHand = ReturnType<typeof listHand>;
export const type = (input: Element, value: string) =>
  fireEvent.change(input, { target: { value } });
export const key = (input: Element, name: string) => fireEvent.keyDown(input, { key: name });
export const listReady = (place: HTMLElement = document.body) =>
  waitFor(() => {
    if (!onScreen(place).includes("Bea")) throw new Error(`no list yet: ${onScreen(place)}`);
  });

const box = ["offsetHeight", "offsetWidth"] as const;
const real = box.map((side) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, side));
/** jsdom has no layout, so a table would show no rows. */
export const sizeListPages = () =>
  box.forEach((side, at) =>
    Object.defineProperty(HTMLElement.prototype, side, {
      configurable: true,
      value: [600, 1600][at],
    }),
  );
export async function resetListPages() {
  // A table that closes hands over its new row a moment later.
  await Promise.resolve();
  await Promise.resolve();
  resetWriteQueuesForTests();
  resetKeptRecordsForTests();
  resetCollectionFieldWritesForTests();
  resetAccountNoticesForTests();
  resetListAccountForTests();
  box.forEach((side, at) => {
    if (real[at]) Object.defineProperty(HTMLElement.prototype, side, real[at]);
  });
}
