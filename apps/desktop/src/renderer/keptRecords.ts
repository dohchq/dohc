import type { DatasetOperation } from "@dohc/security-contract/dataset";
import { useEffect, useRef, useState } from "react";
import { KeptWork } from "./keptWork";
import type { Typed } from "./transactionalWriteQueue";

/** A new record with changes that dohc has not created. */
export interface KeptRecord {
  operation: DatasetOperation;
  draft: Record<string, Typed>;
}
// By workspace, Collection and table, for each account.
const store = new KeptWork<KeptRecord>();
export const hasKeptRecordDraft = (workspaceId: string): boolean => store.inWorkspace(workspaceId);
export const resetKeptRecordsForTests = (): void => store.clear();

/**
 * The new records an earlier page of the table held when it closed without asking, as when another file opens in
 * its tab or its account leaves. The page that opens next takes them all, shows one after another, and puts back
 * those it still holds. `desk`: whose they are. `open`: the one in the panel now, or null where there is nothing
 * to keep of it. Asked for with `untouched`, it gives one with no changes too.
 */
export function useKeptRecords(
  desk: { readonly scope: string; readonly account: string | null; readonly copy: boolean } | null,
  open: (untouched: boolean) => KeptRecord | null,
) {
  const now = useRef(open);
  now.current = open;
  const [kept] = useState(() => {
    let waiting: KeptRecord[] = [];
    let closed = false;
    let left: KeptRecord | null = null;
    const put = (...records: KeptRecord[]) => {
      if (desk) store.put(desk.scope, desk.account, records);
    };
    return {
      any: () => waiting.length > 0,
      next: () => waiting.shift() ?? null,
      keep(record: KeptRecord) {
        if (closed) put(record);
        else waiting.push(record);
      },
      /** Text an editor of the open record gave up as the page went. */
      add(fieldId: string, typed: Typed) {
        if (!left) {
          left = now.current(true);
          if (!left) return;
          put(left);
        }
        left.draft[fieldId] = typed;
      },
      start() {
        closed = false;
        left = null;
        // Read and taken in one step, as another place may open the table in the same commit. A signed-out copy is
        // nobody's desk.
        // A pin has no new-record editor. Leave those drafts for the next list.
        waiting = !desk || desk.copy ? [] : store.take(desk.scope, desk.account);
        return () => {
          closed = true;
          if (!left) {
            left = now.current(false);
            if (left) put(left);
          }
          put(...waiting);
        };
      },
    };
  });
  useEffect(() => kept.start(), [kept]);
  return kept;
}
