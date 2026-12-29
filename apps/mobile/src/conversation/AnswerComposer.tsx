import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { useIsFocused } from "expo-router";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { useAccountStores } from "../account/AccountProvider";
import { ProblemLine } from "../account/ProblemLine";
import { Composer, Dock } from "./Composer";
import type { createDraftLanes } from "./drafts";
import { ReplyContext, type ReplyTo } from "./ReplyContext";

// A late native clear from a replaced field must never erase the new field's work.
function ThreadField({ onText, ...props }: ComponentProps<typeof Composer>) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <Composer
      {...props}
      onText={(text) => {
        if (mounted.current) onText?.(text);
      }}
    />
  );
}

// A replacement field would report the pending reply as a fresh edit. Only the replacement
// waits for the outbox. The field that pressed Send still takes new typing.
export function ThreadReply({
  drafts,
  onSubmit,
  ...props
}: ComponentProps<typeof Composer> & { drafts: ReturnType<typeof createDraftLanes> }) {
  const [waiting, setWaiting] = useState(() => drafts.pending("reply"));
  useEffect(() => {
    if (waiting) void waiting.then(() => setWaiting(null));
  }, [waiting]);
  return waiting ? null : <ThreadField {...props} {...drafts.composer("reply", onSubmit)} />;
}

// Mount a fresh field for each question, separate from the thread's ordinary reply.
// Only the thread decides whether it still takes an answer and where that answer goes.
export function AnswerComposer({
  draftKey,
  onSubmit,
  ...props
}: ComponentProps<typeof Composer> & {
  draftKey: string;
  replyTo: ReplyTo;
  onCancelReply(): void;
  onLayoutHeight(height: number): void;
}) {
  const { answerDrafts: drafts } = useAccountStores();
  if (!drafts) throw new Error("Answering needs a signed-in account");
  const focused = useIsFocused();
  const status = useSyncExternalStore(drafts.subscribe, drafts.state);
  useEffect(() => {
    void drafts.load();
  }, [drafts]);
  // A second screen for this question can edit its draft while this one is covered.
  const text = drafts.text(draftKey);
  const open = focused && text !== null;
  useLayoutEffect(() => (open ? drafts.openField(draftKey) : undefined), [drafts, draftKey, open]);
  if (!focused || status === "loading") return null;
  const problem =
    status === "read-failed"
      ? noticesWords.draftsUnavailable
      : drafts.damaged(draftKey)
        ? noticesWords.draftDamaged
        : text === null
          ? chatWords.answerClosed
          : null;
  if (problem) {
    return (
      <Dock onLayoutHeight={props.onLayoutHeight}>
        <ReplyContext to={props.replyTo} onCancel={props.onCancelReply} />
        <ProblemLine
          text={problem}
          onRetry={status === "read-failed" ? () => void drafts.load() : undefined}
        />
      </Dock>
    );
  }
  return (
    <ThreadField
      {...props}
      initialText={text ?? ""}
      onText={(otherText) => drafts.set(draftKey, { selection: null, otherText })}
      onSubmit={(kind, body, title) =>
        drafts.submit(draftKey, () => onSubmit(kind, body, title), body)
      }
      problem={
        props.problem ??
        (status === "save-failed"
          ? { text: noticesWords.draftNotSaved, retry: () => void drafts.save() }
          : null)
      }
    />
  );
}
