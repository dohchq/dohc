import { collectionWords as fields } from "@dohc/interface-words/collections";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords } from "@dohc/interface-words/workspace";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useLayoutEffect, useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { useSignIn } from "../src/account/AccountProvider";
import { rowText, shownValue } from "../src/collections/collectionFields";
import { useListChanges } from "../src/collections/useListChanges";
import { useVisible } from "../src/conversation/useVisible";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { requestGenerations, ServerError } from "../src/server/client";
import { readLists, type ListCursor, type ListResult } from "../src/server/receivedLists";
import { useTheme } from "../src/theme";
import { pressFill, ripple, TOUCH } from "../src/touch";
import { EmptyLine, HoldScreen, ScreenFailure } from "../src/workspace/ListStates";

type Target = { shareId: string; datasetId?: string; tableId?: string };
function ReceivedLists() {
  const { shareId, datasetId, tableId } = useLocalSearchParams<Target>();
  const { origin, userId } = useSignIn();
  return (
    <Lists
      key={JSON.stringify([origin, userId, shareId, datasetId, tableId])}
      {...{ shareId, datasetId, tableId }}
    />
  );
}

function Lists({ shareId, datasetId, tableId }: Target) {
  const visible = useVisible();
  const signIn = useSignIn();
  const router = useRouter();
  const theme = useTheme();
  const [history, setHistory] = useState<ListCursor[]>([]);
  const [result, setResult] = useState<ListResult | string | null>(null);
  function move(to: ListCursor[] = []) {
    setResult(null);
    setHistory(to);
  }
  const changes = useListChanges(shareId, visible, result, () => move([...history]));
  useLayoutEffect(() => {
    if (!visible) {
      setResult(null);
      return;
    }
    if (changes.busy) return;
    const reads = requestGenerations();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const { id, signal } = reads.nextAbortable();
      try {
        const page = await readLists(
          signIn.client,
          shareId,
          datasetId,
          tableId,
          history.at(-1) ?? null,
          signal,
        );
        if (!reads.isLatest(id) || !signIn.isCurrent()) return;
        setResult(page);
        timer = setTimeout(load, 30_000);
      } catch (error) {
        if (!reads.isLatest(id) || !signIn.isCurrent()) return;
        setResult(
          error instanceof ServerError && error.problem === "not-found"
            ? words.listUnavailable
            : words.checkAccess,
        );
      }
    }
    void load();
    return () => {
      clearTimeout(timer);
      reads.abort();
    };
  }, [signIn, shareId, datasetId, tableId, history, visible, changes.busy]);
  if (!visible) return null;
  if (changes.editor) return changes.editor;
  if (result === null) return <HoldScreen />;
  if (typeof result === "string") return <ScreenFailure text={result} onRetry={() => move()} />;
  const next = result.next;
  const footer = (
    <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap", padding: 20 }}>
      {history.length > 0 && (
        <ActionPill label={words.previousPage} onPress={() => move(history.slice(0, -1))} />
      )}
      {next !== null && (
        <ActionPill label={words.nextPage} onPress={() => move([...history, next])} />
      )}
      <ActionPill label={canvasWords.refresh} onPress={() => move()} />
    </View>
  );
  const heading = (value: string) => (
    <Text
      accessibilityRole="header"
      style={{ padding: 16, fontWeight: "600", fontSize: 20, color: theme.ink }}
    >
      {value}
    </Text>
  );
  if (result.kind !== "records") {
    const items =
      result.kind === "lists"
        ? result.items.map((item) => ({
            name: item.name,
            params: { shareId, datasetId: item.datasetId },
          }))
        : result.description.tables.map((table) => ({
            name: table.name,
            params: { shareId, datasetId: result.description.datasetId, tableId: table.tableId },
          }));
    return (
      <FlatList
        contentInsetAdjustmentBehavior="automatic"
        data={items}
        keyExtractor={(item) => JSON.stringify(item.params)}
        ListHeaderComponent={
          result.kind === "tables" ? heading(result.description.name) : undefined
        }
        ListEmptyComponent={<EmptyLine text={words.noLists} />}
        ListFooterComponent={footer}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            android_ripple={ripple(theme)}
            style={({ pressed }) => [pressFill(theme, pressed), { minHeight: TOUCH, padding: 16 }]}
            onPress={() => router.push({ pathname: "/received-lists", params: item.params })}
          >
            <Text style={{ fontSize: 17, color: theme.ink }}>{item.name}</Text>
          </Pressable>
        )}
      />
    );
  }
  const { table, page } = result;
  const controls = changes.controls(result);
  if (page?.status !== "ready")
    return <ScreenFailure text={words.noListRead(table.name)} onRetry={() => move()} />;
  return (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      data={page.rows}
      keyExtractor={(item) => JSON.stringify(item.id)}
      ListHeaderComponent={
        <View>
          {heading(table.name)}
          {(controls?.create || controls?.undo) && (
            <View
              style={{
                paddingHorizontal: 16,
                paddingBottom: 16,
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 16,
              }}
            >
              {controls?.create && (
                <ActionPill label={fields.newRecord} onPress={controls.create} />
              )}
              {controls?.undo && <ActionPill label={fields.undoLastEdit} onPress={controls.undo} />}
            </View>
          )}
        </View>
      }
      ListFooterComponent={footer}
      ListEmptyComponent={<EmptyLine text={fields.noRecords} />}
      renderItem={({ item }) => (
        <View style={{ padding: 16, gap: 6, borderBottomColor: theme.line, borderBottomWidth: 1 }}>
          {table.fields.map((field) => {
            const value = shownValue(
              field,
              item.values[field.fieldId],
              page.files,
              page.relations[field.fieldId],
            );
            const edit = controls?.edit(item, field);
            const display =
              value.kind === "check"
                ? value.checked
                  ? fields.checked
                  : fields.notChecked
                : (rowText(value, field.name) ?? fields.emptyValue);
            return (
              <Pressable
                key={field.fieldId}
                disabled={!edit}
                accessibilityRole={edit ? "button" : undefined}
                onPress={edit}
                android_ripple={ripple(theme)}
                style={({ pressed }) => [pressFill(theme, pressed), { minHeight: TOUCH }]}
              >
                <Text style={{ color: theme.muted }}>{field.name}</Text>
                <Text style={{ fontSize: 17, color: edit ? theme.accent : theme.ink }}>
                  {display}
                </Text>
              </Pressable>
            );
          })}
          {controls?.remove(item) && (
            <View style={{ alignSelf: "flex-start", marginVertical: 8 }}>
              <ActionPill destructive label={fields.deleteRecord} onPress={controls.remove(item)} />
            </View>
          )}
        </View>
      )}
    />
  );
}
export default signedInOnly(ReceivedLists);
