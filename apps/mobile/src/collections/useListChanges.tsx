import { collectionWords as fields } from "@dohc/interface-words/collections";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { randomUUID } from "expo-crypto";
import { usePreventRemove } from "expo-router";
import { useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import {
  KeyboardAwareScrollView,
  type KeyboardAwareScrollViewRef,
} from "react-native-keyboard-controller";
import { useSignIn } from "../account/AccountProvider";
import { useBackCloses } from "../backCloses";
import { useAskDiscardEdits, confirm } from "../confirm";
import { useShowing } from "../conversation/useVisible";
import { ActionPill } from "../notices/ActionPill";
import { savedCreate } from "../server/phoneCollections";
import { receivedCanvasPath } from "../server/receivedCanvases";
import type {
  CollectionField,
  CollectionRecord,
  CreateCollectionField,
  RecordValue,
} from "../server/phoneCollections";
import {
  type ListResult,
  type ListWrite,
  listWriteProblem,
  writeList,
} from "../server/receivedLists";
import { useTheme } from "../theme";
import {
  draftOf,
  initialDrafts,
  draftProblem,
  hasFieldEditor,
  draftText,
  leadField,
  recordName,
  seeConflict,
  valueOf,
  type Conflict,
  type Draft,
} from "./collectionFields";
import { undoChange } from "./collectionStore";
import { FieldInput } from "./FieldInput";
import { receivedDeletion } from "./receivedDeletion";

type Table = Extract<ListResult, { kind: "records" }>;
type Change = Exclude<ListWrite, { operation: "collectionDelete" }>;
type Form = {
  writeRevision: string;
  args: Omit<
    Extract<ListWrite, { operation: "collectionCreate" }>["args"],
    "idempotencyKey" | "values"
  >;
  edit?: {
    recordId: CollectionRecord["id"];
    name: string;
    expectedVersion: number;
    field: CollectionField;
  };
  inputs: readonly CreateCollectionField[];
  drafts: Record<string, Draft>;
  /** `drafts` as the form opened, to tell whether anyone typed. */
  opened: string;
  conflict?: Conflict;
};

const supported = (field: CollectionField | CreateCollectionField) =>
  hasFieldEditor(field) && field.type !== "relation" && field.type !== "attachment";

export function useListChanges(
  shareId: string,
  visible: boolean,
  result: ListResult | string | null,
  reload: () => void,
) {
  const signIn = useSignIn();
  const theme = useTheme();
  const askDiscardEdits = useAskDiscardEdits(visible);
  const [form, setForm] = useState<Form | null>(null);
  const [pending, setPending] = useState<Change | null>(null);
  const [deletion] = useState(() => receivedDeletion(signIn, shareId));
  const outcome = useSyncExternalStore(deletion.subscribe, deletion.snapshot);
  const activePage = useSyncExternalStore(deletion.subscribe, deletion.page);
  const [undo, setUndo] = useState<Extract<ListWrite, { operation: "collectionEdit" }> | null>(
    null,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<"checking" | "saved" | null>(null);
  const sending = useRef(false);
  const scroll = useRef<KeyboardAwareScrollViewRef>(null);
  const showing = useShowing(visible);
  const tableResult =
    typeof result === "object" && result?.kind === "records" && result.page?.status === "ready"
      ? result
      : null;
  const revision = tableResult?.description.writeRevision;
  const editing = !!(form || pending || problem || outcome);
  function close() {
    if (showing()() && !busy && signIn.isCurrent()) {
      if (outcome) return deletion.close(outcome);
      setReceipt(null);
      setForm(null);
      setPending(null);
      setProblem(null);
    }
  }
  async function checkRecord(write: Extract<ListWrite, { operation: "collectionCreate" }>) {
    setReceipt("checking");
    const answer = await savedCreate(
      signIn.client,
      { listsPath: receivedCanvasPath(shareId) + "/lists" },
      write.args,
    );
    if (!signIn.isCurrent()) return null;
    setReceipt(answer ? "saved" : null);
    return answer;
  }
  async function discard() {
    if (busy || outcome?.sending || sending.current || !showing()() || !signIn.isCurrent()) return;
    if (receipt === "saved") return close();
    const current = showing();
    sending.current = true;
    try {
      const agreed =
        pending || outcome?.retry
          ? await confirm({
              title: words.discardListChange,
              message: words.discardListBody,
              confirm: chatWords.discard,
              destructive: true,
            })
          : !form || JSON.stringify(form.drafts) === form.opened || (await askDiscardEdits());
      if (!agreed || !current() || !signIn.isCurrent()) return;
      if (pending?.operation === "collectionCreate") {
        const saved = await checkRecord(pending);
        if (!signIn.isCurrent()) return;
        if (saved) reload();
        else {
          setPending(null);
          setForm(null);
          setProblem(null);
        }
        return;
      }
      if (signIn.isCurrent()) close();
    } finally {
      sending.current = false;
    }
  }
  useBackCloses(editing, () => void discard());
  usePreventRemove(editing, () => void discard());

  // A change on its way outlasts the screen being hidden: the server answers it, or it times out.
  async function send(write: Change, reversible = false) {
    if (
      !showing()() ||
      receipt ||
      sending.current ||
      write.writeRevision !== revision ||
      !signIn.isCurrent()
    )
      return;
    const sizeProblem = listWriteProblem(write);
    if (sizeProblem) return setProblem(sizeProblem);
    sending.current = true;
    setBusy(true);
    setPending(write);
    setUndo(null);
    setProblem(null);
    try {
      const answer = await writeList(signIn.client, shareId, write);
      if (!signIn.isCurrent()) return;
      if (
        answer.kind !== "saved" &&
        pending?.operation === "collectionCreate" &&
        (await checkRecord(pending)) !== false
      )
        return;
      if (answer.kind === "rulesChanged" && pending) return;
      setPending(null);
      if (answer.kind === "saved") {
        setForm(null);
        if (reversible && write.operation === "collectionEdit" && "version" in answer) {
          const args = undoChange({ change: write.args, state: answer, reversible });
          if (args) setUndo({ ...write, args });
        }
      } else if (answer.kind === "rulesChanged") setProblem(fields.rulesChanged);
      else if (answer.code === "stale_record") {
        if (form?.edit && write.operation === "collectionEdit")
          setForm({ ...form, conflict: { refused: write.args.expectedVersion } });
        else setProblem(fields.recordChanged);
      } else setProblem(fields.refused(answer.message));
    } catch {
      // Even a 404 can follow a commit. Only an explicit retry can resubmit this request.
    } finally {
      sending.current = false;
      setBusy(false);
      reload();
    }
  }
  const draft = form || pending;
  const valid =
    revision &&
    draft?.writeRevision === revision &&
    tableResult?.table.tableId === draft.args.tableId;
  const page = tableResult?.page?.status === "ready" ? tableResult.page : null;
  const conflict = form?.conflict;
  const current = page?.rows.find((row) => row.id === form?.edit?.recordId);
  if (valid && form?.edit && conflict && page) {
    const next = seeConflict(conflict, current, form.edit.field, page.files);
    if (next !== conflict) setForm({ ...form, conflict: next });
  }
  const issues = form?.inputs.map((field) => draftProblem(field, form.drafts[field.fieldId]!));
  function save() {
    if (!valid || !form || issues?.some(Boolean)) return;
    const { inputs, drafts, edit, writeRevision } = form;
    const values: Record<string, RecordValue> = {};
    for (const field of inputs) {
      const parsed = valueOf(field, drafts[field.fieldId]!);
      if (!parsed) return;
      values[field.fieldId] = parsed.value;
    }
    const args = { ...form.args, idempotencyKey: randomUUID() };
    if (edit) {
      const { recordId, field } = edit;
      const expectedVersion = conflict ? conflict.seen?.version : edit.expectedVersion;
      if (expectedVersion === undefined) return;
      void send(
        {
          operation: "collectionEdit",
          writeRevision,
          args: {
            ...args,
            recordId,
            expectedVersion,
            fieldId: field.fieldId,
            value: values[field.fieldId]!,
          },
        },
        field.reversible,
      );
    } else void send({ operation: "collectionCreate", writeRevision, args: { ...args, values } });
  }
  const changed =
    !valid || pending || !conflict
      ? null
      : conflict.seen
        ? `${fields.recordChanged} ${words.valueNow(conflict.seen.text)}`
        : current
          ? fields.recordChanged
          : fields.recordMissing;
  const warning = [problem, changed].filter(Boolean).join("\n\n");
  const unsupported =
    tableResult?.table.canDelete && !tableResult.description.supportsDeleteHistory;
  const deleteNotice = outcome ? (
    <KeyboardAwareScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ padding: 20, gap: 16 }}
    >
      <Text accessibilityRole="alert" style={{ color: theme.ink }}>
        {outcome.sending ? fields.saving : outcome.notice}
      </Text>
      {unsupported && <Text style={{ color: theme.muted }}>{fields.deleteServerUpdate}</Text>}
      {typeof result === "string" && <Text style={{ color: theme.muted }}>{result}</Text>}
      {!outcome.sending && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
          {outcome.retry && tableResult && activePage === tableResult ? (
            <ActionPill
              label={noticesWords.tryAgain}
              onPress={() => void deletion.retry(tableResult, outcome, showing(), reload)}
            />
          ) : (
            <ActionPill
              label={fields.reload}
              onPress={() => {
                if (!showing()() || !signIn.isCurrent() || deletion.snapshot() !== outcome) return;
                if (!outcome.retry) close();
                reload();
              }}
            />
          )}
          {outcome.retry && (
            <ActionPill label={chatWords.discard} onPress={() => void discard()} destructive />
          )}
        </View>
      )}
    </KeyboardAwareScrollView>
  ) : null;
  const confirmation = receipt ? (
    <View style={{ padding: 20, gap: 16 }}>
      <Text accessibilityRole="alert" style={{ color: theme.ink }}>
        {receipt === "checking" ? words.checkingRecord : words.recordAlreadySaved}
      </Text>
      {receipt === "saved" && <ActionPill label={words.acknowledgeRecord} onPress={close} />}
    </View>
  ) : null;
  const editor =
    !outcome && editing && result !== null ? (
      <KeyboardAwareScrollView
        ref={scroll}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 20, gap: 16 }}
      >
        {typeof result === "string" ? (
          <Text style={{ color: theme.muted }}>{result}</Text>
        ) : draft && !valid && problem !== fields.rulesChanged ? (
          <Text style={{ color: theme.danger }}>{fields.rulesChanged}</Text>
        ) : null}
        {pending ? (
          <Text accessibilityRole="alert" style={{ color: theme.ink }}>
            {busy ? fields.saving : valid ? words.pendingListChange : words.discardListBody}
          </Text>
        ) : null}
        {valid && form && !pending ? (
          <>
            <Text style={{ fontSize: 20, color: theme.ink }}>
              {form.edit?.field.name ?? fields.newRecord}
            </Text>
            {form.edit && <Text style={{ color: theme.muted }}>{form.edit.name}</Text>}
            {form.inputs.map((field, i) => {
              const change = (next: Draft) => {
                setForm({ ...form, drafts: { ...form.drafts, [field.fieldId]: next } });
                setProblem(null);
              };
              return (
                <View key={field.fieldId} style={{ gap: 8 }}>
                  {!form.edit && field.type !== "checkbox" && (
                    <Text style={{ color: theme.muted }}>{field.name}</Text>
                  )}
                  <FieldInput
                    field={field}
                    maxTextHeight={144}
                    draft={form.drafts[field.fieldId]!}
                    onChange={change}
                    error={issues?.[i]}
                    onClearDate={() => change("")}
                  />
                </View>
              );
            })}
          </>
        ) : form ? (
          // The change can't be saved as it is, or may already have been. Keep what was entered on screen to copy.
          form.inputs.map((field) => {
            const typed = draftText(field, form.drafts[field.fieldId]!);
            return typed ? (
              <View key={field.fieldId} style={{ gap: 4 }}>
                <Text style={{ color: theme.muted }}>{field.name}</Text>
                <Text selectable style={{ fontSize: 17, color: theme.ink }}>
                  {typed}
                </Text>
              </View>
            ) : null;
          })
        ) : null}
        {warning && (
          <Text
            accessibilityRole="alert"
            style={{ color: theme.danger }}
            onLayout={
              valid && form && !pending
                ? () => scroll.current?.scrollToEnd({ animated: false })
                : undefined
            }
          >
            {warning}
          </Text>
        )}
        {!busy && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
            {valid && pending ? (
              <ActionPill
                label={noticesWords.tryAgain}
                onPress={() => void send(pending, form?.edit?.field.reversible)}
              />
            ) : valid && form ? (
              <ActionPill
                label={form.edit ? fields.save : fields.create}
                onPress={save}
                disabled={issues?.some(Boolean) || (conflict && !conflict.seen)}
              />
            ) : !draft || !revision ? (
              <ActionPill
                label={fields.reload}
                onPress={() => {
                  if (!draft) close();
                  reload();
                }}
              />
            ) : null}
            {!!draft && (
              <ActionPill label={chatWords.discard} onPress={() => void discard()} destructive />
            )}
          </View>
        )}
      </KeyboardAwareScrollView>
    ) : null;

  function controls(records: Table) {
    const { description, table, page } = records;
    const { datasetId, revision: rules, revisionSha256, writeRevision } = description;
    if (!writeRevision || page?.status !== "ready") return null;
    const args = { datasetId, tableId: table.tableId, revision: rules, revisionSha256 };
    const canUndo =
      undo &&
      undo.writeRevision === writeRevision &&
      undo.args.tableId === table.tableId &&
      page.rows.some(
        (row) => row.id === undo.args.recordId && row.version === undo.args.expectedVersion,
      );
    return {
      create:
        table.canCreate && table.createFields.every(supported)
          ? () => {
              const inputs = table.createFields;
              const drafts = initialDrafts(inputs);
              setForm({ args, writeRevision, inputs, drafts, opened: JSON.stringify(drafts) });
            }
          : undefined,
      undo: canUndo ? () => void send(undo) : undefined,
      edit: (row: CollectionRecord, field: CollectionField) => {
        const expectedVersion = row.version;
        if (expectedVersion === null || !field.editable || !supported(field)) return undefined;
        return () => {
          const drafts = {
            [field.fieldId]: draftOf(field, row.values[field.fieldId], { emptyDate: true }),
          };
          setForm({
            args,
            writeRevision,
            inputs: [{ ...field, required: false }],
            edit: {
              recordId: row.id,
              name: recordName(leadField(table) ?? null, row.values, page.files, page.relations),
              expectedVersion,
              field,
            },
            drafts,
            opened: JSON.stringify(drafts),
          });
        };
      },
      remove: (row: CollectionRecord) => {
        if (
          !table.canDelete ||
          !description.supportsDeleteHistory ||
          row.version === null ||
          activePage !== records
        )
          return undefined;
        return () => {
          if (sending.current) return;
          void deletion.ask(
            records,
            row,
            randomUUID(),
            () =>
              confirm({
                title: fields.deleteRecordTitle,
                message: fields.deleteRecordBody,
                confirm: fields.deleteRecord,
                destructive: true,
              }),
            showing(),
            () => {
              setUndo(null);
              reload();
            },
          );
        };
      },
    };
  }
  return {
    editor: deleteNotice ?? confirmation ?? editor,
    busy: busy || receipt === "checking" || !!outcome?.sending,
    controls,
    deletion,
    unsupported,
  };
}
