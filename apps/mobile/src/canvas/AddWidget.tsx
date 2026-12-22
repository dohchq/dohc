import { canvasWords as words, workspaceWords } from "@dohc/interface-words/workspace";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { FlatList, Pressable, TextInput, Text, View, ActivityIndicator } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { SheetModal } from "../home/FileNameSheet";
import { ChevronRight, Layers } from "../icons";
import { ActionPill } from "../notices/ActionPill";
import { collectionOperations, type PhoneCollection } from "../server/phoneCollections";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useView } from "../workspace/useView";
import {
  appChoices,
  fileChoices,
  tableChoices,
  webChoice,
  widgetKey,
  type Choice,
} from "./arrangement";
import { Widget } from "./Widget";

type Item = Choice | PhoneCollection;
const nothing = () => () => undefined;
const browser = {
  kind: "browser",
  name: words.browser,
  host: words.browser,
  desktop: false,
} as const;
export function AddWidget({
  placed,
  checking,
  library,
  captureRow,
  captureSheet,
  add,
  close,
}: {
  placed: Set<string>;
  checking?: boolean;
  library?: ReactNode;
  captureRow?: ReactNode;
  captureSheet?: ReactNode;
  add(choice: Choice): void;
  close(): void;
}) {
  const { data, signIn, apps, collections } = useAccountStores();
  const files = useView(views.files);
  const documents = useView(views.documentCollections);
  // The Apps come from the store Home reads (src/apps/appStore.ts), which reads them again after an approve or a revoke,
  // and here each time the Library opens: an App approved or revoked on another device since shows as it is now, so a
  // save names no App the relay has stopped approving.
  const catalog = useSyncExternalStore(
    apps?.subscribe ?? nothing,
    useCallback(() => apps?.state() ?? null, [apps]),
  );
  const retryApps = useCallback(() => void apps?.refresh(), [apps]);
  useEffect(() => {
    void apps?.check();
  }, [apps]);
  const lists = useView(collections ? views.collections : null);
  const theme = useTheme();
  const [query, search] = useState("");
  const [browse, setBrowse] = useState(false);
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
          if (current()) show(tableChoices(result));
        },
        () => {
          if (current()) show(null);
        },
      );
    return () => c.abort();
  }, [collection, data, signIn]);
  const options = useMemo(() => {
    const items: Item[] = [{ source: { kind: "room" }, display: { kind: "room" } }];
    items.push(...appChoices(catalog?.apps ?? null));
    items.push(...(lists.state.value ?? []));
    // Files wait while the Document Collections are read, so their records never show and then go. Without them, as
    // after a failed read or where nothing reads them (the sample build), records show as pages and each Collection is
    // left out; after a failure the sheet offers Try again.
    const known = documents.state.value ?? (documents.state.loading ? null : []);
    if (known) {
      const folders = new Set(known.map((c) => c.path));
      items.push(...fileChoices(files.state.value ?? [], folders));
    }
    return items;
  }, [
    catalog?.apps,
    lists.state.value,
    files.state.value,
    documents.state.value,
    documents.state.loading,
  ]);
  const match = query.trim().toLowerCase();
  const rows = (collection ? (tables ?? []) : options).filter((item) => {
    if ("datasetId" in item) return item.name.toLowerCase().includes(match);
    const key = widgetKey(item.source);
    if (key && placed.has(key)) return false;
    if (item.source.kind === "file") return item.source.path.toLowerCase().includes(match);
    return ("name" in item.display ? item.display.name : words.room).toLowerCase().includes(match);
  });
  const address = web && signIn && webChoice(query, signIn.client.origin);
  const submit = address && !checking ? () => add(address) : undefined;
  const back = () => {
    if (browse) return setBrowse(false);
    search("");
    setWeb(false);
    open(undefined);
  };
  const appsRead = { state: { problem: catalog?.problem ?? null }, retry: retryApps };
  const problem = [files, documents, appsRead, lists].find((v) => v.state.problem);
  if (captureSheet) return captureSheet;
  return (
    <SheetModal
      open
      title={browse ? words.onCanvas : web ? words.browser : (collection?.name ?? words.add)}
      closeLabel={browse || web || collection ? workspaceWords.back : undefined}
      onClose={browse || web || collection ? back : close}
      actionLabel={words.add}
      onAction={submit}
      avoidKeyboard
    >
      {browse ? (
        checking ? (
          <ActivityIndicator />
        ) : (
          library
        )
      ) : (
        <View style={{ padding: 16, flex: 1, gap: 8 }}>
          {library && !web && !collection ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setBrowse(true)}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                {
                  minHeight: TOUCH,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 14,
                  paddingHorizontal: 8,
                },
                pressOpacity(pressed),
              ]}
            >
              <Layers size={22} color={theme.muted} />
              <Text style={{ color: theme.ink, fontSize: 17, flex: 1, fontWeight: "600" }}>
                {words.onCanvas}
              </Text>
              <ChevronRight size={20} color={theme.muted} />
            </Pressable>
          ) : null}
          {!web && !collection && !match ? captureRow : null}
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
          {checking ? (
            <ActivityIndicator />
          ) : web ? (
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
                  (
                    collection
                      ? tables === undefined
                      : files.state.loading || documents.state.loading
                  ) ? (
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
      )}
    </SheetModal>
  );
}
