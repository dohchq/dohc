import { noticesWords } from "@dohc/interface-words/notices";
import { changeWords as words } from "@dohc/interface-words/workspace";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { UnifiedDiffLine } from "@dohc/workspace-contracts/text-diff";
import { useLocalSearchParams } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { fileSource } from "../canvas/sources/sources";
import { useVisible } from "../conversation/useVisible";
import { formatByteSize } from "../server/binaryFiles";
import type { ServerClient } from "../server/client";
import {
  clipLine,
  compareTexts,
  groupChanges,
  readFileChanges,
  type FileChangesAnswer,
} from "../server/fileChanges";
import { useServerList } from "../settings/useServerList";
import { Strip } from "../pages/pageParts";
import { useTheme, type Theme } from "../theme";
import { HoldScreen, ScreenFailure } from "../workspace/ListStates";
import { useFeed, useProblemText } from "../workspace/useView";

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const param = (value: string | string[] | undefined) =>
  typeof value === "string" && value.length > 0 ? value : null;

/** Everything saved to one file since the change this person last saw: who, when, and the text then and now. */
export function FileChangesScreen() {
  const params = useLocalSearchParams<{
    workspace?: string | string[];
    instance?: string;
    objectId?: string | string[];
    since?: string | string[];
  }>();
  const { data } = useAccountStores();
  // A workspace that stops reaching this phone takes what it showed with it.
  useFeed();
  const objectId = param(params.objectId);
  const since = param(params.since);
  if (
    !data?.isOpen() ||
    data.workspaceId !== params.workspace ||
    (params.instance !== undefined && params.instance !== String(data.instance)) ||
    objectId === null ||
    since === null
  )
    return (
      <Shown>
        <ScreenFailure text={words.missing} />
      </Shown>
    );
  return (
    <FileChanges
      key={JSON.stringify([data.instance, objectId, since])}
      workspaceId={data.workspaceId}
      objectId={objectId}
      since={since}
    />
  );
}

function Shown({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return <View style={[styles.screen, { backgroundColor: theme.bg }]}>{children}</View>;
}

function FileChanges(props: { workspaceId: string; objectId: string; since: string }) {
  const { workspaceId, objectId, since } = props;
  const theme = useTheme();
  const signIn = useSignIn();
  const { data } = useAccountStores();
  const problemText = useProblemText();
  const visible = useVisible();
  // One read at a time. A file saved every moment would otherwise restart it before any answer showed.
  const asking = useRef({ busy: false, again: false });
  const read = useCallback(
    async (client: ServerClient) => {
      asking.current.busy = true;
      try {
        return await readFileChanges(client, workspaceId, objectId, since);
      } finally {
        asking.current.busy = false;
      }
    },
    [workspaceId, objectId, since],
  );
  const { load, reload } = useServerList(signIn, read);
  const ask = useCallback(() => {
    if (asking.current.busy) asking.current.again = true;
    else reload();
  }, [reload]);
  useEffect(() => {
    if (load.status === "loading" || !asking.current.again) return;
    asking.current.again = false;
    ask();
  }, [load, ask]);
  // It stays right while it shows: a change saved meanwhile is read too, and so is one missed while it was covered.
  const covered = useRef(false);
  useEffect(() => {
    if (!visible) {
      covered.current = true;
      return;
    }
    if (covered.current) ask();
    covered.current = false;
    return data?.subscribeChanges((changed) => {
      if (changed === null || changed.files?.length === 0 || changed.files?.includes(objectId))
        ask();
    });
  }, [visible, data, objectId, ask]);
  if (load.status === "loading")
    return (
      <Shown>
        <HoldScreen />
      </Shown>
    );
  if (load.status === "failed")
    return (
      <Shown>
        <ScreenFailure text={words.failed} cause={problemText(load.problem)} onRetry={ask} />
      </Shown>
    );
  if (load.value.status !== "found")
    return (
      <Shown>
        <ScreenFailure
          text={load.value.status === "missing" ? words.missing : words.unsupportedServer}
        />
      </Shown>
    );
  return (
    <Shown>
      {load.problem ? (
        <Strip
          theme={theme}
          icon="failed"
          text={words.outOfDate}
          action={noticesWords.tryAgain}
          onAction={ask}
        />
      ) : null}
      <Changes answer={load.value.answer} />
    </Shown>
  );
}

type NotCompared = Exclude<FileChangesAnswer["comparison"], { kind: "text" }>;

/** Why nothing is compared, in the words for the kind of work it is. */
function notCompared(comparison: NotCompared, path: string): string {
  if (comparison.kind === "too-large") {
    const [limit, actual] = [comparison.limitBytes, comparison.actualBytes];
    const size = formatByteSize(actual);
    // One just over the limit rounds to the limit itself.
    const exact = size === formatByteSize(limit) ? `${actual.toLocaleString()} bytes` : size;
    return words.tooLarge(exact, formatByteSize(limit));
  }
  if (comparison.kind !== "unsupported") return words.notCompared[comparison.kind];
  if (fileKindForPath(path).displayKind === "drawing") return words.notCompared.sketch;
  return path.endsWith("/collection.yaml") ? words.notCompared.list : words.notCompared.unsupported;
}

function Changes({ answer }: { answer: FileChangesAnswer }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { comparison, path, since } = answer;
  // By its path now: it can be renamed while this shows.
  const source = fileSource(path, null);
  const nothing = answer.changes.length === 0 && !answer.more;
  const compared = useMemo(
    () =>
      comparison.kind === "text" && !nothing
        ? compareTexts(comparison.before, comparison.after)
        : { lines: [] },
    [comparison, nothing],
  );
  const lines = "lines" in compared ? compared.lines : [];
  const muted = [styles.note, { color: theme.muted }];
  // With the earlier version unknown, the line above already says why nothing is compared.
  const about = nothing
    ? null
    : comparison.kind === "text"
      ? "tooLong" in compared
        ? words.tooLong(compared.tooLong.toLocaleString())
        : since && words.comparedWith(when(since.atMs))
      : since === null && comparison.kind === "not-kept"
        ? null
        : notCompared(comparison, path);
  return (
    <FlatList
      data={lines}
      keyExtractor={(_, index) => String(index)}
      renderItem={({ item }) => <Line line={item} theme={theme} />}
      initialNumToRender={40}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: 24 + insets.bottom }}
      ListHeaderComponent={
        <View style={styles.head}>
          <Text accessibilityRole="header" style={[styles.name, { color: theme.ink }]}>
            {"name" in source ? source.name : path}
          </Text>
          {groupChanges(answer.changes).map((group, index) => (
            <View key={index} accessible style={styles.group}>
              <Text style={[styles.who, { color: theme.ink }]}>{words.authors(group.by)}</Text>
              <Text style={muted}>
                {words.times(group.count, when(group.firstMs), when(group.lastMs))}
              </Text>
            </View>
          ))}
          {nothing ? <Text style={muted}>{words.nothingNew}</Text> : null}
          {since === null ? (
            <Text style={muted}>{words.sinceUnknown}</Text>
          ) : answer.more ? (
            <Text style={muted}>{words.more}</Text>
          ) : null}
          {answer.clashed ? <Text style={muted}>{words.clashed}</Text> : null}
          {answer.renamedFrom ? (
            <Text style={muted}>{words.renamedFrom(answer.renamedFrom)}</Text>
          ) : null}
          {about ? (
            <Text
              accessibilityRole={lines.length > 0 ? "header" : undefined}
              style={[styles.compared, { color: theme.ink, borderColor: theme.line }]}
            >
              {about}
            </Text>
          ) : null}
        </View>
      }
      ListFooterComponent={
        since ? <Text style={[muted, styles.foot]}>{words.olderInHistory}</Text> : undefined
      }
    />
  );
}

/** One line of the comparison: a mark and a tint for an added or removed one, and stronger ones on its changed words. */
const Line = memo(function Line({ line, theme }: { line: UnifiedDiffLine; theme: Theme }) {
  if (line.kind === "note")
    return <Text style={[styles.note, styles.gap, { color: theme.subtle }]}>{line.text}</Text>;
  const { text, words: marked } = clipLine(line.text, line.words);
  const added = line.kind === "added";
  const changed = line.kind !== "context";
  const color = added ? theme.success : theme.danger;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of marked) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(
      <Text key={start} style={{ backgroundColor: `${color}40` }}>
        {text.slice(start, end)}
      </Text>,
    );
    at = end;
  }
  parts.push(text.slice(at));
  const spoken = text.trim() || words.blankLine;
  return (
    <View
      accessible
      accessibilityLabel={changed ? (added ? words.added(spoken) : words.removed(spoken)) : spoken}
      style={[styles.line, changed && { backgroundColor: `${color}1f` }]}
    >
      <Text style={[styles.mark, { color }]}>{changed ? (added ? "+" : "−") : ""}</Text>
      <Text
        style={[
          styles.text,
          { color: changed ? theme.ink : theme.muted },
          line.kind === "removed" && styles.removed,
        ]}
      >
        {parts}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  head: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 12, gap: 14 },
  name: { fontSize: 24, fontWeight: "700" },
  group: { gap: 2 },
  who: { fontSize: 17, fontWeight: "600" },
  note: { fontSize: 15, lineHeight: 20 },
  gap: { paddingHorizontal: 20, paddingVertical: 8 },
  compared: {
    fontSize: 15,
    lineHeight: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
  },
  foot: { paddingHorizontal: 20, paddingTop: 18 },
  line: { flexDirection: "row", paddingLeft: 10, paddingRight: 20, paddingVertical: 4 },
  mark: { width: 18, fontSize: 17, lineHeight: 24, textAlign: "center" },
  text: { flex: 1, fontSize: 17, lineHeight: 24 },
  removed: { textDecorationLine: "line-through" },
});
