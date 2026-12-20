import { collectionWords as fields } from "@dohc/interface-words/collections";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords } from "@dohc/interface-words/workspace";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useLayoutEffect, useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { useSignIn } from "../src/account/AccountProvider";
import { rowText, shownValue } from "../src/collections/collectionFields";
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
  const visible = useVisible();
  const { origin, userId } = useSignIn();
  return visible ? (
    <Lists
      key={JSON.stringify([origin, userId, shareId, datasetId, tableId])}
      {...{ shareId, datasetId, tableId }}
    />
  ) : null;
}

function Lists({ shareId, datasetId, tableId }: Target) {
  const signIn = useSignIn();
  const router = useRouter();
  const theme = useTheme();
  const [history, setHistory] = useState<ListCursor[]>([]);
  const [result, setResult] = useState<ListResult | string | null>(null);
  function move(to: ListCursor[] = []) {
    setResult(null);
    setHistory(to);
  }
  useLayoutEffect(() => {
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
  }, [signIn, shareId, datasetId, tableId, history]);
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
  if (page?.status !== "ready")
    return <ScreenFailure text={words.noListRead(table.name)} onRetry={() => move()} />;
  return (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      data={page.rows}
      keyExtractor={(item) => JSON.stringify(item.id)}
      ListHeaderComponent={heading(table.name)}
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
            const display =
              value.kind === "check"
                ? value.checked
                  ? fields.checked
                  : fields.notChecked
                : (rowText(value, field.name) ?? fields.emptyValue);
            return (
              <View key={field.fieldId}>
                <Text style={{ color: theme.muted }}>{field.name}</Text>
                <Text style={{ fontSize: 17, color: theme.ink }}>{display}</Text>
              </View>
            );
          })}
        </View>
      )}
    />
  );
}
export default signedInOnly(ReceivedLists);
