import type { DraftStore } from "../conversation/drafts";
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

type Queue = Pick<CaptureQueue, "state">;
type Account = Pick<SignIn, "origin" | "userId">;

const keyOf = ({ origin, userId }: Account) => JSON.stringify(["capture", origin, userId]);
const withholds = (queue: Queue, request: string | null) =>
  queue.state().items.some((item) => item.requestId === request && item.stage === "withheld");

/** Keeps a form the server's end of the session took down, for the same account's next one. */
export function keepUnsent(
  drafts: DraftStore,
  queue: Queue,
  account: Account,
  unsent: UnsentCapture,
  epoch: number,
) {
  const request = withholds(queue, unsent.request) ? unsent.request : null;
  drafts.set(keyOf(account), JSON.stringify({ ...unsent, request }), epoch);
}

/** The form kept, once. One whose try has since been saved or discarded in All work is settled, and stays gone. */
export function takeUnsent(
  drafts: DraftStore,
  queue: Queue,
  account: Account,
): UnsentCapture | null {
  const text = drafts.take(keyOf(account));
  const unsent = text ? (JSON.parse(text) as UnsentCapture) : null;
  return unsent?.request && !withholds(queue, unsent.request) ? null : unsent;
}

/** A try settled after its form went. The queue has its text now, unless it kept nothing. */
export function settleUnsent(
  drafts: DraftStore,
  queue: Queue,
  account: Account,
  request: string,
  kept: boolean,
) {
  if (kept || withholds(queue, request)) drafts.take(keyOf(account));
}
