import { chatWords } from "@dohc/interface-words/notices";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import type { AlertReplyModule } from "../../modules/alert-reply";
import { answerRecords, answerWrite } from "../conversation/decisionAnswers";
import { isPost, takesAnswer, verifiedQuestion } from "../notices/noticeWrites";
import type { SignIn } from "../server/account";
import { isFields, listWorkspaces, text } from "../server/api";
import type { Outbox } from "../server/outbox";
import { readChats, readThread } from "../server/workspaceReads";
import { alertTarget } from "./alerts";

/** The category the relay gives an open question's alert, and the action its Reply field sends. */
export const QUESTION_CATEGORY = "dohc.question";
export const REPLY_ACTION = "reply";

/** Kept free before the reply's "Not sent" alert shows, so nothing is kept for sending after it says so. */
const MARGIN_MS = 3000;

/**
 * Sends a reply typed in a question's alert as the question's answer, through the outbox. The alert proves nothing: the
 * reply goes only once fresh reads show that this sign-in's phone may open the workspace, and that the exact message is
 * still an agent's open text question this phone hasn't answered, as a Notice's row checks. When it can't tell in time,
 * or the question is closed, a "Not sent" alert holds the reply, and a tap on it opens the question with it.
 *
 * The alert's own delivery names the write, so a reply iOS delivers twice is written once.
 */
export async function sendAlertReply(options: {
  readonly signIn: SignIn;
  readonly outbox: Outbox;
  readonly native: Pick<AlertReplyModule, "remaining" | "finish">;
  readonly generation: () => Promise<number | null>;
  readonly identifier: string;
  readonly data: unknown;
  readonly body: string;
}): Promise<void> {
  const { signIn, outbox, native, identifier, data, body } = options;
  const left = () => native.remaining(identifier) - MARGIN_MS;
  // It says so already, as after iOS suspended the app part-way.
  if (left() <= 0) return;
  const fields = isFields(data) ? data : {};
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), left());
  let kept = false;
  try {
    const { signal } = stop;
    const { workspaceId, threadId, deliveryId } = fields;
    if (!text(workspaceId, 256) || !text(threadId, 256) || !text(deliveryId, 100)) throw refused();
    const operationId = `alert-reply-${deliveryId}`;
    const keeps = () => outbox.state().records.some((each) => each.operationId === operationId);
    if (!keeps()) {
      const write = await verifiedAnswer(options, { workspaceId, threadId }, fields, signal);
      if (!write || !signIn.isCurrent() || left() <= 0) throw refused();
      await outbox.enqueue({ workspaceId, write, operationId });
    }
    kept = true;
    const stage = await settled(outbox, operationId, signal);
    // A reply that lost to another answer is still posted, as in the app.
    if (stage === "sent") return await native.finish(identifier, null);
    await native.finish(identifier, {
      title: stage === "refused" ? chatWords.replyNotSent : chatWords.replyWaiting,
      body,
      data: fields,
    });
  } catch {
    await native.finish(identifier, {
      title: kept ? chatWords.replyWaiting : chatWords.replyNotSent,
      body,
      data: kept ? fields : { ...fields, reply: body },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The answer the reply makes, or null when fresh reads don't show that the alert's exact question takes one. */
async function verifiedAnswer(
  options: Parameters<typeof sendAlertReply>[0],
  { workspaceId, threadId }: { readonly workspaceId: string; readonly threadId: string },
  data: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) {
  const { signIn, outbox } = options;
  const [generation, workspaces] = await Promise.all([
    options.generation(),
    within(signal, listWorkspaces(signIn.client)),
  ]);
  const target = alertTarget(data, generation, workspaces);
  if (!target) return null;
  const [thread, chats] = await Promise.all([
    readThread(signIn.client, workspaceId, threadId, signal),
    readChats(signIn.client, workspaceId, signal),
  ]);
  const shown = verifiedQuestion(
    { ...target, answer: true },
    { kind: "read", thread: thread.value, post: isPost(chats.value, threadId) },
  );
  if (!shown || shown.question.options.length > 0) return null;
  const account = { origin: signIn.origin, accountId: signIn.userId, workspaceId };
  const answers = answerRecords(outbox.state(), account).get(target.messageId) ?? [];
  if (!takesAnswer(shown.question, answers)) return null;
  const place = answerPlace(shown.question, (id) => shown.byId.get(id)?.parentMessageId, {
    post: shown.post,
    beside: false,
  });
  return answerWrite(place, target.messageId, options.body);
}

const refused = () => new Error("The alert's question takes no reply.");

/** `work`'s answer, unless `signal` ends first. */
const within = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Out of time.")), { once: true });
    work.then(resolve, reject);
  });

/** How the write settles, or `waiting` when it hasn't by the time `signal` ends. A saved one a read showed is gone. */
function settled(
  outbox: Outbox,
  operationId: string,
  signal: AbortSignal,
): Promise<"sent" | "refused" | "waiting"> {
  return new Promise((resolve) => {
    const end = (stage: "sent" | "refused" | "waiting") => {
      stop();
      resolve(stage);
    };
    const check = () => {
      const record = outbox.state().records.find((each) => each.operationId === operationId);
      if (!record || record.stage === "saved") return end("sent");
      if (record.stage !== "refused") return;
      const { result } = record;
      end(result?.kind === "refused" && result.reason === "already answered" ? "sent" : "refused");
    };
    const stop = outbox.subscribe(check);
    signal.addEventListener("abort", () => end("waiting"), { once: true });
    if (signal.aborted) end("waiting");
    else check();
  });
}
