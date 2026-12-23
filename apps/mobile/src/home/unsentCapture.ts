import type { SignIn } from "../server/account";
import type { CaptureQueue } from "../server/captureQueue";

export interface CaptureHome {
  readonly id: string;
  readonly name: string;
}

/** A form as the session ended: what was typed, the home it is for, and the request ID of a try the queue withholds. */
export interface UnsentCapture {
  readonly note: string;
  readonly title: string;
  readonly link: string;
  readonly home: CaptureHome | null;
  readonly request: string | null;
}

/** Each account's form, in memory. `clear` moves `epoch` on, so a form from before a Sign out keeps nothing. */
export function createUnsentCaptures() {
  const forms = new Map<string, UnsentCapture>();
  const store = {
    epoch: 0,
    take(account: string) {
      const form = forms.get(account) ?? null;
      forms.delete(account);
      return form;
    },
    set(account: string, form: UnsentCapture, epoch: number) {
      if (epoch === store.epoch) forms.set(account, form);
    },
    clear() {
      store.epoch += 1;
      forms.clear();
    },
  };
  return store;
}
export type UnsentCaptures = ReturnType<typeof createUnsentCaptures>;

type Queue = Pick<CaptureQueue, "state">;
type Account = Pick<SignIn, "origin" | "userId">;

const keyOf = ({ origin, userId }: Account) => JSON.stringify([origin, userId]);
const withholds = (queue: Queue, request: string | null) =>
  queue.state().items.some((item) => item.requestId === request && item.stage === "withheld");

/** Keeps a form the server's end of the session took down, for the same account's next one. */
export function keepUnsent(
  forms: UnsentCaptures,
  queue: Queue,
  account: Account,
  unsent: UnsentCapture,
  epoch: number,
) {
  const request = withholds(queue, unsent.request) ? unsent.request : null;
  forms.set(keyOf(account), { ...unsent, request }, epoch);
}

/** The form kept, once. One whose try has since been saved or discarded in All work is settled, and stays gone. */
export function takeUnsent(
  forms: UnsentCaptures,
  queue: Queue,
  account: Account,
): UnsentCapture | null {
  const unsent = forms.take(keyOf(account));
  return unsent?.request && !withholds(queue, unsent.request) ? null : unsent;
}

/** A try settled after its form went. The queue has its text now, unless it kept nothing. */
export function settleUnsent(
  forms: UnsentCaptures,
  queue: Queue,
  account: Account,
  request: string,
  kept: boolean,
) {
  if (kept || withholds(queue, request)) forms.take(keyOf(account));
}
