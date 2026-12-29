import { useMounted } from "../useMounted";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { haptics } from "../haptics";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useHoldsLinks } from "../captureLink";
import { useBackCloses } from "../backCloses";
import type { PhoneWorkspace } from "../chats/types";
import { useAskDiscardEdits, choose, confirm } from "../confirm";
import { useHideToast, useShowToast } from "../notices/Toast";
import { shownProblem } from "../server/client";
import {
  buildTargetPath,
  editableStem,
  fileExtension,
  fileWriteOperations,
  fileWriteRefusalText,
  newFileRequestId,
  parentFolder,
} from "../server/fileWrites";
import { views, type WorkspaceData } from "../server/workspaceData";
import { useTheme } from "../theme";
import { useAccessibilityTextSize } from "../textScale";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useFailureReport, useProblemText } from "../workspace/useView";
import { SpringPressable } from "../SpringPressable";
import { beginRestore, tellRestoreEnded } from "./restores";

export interface FileTarget {
  readonly path: string;
  readonly objectId: string;
  readonly guard?: () => boolean;
  /** A late editor report can still stop the change after the initial guard. */
  readonly before?: () => Promise<void | boolean>;
  readonly onDone?: (path: string) => void;
  /** Release a mounted screen whose old path is gone without navigating it. */
  readonly onDoneInBackground?: () => void;
  readonly onRestored?: (path: string) => void;
  readonly onCancel?: () => void;
}

type SheetState =
  | { readonly mode: "create"; readonly onCreated: (path: string) => void }
  | ({ readonly mode: "rename"; readonly initialPath: string } & FileTarget);

const undoDeleteToast = (path: string, deleteMomentId: string) =>
  `deleted:${path}:${deleteMomentId}`;

export function useFileLifecycle(
  workspace: Pick<PhoneWorkspace, "name" | "deletedFilesAvailable"> | null | undefined,
) {
  const workspaceName = workspace?.name ?? "";
  const listsDeleted = workspace?.deletedFilesAvailable === true;
  const inDeletedList = useCallback(
    (path: string) => listsDeleted && /\.md$/iu.test(path),
    [listsDeleted],
  );
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const showToast = useShowToast();
  const hideToast = useHideToast();
  const { report: reportFailure, clear } = useFailureReport(data);
  const problemText = useProblemText();
  const focused = useIsFocused();
  const [sheetState, setSheet] = useState<SheetState | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const mountedRef = useMounted();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  // Read by the action callbacks, so starting or finishing a delete keeps their identity and every Home row's props.
  const deletingRef = useRef(deletingPath);
  deletingRef.current = deletingPath;
  const alive = useCallback(
    (active: WorkspaceData) => signIn.isCurrent() && active.isOpen(),
    [signIn],
  );
  const errorText = useCallback(
    (error: unknown, fallback: string) => {
      const problem = shownProblem(error);
      return problem ? problemText(problem) : fallback;
    },
    [problemText],
  );

  // A retry may finish after another sheet opened or the name changed.
  const currentRequest = useRef<string | null>(null);
  const currentSheet = useRef<SheetState | null>(null);
  const setSheetState = useCallback((next: SheetState | null) => {
    currentRequest.current = null;
    currentSheet.current = next;
    setSheet(next);
  }, []);
  useEffect(() => setSheetState(null), [data?.instance, setSheetState]);

  const runCreate = useCallback(
    async (
      active: WorkspaceData,
      targetPath: string,
      requestId: string,
      onCreated: ((path: string) => void) | undefined,
      fromSheet: boolean,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
      const noticeId = `create:${targetPath}`;
      try {
        const result = await fileWriteOperations(signIn.client, active.workspaceId).createPage({
          path: targetPath,
          requestId,
        });
        if (!alive(active)) return { ok: true };
        if (!result.ok) {
          const msg = fileWriteRefusalText(result.refusal);
          if (!fromSheet) reportFailure(noticeId, documentWords.couldntCreate, msg);
          return { ok: false, error: msg };
        }
        clear(noticeId);
        active.invalidate(views.files);
        active.invalidate(views.page(result.path), true);
        if (mountedRef.current && (!currentSheet.current || currentRequest.current === requestId)) {
          setSheetState(null);
          if (focusedRef.current) onCreated?.(result.path);
        }
        return { ok: true };
      } catch (error) {
        if (!alive(active)) return { ok: true };
        const msg = errorText(error, documentWords.couldntCreate);
        reportFailure(noticeId, documentWords.couldntCreate, msg, () => {
          if (!alive(active)) return;
          void runCreate(
            active,
            targetPath,
            requestId,
            mountedRef.current ? onCreated : undefined,
            false,
          );
        });
        return { ok: false, error: msg };
      }
    },
    [alive, errorText, clear, reportFailure, signIn],
  );

  const runRename = useCallback(
    async (
      active: WorkspaceData,
      target: FileTarget,
      targetPath: string,
      requestId: string,
      fromSheet: boolean,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
      const noticeId = `rename:${target.path}`;
      if (mountedRef.current && target.guard?.())
        return { ok: false, error: documentWords.couldntRename };
      try {
        if (mountedRef.current && (await target.before?.()) === false)
          return { ok: false, error: documentWords.couldntRename };
        if (!alive(active)) return { ok: true };
        const result = await fileWriteOperations(signIn.client, active.workspaceId).renameFile({
          fromPath: target.path,
          toPath: targetPath,
          expectedObjectId: target.objectId,
          requestId,
        });
        if (!alive(active)) return { ok: true };
        if (!result.ok) {
          const msg = fileWriteRefusalText(result.refusal);
          if (!fromSheet) {
            reportFailure(noticeId, documentWords.couldntRename, msg);
            if (mountedRef.current) target.onCancel?.();
          }
          return { ok: false, error: msg };
        }
        clear(noticeId);
        active.invalidate(views.files);
        const view = fileExtension(target.path) === ".excalidraw" ? views.sketch : views.page;
        active.invalidate(view(target.path), true);
        active.invalidate(view(result.path), true);
        if (!mountedRef.current) return { ok: true };
        const sheet = currentSheet.current;
        if (!sheet || currentRequest.current === requestId) {
          setSheetState(null);
          if (focusedRef.current) target.onDone?.(result.path);
          else target.onDoneInBackground?.();
        } else if (sheet.mode === "rename" && sheet === target) {
          // The name changed during the write. Keep the draft, but rename the file where it now lives.
          setSheetState({ ...sheet, path: result.path, objectId: result.objectId });
        }
        return { ok: true };
      } catch (error) {
        if (!alive(active)) return { ok: true };
        if (!fromSheet && mountedRef.current) target.onCancel?.();
        const msg = errorText(error, documentWords.couldntRename);
        reportFailure(noticeId, documentWords.couldntRename, msg, () => {
          if (!alive(active)) return;
          void runRename(
            active,
            mountedRef.current ? target : { path: target.path, objectId: target.objectId },
            targetPath,
            requestId,
            false,
          );
        });
        return { ok: false, error: msg };
      }
    },
    [alive, errorText, clear, reportFailure, signIn],
  );

  const runRestore = useCallback(
    async (
      active: WorkspaceData,
      target: Pick<FileTarget, "path" | "objectId" | "onRestored">,
      deleteMomentId: string,
    ): Promise<void> => {
      const restore = alive(active) ? beginRestore(deleteMomentId) : null;
      if (!restore) return;
      const { workspaceId } = active;
      const { path } = target;
      const fileName = target.path.split("/").pop() ?? target.path;
      const noticeId = `restore:${target.path}:${deleteMomentId}`;
      try {
        const res = await fileWriteOperations(signIn.client, active.workspaceId).restoreDeletedFile(
          {
            path: target.path,
            objectId: target.objectId,
            deleteMomentId,
            requestId: restore.requestId,
          },
        );
        if (!alive(active)) return;
        if (!res.ok) {
          const { refusal } = res;
          if (refusal === "path-exists" || refusal === "restore-unavailable") {
            hideToast(undoDeleteToast(path, deleteMomentId));
            tellRestoreEnded({ workspaceId, path, deleteMomentId, outcome: refusal });
          }
          reportFailure(
            noticeId,
            confirmWords.couldntRestore(fileName),
            fileWriteRefusalText(refusal),
            // Where no list has the file, this is the only way back once the name is free again.
            refusal === "live-active" || (refusal === "path-exists" && !inDeletedList(path))
              ? () => void runRestore(active, target, deleteMomentId)
              : undefined,
          );
          return;
        }
        clear(noticeId);
        active.invalidate(views.files);
        active.invalidate(views.page(target.path), true);
        active.invalidate(views.documentCollections);
        if (mountedRef.current) target.onRestored?.(target.path);
        tellRestoreEnded({ workspaceId, path, deleteMomentId, outcome: "restored" });
        hideToast(undoDeleteToast(path, deleteMomentId));
        showToast({
          id: `restored:${target.path}:${deleteMomentId}`,
          tone: "success",
          title: confirmWords.restoredFile(fileName),
        });
      } catch (error) {
        if (!alive(active)) return;
        reportFailure(
          noticeId,
          confirmWords.couldntRestore(fileName),
          errorText(error, confirmWords.couldntRestore(fileName)),
          () => void runRestore(active, target, deleteMomentId),
        );
      } finally {
        restore.end();
      }
    },
    [alive, errorText, hideToast, inDeletedList, clear, reportFailure, showToast, signIn],
  );

  const runDelete = useCallback(
    async (active: WorkspaceData, target: FileTarget, requestId: string) => {
      if (mountedRef.current && target.guard?.()) return;
      if (mountedRef.current) setDeletingPath(target.path);
      const noticeId = `delete:${target.path}`;
      try {
        if (mountedRef.current && (await target.before?.()) === false) return;
        if (!alive(active)) return;
        const result = await fileWriteOperations(signIn.client, active.workspaceId).deleteFile({
          path: target.path,
          expectedObjectId: target.objectId,
          requestId,
        });
        if (!alive(active)) return;
        if (!result.ok) {
          reportFailure(
            noticeId,
            documentWords.couldntDelete,
            fileWriteRefusalText(result.refusal),
          );
          if (mountedRef.current) target.onCancel?.();
          return;
        }
        clear(noticeId);
        active.invalidate(views.files);
        active.invalidate(views.page(target.path), true);
        if (mountedRef.current) {
          if (focusedRef.current) target.onDone?.(target.path);
          else target.onDoneInBackground?.();
        }
        if (result.deleteMomentId) {
          const deleteMomentId = result.deleteMomentId;
          const fileName = target.path.split("/").pop() ?? target.path;
          showToast({
            id: undoDeleteToast(target.path, deleteMomentId),
            tone: "success",
            title: confirmWords.deletedFile(fileName),
            holdsUndo: true,
            workspaceId: active.workspaceId,
            action: {
              label: confirmWords.undo,
              onPress: () => void runRestore(active, target, deleteMomentId),
            },
          });
        }
      } catch (error) {
        if (!alive(active)) return;
        if (mountedRef.current) target.onCancel?.();
        reportFailure(
          noticeId,
          documentWords.couldntDelete,
          errorText(error, documentWords.couldntDelete),
          () => {
            if (!alive(active)) return;
            void runDelete(
              active,
              mountedRef.current ? target : { path: target.path, objectId: target.objectId },
              requestId,
            );
          },
        );
      } finally {
        if (mountedRef.current) setDeletingPath((cur) => (cur === target.path ? null : cur));
      }
    },
    [alive, errorText, hideToast, clear, reportFailure, runRestore, showToast, signIn],
  );

  const confirmDelete = useCallback(
    (target: FileTarget) => {
      if (!data || deletingRef.current !== null) return;
      const active = data;
      void confirm({
        title: confirmWords.deleteFilesTitle([target.path]),
        message: inDeletedList(target.path)
          ? confirmWords.deletePageBody(workspaceName)
          : confirmWords.deleteFilesBody(1, workspaceName),
        confirm: confirmWords.delete,
        destructive: true,
      }).then((ok) => {
        if (ok && alive(active)) void runDelete(active, target, newFileRequestId());
      });
    },
    [alive, data, inDeletedList, runDelete, workspaceName],
  );

  const openCreate = useCallback(
    (onCreated: (path: string) => void) => setSheetState({ mode: "create", onCreated }),
    [setSheetState],
  );
  const openRename = useCallback(
    (target: FileTarget) => setSheetState({ mode: "rename", initialPath: target.path, ...target }),
    [setSheetState],
  );
  const openActions = useCallback(
    (
      target: Omit<FileTarget, "onDone" | "onRestored"> & {
        readonly title: string;
        readonly onRenamed?: (path: string) => void;
        readonly onDeleted?: () => void;
      },
    ) => {
      if (deletingRef.current !== null) return;
      void choose({
        title: target.title,
        options: [
          { label: documentWords.rename },
          { label: confirmWords.delete, destructive: true },
        ],
      }).then((chosen) => {
        if (chosen === null || target.guard?.()) return;
        const { title: _, onRenamed, onDeleted, ...shared } = target;
        if (chosen === 0) openRename({ ...shared, onDone: onRenamed });
        else if (chosen === 1) confirmDelete({ ...shared, onDone: onDeleted });
      });
    },
    [confirmDelete, openRename],
  );

  const sheet = (
    <NameSheet
      currentRequest={currentRequest}
      open={sheetState !== null}
      title={sheetState?.mode === "rename" ? documentWords.renameTitle : documentWords.newPageTitle}
      savingLabel={sheetState?.mode === "rename" ? documentWords.saving : documentWords.creating}
      actionLabel={sheetState?.mode === "rename" ? documentWords.save : documentWords.create}
      placeholder={documentWords.namePlaceholder}
      savingNote={documentWords.coldCopyNote}
      validate={(name) => {
        const rename = sheetState?.mode === "rename" ? sheetState : null;
        const result = buildTargetPath(
          rename ? parentFolder(rename.path) : "",
          name,
          rename ? fileExtension(rename.path) : ".md",
        );
        return result.ok ? { ok: true, value: result.path } : result;
      }}
      initialPath={sheetState?.mode === "rename" ? sheetState.initialPath : undefined}
      currentPath={sheetState?.mode === "rename" ? sheetState.path : undefined}
      onClose={() => {
        const prev = sheetState;
        setSheetState(null);
        if (prev?.mode === "rename") {
          if (prev.path === prev.initialPath) prev.onCancel?.();
          else if (focusedRef.current) prev.onDone?.(prev.path);
          else if (prev.onDoneInBackground) prev.onDoneInBackground();
          else prev.onCancel?.();
        }
      }}
      onSubmit={async (targetPath, requestId) => {
        if (!data || !sheetState) return { ok: false, error: documentWords.couldntCreate };
        return sheetState.mode === "create"
          ? await runCreate(data, targetPath, requestId, sheetState.onCreated, true)
          : await runRename(data, sheetState, targetPath, requestId, true);
      }}
    />
  );

  return {
    sheet,
    openCreate,
    openRename,
    confirmDelete,
    openActions,
    deletingPath,
    restore: runRestore,
  };
}

interface SheetFrameProps {
  readonly title: string;
  readonly closeLabel?: string;
  readonly saving?: boolean;
  readonly allowDismissWhileSaving?: boolean;
  readonly savingLabel?: string;
  readonly actionLabel?: string;
  readonly closeDisabled?: boolean;
  readonly actionDisabled?: boolean;
  readonly hideCancel?: boolean;
  readonly onClose: () => void;
  readonly onAction?: () => void;
  readonly avoidKeyboard?: boolean;
  readonly children: ReactNode;
}

const canDismiss = (
  props: Pick<SheetFrameProps, "saving" | "allowDismissWhileSaving" | "closeDisabled">,
) => !props.closeDisabled && (props.saving !== true || props.allowDismissWhileSaving === true);

export function SheetModal(
  props: SheetFrameProps & {
    readonly open: boolean;
    /** Holds typed work, so a swipe, Back or Cancel asks before closing. */
    readonly dirty?: boolean;
    readonly onShow?: () => void;
  },
) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const askDiscardEdits = useAskDiscardEdits(props.open);
  const close = () => {
    if (!canDismiss(props)) return;
    if (!props.dirty || props.saving) return props.onClose();
    void askDiscardEdits().then((discard) => {
      if (discard) props.onClose();
    });
  };
  useBackCloses(props.open, close);
  useHoldsLinks(props.open);
  return (
    <Modal
      visible={props.open}
      animationType={reduced ? "none" : "slide"}
      presentationStyle="pageSheet"
      statusBarTranslucent
      navigationBarTranslucent
      backdropColor={theme.bg}
      onShow={props.onShow}
      onRequestClose={close}
    >
      {props.open ? <SheetFrame {...props} onClose={close} /> : null}
    </Modal>
  );
}

/** A sheet's bar, with Cancel and its action, over its content. SheetModal and a modal screen both draw it. */
export function SheetFrame(props: SheetFrameProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const dismissible = canDismiss(props);
  const roomy = useAccessibilityTextSize();
  const title = (
    <Text
      accessibilityRole="header"
      style={[styles.title, roomy ? styles.ownLine : styles.inline, { color: theme.ink }]}
      numberOfLines={1}
    >
      {props.title}
    </Text>
  );
  return (
    <View
      style={[
        styles.sheet,
        {
          backgroundColor: theme.bg,
          paddingTop: Platform.OS === "ios" ? 8 : insets.top + 8,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <View style={[styles.header, { borderColor: theme.line }]}>
        <View style={styles.actions}>
          {props.hideCancel ? (
            <View style={styles.side} />
          ) : (
            <SpringPressable
              onPress={props.onClose}
              disabled={!dismissible}
              accessibilityState={{ disabled: !dismissible }}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.btn, styles.side, pressOpacity(pressed)]}
              accessibilityRole="button"
            >
              <Text style={[styles.btnText, { color: !dismissible ? theme.subtle : theme.ink }]}>
                {props.closeLabel ?? confirmWords.cancel}
              </Text>
            </SpringPressable>
          )}
          {roomy ? null : title}
          {props.saving ? (
            <View style={[styles.btn, styles.side, styles.right]}>
              <ActivityIndicator accessibilityLabel={props.savingLabel} />
            </View>
          ) : props.actionLabel && props.onAction ? (
            <SpringPressable
              disabled={props.actionDisabled}
              accessibilityState={{ disabled: props.actionDisabled }}
              onPress={props.onAction}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                styles.btn,
                styles.side,
                styles.right,
                pressOpacity(pressed),
              ]}
              accessibilityRole="button"
            >
              <Text
                style={[
                  styles.btnText,
                  styles.strong,
                  { color: props.actionDisabled ? theme.subtle : theme.ink },
                ]}
              >
                {props.actionLabel}
              </Text>
            </SpringPressable>
          ) : (
            <View style={styles.side} />
          )}
        </View>
        {roomy ? title : null}
      </View>
      {props.avoidKeyboard && Platform.OS === "android" ? (
        <KeyboardAvoidingView style={styles.sheet} behavior="padding" automaticOffset>
          {props.children}
        </KeyboardAvoidingView>
      ) : (
        props.children
      )}
    </View>
  );
}

export function NameSheet(props: {
  readonly currentRequest: { current: string | null };
  readonly open: boolean;
  readonly title: string;
  readonly savingLabel: string;
  readonly savingNote?: string;
  readonly actionLabel: string;
  readonly placeholder: string;
  readonly validate: (name: string) => { ok: true; value: string } | { ok: false; error: string };
  readonly initialPath?: string;
  readonly currentPath?: string;
  readonly onClose: () => void;
  readonly onSubmit: (
    targetPath: string,
    requestId: string,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
}) {
  const {
    open,
    title,
    initialPath,
    currentPath,
    onClose,
    onSubmit,
    savingLabel,
    savingNote,
    actionLabel,
    placeholder,
    validate,
  } = props;
  const theme = useTheme();
  const [name, setName] = useState(initialPath ? editableStem(initialPath) : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = props.currentRequest;
  // A queued text change can invalidate the draft's retry ID while its save is still running.
  const inFlight = useRef<string | null>(null);
  const mounted = useMounted();
  useEffect(() => {
    inFlight.current = null;
    setName(initialPath ? editableStem(initialPath) : "");
    setSaving(false);
    setError(null);
    requestId.current = null;
  }, [open, initialPath, requestId]);

  const submit = async () => {
    if (inFlight.current !== null) return;
    const built = validate(name);
    if (!built.ok) {
      setError(built.error);
      haptics.refused();
      return;
    }
    if (built.value === currentPath) return onClose();
    requestId.current ??= newFileRequestId();
    const submitted = requestId.current;
    inFlight.current = submitted;
    setSaving(true);
    setError(null);
    const answer = await onSubmit(built.value, submitted);
    if (!mounted.current || submitted !== inFlight.current) return;
    inFlight.current = null;
    setSaving(false);
    if (submitted !== requestId.current) return;
    if (answer.ok) requestId.current = null;
    else {
      setError(answer.error);
      haptics.refused();
    }
  };

  return (
    <SheetModal
      open={open}
      title={title}
      saving={saving}
      savingLabel={savingLabel}
      actionLabel={actionLabel}
      dirty={name !== (currentPath ? editableStem(currentPath) : "")}
      avoidKeyboard
      onClose={onClose}
      onAction={() => void submit()}
    >
      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <TextInput
          value={name}
          onChangeText={(next) => {
            setName(next);
            setError(null);
            requestId.current = null;
          }}
          placeholder={placeholder}
          placeholderTextColor={theme.subtle}
          editable={!saving}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          accessibilityLabel={title}
          style={[
            styles.input,
            {
              color: theme.ink,
              backgroundColor: theme.panel,
              borderColor: error ? theme.danger : theme.line,
            },
          ]}
        />
        {saving && savingNote ? (
          <Text style={[styles.note, { color: theme.muted }]}>
            {savingLabel} {savingNote}
          </Text>
        ) : null}
        {error ? (
          <Text style={[styles.note, { color: theme.danger }]} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 52,
  },
  side: { minWidth: 84, flexShrink: 1 },
  right: { alignItems: "flex-end" },
  btn: {
    minHeight: TOUCH,
    justifyContent: "center",
    paddingHorizontal: 12,
    borderRadius: 8,
    overflow: "hidden",
  },
  btnText: { fontSize: 17 },
  strong: { fontWeight: "600" },
  title: { textAlign: "center", fontSize: 17, fontWeight: "600" },
  inline: { flex: 1 },
  ownLine: { paddingHorizontal: 8, paddingBottom: 8 },
  body: { padding: 16, gap: 12 },
  input: {
    fontSize: 17,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  note: { fontSize: 14, lineHeight: 20 },
});
