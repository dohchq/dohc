import { collectionWords } from "@dohc/interface-words/collections";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { StyleSheet, Text, View } from "react-native";
import { confirm } from "../confirm";
import { copyText } from "../copy";
import { ActionPill } from "../notices/ActionPill";
import type { CollectionField } from "../server/phoneCollections";
import type { ReadProblem } from "../server/workspaceData";
import { useTheme } from "../theme";
import { fieldText, shownValue } from "./collectionFields";
import type { Again, WorkspaceCollections } from "./collectionStore";
import type { KeptChange } from "./keptChanges";

// An edit or a new record that hasn't saved: what happened to it, and what the person can do. It never sends by itself.

/** Each value the change gives, under its field's name when it gives several. */
function changeText({ change }: KeptChange): string {
  const values: Readonly<Record<string, unknown>> =
    change.kind === "edit"
      ? { [change.request.fieldId]: change.request.value }
      : (change.request.values ?? {});
  const lines = change.names.fields.flatMap((field) => {
    const shown = shownValue(
      { type: field.type as CollectionField["type"] },
      values[field.fieldId] as Parameters<typeof shownValue>[1],
      change.fileNames ?? {},
      change.relationLabels?.[field.fieldId],
    );
    if (shown.kind === "empty" && change.kind === "create") return [];
    const text = fieldText(shown, field.name);
    return [change.kind === "edit" ? text : `${field.name}: ${text}`];
  });
  return lines.join("\n");
}

function reason({ why, check, change }: KeptChange, cause: (problem: ReadProblem) => string) {
  switch (why?.kind) {
    case "refused":
      return why.code === "stale_record"
        ? collectionWords.recordChanged
        : collectionWords.refused(why.message);
    case "rulesChanged":
      return collectionWords.rulesReplaced;
    case "historyChanged":
      return collectionWords.historyChanged;
    case "notReplaced":
      return collectionWords.correctionNotKept;
    case "otherVersion":
      return collectionWords.otherVersionKept;
    case "copyUnread":
      return collectionWords.changeCopyUnread;
    case "notDiscarded":
      return collectionWords.changeNotDeleted;
    case "problem":
      return `${collectionWords.notConfirmed} ${cause(why.problem)}`;
    default:
      return check && change.kind === "create" ? null : collectionWords.notConfirmed;
  }
}

/** Sends the change again, first asking when nothing can tell whether the list was restored since. */
export async function tryAgain(collections: WorkspaceCollections, id: string): Promise<Again> {
  const sent = await collections.sendAgain(id);
  if (sent !== "ask") return sent;
  const agreed = await confirm({
    title: collectionWords.sendUncheckedTitle,
    message: collectionWords.sendUncheckedBody,
    confirm: noticesWords.tryAgain,
  });
  return agreed ? collections.sendAgain(id, true) : "kept";
}

export function KeptChangeLine(props: {
  readonly entry: KeptChange;
  readonly cause: (problem: ReadProblem) => string;
  /** Says which record and value it is, where the change isn't shown on its own record or form. */
  readonly named?: boolean;
  readonly blocked?: boolean;
  readonly onRetry: () => void;
  readonly onDiscard: () => void;
  /** Lets the person enter it again, once trying again can't settle it or the server refused it. */
  readonly enter?: { readonly label: string; readonly run: () => void };
}) {
  const { entry, named } = props;
  const theme = useTheme();
  const { change, state, check } = entry;
  const keep = entry.atRisk
    ? change.unkept
      ? collectionWords.keepOpenFile
      : collectionWords.keepOpen
    : null;
  const saving = state === "saving";
  if (saving && !keep) return null;
  const text = [
    saving ? null : reason(entry, props.cause),
    !saving && check
      ? change.kind === "create"
        ? collectionWords.mayBeInList
        : collectionWords.mayHaveSaved
      : null,
    keep,
  ]
    .filter((line) => line !== null)
    .join(" ");
  const discard = async () => {
    if (
      state === "refused" ||
      (await confirm({
        title: sharingWords.discardListChange,
        message: sharingWords.discardListBody,
        confirm: chatWords.discard,
        destructive: true,
      }))
    )
      props.onDiscard();
  };
  const value = changeText(entry);
  return (
    <View style={styles.change} testID="kept-change">
      {named ? (
        <Text style={[styles.name, { color: theme.ink }]}>
          {[
            change.names.table,
            change.kind === "create" ? collectionWords.newRecord : change.names.record,
            change.kind === "edit" ? change.names.fields[0]?.name : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      ) : null}
      {named && value ? (
        <Text style={[styles.text, { color: theme.muted }]} numberOfLines={4}>
          {value}
        </Text>
      ) : null}
      <Text style={[styles.text, { color: theme.danger }]} accessibilityRole="alert">
        {text}
      </Text>
      {saving ? null : (
        <View style={styles.actions}>
          {state === "unconfirmed" && !check ? (
            <ActionPill
              label={noticesWords.tryAgain}
              onPress={props.onRetry}
              disabled={props.blocked || entry.waiting}
            />
          ) : props.enter ? (
            <ActionPill
              label={props.enter.label}
              onPress={props.enter.run}
              disabled={props.blocked || entry.waiting}
            />
          ) : null}
          {value ? (
            <ActionPill label={collectionWords.copy} onPress={() => copyText(value)} />
          ) : null}
          <ActionPill
            label={chatWords.discard}
            onPress={() => void discard()}
            disabled={entry.waiting}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  change: { gap: 8, paddingVertical: 8 },
  name: { fontSize: 17, lineHeight: 22 },
  text: { fontSize: 15, lineHeight: 20 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
