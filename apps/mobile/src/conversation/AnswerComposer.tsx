import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { useIsFocused } from "expo-router";
import { useEffect, useSyncExternalStore, type ComponentProps } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { ProblemLine } from "../account/ProblemLine";
import { useMounted } from "../useMounted";
import { Composer, Dock } from "./Composer";
import { ReplyContext, type ReplyTo } from "./ReplyContext";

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
  const mounted = useMounted();
  const status = useSyncExternalStore(drafts.subscribe, drafts.state);
  useEffect(() => {
    void drafts.load();
  }, [drafts]);
  // A second screen for this question can edit its draft while this one is covered.
  if (!focused || status === "loading") return null;
  const draft = drafts.get(draftKey);
  const problem =
    status === "read-failed"
      ? noticesWords.draftsUnavailable
      : drafts.damaged(draftKey)
        ? noticesWords.draftDamaged
        : draft?.selection || draft?.notes?.length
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
    <Composer
      {...props}
      initialText={draft?.otherText ?? ""}
      onText={(otherText) => {
        if (mounted.current) drafts.set(draftKey, { selection: null, otherText });
      }}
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
