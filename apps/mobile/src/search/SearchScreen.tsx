import type { ServerProblemKind } from "@dohc/interface-words/account";
import { documentWords } from "@dohc/interface-words/documents";
import { noticesWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { Stack, useRouter } from "expo-router";
import { Search, X } from "../icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView, KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useCanvasSession } from "../canvas/CanvasSession";
import { canvasNames, folderName } from "../canvas/connected/model";
import { ProblemLine } from "../account/ProblemLine";
import { pageTitle } from "../home/homeModel";
import { KindGlyph } from "../KindGlyph";
import { ActionPill } from "../notices/ActionPill";
import { useVisible } from "../conversation/useVisible";
import { requestGenerations, shownProblem } from "../server/client";
import {
  deriveSearchUiState,
  searchWorkspace,
  type MatchedSearchAnswer,
  type SearchHit,
} from "../server/search";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { compileMatchPattern, splitMatchSegments } from "./searchHighlight";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { fileRoute } from "../workspace/fileRoute";
import { EmptyLine, NoWorkspace, useHeld } from "../workspace/ListStates";
import { RowPressable } from "../useRowPress";
import { SpringPressable } from "../SpringPressable";

export function SearchScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const signIn = useSignIn();
  const { data } = useAccountStores();
  const workspaceId = data?.workspaceId ?? null;
  const names = canvasNames(useCanvasSession().home);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [matched, setMatched] = useState<MatchedSearchAnswer | null>(null);
  const [problem, setProblem] = useState<ServerProblemKind | null>(null);
  const [preparing, setPreparing] = useState<"waiting" | "gave-up" | null>(null);
  const [wait] = useState({ answers: 0 });
  const [generations] = useState(requestGenerations);
  const abortRef = useRef<AbortController | null>(null);
  const visible = useVisible();
  const unanswered = useRef(false);

  const runSearch = useCallback(
    (raw: string) => {
      abortRef.current?.abort();
      abortRef.current = null;
      const trimmed = raw.trim();
      if (!trimmed || !data || !workspaceId) {
        generations.next();
        setLoading(false);
        setMatched(null);
        setProblem(null);
        setPreparing(null);
        wait.answers = 0;
        return;
      }
      const token = generations.next();
      const controller = new AbortController();
      abortRef.current = controller;
      unanswered.current = true;
      setLoading(true);
      setProblem(null);
      setPreparing(wait.answers === 0 ? null : "waiting");
      const stale = () =>
        controller.signal.aborted ||
        !signIn.isCurrent() ||
        !data.isOpen() ||
        !generations.isLatest(token);
      const waiting = () => {
        if (stale()) return;
        setPreparing("waiting");
        // An earlier answer to the same words would come back if the wait failed.
        setMatched(null);
      };
      void searchWorkspace(
        signIn.client,
        workspaceId,
        trimmed,
        controller.signal,
        wait,
        waiting,
      ).then(
        (found) => {
          if (stale()) return;
          unanswered.current = false;
          setPreparing(found === "unprepared" ? "gave-up" : null);
          if (found !== "unprepared") setMatched({ workspaceId, query: trimmed, answer: found });
          setLoading(false);
          setProblem(null);
        },
        (error: unknown) => {
          if (stale()) return;
          unanswered.current = false;
          setPreparing(null);
          setLoading(false);
          const next = shownProblem(error);
          if (next !== null) setProblem(next);
        },
      );
    },
    [data, generations, signIn, wait, workspaceId],
  );

  useEffect(() => {
    setMatched(null);
    setProblem(null);
    setLoading(false);
    setPreparing(null);
    wait.answers = 0;
    abortRef.current?.abort();
    generations.next();
  }, [workspaceId, data?.instance, generations, wait]);
  // A home can take minutes to get ready, long enough for the phone to lock. Nothing is asked while nobody can see it,
  // and words still without an answer are asked once they come back.
  useEffect(() => {
    // A late answer to the words before these would count as theirs.
    abortRef.current?.abort();
    unanswered.current = true;
  }, [query, runSearch]);
  useEffect(() => {
    if (!query.trim()) return runSearch("");
    if (!visible || !unanswered.current) return;
    const timer = setTimeout(() => runSearch(query), 200);
    return () => clearTimeout(timer);
  }, [query, runSearch, visible]);
  useEffect(() => {
    if (!visible) abortRef.current?.abort();
  }, [visible]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const ui = deriveSearchUiState({ workspaceId, query, loading, matched, problem, preparing });
  const matchPattern = useMemo(() => compileMatchPattern(query), [query]);
  const marked = (text: string) =>
    splitMatchSegments(text, matchPattern).map((segment, index) =>
      segment.match ? (
        <Text
          key={index}
          style={[styles.match, { backgroundColor: theme.match, color: theme.ink }]}
        >
          {segment.text}
        </Text>
      ) : (
        segment.text
      ),
    );
  const renderHits = (hits: readonly SearchHit[]) =>
    hits.map((hit) => {
      const folder = hit.path.includes("/") ? hit.path.slice(0, hit.path.lastIndexOf("/")) : "";
      const title = hit.title || pageTitle(hit.path);
      return (
        <RowPressable
          key={hit.path}
          onPressIn={() => data?.prefetch(views.page(hit.path))}
          onPress={() => {
            if (!workspaceId) return;
            if (Platform.OS === "android") void KeyboardController.dismiss();
            router.push(fileRoute("page", workspaceId, hit.path));
          }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.row, pressFill(theme, pressed)]}
          accessibilityRole="button"
          accessibilityLabel={title}
        >
          <View style={styles.glyph}>
            <KindGlyph path={hit.path} size={18} color={theme.subtle} strokeWidth={1.9} />
          </View>
          <View style={styles.hitText}>
            <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
              {marked(title)}
            </Text>
            {folder ? (
              <Text style={[styles.meta, { color: theme.subtle }]} numberOfLines={1}>
                {folderName(folder, names)}
              </Text>
            ) : null}
            {hit.snippet ? (
              <Text style={[styles.snippet, { color: theme.muted }]} numberOfLines={2}>
                {marked(hit.snippet)}
              </Text>
            ) : null}
          </View>
        </RowPressable>
      );
    });

  const options = useMemo(
    () => ({
      title: workspaceWords.search,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
    }),
    [theme],
  );
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "android" ? "padding" : undefined}
      automaticOffset
      style={[styles.screen, { backgroundColor: theme.bg }]}
    >
      <Stack.Screen options={options} />
      <NoWorkspace />
      {workspaceId ? (
        <>
          <View style={[styles.bar, { borderColor: theme.line }]}>
            <View style={[styles.field, { backgroundColor: theme.panel, borderColor: theme.line }]}>
              <Search size={18} color={theme.muted} strokeWidth={1.9} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={workspaceWords.searchPlaceholder}
                placeholderTextColor={theme.subtle}
                autoFocus
                returnKeyType="search"
                onSubmitEditing={() => runSearch(query)}
                accessibilityLabel={workspaceWords.searchPlaceholder}
                style={[styles.input, { color: theme.ink }]}
              />
              {query.length > 0 ? (
                <SpringPressable
                  onPress={() => setQuery("")}
                  android_ripple={ripple(theme, true)}
                  style={({ pressed }) => [styles.clear, pressOpacity(pressed)]}
                  accessibilityRole="button"
                  accessibilityLabel={workspaceWords.clearSearch}
                >
                  <X size={16} color={theme.muted} strokeWidth={2} />
                </SpringPressable>
              ) : null}
            </View>
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
            contentContainerStyle={[styles.list, { paddingBottom: 48 + insets.bottom }]}
          >
            {ui.kind === "loading" ? <Searching /> : null}
            {ui.kind === "preparing" ? (
              <View
                style={[styles.banner, { backgroundColor: theme.panel, borderColor: theme.line }]}
              >
                <Text
                  style={[styles.snippet, { color: theme.muted }]}
                  accessibilityLiveRegion="polite"
                >
                  {workspaceWords.searchPreparing}
                </Text>
              </View>
            ) : null}
            {ui.kind === "error" || ui.kind === "unprepared" ? (
              <View style={styles.inset}>
                <ProblemLine
                  text={
                    ui.kind === "error"
                      ? workspaceWords.searchFailed
                      : workspaceWords.searchUnprepared
                  }
                  onRetry={() => runSearch(query)}
                />
              </View>
            ) : null}
            {ui.kind === "indexing" || ui.kind === "incomplete" ? (
              <>
                <View
                  style={[styles.banner, { backgroundColor: theme.panel, borderColor: theme.line }]}
                >
                  <Text style={[styles.snippet, { color: theme.muted }]}>
                    {ui.kind === "indexing"
                      ? workspaceWords.searchIndexing
                      : workspaceWords.searchIncomplete}
                  </Text>
                  <ActionPill label={noticesWords.tryAgain} onPress={() => runSearch(query)} />
                </View>
                {renderHits(ui.results)}
              </>
            ) : null}
            {ui.kind === "empty" ? (
              <EmptyLine text={workspaceWords.noSearchResults(ui.query)} />
            ) : null}
            {ui.kind === "results" ? renderHits(ui.results) : null}
          </ScrollView>
        </>
      ) : null}
    </KeyboardAvoidingView>
  );
}

// A quick answer never flashes a spinner.
function Searching() {
  const shown = useHeld();
  return (
    <View style={styles.stateRow}>
      {shown ? <ActivityIndicator size="small" accessibilityLabel={documentWords.loading} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bar: { paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  field: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: TOUCH,
    paddingLeft: 12,
    paddingRight: 4,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  input: { flex: 1, fontSize: 17, paddingVertical: 8 },
  clear: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  list: { paddingBottom: 48 },
  inset: { paddingHorizontal: 16, paddingTop: 8 },
  stateRow: { padding: 24, alignItems: "center" },
  banner: {
    margin: 16,
    padding: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
    alignItems: "flex-start",
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    minHeight: TOUCH,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  glyph: { marginTop: 2 },
  hitText: { flex: 1, gap: 2 },
  title: { fontSize: 17, lineHeight: 22 },
  meta: { fontSize: 13, lineHeight: 18 },
  snippet: { fontSize: 15, lineHeight: 20 },
  match: { fontWeight: "600" },
});
