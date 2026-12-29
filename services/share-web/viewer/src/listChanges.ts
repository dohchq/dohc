import { call, savedCreate } from "./collectionCall";
import {
  validDescription,
  canEdit,
  difference,
  type Observation,
  type Description,
} from "./collectionContext";
import { accountUser, namedRequest } from "./namedRecipient";

// The list changes the person submitted in a home they own, from the moment they're sent until the server confirms
// them. They live in this page's memory only: nothing is written to the browser, and no other tab knows of them.

type Stamp = {
  datasetId: string;
  tableId: string;
  revision: number;
  revisionSha256: string;
  /** The history of the list the change was made in, when the server names one. */
  history?: string;
  idempotencyKey: string;
};
export type EditRequest = Stamp & {
  recordId: string | number;
  fieldId: string;
  value: unknown;
  expectedVersion: number;
};
export type CreateRequest = Stamp & { values: Record<string, unknown> };
type Request = { kind: "edit"; request: EditRequest } | { kind: "create"; request: CreateRequest };

export type NewListChange = Request & {
  accountId: string;
  workspaceId: string;
  /** What the person sees: the list's name, the field an edit changes, and the values as text. */
  list: string;
  field?: string;
  text: string;
  /** Display names for the selected IDs when a kept relation edit is reopened. */
  relationLabels?: Readonly<Record<string, string>>;
  /** A new record may have several relation fields, each with its own labels. */
  createLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Which inputs these drafts belong to, and the names of files the person picked. */
  createFields?: string;
  createFiles?: Readonly<Record<string, string>>;
  /** What the form or editor held, to open it again as it was. */
  drafts: unknown;
};
export type ListAnswer = {
  saved?: { id?: string | number; version?: number; priorValue?: unknown };
  refused?: { code: string; message: string };
  rulesChanged?: true;
  historyChanged?: true;
};
export type ListChange = NewListChange & {
  id: string;
  /**
   * `unconfirmed`: it may have saved, and sending the identical request again is safe.
   * `refused`: the server refused the only send this key had, so it isn't saved.
   * `check`: nothing can tell any more, so only the person can.
   */
  state: "saving" | "unconfirmed" | "refused" | "check" | "saved";
  why?: { kind: "refused"; code: string; message: string } | { kind: "rules" | "history" };
  /** How many times this key was sent. */
  sends: number;
};
export type Settled = { change: ListChange; answer: ListAnswer };
type Snapshot = {
  /** Keep the identity of an open form's change while looking for its receipt. */
  checking: ReadonlySet<string>;
  changes: readonly ListChange[];
  /** The changes a list on screen already shows, on their record or form. */
  shown: ReadonlySet<string>;
  /** The page was out of view, and nobody has confirmed since whose browser this is. */
  hidden: boolean;
  /** The last check of the account got no answer. */
  checkFailed: boolean;
  /** Changes went because nobody is signed in any more. */
  deleted: boolean;
  /** Signing out: nothing more is sent. */
  paused: boolean;
};
type User = { id: string; name: string } | null;
type Checked = "same" | "other" | "failed" | "late";

const CHECK_MS = 15_000;

export class ListChanges {
  /** Hears each answer about who is signed in. */
  onUser: ((user: User) => void) | null = null;
  #snapshot: Snapshot = {
    checking: new Set(),
    changes: [],
    shown: new Set(),
    hidden: false,
    checkFailed: false,
    deleted: false,
    paused: false,
  };
  #listeners = new Set<() => void>();
  #settled = new Set<(settled: Settled) => void>();
  #observers = new Set<(workspaceId: string, datasetId: string, event: Observation) => void>();
  #blocked = new WeakMap<EditRequest, "rules" | "history">();
  #writing = new WeakSet<EditRequest>();
  #session = {};
  get session() {
    return this.#session;
  }
  onObservation(listener: (workspaceId: string, datasetId: string, event: Observation) => void) {
    this.#observers.add(listener);
    return () => void this.#observers.delete(listener);
  }
  observe(workspaceId: string, datasetId: string, event: Observation) {
    // The denial itself can turn unsent typing into a protected copy on the next render.
    if ("deniedRead" in event) {
      this.#unsure = true;
      this.#failed = false;
      // refused() replaces the earlier check for kept changes and copies. If the last
      // save just settled, replace it here before a new copy can use the old answer.
      if (this.#checking && !this.count && !this.#copies.size) {
        if (this.#away) this.#stopChecking();
        else void this.check();
      }
    }
    const changes = this.#snapshot.changes.map((change) => {
      if (
        change.kind !== "edit" ||
        change.workspaceId !== workspaceId ||
        change.accountId !== this.#account ||
        change.request.datasetId !== datasetId
      )
        return change;
      const { request } = change;
      const reason =
        "description" in event && !canEdit(event.description, request)
          ? "rules"
          : difference(request, request.tableId, event);
      if (!reason) return change;
      if (this.#blocked.get(request) !== "rules") this.#blocked.set(request, reason);
      if (this.#writing.has(request)) return change;
      return { ...change, state: "check" as const, why: { kind: this.#blocked.get(request)! } };
    });
    if (changes.some((change, i) => change !== this.#snapshot.changes[i])) this.#keep(changes);
    for (const listener of [...this.#observers]) listener(workspaceId, datasetId, event);
  }
  #tables = new Map<object, readonly string[]>();
  // A copy-only draft belongs to the page's account even when it has never been submitted.
  #copies = new Map<object, string | undefined>();
  #sends = new Map<string, AbortController>();
  #account: string | null = null;
  #checking: { controller: AbortController; answer: Promise<Checked> } | null = null;
  // Someone else may have signed in since the last answer.
  #unsure = false;
  // The page shows that another account signed in, so coming back asks again.
  #other = false;
  #leaving = false;
  // The page is out of view, where nothing shows or sends.
  #away = false;
  #failed = false;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  snapshot = () => this.#snapshot;
  onSettled(listener: (settled: Settled) => void) {
    this.#settled.add(listener);
    return () => void this.#settled.delete(listener);
  }
  get(id: string) {
    return this.#snapshot.changes.find((change) => change.id === id);
  }
  get count() {
    return this.#snapshot.changes.length;
  }
  /** A saved notice stays private until OK, but leaving cannot lose that record. */
  get unconfirmedChanges() {
    return this.#snapshot.changes.filter((change) => change.state !== "saved");
  }
  get account() {
    return this.#account;
  }
  /** `ready` said no because nobody answered, not because the account is another one. */
  get unanswered() {
    return this.#failed || this.#away;
  }
  /** A different signed-in account, distinct from an expired session. */
  get differentAccount() {
    return this.#other;
  }
  /** The page is out of view, where it asks nothing either. */
  get away() {
    return this.#away;
  }

  #set(next: Partial<Snapshot>) {
    this.#snapshot = { ...this.#snapshot, ...next };
    for (const listener of [...this.#listeners]) listener();
  }
  #keep(changes: readonly ListChange[]) {
    for (const [id, controller] of this.#sends)
      if (!changes.some((change) => change.id === id)) {
        controller.abort();
        this.#sends.delete(id);
      }
    this.#set({ changes, ...(changes.length || this.#copies.size ? {} : { checkFailed: false }) });
  }
  #update(id: string, next: Partial<ListChange>) {
    this.#keep(
      this.#snapshot.changes.map((change) =>
        change.id === id ? ({ ...change, ...next } as ListChange) : change,
      ),
    );
  }

  /** The list `table` shows these changes itself. */
  show(table: object, ids: readonly string[] | null) {
    if ((this.#tables.get(table) ?? []).join() === (ids ?? []).join()) return;
    if (ids?.length) this.#tables.set(table, ids);
    else this.#tables.delete(table);
    this.#set({ shown: new Set([...this.#tables.values()].flat()) });
  }

  // Multiple widgets can show the same records during one account check.
  protectsDelete(datasetId: string) {
    return [...this.#copies.values()].includes(datasetId);
  }
  protectCopy(deleteDatasetId?: string) {
    const copy = {};
    this.#copies.set(copy, deleteDatasetId);
    // A sibling may have invalidated a form during an existing account check.
    if (this.#unsure && !this.#away) {
      // The fresh check can fail before React registers the copy. Offer the same
      // explicit retry as when it fails after registration.
      this.#set({ hidden: true, checkFailed: this.#failed });
      if (!this.#checking && !this.#failed) void this.check();
    }
    return () => void this.#copies.delete(copy);
  }

  /** The account the page is for, as the server last named it. Another one's changes go. */
  setAccount(id: string | null, away = this.#away) {
    if (id !== this.#account) this.#session = {};
    this.#account = id;
    if (id === null) return;
    this.#stopChecking();
    this.#away = away;
    this.#other = this.#failed = false;
    this.#unsure = this.#away;
    this.#keep(this.#snapshot.changes.filter((change) => change.accountId === id));
    this.#set({ hidden: this.#away, checkFailed: false });
  }
  /** After a finished sign-out, or once another account is known to be signed in. */
  clear() {
    this.#session = {};
    this.#keep([]);
  }
  /** The server said nobody is signed in, whichever part of the page asked it. */
  signedOut() {
    this.#session = {};
    this.#stopChecking();
    const deleted = this.#snapshot.deleted || this.unconfirmedChanges.length > 0;
    this.#keep([]);
    this.#set({ deleted });
  }
  forgetDeleted() {
    if (this.#snapshot.deleted) this.#set({ deleted: false });
  }
  pause(paused: boolean) {
    this.#set({ paused });
  }

  /** The page went out of view. Whoever comes back may be someone else. */
  hide() {
    // An answer from before says nothing about who comes back.
    this.#stopChecking();
    this.#away = this.#unsure = true;
    this.#set({ hidden: true, checkFailed: false });
  }
  /** The page is in view, or in use, again. */
  back() {
    if (document.visibilityState === "hidden") return;
    this.#away = false;
    this.#failed = false;
    this.#unsure = true;
    if (this.count || this.#copies.size || this.#other) void this.check();
    else this.#set({ hidden: false });
  }

  #stopChecking() {
    this.#checking?.controller.abort();
    this.#checking = null;
  }
  /**
   * Asks the server who is signed in. Only its answer deletes a change; a check that fails deletes nothing.
   * A later check replaces this one, whose answer then counts for nothing.
   */
  check(): Promise<Checked> {
    this.#stopChecking();
    this.#unsure = true;
    const controller = new AbortController();
    const ask = async (): Promise<Checked> => {
      let user: User;
      try {
        user = accountUser(
          await namedRequest(
            "/api/account/session",
            AbortSignal.any([controller.signal, AbortSignal.timeout(CHECK_MS)]),
          ),
        );
      } catch {
        if (this.#checking?.controller !== controller) return "late";
        this.#checking = null;
        this.#failed = true;
        // Two windows can be in view at once, so this one may be someone else's by now.
        const held = !!(this.count || this.#copies.size);
        this.#set({ hidden: this.#away || held, checkFailed: held });
        return "failed";
      }
      if (this.#checking?.controller !== controller) return "late";
      this.#checking = null;
      this.#failed = false;
      const same = user !== null && user.id === this.#account;
      const deleted =
        user === null && (this.#snapshot.deleted || this.unconfirmedChanges.length > 0);
      if (!same) this.#session = {};
      if (same) this.#unsure = this.#away;
      this.#other = user !== null && !same;
      this.#keep(this.#snapshot.changes.filter((change) => change.accountId === user?.id));
      this.#set({
        hidden: this.#away || (!same && this.#copies.size > 0),
        checkFailed: false,
        // Someone else signed in learns nothing of what went.
        deleted,
      });
      this.onUser?.(user);
      return same ? "same" : "other";
    };
    const answer = ask();
    this.#checking = { controller, answer };
    if (this.#copies.size) this.#set({ hidden: true });
    return answer;
  }
  /** Whether this page's account may send now, once any doubt about who is signed in is settled. */
  async ready(): Promise<boolean> {
    while (this.#unsure && !this.#snapshot.paused) {
      if (this.#away) return false;
      const found = await (this.#checking?.answer ?? this.check());
      if (found === "failed" || found === "other") return false;
    }
    return !this.#snapshot.paused && this.#account !== null;
  }

  /**
   * Sends a new change, in place of `replaces` when the person entered that one again. Nothing goes, and nothing is
   * kept, when the account can't be confirmed, the replaced change moved on, or its record has another change here.
   * Nor when it isn't `wanted` any more, as when its list was left and its typing discarded meanwhile.
   */
  async submit(
    change: NewListChange,
    replaces?: ListChange,
    wanted = () => true,
  ): Promise<{ sent: string } | "account" | "busy" | "moved"> {
    const session = this.#session;
    if (
      !(await this.ready()) ||
      session !== this.#session ||
      change.accountId !== this.#account ||
      !wanted()
    )
      return "account";
    const { changes } = this.#snapshot;
    if (replaces?.kind === "edit") {
      const existing = this.get(replaces.id);
      if (existing?.request !== replaces.request) return "moved";
      // A retry can take ownership while the editor waits for the account check.
      if (existing.state === "saving") return "busy";
      replaces = existing;
    }
    if (
      replaces &&
      (this.get(replaces.id) !== replaces ||
        replaces.state === "saved" ||
        this.#snapshot.checking.has(replaces.id))
    )
      return "moved";
    if (
      change.kind === "edit" &&
      changes.some((each) => each !== replaces && sameRecord(each, change.request))
    )
      return "busy";
    const id = replaces?.id ?? change.request.idempotencyKey;
    const next: ListChange = { ...change, id, state: "saving", sends: 0 };
    this.#keep(
      replaces ? changes.map((each) => (each === replaces ? next : each)) : [...changes, next],
    );
    if (this.get(id)?.request === change.request && this.get(id)?.state === "saving")
      void this.#send(id);
    return { sent: id };
  }

  /**
   * Sends an unconfirmed change again, exactly as it was. `ask`, until the person `agreed`, when it names no history,
   * since nothing can then tell whether the list was restored since.
   */
  async tryAgain(id: string, agreed = false): Promise<"ask" | void> {
    const change = this.get(id);
    if (change?.state !== "unconfirmed" || this.#snapshot.paused || this.#snapshot.checking.has(id))
      return;
    // One send at a time, wherever it was pressed.
    this.#update(id, { state: "saving" });
    const { request } = change;
    const session = this.#session;
    const sameAttempt = () => this.get(id)?.request === request && this.get(id)?.state === "saving";
    const waiting = () =>
      sameAttempt() && session === this.#session && change.accountId === this.#account;
    const stop = () => {
      if (sameAttempt()) this.#update(id, { state: "unconfirmed" });
    };
    if (!(await this.ready()) || !waiting()) return stop();
    if (request.history === undefined && !agreed) {
      stop();
      return "ask";
    }
    if (request.history !== undefined || change.kind === "edit") {
      try {
        const now = await call(
          { workspaceId: change.workspaceId },
          "collection",
          { datasetId: request.datasetId },
          this.#signal(id),
          () => {
            if (!waiting()) return;
            this.observe(change.workspaceId, request.datasetId, { deniedRead: true });
            this.refused();
          },
        );
        if (!waiting()) return stop();
        if (validDescription(now, request.datasetId)) {
          this.observe(change.workspaceId, request.datasetId, {
            description: now as unknown as Description,
          });
        } else if (change.kind === "edit") return stop();
        if (!waiting()) return;
        // An earlier server can't check the history, and refuses a request that names one.
        if (request.history !== undefined && now.history === undefined) {
          if (change.kind === "create" && (await this.#lookup(change)) !== false) return;
          this.#update(id, { state: "check", why: { kind: "history" } });
          return;
        }
      } catch {
        return stop();
      }
      if (!waiting() || !(await this.ready())) return stop();
    }
    if (waiting()) void this.#send(id);
    else stop();
  }
  async #lookup(change: ListChange) {
    const { id, request } = change;
    const signal = this.#signal(id);
    this.#set({ checking: new Set(this.#snapshot.checking).add(id) });
    const saved = await savedCreate({ workspaceId: change.workspaceId }, request, signal);
    const checking = new Set(this.#snapshot.checking);
    checking.delete(id);
    this.#sends.delete(id);
    if (signal.aborted || this.get(id)?.request !== request) {
      this.#set({ checking });
      return null;
    }
    this.#snapshot = { ...this.#snapshot, checking };
    if (saved) {
      this.#update(id, { state: "saved", why: undefined });
      for (const listener of [...this.#settled]) listener({ change, answer: {} });
    } else if (saved === null) this.#update(id, { state: "unconfirmed", why: undefined });
    return saved;
  }
  async discard(id: string) {
    const change = this.get(id);
    if (!change || change.state === "saving" || this.#snapshot.checking.has(id)) return false;
    if (change.kind === "create" && (change.state === "unconfirmed" || change.state === "check")) {
      if ((await this.#lookup(change)) || this.get(id)?.request !== change.request) return false;
    }
    this.#keep(this.#snapshot.changes.filter((change) => change.id !== id));
    return true;
  }
  /** The server refused a request without saying why, so the page asks who is signed in. */
  refused = () => {
    if (this.count || this.#copies.size) void this.check();
  };

  #signal(id: string) {
    const controller = new AbortController();
    this.#sends.set(id, controller);
    return controller.signal;
  }
  async #send(id: string) {
    const change = this.get(id)!,
      { request } = change,
      signal = this.#signal(id),
      sends = change.sends + 1;
    this.#update(id, { sends });
    if (signal.aborted || this.get(id)?.request !== request || this.get(id)?.state !== "saving")
      return;
    if (change.kind === "edit") this.#writing.add(change.request);
    let answer: ListAnswer | null = null;
    try {
      answer = (await call(
        { workspaceId: change.workspaceId },
        change.kind === "edit" ? "collectionEdit" : "collectionCreate",
        request,
        signal,
        this.refused,
      )) as ListAnswer;
    } catch {
      // Without a result, the server may have saved it.
    }
    if (change.kind === "edit") this.#writing.delete(change.request);
    if (signal.aborted || this.get(id)?.request !== request) return;
    this.#sends.delete(id);
    if (answer?.rulesChanged || answer?.historyChanged)
      this.observe(change.workspaceId, request.datasetId, {
        rejected: request,
        reason: answer.rulesChanged ? "rules" : "history",
      });
    if (change.kind === "edit") {
      const blocked = this.#blocked.get(change.request);
      if (blocked) return this.#update(id, { state: "check", why: { kind: blocked } });
    }
    const tell = () => {
      for (const listener of [...this.#settled]) listener({ change, answer: answer! });
    };
    if (answer?.saved) {
      // Its list shows the saved value before the kept one goes.
      tell();
      return this.#keep(this.#snapshot.changes.filter((each) => each.id !== id));
    }
    if (
      change.kind === "create" &&
      sends > 1 &&
      (answer?.refused || answer?.rulesChanged || answer?.historyChanged)
    ) {
      if ((await this.#lookup(change)) !== false) return;
    }
    if (answer?.refused)
      this.#update(id, {
        state: sends === 1 ? "refused" : "check",
        why: { kind: "refused", ...answer.refused },
      });
    else if (answer?.rulesChanged) this.#update(id, { state: "check", why: { kind: "rules" } });
    else if (answer?.historyChanged) this.#update(id, { state: "check", why: { kind: "history" } });
    else return this.#update(id, { state: "unconfirmed" });
    tell();
  }

  /** The person just agreed to leave the page, so the browser doesn't ask them again. */
  allowLeaving() {
    this.#leaving = true;
    setTimeout(() => (this.#leaving = false), 1_000);
  }
  /** Whether the browser should ask before the page goes. */
  warns() {
    return this.unconfirmedChanges.length > 0 && !this.#leaving;
  }
}

export const sameRecord = (
  change: ListChange,
  record: { datasetId: string; tableId: string; recordId: string | number },
) =>
  change.kind === "edit" &&
  change.request.datasetId === record.datasetId &&
  change.request.tableId === record.tableId &&
  change.request.recordId === record.recordId;
