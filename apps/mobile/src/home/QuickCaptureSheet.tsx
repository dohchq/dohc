import { canvasWords, workspaceWords } from "@dohc/interface-words/workspace";
import { MAX_INBOX_TITLE_CHARS, validateInboxUrl } from "@dohc/workspace-contracts/inbox";
import { haptics } from "../haptics";
import { useLocalSearchParams, usePreventRemove, useRouter } from "expo-router";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputInstance,
} from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { hasCamera } from "../../modules/capture-shortcut";
import { useAccountStatus, useAccountStores } from "../account/AccountProvider";
import { captureShown } from "../captureLink";
import { workspaceName } from "../chats/workspaceName";
import { useShowing } from "../conversation/useVisible";
import { ChevronDown, ImagePlus, Plus } from "../icons";
import { useLatest } from "../useLatest";
import {
  CAPTURE_MAX_BODY_BYTES,
  capturePayloadBytes,
  type QueuedCapture,
} from "../server/captureQueue";
import { newFileRequestId } from "../server/fileWrites";
import { encodeShare } from "../server/keptShares";
import { useAskDiscardEdits, choose, dismissChoices } from "../confirm";
import { ENTER_MS } from "../motion";
import { sampleBuild } from "../sampleBuild";
import { SpringPressable } from "../SpringPressable";
import { useTheme } from "../theme";
import { captureFields } from "./captureFields";
import { pickCapturePhoto } from "./capturePhoto";
import { SheetFrame, SheetModal } from "./FileNameSheet";
import type { SharedFields, SharedItem } from "./sharedText";
import {
  keepUnsent,
  settleUnsent,
  takeUnsent,
  type CaptureHome,
  type UnsentCapture,
} from "./unsentCapture";

const noSubscribe = () => () => {};
interface CaptureProps {
  readonly open: boolean;
  /** The confirmed canvas and home at the time the person opened the form. */
  readonly destination?: CaptureHome;
  readonly draft?: QueuedCapture | null;
  /** What another app shared, to start from. */
  readonly shared?: SharedItem | null;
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
  const askDiscardEdits = useAskDiscardEdits();
  const router = useRouter();
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const leave = () => {
    // Android leaves the keyboard up over the screen that comes back.
    Keyboard.dismiss();
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };
  const { sharedText, captureQueue } = useAccountStores();
  const { shared: id } = useLocalSearchParams<{ shared?: string }>();
  const [shared] = useState(() => (id ? sharedText.get(id) : null));
  useEffect(() => {
    if (shared) sharedText.hold(shared.id);
  }, [shared, sharedText]);
  // One that failed may still have gone through, so the phone may no longer hold the share as it came.
  const tried = useRef(false);
  /** What closing does with a share the phone keeps. False when the person stays, or the phone couldn't do it. */
  const askShare = async (share: SharedItem) => {
    const picked = await choose({
      options: [
        { label: workspaceWords.shareLater },
        { label: workspaceWords.shareDiscard, destructive: true },
      ],
    });
    if (picked === null) return false;
    const { request, typed } = form;
    // Left empty, it is kept as it came.
    const fields = typed.text || typed.title || typed.link ? typed : share;
    const later = picked === 0;
    const untouched = !request && !tried.current && encodeShare(fields) === encodeShare(share);
    const held = () => captureQueue.state().items.some((item) => item.requestId === request);
    try {
      // A failed Add may hold it now. It goes with that try, or comes back from it.
      if (request && held()) {
        await captureQueue.discard(
          request,
          later ? { id: share.id, payload: encodeShare(fields) } : undefined,
        );
        if (held()) throw new Error("The phone's store is held.");
        sharedText.settled(share.id);
      } else await (later ? sharedText.keep(share.id, fields) : sharedText.discard(share.id));
      return true;
    } catch {
      // Left as it came, it is on the phone already.
      if (later && untouched) return true;
      tried.current = true;
      form.fail(later ? workspaceWords.captureCouldntKeep : workspaceWords.shareCouldntDiscard);
      return false;
    }
  };
  const form = useCaptureForm({ open: true, shared, onClose: () => setLeaving(() => leave) })!;
  usePreventRemove((form.dirty || form.saving || !!shared?.kept) && !leaving, ({ repeat }) => {
    if (form.saving) return;
    void (shared?.kept ? askShare(shared) : askDiscardEdits()).then((left) => {
      if (left) setLeaving(() => repeat);
    });
  });
  useEffect(() => leaving?.(), [leaving]);
  // It can go before it has finished opening, as when the session ends.
  useEffect(() => captureShown, []);
  // Going back asks first when something is typed.
  return <SheetFrame {...form} onClose={leave} />;
}

type CaptureForm = Omit<ComponentProps<typeof SheetModal>, "open"> & {
  readonly dirty: boolean;
  readonly saving: boolean;
  /** The last try's ID, or null before one. */
  readonly request: string | null;
  readonly typed: Required<SharedFields>;
  /** Says what went wrong under the fields. */
  fail(message: string): void;
};

function useCaptureForm(props: CaptureProps): CaptureForm | null {
  const { open, onClose, destination: initial } = props;
  const draft = open ? props.draft : null;
  const shared = props.shared ?? null;
  const theme = useTheme();
  const { data, signIn, captureQueue, unsentCaptures, sharedText } = useAccountStores();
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
  const linkInput = useRef<TextInputInstance>(null);
  // A JPEG as base64, and the one the form opened with.
  const [photo, setPhoto] = useState<string | null>(null);
  const [firstPhoto, setFirstPhoto] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  // A draft's photo that couldn't be read. Add waits until it is added again or removed, so it never goes unnoticed.
  const [unread, setUnread] = useState(false);
  const picture = useMemo(() => photo && { uri: `data:image/jpeg;base64,${photo}` }, [photo]);
  const dirty =
    note !== (draft?.body ?? "") ||
    title !== (draft?.title ?? "") ||
    link !== (draft?.url ?? "") ||
    photo !== firstPhoto;
  const [details, setDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One form is one capture, under one request ID.
  const [request, setRequest] = useState<string | null>(null);
  // It stays with the home it was typed for, whichever home opens meanwhile.
  const [home, setHome] = useState<CaptureHome | null>(null);
  const [chosen, setChosen] = useState(false);
  if (
    open &&
    current &&
    !chosen &&
    !(shared?.unclaimed && !home) &&
    current.workspaceId !== home?.id &&
    (draft ? current.workspaceId === draft.workspaceId : !home || !(dirty || request || preparing))
  )
    setHome({ id: current.workspaceId, name: workspaceName(current), canvas: draft?.canvas });
  const homes =
    workspaces.status === "ready"
      ? workspaces.workspaces.filter(
          (w) => w.showOnPhone && w.canOpen && (sampleBuild || w.fileWritesAvailable),
        )
      : [];
  // The queue sends to any home. The open one also has to be answering.
  const writable =
    !!signIn?.isCurrent() &&
    homes.some((w) => w.workspaceId === home?.id) &&
    (home?.id !== currentWorkspaceId || (live && data?.workspaceId === home?.id));
  const allowed = useLatest(writable);
  // From a cold launch the note can be typed before the phone has read which home is open.
  const opening = workspaces.status === "loading" || choosingWorkspace;

  const typed = useLatest<UnsentCapture | null>(
    dirty ? { note, title, link, photo, home, request } : null,
  );
  const pending = useRef(false);
  const queued = useRef(false);
  const dismissed = useRef(false);
  const choosing = useRef(false);
  // The menu names this account's homes, so it goes with the form.
  useEffect(
    () => () => {
      if (!choosing.current) return;
      choosing.current = false;
      dismissChoices();
    },
    [open],
  );
  useLayoutEffect(() => {
    pending.current = false;
    queued.current = false;
    dismissed.current = false;
    // Clear on dismissal so the next native input mounts blank and editable for autofocus.
    const kept =
      open && !draft && !shared && signIn ? takeUnsent(unsentCaptures, captureQueue, signIn) : null;
    const start: UnsentCapture = kept ?? {
      note: draft?.body ?? shared?.text ?? "",
      title: draft?.title ?? shared?.title ?? "",
      link: draft?.url ?? shared?.link ?? "",
      photo: null,
      home: initial ?? null,
      request: draft?.stage === "withheld" ? draft.requestId : null,
    };
    setNote(start.note);
    setTitle(start.title);
    setLink(start.link);
    setPhoto(start.photo);
    setFirstPhoto(null);
    // Set before the form first shows, so Add can't go without a draft's photo.
    setPreparing(open && !!draft?.photo);
    setUnread(false);
    setDetails(!!(start.title || start.link));
    setSaving(false);
    setHome(start.home);
    setChosen(!!start.home);
    setError(
      draft?.stage === "withheld" ? workspaceWords.captureCouldntKeep : (draft?.reason ?? null),
    );
    setRequest(start.request);
    // What another app shared goes with its sign-in, as it does before a form holds it.
    if (!open || draft || shared || !signIn) return;
    const { epoch } = unsentCaptures;
    return () => {
      // A session ending or the originating canvas screen unmounting can take the form down without asking.
      if (
        (!signIn.isCurrent() || initial) &&
        !dismissed.current &&
        !queued.current &&
        typed.current
      )
        keepUnsent(unsentCaptures, captureQueue, signIn, typed.current, epoch);
    };
  }, [open, draft, shared, initial, signIn, unsentCaptures, captureQueue, typed]);

  // A draft's photo is read once its form opens. Add waits for it, so it is never left out.
  useEffect(() => {
    if (!open || !draft?.photo) return;
    let stopped = false;
    void captureQueue
      .readPhoto(draft.requestId)
      .catch(() => null)
      .then((read) => {
        if (stopped) return;
        setPhoto(read);
        setFirstPhoto(read);
        setPreparing(false);
        setUnread(read === null);
        if (read === null) setError(workspaceWords.capturePhotoLost);
      });
    return () => {
      stopped = true;
    };
  }, [open, draft, captureQueue]);

  if (!open) return null;

  // A kept share holds words alone, so Keep for later would lose a photo without a word. Its form offers none.
  const keepsWords = !!shared?.kept;
  // Unknown until the server lists its homes in this session. The photo then waits on the phone.
  const takesPhotos = homes.find((w) => w.workspaceId === home?.id)?.photoCaptureAvailable;

  const edit = (set: (next: string) => void) => (next: string) => {
    set(next);
    setError(null);
  };
  const fail = (message: string) => {
    setError(message);
    haptics.refused();
  };

  const submit = async () => {
    if (pending.current || !allowed.current || !home || !signIn?.isCurrent()) return;
    const stillOpen = showing();
    if (!stillOpen()) return;
    if (preparing) return;
    if (unread) return fail(workspaceWords.capturePhotoLost);
    if (photo && takesPhotos === false) return fail(workspaceWords.capturePhotoUnsupported);
    const fields = captureFields({ note, title, link }) ?? (photo ? { kind: "note" } : null);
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
    // Saving turns the field off, and Android then has nothing to close the keyboard by.
    Keyboard.dismiss();
    setSaving(true);
    setError(null);
    try {
      await captureQueue.enqueue({
        ...fields,
        workspaceId: home.id,
        canvas: home.canvas,
        requestId,
        ...(draft ? { replaces: [draft.requestId] } : {}),
        ...(photo ? { photo } : {}),
        ...(shared?.kept ? { share: shared.id } : {}),
      });
      queued.current = true;
      // Its row went with that commit.
      if (shared?.kept) sharedText.settled(shared.id);
      if (!stillOpen() && !draft && !shared)
        settleUnsent(unsentCaptures, captureQueue, signIn, requestId, true);
      if (!stillOpen() || !signIn.isCurrent()) return;
      haptics.landed();
      onClose();
    } catch {
      if (!stillOpen() && !draft && !shared)
        settleUnsent(unsentCaptures, captureQueue, signIn, requestId, false);
      if (!stillOpen() || !signIn.isCurrent()) return;
      pending.current = false;
      setSaving(false);
      fail(workspaceWords.captureCouldntKeep);
    }
  };

  const addPhoto = async () => {
    if (choosing.current || preparing) return;
    const stillOpen = showing();
    // Set before the menu, so the note's home stays the one it opened over.
    setPreparing(true);
    choosing.current = true;
    const picked = hasCamera
      ? await choose({
          title: workspaceWords.captureAddPhoto,
          options: [
            { label: workspaceWords.captureTakePhoto },
            { label: workspaceWords.captureChoosePhoto },
          ],
          menu: true,
        })
      : 1;
    choosing.current = false;
    if (!stillOpen()) return;
    if (picked === null || pending.current || !signIn?.isCurrent()) return setPreparing(false);
    const got = await pickCapturePhoto(picked === 0 ? "camera" : "library");
    // The picker covers the form for as long as the person likes, and the session can end meanwhile.
    if (!stillOpen() || !signIn?.isCurrent()) return;
    setPreparing(false);
    if (got.kind === "photo") {
      setPhoto(got.base64);
      setUnread(false);
      setError(null);
    } else if (got.kind === "camera-off") fail(workspaceWords.captureCameraOff);
    else if (got.kind === "too-large") fail(workspaceWords.capturePhotoTooLarge);
    else if (got.kind === "failed") fail(workspaceWords.capturePhotoFailed);
  };

  // A try already kept belongs to its home, and so does a draft.
  const canvasHome =
    initial?.canvas && homes.some((w) => w.workspaceId === initial.id) ? initial : null;
  const movable =
    !draft &&
    !request &&
    !saving &&
    homes.some((w) => canvasHome || home?.canvas || w.workspaceId !== home?.id);
  const label = (to: CaptureHome) =>
    to.canvas
      ? workspaceWords.captureToCanvas(to.canvas.title, to.name)
      : workspaceWords.captureTo(to.name);
  const chooseHome = async () => {
    const destinations: CaptureHome[] = homes.map((w) => ({
      id: w.workspaceId,
      name: workspaceName(w),
    }));
    if (canvasHome) destinations.unshift(canvasHome);
    const options = destinations.map((to) => ({
      label: canvasHome || home?.canvas ? label(to) : to.name,
      selected: to.id === home?.id && to.canvas?.objectId === home?.canvas?.objectId,
    }));
    const stillOpen = showing();
    choosing.current = true;
    const picked = await choose({
      title: workspaceWords.captureChooseHome,
      options,
      menu: true,
    });
    choosing.current = false;
    if (!stillOpen() || pending.current) return;
    const to = picked === null ? null : destinations[picked];
    if (!to) return;
    setChosen(true);
    setHome(to);
  };
  const unavailable = !writable && !opening && (home !== null || homes.length === 0);
  const destination = home
    ? label(home)
    : homes.length > 0 && shared?.unclaimed
      ? workspaceWords.captureChooseHome
      : null;

  const inputStyle = [
    styles.input,
    { color: theme.ink, backgroundColor: theme.panel, borderColor: theme.line },
  ];

  return {
    title: home?.canvas ? canvasWords.addToCanvas : workspaceWords.quickCapture,
    saving,
    savingLabel: workspaceWords.capturing,
    actionLabel: workspaceWords.captureSave,
    dirty,
    request,
    fail,
    typed: { text: note.trim() && note, title: title.trim(), link: link.trim() },
    avoidKeyboard: true,
    onClose: () => {
      dismissed.current = true;
      onClose();
    },
    onAction: writable && !preparing ? () => void submit() : undefined,
    children: (
      <ScrollView
        contentContainerStyle={styles.form}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {destination && movable ? (
          <SpringPressable
            onPress={() => void chooseHome()}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.more, pressOpacity(pressed)]}
            accessibilityRole="button"
            accessibilityHint={home ? workspaceWords.captureChooseHome : undefined}
          >
            <Text style={[styles.to, styles.choice, { color: home ? theme.muted : theme.accent }]}>
              {destination}
            </Text>
            <ChevronDown size={16} color={theme.muted} strokeWidth={2} />
          </SpringPressable>
        ) : destination ? (
          <Text style={[styles.to, { color: theme.muted }]}>{destination}</Text>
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
        {unread && !error ? (
          <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
            {workspaceWords.capturePhotoLost}
          </Text>
        ) : null}
        {picture || unread ? (
          <View style={styles.photo}>
            {picture ? (
              <Image
                source={picture}
                style={[styles.picture, { backgroundColor: theme.panel }]}
                resizeMode="cover"
                accessibilityLabel={workspaceWords.capturePhoto}
              />
            ) : null}
            <SpringPressable
              onPress={() => {
                setPhoto(null);
                setUnread(false);
                setError(null);
              }}
              disabled={saving}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.more, styles.remove, pressOpacity(pressed)]}
              accessibilityRole="button"
            >
              <Text style={[styles.moreText, { color: theme.danger }]}>
                {workspaceWords.captureRemovePhoto}
              </Text>
            </SpringPressable>
          </View>
        ) : null}
        {preparing ? (
          <ActivityIndicator style={styles.preparing} />
        ) : picture || takesPhotos === false || keepsWords ? null : (
          <SpringPressable
            onPress={() => void addPhoto()}
            disabled={saving}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.more, pressOpacity(pressed)]}
            accessibilityRole="button"
          >
            <ImagePlus size={18} color={theme.muted} strokeWidth={2} />
            <Text style={[styles.moreText, { color: theme.muted }]}>
              {workspaceWords.captureAddPhoto}
            </Text>
          </SpringPressable>
        )}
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
              onSubmitEditing={() => linkInput.current?.focus()}
              accessibilityLabel={workspaceWords.captureTitleLabel}
              style={inputStyle}
            />
            <Text style={[styles.label, { color: theme.muted }]}>
              {workspaceWords.captureLinkLabel}
            </Text>
            <TextInput
              ref={linkInput}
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
        {photo && takesPhotos === undefined && home && !error && !unavailable ? (
          <Text style={[styles.to, { color: theme.muted }]}>
            {workspaceWords.capturePhotoWaiting}
          </Text>
        ) : null}
        {error || unavailable ? (
          <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
            {unavailable ? workspaceWords.captureUnavailable : error}
          </Text>
        ) : null}
      </ScrollView>
    ),
  };
}

const styles = StyleSheet.create({
  form: { padding: 16, gap: 10, paddingBottom: 48 },
  details: { gap: 10 },
  photo: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 },
  remove: { alignSelf: "center" },
  picture: { width: 96, height: 96, borderRadius: 10 },
  preparing: { alignSelf: "flex-start", height: TOUCH },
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
  choice: { flexShrink: 1 },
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
