import { canvasWords as words, workspaceWords } from "@dohc/interface-words/workspace";
import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { useLayoutEffect, useMemo, useState } from "react";
import { FlatList, TextInput, Text, View, ActivityIndicator } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { SheetModal } from "../home/FileNameSheet";
import { appGroups } from "../home/homeModel";
import { ActionPill } from "../notices/ActionPill";
import { appName } from "../server/phoneApps";
import { collectionOperations, type PhoneCollection } from "../server/phoneCollections";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { TOUCH } from "../touch";
import { useView } from "../workspace/useView";
import { webChoice, widgetKey, type Choice } from "./arrangement";
import { fileSource } from "./sources/sources";
import { Widget } from "./Widget";

type Item = Choice | PhoneCollection;
const browser = {
  kind: "browser",
  name: words.browser,
  host: words.browser,
  desktop: false,
} as const;
export function AddWidget({
  placed,
  add,
  close,
}: {
  placed: Set<string | undefined>;
  add(choice: Choice): void;
  close(): void;
}) {
  const { data, signIn, apps, collections } = useAccountStores();
  const files = useView(views.files);
  const catalog = useView(apps ? views.apps : null);
  const lists = useView(collections ? views.collections : null);
  const theme = useTheme();
  const [query, search] = useState("");
  const [web, setWeb] = useState(false);
  const [collection, open] = useState<PhoneCollection>();
  const [tables, show] = useState<Choice[] | null>();
  useLayoutEffect(() => {
    if (!collection || !signIn || !data) return;
    const { datasetId } = collection;
    const c = new AbortController();
    const current = () => !c.signal.aborted && data.isOpen() && signIn.isCurrent();
    show(undefined);
    void collectionOperations(signIn.client, data.workspaceId, c.signal)
      .describe(datasetId)
      .then(
        (result) => {
          if (current())
            show(
              result.tables.map(({ name, tableId }) => ({
                source: { kind: "table", datasetId, tableId },
                display: { kind: "list", name },
              })),
            );
        },
        () => {
          if (current()) show(null);
        },
      );
    return () => c.abort();
  }, [collection, data, signIn]);
  const options = useMemo(() => {
    const items: Item[] = [{ source: { kind: "room" }, display: { kind: "room" } }];
    for (const { app } of appGroups(catalog.state.value ?? [])) {
      const { appRoot, publicationId, authorityRevision } = app;
      if (!app.member && app.approved && app.audience === "owner" && !isSharedWithMePath(appRoot))
        items.push({
          source: { kind: "app", appRoot, publicationId, authorityRevision },
          display: { kind: "app", name: appName(app) },
        });
    }
    items.push(...(lists.state.value ?? []));
    for (const { path, objectId } of files.state.value ?? []) {
      if (!isCanvasFile(path) && !isSharedWithMePath(path))
        items.push({ source: { kind: "file", path, objectId }, display: fileSource(path) });
    }
    return items;
  }, [catalog.state.value, lists.state.value, files.state.value]);
  const match = query.trim().toLowerCase();
  const rows = (collection ? (tables ?? []) : options).filter((item) => {
    if ("datasetId" in item) return item.name.toLowerCase().includes(match);
    if (placed.has(widgetKey(item.source))) return false;
    const text =
      item.source.kind === "file"
        ? item.source.path
        : "name" in item.display
          ? item.display.name
          : words.room;
    return text.toLowerCase().includes(match);
  });
  const address = web && signIn && webChoice(query, signIn.client.origin);
  const submit = address ? () => add(address) : undefined;
  const back = () => {
    search("");
    setWeb(false);
    open(undefined);
  };
  const problem = [files, catalog, lists].find((v) => v.state.problem);
  return (
    <SheetModal
      open
      title={web ? words.browser : (collection?.name ?? words.add)}
      closeLabel={web || collection ? workspaceWords.back : undefined}
      onClose={web || collection ? back : close}
      actionLabel={words.add}
      onAction={submit}
      avoidKeyboard
    >
      <View style={{ padding: 16, flex: 1, gap: 8 }}>
        <TextInput
          key={web ? "url" : "search"}
          value={query}
          onChangeText={search}
          placeholder={web ? words.address : words.find}
          accessibilityLabel={web ? words.address : words.find}
          placeholderTextColor={theme.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType={web ? "url" : "default"}
          onSubmitEditing={submit}
          style={{
            color: theme.ink,
            backgroundColor: theme.panel,
            borderRadius: 14,
            paddingHorizontal: 14,
            fontSize: 16,
            minHeight: TOUCH,
          }}
        />
        {web ? (
          <Text numberOfLines={3} style={{ color: theme.muted }}>
            {address && address.source.kind === "browser" ? address.source.url : words.publicUrl}
          </Text>
        ) : (
          <>
            {!collection && !match ? (
              <Widget compact source={browser} onPress={() => setWeb(true)} />
            ) : null}
            {collection && tables === null ? (
              <ActionPill label={words.loadFailed} onPress={() => open({ ...collection })} />
            ) : !collection && problem ? (
              <ActionPill label={words.loadFailed} onPress={problem.retry} />
            ) : null}
            <FlatList
              data={rows}
              keyboardShouldPersistTaps="handled"
              automaticallyAdjustKeyboardInsets
              keyExtractor={(item) =>
                "datasetId" in item ? "list:" + item.datasetId : widgetKey(item.source)!
              }
              ListEmptyComponent={
                (collection ? tables === undefined : files.state.loading) ? (
                  <ActivityIndicator />
                ) : match || tables ? (
                  <Text style={{ color: theme.muted }}>{words.noMatches}</Text>
                ) : undefined
              }
              renderItem={({ item }) =>
                "datasetId" in item ? (
                  <Widget
                    compact
                    source={{ kind: "list", name: item.name }}
                    onPress={() => {
                      search("");
                      open(item);
                    }}
                  />
                ) : (
                  <Widget compact source={item.display} onPress={() => add(item)} />
                )
              }
            />
          </>
        )}
      </View>
    </SheetModal>
  );
}
