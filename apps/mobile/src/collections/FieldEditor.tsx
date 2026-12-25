import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { sharingWords } from "@dohc/interface-words/sharing";
import { haptics } from "../haptics";
import { Stack, useLocalSearchParams, usePreventRemove, useRouter } from "expo-router";
import { X } from "../icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Platform, ScrollView, StyleSheet, Text } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { HeaderButton as AndroidHeaderButton } from "../AndroidHeader";
import { useAccountStores } from "../account/AccountProvider";
import { useLatest } from "../useLatest";
import { askDiscardEdits, confirm } from "../confirm";
import type {
  CollectionField,
  RecordCursor,
  RecordId,
  RecordValue,
} from "../server/phoneCollections";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { ScreenFailure } from "../workspace/ListStates";
import {
  draftOf,
  editorKind,
  heldInstead,
  valueOf,
  type Draft,
  type EditorKind,
} from "./collectionFields";
import { recordKey, type Taken, type WorkspaceCollections } from "./collectionStore";
import { FieldInput, useAttachmentUpload } from "./FieldInput";
import { keyOf } from "./KeptChangeLine";
import { RelationPicker } from "./RelationPicker";
import { SpringPressable } from "../SpringPressable";

// One field of the open record, changed in a sheet: Cancel and Save in its header, as iOS edits a value. Save sends the
// change and closes the sheet; the record's screen shows it saving, or the Collection's refusal. When the change can't be
// sent, as when another home opened meanwhile, the sheet stays with what was entered and says so.

/** `value` is the JSON of a value to start from instead of the record's: one a change that didn't save held. */
export function FieldEditorScreen() {
  const { field: fieldId, value } = useLocalSearchParams<{ field?: string; value?: string }>();
  const { collections } = useAccountStores();
  // As it opens: Save names the record's version and the rules then, so a change made since answers as one.
  const [opened] = useState(() => {
    const edit = (fieldId && collections?.edit(fieldId)) || null;
    const view = collections?.view();
    const current = view?.opened;
    const pending =
      view && current
        ? collections?.changes().get(recordKey(view.datasetId, current.tableId, current.record.id))
        : undefined;
    const labels = {
      ...(fieldId && current ? current.relations[fieldId] : undefined),
      ...(pending && pending.change.fieldId === fieldId ? pending.relationLabels : undefined),
    };
    const fileNames = { ...current?.files, ...pending?.fileNames };
    const unsaved = pending !== undefined && pending.state.kind !== "saved";
    const reread = unsaved && pending.reread === true;
    return edit && collections
      ? { store: collections, edit, labels, fileNames, unsaved, reread }
      : null;
  });
  const kind = opened ? editorKind(opened.edit.field) : null;
  if (!opened || !kind) return <ScreenFailure text={collectionWords.recordMissing} />;
  const { store, edit, labels, fileNames, unsaved, reread } = opened;
  const current = edit.from.value;
  return (
    <Editor
      store={store}
      datasetId={edit.from.datasetId}
      tableId={edit.from.tableId}
      recordId={edit.from.recordId}
      revision={edit.from.revision}
      revisionSha256={edit.from.revisionSha256}
      field={edit.field}
      kind={kind}
      start={value === undefined ? current : parsed(value, current)}
      current={current}
      unsaved={unsaved}
      reread={reread}
      initialLabels={labels}
      initialFiles={fileNames}
      onSave={async (next, nextLabels, nextFiles) => {
        const taken = await store.change(edit, next, nextLabels, nextFiles);
        if (taken !== "restored" && taken !== "unchecked") return taken;
        const replaces = keyOf(store, edit.id);
        const agreed = await confirm({
          title: collectionWords.saveRestoredTitle,
          message:
            taken === "restored"
              ? collectionWords.saveRestoredBody
              : collectionWords.saveUncheckedBody,
          confirm: collectionWords.save,
        });
        return agreed ? store.change(edit, next, nextLabels, nextFiles, replaces) : taken;
      }}
    />
  );
}

function parsed(text: string, otherwise: RecordValue): RecordValue {
  try {
    return JSON.parse(text) as RecordValue;
  } catch {
    return otherwise;
  }
}

function Editor(props: {
  store: WorkspaceCollections;
  datasetId: string;
  tableId: string;
  recordId: RecordId;
  revision: number;
  revisionSha256: string;
  field: CollectionField;
  kind: EditorKind;
  start: RecordValue;
  current: RecordValue;
  /** The field shows a change that didn't save, so Save sends even the record's own value to settle it. */
  unsaved: boolean;
  /** Reload read the record since that change, so Save replaces what it holds now. */
  reread: boolean;
  initialLabels: Readonly<Record<string, string>>;
  initialFiles: Readonly<Record<string, string>>;
  onSave(
    value: RecordValue,
    relationLabels?: Readonly<Record<string, string>>,
    fileNames?: Readonly<Record<string, string>>,
  ): Promise<Taken>;
}) {
  const { store, datasetId, tableId, recordId, revision, revisionSha256, field, kind } = props;
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(() => draftOf(field, props.start));
  const [labels, setLabels] = useState<Readonly<Record<string, string>>>(props.initialLabels);
  const [files, setFiles] = useState<Readonly<Record<string, string>>>(props.initialFiles);
  const onUploaded = useCallback((_: string, fileId: string, name: string) => {
    setFiles((cur) => ({ ...cur, [fileId]: name }));
    setDraft(fileId);
  }, []);
  const upload = useAttachmentUpload({ store, tableId, revision, revisionSha256, onUploaded });
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const sent = useRef(false);
  const [saving, setSaving] = useState(false);
  const [startDraft] = useState(() => JSON.stringify(draft));
  const typed = upload.uploadingField !== null || JSON.stringify(draft) !== startDraft;
  usePreventRemove(typed && !leaving, ({ repeat }) => {
    void askDiscardEdits().then((discard) => {
      if (discard) setLeaving(() => repeat);
    });
  });
  useEffect(() => leaving?.(), [leaving]);
  const save = async (next: Draft = draft) => {
    if (sent.current || leaving || upload.uploadingField !== null) return;
    const result = valueOf(field, next);
    if (!result) {
      haptics.refused();
      return;
    }
    if (props.unsaved || JSON.stringify(result.value) !== JSON.stringify(props.current)) {
      const taken = props.onSave(
        result.value,
        kind === "relation" ? labels : undefined,
        kind === "attachment" ? files : undefined,
      );
      sent.current = true;
      setSaving(true);
      const done = await taken.finally(() => setSaving(false));
      if (done !== "taken") {
        sent.current = false;
        // The person was asked, and said no.
        if (done === "restored" || done === "unchecked") return;
        haptics.refused();
        Alert.alert(
          done === "gone"
            ? collectionWords.recordMissing
            : done === "earlier"
              ? collectionWords.earlierChange
              : done === "settled"
                ? collectionWords.changeSettled
                : collectionWords.correctionNotKept,
        );
        return;
      }
    }
    sent.current = true;
    setLeaving(() => () => router.back());
  };
  const loadRelations = useCallback(
    (search: string, after: RecordCursor | null, signal: AbortSignal) =>
      store.relationOptions(tableId, field.fieldId, search, after, signal),
    [store, tableId, field.fieldId],
  );
  const uploading = upload.uploadingField !== null;
  // Save reads the latest render's draft, so the header is sent again only when what it shows changes.
  // It stays as it is while saving: `save` ignores a second press, and the screen closes the moment that ends.
  const headerActions = useLatest({ save });
  const options = useMemo(
    () => ({
      title: field.name,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      // Left alone, it turns back on as a saved editor closes, and that late header update crashes Android.
      headerBackButtonMenuEnabled: false,
      headerLeft: () =>
        Platform.OS === "android" ? (
          <AndroidHeaderButton icon={X} label={confirmWords.cancel} onPress={() => router.back()} />
        ) : (
          <HeaderButton label={confirmWords.cancel} onPress={() => router.back()} />
        ),
      headerRight: () => (
        <HeaderButton
          label={collectionWords.save}
          onPress={() => void headerActions.current.save()}
          disabled={uploading}
          strong
        />
      ),
    }),
    [field.name, theme, router, uploading, headerActions],
  );
  const header = <Stack.Screen options={options} />;
  const held = props.reread
    ? heldInstead(field, props.start, props.current, props.initialFiles, props.initialLabels)
    : null;
  const now =
    held === null ? null : (
      <Text style={[styles.now, { color: theme.muted }]}>{sharingWords.valueNow(held)}</Text>
    );
  if (kind === "relation")
    return (
      <>
        {header}
        {now ? (
          <ScrollView
            style={[styles.above, { backgroundColor: theme.bg }]}
            contentContainerStyle={styles.aboveText}
          >
            {now}
          </ScrollView>
        ) : null}
        <RelationPicker
          name={field.name}
          many={field.relation?.many === true}
          selected={Array.isArray(draft) ? (draft as readonly RecordId[]) : []}
          labels={labels}
          load={loadRelations}
          onChange={(next, nextLabels) => {
            if (sent.current) return;
            setDraft(next);
            setLabels(nextLabels);
          }}
        />
      </>
    );
  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.bg }}
      behavior={Platform.OS === "android" ? "padding" : undefined}
      automaticOffset
    >
      <ScrollView
        style={{ backgroundColor: theme.bg }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.screen, { paddingBottom: 16 + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
      >
        {header}
        {now}
        <FieldInput
          field={field}
          draft={draft}
          onChange={setDraft}
          disabled={saving}
          onSubmit={() => void save()}
          inlineDate
          autoFocus
          error={upload.errors[field.fieldId] ?? null}
          onClearDate={props.current === null || props.current === "" ? null : () => void save("")}
          attachmentName={typeof draft === "string" && draft ? (files[draft] ?? null) : null}
          uploadingAttachment={upload.uploadingField === field.fieldId}
          onPickAttachment={
            kind === "attachment" ? () => void upload.pick(field.fieldId) : undefined
          }
          onClearAttachment={
            kind === "attachment"
              ? () => {
                  upload.clearField(field.fieldId);
                  setDraft("");
                }
              : null
          }
          onRetryAttachment={upload.retryable ? upload.retry : null}
          onOpenAttachment={
            kind === "attachment" &&
            typeof draft === "string" &&
            draft.length > 0 &&
            draft === props.current
              ? () =>
                  router.push({
                    pathname: "/file",
                    params: {
                      datasetId,
                      tableId,
                      recordId: String(recordId),
                      ...(typeof recordId === "number" ? { recordIdNum: "1" } : {}),
                      fieldId: field.fieldId,
                      fileId: draft,
                      name: files[draft] ?? collectionWords.attachedFile,
                    },
                  })
              : null
          }
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function HeaderButton(props: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  strong?: boolean;
}) {
  const theme = useTheme();
  return (
    <SpringPressable
      onPress={props.onPress}
      disabled={props.disabled}
      hitSlop={8}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [styles.headerButton, pressOpacity(pressed, 0.7)]}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
    >
      <Text
        style={[
          styles.headerLabel,
          props.strong ? styles.strong : null,
          { color: props.disabled ? theme.subtle : theme.ink },
        ]}
      >
        {props.label}
      </Text>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  now: { fontSize: 17, lineHeight: 22 },
  // Many linked records scroll here, so the list below keeps its room.
  above: { flexGrow: 0, maxHeight: 120 },
  aboveText: { paddingHorizontal: 16, paddingTop: 16 },
  headerButton: {
    minHeight: TOUCH,
    justifyContent: "center",
    paddingHorizontal: 10,
    borderRadius: 8,
    overflow: "hidden",
  },
  headerLabel: { fontSize: 17 },
  strong: { fontWeight: "600" },
});
