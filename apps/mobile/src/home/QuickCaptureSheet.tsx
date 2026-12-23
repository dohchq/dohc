import { workspaceWords } from "@dohc/interface-words/workspace";
import { MAX_INBOX_TITLE_CHARS, validateInboxUrl } from "@dohc/workspace-contracts/inbox";
import { haptics } from "../haptics";
import { usePreventRemove, useRouter } from "expo-router";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { ScrollView, StyleSheet, Text, TextInput } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useAccountStatus, useAccountStores } from "../account/AccountProvider";
import { workspaceName } from "../chats/workspaceName";
import { useShowing } from "../conversation/useVisible";
import { Plus } from "../icons";
import { useLatest } from "../useLatest";
import {
  CAPTURE_MAX_BODY_BYTES,
  capturePayloadBytes,
  type QueuedCapture,
} from "../server/captureQueue";
import type { SignIn } from "../server/account";
import { canWriteFiles, newFileRequestId } from "../server/fileWrites";
import { askDiscardEdits } from "../confirm";
import { ENTER_MS } from "../motion";
import { sampleBuild } from "../sampleBuild";
import { SpringPressable } from "../SpringPressable";
import { useTheme } from "../theme";
import { captureFields } from "./captureFields";
import { SheetFrame, SheetModal } from "./FileNameSheet";

const noSubscribe = () => () => {};
interface Home {
  readonly id: string;
  readonly name: string;
}
/** A form as the session ended: what was typed, the home it is for, and the request ID of any try. */
interface Unsent {
  readonly note: string;
  readonly title: string;
  readonly link: string;
  readonly home: Home | null;
  readonly request: string | null;
}
const draftKey = ({ origin, userId }: Pick<SignIn, "origin" | "userId">) =>
  JSON.stringify(["capture", origin, userId]);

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
  const form = useCaptureForm(props);
  return form && <SheetModal open {...form} />;
}

/** Capture on its own, as the app icon's shortcut opens it (app/capture.tsx). */
export function CaptureScreen() {
  const router = useRouter();
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const leave = () => (router.canGoBack() ? router.back() : router.replace("/"));
  const form = useCaptureForm({ open: true, onClose: () => setLeaving(() => leave) })!;
  usePreventRemove((form.dirty || form.saving) && !leaving, ({ repeat }) => {
    if (form.saving) return;
    void askDiscardEdits().then((discard) => {
      if (discard) setLeaving(() => repeat);
    });
  });
  useEffect(() => leaving?.(), [leaving]);
  // Going back asks first when something is typed.
  return <SheetFrame {...form} onClose={leave} />;
}

type CaptureForm = Omit<ComponentProps<typeof SheetModal>, "open"> & {
  readonly dirty: boolean;
  readonly saving: boolean;
};

function useCaptureForm(props: CaptureProps): CaptureForm | null {
  const { open, onClose } = props;
  const draft = open ? props.draft : null;
  const theme = useTheme();
  const { data, signIn, captureQueue, drafts } = useAccountStores();
  const { workspaces, currentWorkspaceId, choosingWorkspace } = useAccountStatus();
  const current =
    workspaces.status === "ready"
      ? workspaces.workspaces.find((w) => w.workspaceId === currentWorkspaceId && w.showOnPhone)
      : undefined;
  const showing = useShowing(open);
  // A 404 stops the store even when the workspace stays selected until Retry.
  const live = useSyncExternalStore(
    open && data ? data.subscribeFeed : noSubscribe,
    () => !!(open && data?.isOpen()),
  );
  const [note, setNote] = useState("");
  const [title, setTitle] = useState("");
  const [link, setLink] = useState("");
  const dirty =
    note !== (draft?.body ?? "") || title !== (draft?.title ?? "") || link !== (draft?.url ?? "");
  const [details, setDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One form is one capture, under one request ID.
  const [request, setRequest] = useState<string | null>(null);
  // It stays with the home it was typed for, whichever home opens meanwhile.
  const [home, setHome] = useState<Home | null>(null);
  if (
    open &&
    current &&
    current.workspaceId !== home?.id &&
    (draft ? current.workspaceId === draft.workspaceId : !home || !(dirty || request))
  )
    setHome({ id: current.workspaceId, name: workspaceName(current) });
  const writable =
    live &&
    signIn?.isCurrent() &&
    !!data &&
    current?.workspaceId === data.workspaceId &&
    home?.id === data.workspaceId &&
    (sampleBuild || canWriteFiles(data, current));
  const allowed = useLatest(writable);
  // From a cold launch the note can be typed before the phone has read which home is open.
  const opening = workspaces.status === "loading" || choosingWorkspace;

  const unsent: Unsent = { note, title, link, home, request };
  const typed = useLatest(dirty ? JSON.stringify(unsent) : "");
  const pending = useRef(false);
  const queued = useRef(false);
  useLayoutEffect(() => {
    pending.current = false;
    queued.current = false;
    // Clear on dismissal so the next native input mounts blank and editable for autofocus.
    const kept = open && !draft && signIn ? drafts.take(draftKey(signIn)) : "";
    const start: Unsent = kept
      ? JSON.parse(kept)
      : {
          note: draft?.body ?? "",
          title: draft?.title ?? "",
          link: draft?.url ?? "",
          home: null,
          request: draft?.stage === "withheld" ? draft.requestId : null,
        };
    setNote(start.note);
    setTitle(start.title);
    setLink(start.link);
    setDetails(!!(start.title || start.link));
    setSaving(false);
    setHome(start.home);
    setError(
      draft?.stage === "withheld" ? workspaceWords.captureCouldntKeep : (draft?.reason ?? null),
    );
    setRequest(start.request);
    if (!open || draft || !signIn) return;
    const { epoch } = drafts;
    return () => {
      // The server ending the session takes the form down without asking. The same account finds its note again.
      if (!signIn.isCurrent() && !queued.current && typed.current)
        drafts.set(draftKey(signIn), typed.current, epoch);
    };
  }, [open, draft, signIn, drafts, typed]);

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
    if (pending.current || !allowed.current || !data?.isOpen() || !signIn?.isCurrent()) return;
    const stillOpen = showing();
    if (!stillOpen()) return;
    const fields = captureFields({ note, title, link });
    if (!fields) return fail(workspaceWords.captureEmptyError);
    if (fields.url) {
      try {
        validateInboxUrl(fields.url);
      } catch {
        return fail(workspaceWords.captureInvalidLink);
      }
    }
    if (
      (fields.title ?? "").length > MAX_INBOX_TITLE_CHARS * 2 ||
      capturePayloadBytes(fields) > CAPTURE_MAX_BODY_BYTES
    )
      return fail(workspaceWords.captureTooLarge);
    const requestId = request ?? newFileRequestId();
    setRequest(requestId);
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      await captureQueue.enqueue({
        ...fields,
        workspaceId: data.workspaceId,
        requestId,
        ...(draft ? { replaces: [draft.requestId] } : {}),
      });
      queued.current = true;
      // The session ended while it was being kept, and the form left it to be typed again.
      if (!stillOpen() && !draft) drafts.take(draftKey(signIn));
      if (!stillOpen() || !signIn.isCurrent()) return;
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

  return {
    title: workspaceWords.quickCapture,
    saving,
    savingLabel: workspaceWords.capturing,
    actionLabel: workspaceWords.captureSave,
    dirty,
    avoidKeyboard: true,
    onClose,
    onAction: writable ? () => void submit() : undefined,
    children: (
      <ScrollView
        contentContainerStyle={styles.form}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {home ? (
          <Text style={[styles.to, { color: theme.muted }]}>
            {workspaceWords.captureTo(home.name)}
          </Text>
        ) : null}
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
        {details ? (
          <Animated.View entering={FadeIn.duration(ENTER_MS)} style={styles.details}>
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
          </Animated.View>
        ) : (
          <SpringPressable
            onPress={() => setDetails(true)}
            disabled={saving}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.more, pressOpacity(pressed)]}
            accessibilityRole="button"
          >
            <Plus size={18} color={theme.muted} strokeWidth={2} />
            <Text style={[styles.moreText, { color: theme.muted }]}>
              {workspaceWords.captureAddDetails}
            </Text>
          </SpringPressable>
        )}
        {error || !(writable || opening) ? (
          <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
            {writable || opening ? error : workspaceWords.captureUnavailable}
          </Text>
        ) : null}
      </ScrollView>
    ),
  };
}

const styles = StyleSheet.create({
  form: { padding: 16, gap: 10, paddingBottom: 48 },
  details: { gap: 10 },
  more: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 8,
    maxWidth: "100%",
    minHeight: TOUCH,
    paddingRight: 12,
    borderRadius: 8,
    overflow: "hidden",
  },
  moreText: { fontSize: 17, flexShrink: 1 },
  to: { fontSize: 15, lineHeight: 20 },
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
