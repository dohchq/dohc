import type { SignIn } from "../server/account";
import type { CaptureCanvas } from "../canvas/connected/capture";
import type { CaptureQueue } from "../server/captureQueue";

export interface CaptureHome {
  readonly id: string;
  readonly name: string;
  readonly canvas?: CaptureCanvas;
}

/** A form as the session ended: what was typed, the home it is for, and the request ID of a try the queue withholds. */
export interface UnsentCapture {
  readonly note: string;
  readonly title: string;
  readonly link: string;
  readonly photo: string | null;
  readonly home: CaptureHome | null;
  readonly request: string | null;
}

type Account = Pick<SignIn, "origin" | "userId">;

const keyOf = ({ origin, userId }: Account) => JSON.stringify([origin, userId]);

/** Each account's form, in memory. `clear` moves `epoch` on, so a form from before a Sign out keeps nothing. */
export function createUnsentCaptures() {
  const forms = new Map<string, UnsentCapture & { readonly tried: string | null }>();
  const store = {
    epoch: 0,
    take(account: string): UnsentCapture | null {
      const form = forms.get(account);
      forms.delete(account);
      if (!form) return null;
      const { tried: _, ...unsent } = form;
      return unsent;
    },
    /** `tried`: the request ID of the form's last try, even one the queue hasn't answered yet. */
    set(account: string, form: UnsentCapture, tried: string | null, epoch: number) {
      if (epoch === store.epoch) forms.set(account, { ...form, tried });
    },
    /** Drops the form that made this try, and no newer one. */
    settle(account: string, tried: string) {
      if (forms.get(account)?.tried === tried) forms.delete(account);
    },
    get: (account: string) => forms.get(account),
    /** Sign out's: the forms of the accounts it deleted, or every one when null, as when it deleted the whole file. */
    clear(accounts: readonly Account[] | null) {
      store.epoch += 1;
      if (accounts) for (const account of accounts) forms.delete(keyOf(account));
      else forms.clear();
    },
  };
  return store;
}
export type UnsentCaptures = ReturnType<typeof createUnsentCaptures>;

type Queue = Pick<CaptureQueue, "state">;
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
  forms.set(keyOf(account), { ...unsent, request }, unsent.request, epoch);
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

/** How many captures Sign out deletes with the account's form. One the queue holds, or has settled, isn't the form's. */
export const countUnsent = (forms: UnsentCaptures, account: Account) => {
  const form = forms.get(keyOf(account));
  return form && form.request === null ? 1 : 0;
};

/** A try settled after its form went. The queue has its text now, unless it kept nothing. */
export function settleUnsent(
  forms: UnsentCaptures,
  queue: Queue,
  account: Account,
  request: string,
  kept: boolean,
) {
  if (kept || withholds(queue, request)) forms.settle(keyOf(account), request);
}
