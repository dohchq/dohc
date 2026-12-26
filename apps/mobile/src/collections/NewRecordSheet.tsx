import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { haptics } from "../haptics";
import { useHoldsLinks } from "../captureLink";
import { askDiscardEdits } from "../confirm";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  CollectionTable,
  CreateCollectionField,
  RecordCursor,
  RecordId,
  RecordValue,
} from "../server/phoneCollections";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { draftOf, draftProblem, valueOf, type Draft } from "./collectionFields";
import type { Again, Created, RecordForm, WorkspaceCollections } from "./collectionStore";
import { FieldInput, useAttachmentUpload } from "./FieldInput";
import { addRecord } from "./KeptChangeLine";
import type { KeptChange } from "./keptChanges";
import { RelationPicker } from "./RelationPicker";
import { SpringPressable } from "../SpringPressable";

const initialDrafts = (
  fields: readonly CreateCollectionField[],
  submitted?: Readonly<Record<string, RecordValue>>,
): Record<string, Draft> =>
  Object.fromEntries(
    fields.map((field) => [
      field.fieldId,
      draftOf(
        field,
        submitted && Object.hasOwn(submitted, field.fieldId)
          ? submitted[field.fieldId]
          : field.default,
        { emptyDate: true },
      ),
    ]),
  );

type FieldHandlers = {
  readonly change: (next: Draft) => void;
  readonly clear: () => void;
  readonly pickRelation: () => void;
  readonly pickAttachment: () => void;
  readonly clearAttachment: () => void;
};

export function NewRecordSheet(props: {
  readonly open: boolean;
  readonly table: CollectionTable;
  readonly collections: WorkspaceCollections;
  /** The form as it opened, or null while the sheet is closed. */
  readonly form: RecordForm | null;
  /** The form's record, once it was sent and hasn't saved. */
  readonly kept: KeptChange | undefined;
  /** Its line; `retry` closes the form once Try again saves it. */
  readonly renderKept: (
    kept: KeptChange,
    retry: (sending: Promise<Again>) => Promise<void>,
  ) => React.ReactNode;
  /** The person agreed to add it to the list as restored, so the form is of that list from here on. */
  readonly onAgreed: (form: RecordForm) => void;
  readonly onClose: () => void;
  readonly onCreated: (opened: boolean) => void;
}) {
  const { open, table, collections, form, kept, onClose, onCreated } = props;
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // Until its answer, and the record the answer names, have been read.
  const [sending, setSending] = useState(false);
  const saving = sending || kept?.state === "saving";
  // One that may have saved holds the form until the person has checked the list for it.
  const again = kept?.check === true;
  const failed = kept?.state === "unconfirmed" && !again;
  const [fileNames, setFileNames] = useState<Record<string, string>>({});
  const pendingValues = kept?.change.kind === "create" ? kept.change.request.values : undefined;
  // The phone's own version of the record takes the form's place when it wasn't the one shown.
  const other = kept?.why?.kind === "otherVersion" ? kept.change.request.idempotencyKey : null;
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    initialDrafts(table.createFields, pendingValues),
  );
  const openedDrafts = useRef(JSON.stringify(drafts));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [labels, setLabels] = useState<Record<string, Record<string, string>>>({});
  const [pickingId, setPickingId] = useState<string | null>(null);
  const setField = useCallback((fieldId: string, next: Draft) => {
    setDrafts((cur) => ({ ...cur, [fieldId]: next }));
    setErrors((cur) => {
      if (!Object.hasOwn(cur, fieldId)) return cur;
      const copy = { ...cur };
      delete copy[fieldId];
      return copy;
    });
  }, []);
  const onUploaded = useCallback(
    (fieldId: string, fileId: string, name: string) => {
      setFileNames((cur) => ({ ...cur, [fileId]: name }));
      setField(fieldId, fileId);
    },
    [setField],
  );
  const upload = useAttachmentUpload({ store: collections, tableId: table.tableId, onUploaded });
  const locked =
    saving ||
    failed ||
    kept?.state === "checking" ||
    kept?.state === "saved" ||
    kept?.waiting === true ||
    upload.uploadingField !== null;
  const { pick: pickAttachment, clearField: clearAttachment } = upload;
  // One set of handlers per field, kept across renders, so typing in one field leaves the others' memoized inputs be.
  const handlers = useMemo(
    () =>
      new Map(
        table.createFields.map((field): [string, FieldHandlers] => [
          field.fieldId,
          {
            change: (next: Draft) => setField(field.fieldId, next),
            clear: () => setField(field.fieldId, ""),
            pickRelation: () => setPickingId(field.fieldId),
            pickAttachment: () => void pickAttachment(field.fieldId),
            clearAttachment: () => {
              clearAttachment(field.fieldId);
              setField(field.fieldId, "");
            },
          },
        ]),
      ),
    [table.createFields, setField, pickAttachment, clearAttachment],
  );
  useHoldsLinks(props.open);
  useEffect(() => {
    upload.reset();
    if (!open) return;
    const first = initialDrafts(table.createFields, pendingValues);
    openedDrafts.current = JSON.stringify(first);
    setDrafts(first);
    setErrors({});
    setLabels({ ...kept?.change.relationLabels });
    setFileNames({ ...kept?.change.fileNames });
    setPickingId(null);
  }, [open, form?.id, table.tableId, other]);

  const picking =
    !locked && pickingId ? (table.createFields.find((f) => f.fieldId === pickingId) ?? null) : null;
  const close = () => {
    if (saving || upload.uploadingField !== null) return;
    if (picking) return setPickingId(null);
    if (failed || JSON.stringify(drafts) === openedDrafts.current) return onClose();
    void askDiscardEdits().then((discard) => {
      if (discard) onClose();
    });
  };
  const submit = async () => {
    if (locked || !form) return;
    const nextErrors: Record<string, string> = {};
    const values: Record<string, RecordValue> = {};
    for (const field of table.createFields) {
      const draft = drafts[field.fieldId] ?? draftOf(field, field.default, { emptyDate: true });
      const problem = draftProblem(field, draft);
      if (problem) nextErrors[field.fieldId] = problem;
      else values[field.fieldId] = valueOf(field, draft)!.value;
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      haptics.refused();
      return;
    }
    await finish(
      addRecord(collections, form, values, { relationLabels: labels, fileNames }, props.onAgreed),
    );
    const now = collections.unsent().find((each) => each.id === form.id)?.change;
    // Closing loses nothing once the record is kept as it was entered.
    if (now?.kind === "create" && JSON.stringify(now.request.values) === JSON.stringify(values))
      openedDrafts.current = JSON.stringify(drafts);
  };
  const finish = async (work: Promise<Created>) => {
    setSending(true);
    const done = await work.finally(() => setSending(false));
    if (done !== "saved" && done !== "opened") return;
    onClose();
    onCreated(done === "opened");
  };
  const loadRelations = useCallback(
    (search: string, after: RecordCursor | null, signal: AbortSignal) =>
      collections.relationOptions(table.tableId, pickingId!, search, after, signal),
    [collections, table.tableId, pickingId],
  );

  return (
    <Modal
      visible={open}
      animationType="slide"
      presentationStyle="pageSheet"
      statusBarTranslucent
      navigationBarTranslucent
      backdropColor={theme.bg}
      onRequestClose={close}
    >
      {open ? (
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
            {picking ? (
              <>
                <View style={styles.side} />
                <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
                  {picking.name}
                </Text>
                <SpringPressable
                  onPress={() => setPickingId(null)}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [
                    styles.btn,
                    styles.side,
                    styles.right,
                    pressOpacity(pressed, 0.7),
                  ]}
                  accessibilityRole="button"
                >
                  <Text style={[styles.btnText, styles.strong, { color: theme.ink }]}>
                    {collectionWords.done}
                  </Text>
                </SpringPressable>
              </>
            ) : (
              <>
                <SpringPressable
                  onPress={close}
                  disabled={saving || upload.uploadingField !== null}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.btn, styles.side, pressOpacity(pressed, 0.7)]}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saving || upload.uploadingField !== null }}
                >
                  <Text
                    style={[
                      styles.btnText,
                      {
                        color: saving || upload.uploadingField !== null ? theme.subtle : theme.ink,
                      },
                    ]}
                  >
                    {confirmWords.cancel}
                  </Text>
                </SpringPressable>
                <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
                  {collectionWords.newRecord}
                </Text>
                {saving ? (
                  <View style={[styles.btn, styles.side, styles.right]}>
                    <ActivityIndicator accessibilityLabel={collectionWords.saving} />
                  </View>
                ) : (
                  <SpringPressable
                    onPress={() => void submit()}
                    disabled={locked}
                    android_ripple={ripple(theme)}
                    style={({ pressed }) => [
                      styles.btn,
                      styles.side,
                      styles.right,
                      pressOpacity(pressed, 0.7),
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: locked }}
                  >
                    <Text
                      style={[
                        styles.btnText,
                        styles.strong,
                        { color: locked ? theme.subtle : theme.ink },
                      ]}
                    >
                      {again ? collectionWords.addAgain : collectionWords.create}
                    </Text>
                  </SpringPressable>
                )}
              </>
            )}
          </View>
          {picking ? (
            <RelationPicker
              name={picking.name}
              many={picking.relation?.many === true}
              selected={
                Array.isArray(drafts[picking.fieldId])
                  ? (drafts[picking.fieldId] as readonly RecordId[])
                  : []
              }
              labels={labels[picking.fieldId] ?? {}}
              load={loadRelations}
              onChange={(next, nextLabels) => {
                setField(picking.fieldId, next);
                setLabels((cur) => ({ ...cur, [picking.fieldId]: { ...nextLabels } }));
              }}
            />
          ) : (
            <KeyboardAvoidingView
              style={styles.sheet}
              behavior={Platform.OS === "android" ? "padding" : undefined}
              automaticOffset
            >
              <ScrollView
                contentContainerStyle={styles.form}
                keyboardShouldPersistTaps="handled"
                automaticallyAdjustKeyboardInsets
              >
                {kept
                  ? props.renderKept(kept, (work) =>
                      finish(work.then((done) => (done === "ask" ? "kept" : done))),
                    )
                  : null}
                {table.createFields.map((field) => {
                  const on = handlers.get(field.fieldId)!;
                  return (
                    <View key={field.fieldId} style={styles.field}>
                      {field.type === "checkbox" ? null : (
                        <Text
                          style={[styles.label, { color: theme.muted }]}
                          accessibilityLabel={
                            field.required
                              ? `${field.name}, ${collectionWords.required}`
                              : field.name
                          }
                        >
                          {field.name}
                          {field.required ? " *" : ""}
                        </Text>
                      )}
                      <FieldInput
                        field={field}
                        draft={
                          drafts[field.fieldId] ??
                          draftOf(field, field.default, { emptyDate: true })
                        }
                        onChange={on.change}
                        disabled={locked}
                        error={errors[field.fieldId] ?? upload.errors[field.fieldId] ?? null}
                        onClearDate={field.type === "date" && !field.required ? on.clear : null}
                        relationLabels={labels[field.fieldId]}
                        onPickRelation={
                          field.type === "relation" && !locked ? on.pickRelation : undefined
                        }
                        attachmentName={
                          field.type === "attachment" && typeof drafts[field.fieldId] === "string"
                            ? (fileNames[drafts[field.fieldId] as string] ?? null)
                            : null
                        }
                        uploadingAttachment={upload.uploadingField === field.fieldId}
                        onPickAttachment={
                          field.type === "attachment" && !locked ? on.pickAttachment : undefined
                        }
                        onClearAttachment={
                          field.type === "attachment" && !field.required ? on.clearAttachment : null
                        }
                        onRetryAttachment={
                          upload.retryable?.fieldId === field.fieldId ? upload.retry : null
                        }
                      />
                    </View>
                  );
                })}
              </ScrollView>
            </KeyboardAvoidingView>
          )}
        </View>
      ) : null}
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  side: { minWidth: 80 },
  right: { alignItems: "flex-end" },
  btn: {
    minHeight: TOUCH,
    justifyContent: "center",
    paddingHorizontal: 8,
    borderRadius: 8,
    overflow: "hidden",
  },
  btnText: { fontSize: 17 },
  strong: { fontWeight: "600" },
  title: { flex: 1, fontSize: 17, fontWeight: "600", textAlign: "center" },
  form: { padding: 16, gap: 16, paddingBottom: 48 },
  field: { gap: 6 },
  label: { fontSize: 13 },
});
