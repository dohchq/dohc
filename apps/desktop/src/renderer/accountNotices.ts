import type { CollectionValue } from "@dohc/workspace-contracts";
import { useMemo, useRef } from "react";
import type { CanvasContext } from "./canvas/types";
import { collectionChangeShell, type CollectionChangeReports } from "./collectionChangeShells";
import {
  discardCollectionFieldWrite,
  retainUnsavedCollectionRecord,
} from "./collections/recordFieldWrites";
import { accountIsOpen, holdAccountWork } from "./listAccount";
import { TextNotSavedError } from "./shell/copyDetails";
import { display, jsonValue } from "./transactionalCollectionModel";

/** Whose notices these are. A queue nobody owned gets its account later. */
export interface NoticeOwner {
  readonly account: string | null;
}
export interface ListReports extends Pick<CollectionChangeReports, "onError" | "onSettled"> {
  onNotice?: CanvasContext["notice"];
}

const posted = new Map<string, { owner: NoticeOwner; clear(): void }>();

/**
 * The way every list reports. A notice belongs to the account whose work it is about: it shows while that account's
 * lists are open, and goes with them, so nobody else reads it or presses its button.
 */
export function accountReports(owner: NoticeOwner, reports: () => ListReports): ListReports {
  const open = () => accountIsOpen(owner.account);
  const mine = (run: () => void) => () => {
    if (open()) run();
  };
  const post = (identity: string, dismissed?: () => void) => {
    const settle = reports().onSettled;
    posted.set(identity, { owner, clear: () => settle?.(identity) });
    return () => {
      posted.delete(identity);
      dismissed?.();
    };
  };
  return {
    onError(fallback, error, retry, identity = `list:${fallback}`, quiet, onDismiss) {
      if (!open()) return;
      const dismissed = post(identity, onDismiss);
      reports().onError(fallback, error, retry && mine(retry), identity, quiet, dismissed);
    },
    onSettled(identity) {
      posted.delete(identity);
      reports().onSettled?.(identity);
    },
    onNotice(message, undo, options) {
      if (!open()) return;
      const identity = options?.identity ?? `list:${message}`;
      const onDismiss = post(identity, options?.onDismiss);
      reports().onNotice?.(message, undo && mine(undo), { ...options, identity, onDismiss });
    },
  };
}

/** What a page of a list reports with: its workspace's shell where there is one, which also hears of a dismissal. */
export function useListReports(
  workspaceId: string,
  account: string | null,
  props: ListReports,
): ListReports {
  const now = useRef(props);
  now.current = props;
  return useMemo(
    () =>
      accountReports({ account }, () => ({
        ...(collectionChangeShell(workspaceId) ?? now.current),
        onNotice: now.current.onNotice,
      })),
    [workspaceId, account],
  );
}

type Typed = {
  id: number;
  account: string | null;
  show(): void;
  /** Takes it off the screen. False when the person had let go of it. */
  hide: (() => boolean) | null;
};
let typed: Typed[] = [];
let made = 0;

/**
 * Keeps what someone typed and dohc did not save where they can copy it: a notice of the workspace's shell, or
 * without one the list of unsaved Collection changes. It goes and comes back with its account.
 */
export function keepTyped(
  account: string | null,
  kept: {
    workspaceId: string;
    collection: string;
    words: string;
    values: Readonly<Record<string, CollectionValue>>;
  },
): void {
  const { workspaceId, collection, words, values } = kept;
  const show = () => {
    const shell = collectionChangeShell(workspaceId);
    if (!shell) {
      const id = retainUnsavedCollectionRecord(workspaceId, collection, values, words);
      entry.hide = () => discardCollectionFieldWrite(id);
      return;
    }
    const text = Object.entries(values)
      .map(([field, value]) => `${field}: ${display(jsonValue(value))}`)
      .join(", ");
    const message = `${words} You typed: ${text}`,
      identity = `collection-typed:${crypto.randomUUID()}`;
    let there = true;
    entry.hide = () => {
      shell.onSettled?.(identity);
      return there;
    };
    shell.onError(message, new TextNotSavedError(message, text), null, identity, false, () => {
      there = false;
    });
  };
  const entry: Typed = { id: ++made, account, show, hide: null };
  typed.push(entry);
  if (accountIsOpen(account)) show();
}

holdAccountWork({
  park(account) {
    for (const [identity, { owner, clear }] of posted) {
      if (owner.account !== account) continue;
      posted.delete(identity);
      clear();
    }
    typed = typed.filter((entry) => {
      if (entry.account !== account || !entry.hide) return true;
      const there = entry.hide();
      entry.hide = null;
      return there;
    });
  },
  claim(account) {
    for (const entry of typed) entry.account ??= account;
  },
  opened() {
    for (const entry of typed) if (accountIsOpen(entry.account) && !entry.hide) entry.show();
  },
  parked: () =>
    typed
      .filter(({ account }) => !accountIsOpen(account))
      .map(({ id }) => ({ key: `typed:${id}`, settling: false })),
});

export function resetAccountNoticesForTests(): void {
  posted.clear();
  typed = [];
}
