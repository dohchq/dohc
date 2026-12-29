import { chatWords } from "@dohc/interface-words/notices";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import type { AlertReply, AlertReplyModule } from "../../modules/alert-reply";
import { answerRecords, answerWrite } from "../conversation/decisionAnswers";
import { draftPlace, type DraftStore } from "../conversation/drafts";
import { isPost, takesAnswer, verifiedQuestion } from "../notices/noticeWrites";
import type { SignIn } from "../server/account";
import { isFields, listWorkspaces, text } from "../server/api";
import type { ChatWrite } from "../server/chatWrites";
import { OutboxError, type Outbox } from "../server/outbox";
import { readChats, readThread } from "../server/workspaceReads";
import { alertTarget } from "./alerts";

/** The category the relay gives an open question's alert, and the action its Reply field sends. */
export const QUESTION_CATEGORY = "dohc.question";
export const REPLY_ACTION = "reply";

/** Kept free before the reply's alert shows, so the outbox isn't asked to keep one as it shows. */
const MARGIN_MS = 3000;

/** The questions each outbox is being asked to answer. It shows a reply only once it surely keeps it. */
const asked = new WeakMap<Outbox, Set<string>>();

/** The replies each outbox is being asked to keep, which its state doesn't show until it knows whether it has. */
const keeping = new WeakMap<object, Map<string, Promise<unknown>>>();

interface Sending {
  readonly signIn: SignIn;
  readonly outbox: Outbox;
  readonly native: Pick<AlertReplyModule, "remaining" | "reword" | "finish">;
  readonly generation: () => Promise<number | null>;
  readonly reply: AlertReply;
}

/**
 * Sends a reply typed in a question's alert as the question's answer, through the outbox. The alert proves nothing: the
 * reply goes only once fresh reads show that this sign-in's phone may open the workspace, and that the exact message is
 * still an open text question its own agent asks, which this phone hasn't answered.
 *
 * iOS shows the reply's alert unless this finishes first, so the alert always says what is true if the app ends now:
 * not sent until the outbox is asked to keep the reply, maybe not sent while it does, and still sending after.
 */
export async function sendAlertReply(options: Sending): Promise<void> {
  const { signIn, outbox, native } = options;
  const { id } = options.reply;
  const left = () => native.remaining(id) - MARGIN_MS;
  const owner = ownerOf(signIn);
  const notSent = () => native.finish(id, { title: chatWords.replyNotSent, owner });
  if (left() <= 0) return notSent();
  const { workspaceId, messageId } = options.reply.data;
  const question = JSON.stringify([owner, workspaceId, messageId]);
  const answering = asked.get(outbox) ?? new Set();
  asked.set(outbox, answering);
  if (answering.has(question)) return notSent();
  answering.add(question);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), left());
  const mayAsk = () => signIn.isCurrent() && left() > 0;
  try {
    const answer = await verifiedAnswer(options, stop.signal);
    // The end of the sign-in ends its replies and their alerts.
    if (!signIn.isCurrent()) return;
    if (
      !answer ||
      !(await native.reword(id, { title: chatWords.replyMaybeSent, owner })) ||
      !mayAsk() ||
      // An answer from the chat may have entered the outbox while iOS updated the alert.
      !answer.stillOpen()
    )
      return await notSent();
    const kept = outbox.enqueue({
      workspaceId: answer.workspaceId,
      write: answer.write,
      operationId: id,
    });
    const others = keeping.get(outbox) ?? new Map<string, Promise<unknown>>();
    keeping.set(outbox, others.set(id, kept));
    await kept.finally(() => others.delete(id));
    const waiting = { title: chatWords.replyWaiting, kept: true, waiting: true, owner } as const;
    await native.reword(id, waiting);
    const stage = await settled(outbox, id, stop.signal);
    // A reply that lost to another answer is still posted, as in the app.
    if (stage === "sent") return await native.finish(id, null);
    if (!signIn.isCurrent()) return;
    if (stage === "waiting") return await native.finish(id, waiting);
    // The outbox has lost it, so its alert keeps the words.
    if (stage === "unknown")
      return await native.finish(id, { title: chatWords.replyMaybeSent, owner });
    await native.finish(id, { title: chatWords.replyNotSent, kept: true, owner });
  } catch (error) {
    if (!signIn.isCurrent()) return;
    if (!(error instanceof OutboxError && error.kind === "indeterminate")) return await notSent();
    await native.finish(id, { title: chatWords.replyMaybeSent, owner });
  } finally {
    answering.delete(question);
    clearTimeout(timer);
  }
}

/** The answer the reply makes, or null when fresh reads don't show that the alert's exact question takes one. */
async function verifiedAnswer(
  { signIn, outbox, generation, reply }: Sending,
  signal: AbortSignal,
): Promise<{
  readonly workspaceId: string;
  readonly write: ChatWrite;
  stillOpen(): boolean;
} | null> {
  const [saved, workspaces] = await Promise.all([
    generation(),
    listWorkspaces(signIn.client, signal),
  ]);
  // The other reads wait for the list, so they name only a workspace this account shows.
  const target = alertTarget(reply.data, saved, workspaces);
  if (!target) return null;
  const { workspaceId, threadId, messageId } = target;
  const [thread, chats] = await Promise.all([
    readThread(signIn.client, workspaceId, threadId, signal),
    readChats(signIn.client, workspaceId, signal),
  ]);
  const shown = verifiedQuestion(
    { ...target, answer: true },
    { kind: "read", thread: thread.value, post: isPost(chats.value, threadId) },
  );
  if (!shown) return null;
  const { question, byId, post } = shown;
  if (question.authorUserId !== signIn.userId) return null;
  if (question.options.length > 0 || question.deletedAtMs !== undefined) return null;
  const account = { origin: signIn.origin, accountId: signIn.userId, workspaceId };
  const stillOpen = () =>
    takesAnswer(question, answerRecords(outbox.state(), account).get(messageId) ?? []);
  if (!stillOpen()) return null;
  const parentOf = (id: string) => byId.get(id)?.parentMessageId;
  const place = answerPlace(question, parentOf, { post, beside: false });
  const write = answerWrite(place, messageId, reply.text);
  return write && { workspaceId, write, stillOpen };
}

/** An unsent reply's words, in its chat's draft. */
export interface RecoveredReply {
  readonly text: string;
  /** Whether they are on disk, after another try when they weren't. It never adds them again. */
  save(): Promise<boolean>;
}

/**
 * Adds an unsent reply's words to its chat's draft, with any already there. Null when the outbox keeps the reply, which
 * its chat shows, or when another account wrote it. One the outbox withholds may be in memory alone, after its first
 * commit failed, so it leaves the outbox once the draft holds its words. An alert shown before dohc ran names its registration, and this
 * rejects, having added nothing, when the phone can't read its own. It asks the server nothing. Each call that resolves
 * adds the words again, so a tap makes one.
 */
export async function recoverReply(options: {
  readonly signIn: SignIn;
  readonly outbox: Pick<Outbox, "state" | "discard">;
  readonly drafts: Pick<DraftStore, "load" | "epoch" | "edit" | "leave" | "save" | "saved">;
  readonly data: unknown;
  readonly reply: { readonly id: string; readonly text: string };
  /** The registration saved on this phone. */
  readonly generation: () => Promise<number | null>;
}): Promise<RecoveredReply | null> {
  const { signIn, outbox, drafts, data, reply, generation } = options;
  if (!isFields(data)) return null;
  // Until then it can't tell a reply that will send from one that won't.
  await keeping
    .get(outbox)
    ?.get(reply.id)
    ?.catch(() => undefined);
  const kept = () => outbox.state().records.find((each) => each.operationId === reply.id);
  const withheld = () => kept()?.withheld === true && !kept()?.attempted;
  if (kept() && !withheld()) return null;
  const { owner, workspaceId, threadId } = data;
  const own =
    owner === undefined ? data.generation === (await generation()) : owner === ownerOf(signIn);
  if (!own) return null;
  // The store saves a draft only once it has read the account's. If it can't yet, it saves this one when it has.
  await drafts.load(signIn).catch(() => undefined);
  if (!signIn.isCurrent()) return null;
  // An alert that names no chat has no draft to hold them.
  if (!text(workspaceId, 256) || !text(threadId, 256))
    return { text: reply.text, save: async () => true };
  const place = draftPlace(signIn, workspaceId, threadId, "reply");
  const holder = { place, epoch: drafts.epoch() };
  drafts.edit(holder, reply.text);
  drafts.leave(holder, withheld() ? reply.id : undefined);
  return {
    text: reply.text,
    async save() {
      if (!signIn.isCurrent()) return false;
      if (!drafts.saved(place)) await drafts.load(signIn).catch(() => undefined);
      await drafts.save();
      // Someone typing in the same chat's reply meanwhile leaves its row behind once more.
      if (!drafts.saved(place)) await drafts.save();
      if (!drafts.saved(place)) return false;
      // Kept in both places when this fails, or when the person has just sent it from its chat, which is better than in
      // neither.
      if (withheld())
        await outbox
          .discard({ kind: "record", operationId: reply.id }, { withheld: true })
          .catch(() => undefined);
      return true;
    },
  };
}

type Stage = "sent" | "refused" | "waiting" | "unknown";

/**
 * How the write settles, or `waiting` when it hasn't by the time `signal` ends. A saved one a read showed is gone. So is
 * every write while a Sign out runs, which can fail and give them back, so only a ready outbox says one is sent. One
 * that fails after deleting them leaves it `unknown`.
 */
function settled(outbox: Outbox, operationId: string, signal: AbortSignal): Promise<Stage> {
  return new Promise((resolve) => {
    const end = (stage: Stage) => {
      stop();
      resolve(stage);
    };
    const find = () => outbox.state().records.find((each) => each.operationId === operationId);
    const late = () => end(find() ? "waiting" : "unknown");
    const check = () => {
      const { status, deletion } = outbox.state();
      const record = find();
      if (!record && status !== "ready") return;
      if (!record && deletion === "failed") return end("unknown");
      if (!record || record.stage === "saved") return end("sent");
      if (record.stage !== "refused") return;
      const { result } = record;
      end(result?.kind === "refused" && result.reason === "already answered" ? "sent" : "refused");
    };
    const stop = outbox.subscribe(check);
    signal.addEventListener("abort", late, { once: true });
    check();
    if (signal.aborted) late();
  });
}

/** The account a reply's alert belongs to, as the alert names it. */
export const ownerOf = (signIn: Pick<SignIn, "origin" | "userId">) =>
  JSON.stringify([signIn.origin, signIn.userId]);

/**
 * The reply an alert of this phone's own gives back, and the write it was to be, or null for any other alert. A server
 * can put any field in the alerts it sends, so none of theirs is taken for one.
 */
export function replyOf(request: {
  readonly content: { readonly data?: unknown };
  readonly trigger: unknown;
}): { readonly id: string; readonly text: string } | null {
  const { data } = request.content;
  if (isFields(request.trigger) && request.trigger.type === "push") return null;
  if (!isFields(data) || !text(data.replyId) || !text(data.reply, Infinity)) return null;
  return { id: data.replyId, text: data.reply };
}
