import { collectionWords as fields } from "@dohc/interface-words/collections";
import type { SignIn } from "../server/account";
import type { CollectionRecord } from "../server/phoneCollections";
import {
  canSendDelete,
  listWriteProblem,
  type ListResult,
  type ListWrite,
  writeList,
} from "../server/receivedLists";

type Records = Extract<ListResult, { kind: "records" }>;
type Deletion = Extract<ListWrite, { operation: "collectionDelete" }>;
type Attempt = { write: Deletion; scope: string };
type Outcome = {
  sending?: boolean;
  notice?: string;
  retry?: Attempt;
};

/** One received list screen. A page grants actions until its next read starts, even a quiet read. */
export function receivedDeletion(signIn: SignIn, shareId: string) {
  let page: Records | null = null;
  let question: object | null = null;
  let outcome: Outcome | null = null;
  const listeners = new Set<() => void>();
  function show(next: Outcome | null) {
    outcome = next;
    for (const listener of listeners) listener();
  }
  function reading() {
    const hadPage = !!page;
    page = null;
    question = null;
    if (outcome?.sending) show({ notice: fields.notConfirmed, retry: outcome.retry });
    else if (hadPage) show(outcome);
  }
  function retire(history = false) {
    reading();
    if (outcome?.retry)
      show({
        notice: history
          ? fields.notConfirmed + "\n\n" + fields.historyChanged
          : fields.notConfirmed,
      });
  }
  function eligible(records: Records, attempt: Attempt, retry: boolean) {
    return (
      signIn.isCurrent() &&
      page === records &&
      page.scope === attempt.scope &&
      canSendDelete(page, attempt.write, retry)
    );
  }
  async function send(
    records: Records,
    attempt: Attempt,
    stillShown: () => boolean,
    reload: () => void,
  ) {
    const retry = !!outcome;
    if (
      (retry && outcome?.retry !== attempt) ||
      outcome?.sending ||
      !stillShown() ||
      !eligible(records, attempt, retry)
    )
      return;
    const problem = listWriteProblem(attempt.write);
    if (problem) return show({ notice: retry ? fields.notConfirmed : problem });
    const sent = { sending: true, retry: attempt };
    show(sent);
    const current = () => outcome === sent && stillShown() && eligible(records, attempt, retry);
    if (!current()) return;
    let next: Outcome | null = null;
    try {
      const answer = await writeList(signIn.client, shareId, attempt.write);
      if (answer.kind === "historyChanged")
        next = { notice: fields.notConfirmed + "\n\n" + fields.historyChanged };
      else if (answer.kind !== "saved")
        next = {
          notice: retry
            ? fields.notConfirmed
            : answer.kind === "rulesChanged"
              ? fields.rulesChanged
              : answer.code === "stale_record"
                ? fields.recordChanged
                : fields.refused(answer.message),
        };
    } catch {
      // A lost answer (including 404) can follow a commit. Require a fresh authorized page.
      next = { notice: fields.notConfirmed, retry: attempt };
    }
    if (!current()) return;
    page = null;
    show(next);
    reload();
  }
  return {
    page: () => page,
    current: (records: Records) => records === page && signIn.isCurrent(),
    reading,
    retire,
    describe(scope: string, history?: string) {
      const attempt = outcome?.retry;
      if (attempt && scope !== attempt.scope) retire(history !== attempt.write.args.history);
    },
    loaded(result: ListResult) {
      const records = result.kind === "records" ? result : null;
      if (
        outcome?.retry &&
        (!records ||
          records.scope !== outcome.retry.scope ||
          !canSendDelete(records, outcome.retry.write, true))
      )
        retire();
      page = records;
      show(outcome);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: () => outcome,
    close(seen: Outcome) {
      if (seen === outcome && !seen.sending) show(null);
    },
    retry(records: Records, seen: Outcome, stillShown: () => boolean, reload: () => void) {
      if (seen === outcome && seen.retry) return send(records, seen.retry, stillShown, reload);
    },
    async ask(
      records: Records,
      row: CollectionRecord,
      key: string,
      confirm: () => Promise<boolean>,
      stillShown: () => boolean,
      reload: () => void,
    ) {
      const { datasetId, revision, revisionSha256, history, writeRevision } = records.description;
      if (
        !history ||
        !writeRevision ||
        row.version === null ||
        question ||
        outcome ||
        !stillShown()
      )
        return;
      const attempt: Attempt = {
        scope: records.scope,
        write: {
          operation: "collectionDelete",
          writeRevision,
          args: {
            datasetId,
            revision,
            revisionSha256,
            history,
            tableId: records.table.tableId,
            recordId: row.id,
            expectedVersion: row.version,
            idempotencyKey: key,
          },
        },
      };
      if (!eligible(records, attempt, false)) return;
      question = attempt;
      const yes = await confirm();
      if (question !== attempt) return;
      question = null;
      if (yes) await send(records, attempt, stillShown, reload);
    },
  };
}
