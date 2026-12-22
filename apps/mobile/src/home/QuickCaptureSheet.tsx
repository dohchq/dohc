import { workspaceWords } from "@dohc/interface-words/workspace";
import { MAX_INBOX_TITLE_CHARS, validateInboxUrl } from "@dohc/workspace-contracts/inbox";
import { haptics } from "../haptics";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, StyleSheet, Text, TextInput } from "react-native";
import { TOUCH } from "../touch";
import { useAccountStores } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import { useShowing } from "../conversation/useVisible";
import { useLatest } from "../useLatest";
import {
  CAPTURE_MAX_BODY_BYTES,
  capturePayloadBytes,
  type QueuedCapture,
} from "../server/captureQueue";
import { canWriteFiles, newFileRequestId } from "../server/fileWrites";
import { useTheme } from "../theme";
import { SheetModal } from "./FileNameSheet";

const noSubscribe = () => () => {};

interface CaptureProps {
  readonly open: boolean;
  readonly draft?: QueuedCapture | null;
  readonly onClose: () => void;
}

export function QuickCaptureSheet(props: CaptureProps) {
  return useQuickCaptureSheet(props);
}

// Return the sheet itself so the canvas picker can change content inside the same native modal.
export function useQuickCaptureSheet(props: CaptureProps) {
  const { open, onClose } = props;
  const draft = open ? props.draft : null;
  const theme = useTheme();
  const { data, signIn, captureQueue } = useAccountStores();
  const { current } = useWorkspaces();
  const showing = useShowing(open);
  // A 404 stops the store even when the workspace stays selected until Retry.
  const live = useSyncExternalStore(
    open && data ? data.subscribeFeed : noSubscribe,
    () => !!(open && data?.isOpen()),
  );
  const writable =
    live &&
    signIn?.isCurrent() &&
    !!data &&
    current?.id === data.workspaceId &&
    current.role === "owner" &&
    canWriteFiles(data, current);
  const allowed = useLatest(writable);
  const [note, setNote] = useState("");
  const [title, setTitle] = useState("");
  const [link, setLink] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);

  const pending = useRef(false);
  useLayoutEffect(() => {
    pending.current = false;
    // Clear on dismissal so the next native input mounts blank and editable for autofocus.
    setNote(draft?.body ?? "");
    setTitle(draft?.title ?? "");
    setLink(draft?.url ?? "");
    setSaving(false);
    setError(
      draft?.stage === "withheld" ? workspaceWords.captureCouldntKeep : (draft?.reason ?? null),
    );
    requestId.current = draft?.stage === "withheld" ? draft.requestId : null;
  }, [open, draft]);

  if (!open) return null;

  const edit = (set: (next: string) => void) => (next: string) => {
    set(next);
    setError(null);
  };
  const fail = (message: string) => {
    setError(message);
    haptics.refused();
  };

  const submit = async () => {
    if (
      pending.current ||
      !allowed.current ||
      !data?.isOpen() ||
      !signIn?.isCurrent() ||
      (draft && draft.workspaceId !== data.workspaceId)
    )
      return;
    const stillOpen = showing();
    if (!stillOpen()) return;
    const trimmedTitle = title.trim();
    const trimmedNote = note.trim();
    const trimmedLink = link.trim();
    if (!trimmedTitle && !trimmedNote && !trimmedLink)
      return fail(workspaceWords.captureEmptyError);
    if (trimmedLink) {
      try {
        validateInboxUrl(trimmedLink);
      } catch {
        return fail(workspaceWords.captureInvalidLink);
      }
    }
    const payload = {
      workspaceId: draft?.workspaceId ?? data.workspaceId,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(trimmedNote ? { body: note } : {}),
      ...(trimmedLink ? { url: trimmedLink } : {}),
      kind: (trimmedLink ? "link" : "note") as "note" | "link",
    };
    if (
      trimmedTitle.length > MAX_INBOX_TITLE_CHARS * 2 ||
      capturePayloadBytes(payload) > CAPTURE_MAX_BODY_BYTES
    )
      return fail(workspaceWords.captureTooLarge);
    const sentId = (requestId.current ??= newFileRequestId());
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      await captureQueue.enqueue({ ...payload, requestId: sentId });
      if (draft && draft.requestId !== sentId) void captureQueue.discard(draft.requestId);
      if (!stillOpen() || !signIn.isCurrent()) return;
      requestId.current = null;
      haptics.landed();
      onClose();
    } catch {
      if (!stillOpen() || !signIn.isCurrent()) return;
      pending.current = false;
      setSaving(false);
      fail(workspaceWords.captureCouldntKeep);
    }
  };

  const inputStyle = [
    styles.input,
    { color: theme.ink, backgroundColor: theme.panel, borderColor: theme.line },
  ];

  return (
    <SheetModal
      open={open}
      title={workspaceWords.quickCapture}
      saving={saving}
      savingLabel={workspaceWords.capturing}
      actionLabel={workspaceWords.captureSave}
      dirty={
        note !== (draft?.body ?? "") ||
        title !== (draft?.title ?? "") ||
        link !== (draft?.url ?? "")
      }
      avoidKeyboard
      onClose={onClose}
      onAction={writable ? () => void submit() : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.form}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <Text style={[styles.label, { color: theme.muted }]}>
          {workspaceWords.captureNoteLabel}
        </Text>
        <TextInput
          value={note}
          onChangeText={edit(setNote)}
          placeholder={workspaceWords.captureNotePlaceholder}
          placeholderTextColor={theme.subtle}
          editable={!saving}
          autoFocus
          multiline
          textAlignVertical="top"
          accessibilityLabel={workspaceWords.captureNoteLabel}
          style={[inputStyle, styles.multiline]}
        />
        <Text style={[styles.label, { color: theme.muted }]}>
          {workspaceWords.captureTitleLabel}
        </Text>
        <TextInput
          value={title}
          onChangeText={edit(setTitle)}
          placeholder={workspaceWords.captureTitlePlaceholder}
          placeholderTextColor={theme.subtle}
          editable={!saving}
          returnKeyType="next"
          accessibilityLabel={workspaceWords.captureTitleLabel}
          style={inputStyle}
        />
        <Text style={[styles.label, { color: theme.muted }]}>
          {workspaceWords.captureLinkLabel}
        </Text>
        <TextInput
          value={link}
          onChangeText={edit(setLink)}
          placeholder={workspaceWords.captureLinkPlaceholder}
          placeholderTextColor={theme.subtle}
          editable={!saving}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          accessibilityLabel={workspaceWords.captureLinkLabel}
          style={inputStyle}
        />
        {!writable || error ? (
          <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
            {writable ? error : workspaceWords.captureUnavailable}
          </Text>
        ) : null}
      </ScrollView>
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  form: { padding: 16, gap: 10, paddingBottom: 48 },
  label: { fontSize: 13, fontWeight: "600", marginTop: 4 },
  input: {
    fontSize: 17,
    minHeight: TOUCH,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  multiline: { minHeight: 112 },
  error: { fontSize: 14, lineHeight: 20, marginTop: 4 },
});
