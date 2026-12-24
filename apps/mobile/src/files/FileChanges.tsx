import { noticesWords } from "@dohc/interface-words/notices";
import { changeWords as words } from "@dohc/interface-words/workspace";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  buildUnifiedDiffLines,
  computeTextDiff,
  type UnifiedDiffLine,
} from "@dohc/workspace-contracts/text-diff";
import { useLocalSearchParams } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useVisible } from "../conversation/useVisible";
import type { ServerClient } from "../server/client";
import {
  clipLine,
  groupChanges,
  readFileChanges,
  type FileChangesAnswer,
} from "../server/fileChanges";
import { useServerList } from "../settings/useServerList";
import { Strip } from "../pages/pageParts";
import { useTheme, type Theme } from "../theme";
import { HoldScreen, ScreenFailure } from "../workspace/ListStates";
import { useFeed, useProblemText } from "../workspace/useView";

/** How many lines of the comparison are drawn. The rest are counted in a note under them. */
const MAX_LINES = 400;
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const param = (value: string | string[] | undefined) =>
  typeof value === "string" && value.length > 0 ? value : null;

/** Everything saved to one file since the change this person last saw: who, when, and the text then and now. */
export function FileChangesScreen() {
  const params = useLocalSearchParams<{
    workspace?: string | string[];
    instance?: string;
    path?: string | string[];
    objectId?: string | string[];
    since?: string | string[];
    heading?: string | string[];
  }>();
  const { data } = useAccountStores();
  // A workspace that stops reaching this phone takes what it showed with it.
  useFeed();
  const path = param(params.path);
  const objectId = param(params.objectId);
  const since = param(params.since);
  if (
    !data?.isOpen() ||
    data.workspaceId !== params.workspace ||
    (params.instance !== undefined && params.instance !== String(data.instance)) ||
    path === null ||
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
      path={path}
      name={param(params.heading) ?? path.slice(path.lastIndexOf("/") + 1)}
      objectId={objectId}
      since={since}
    />
  );
}

function Shown({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return <View style={[styles.screen, { backgroundColor: theme.bg }]}>{children}</View>;
}

function FileChanges(props: {
  workspaceId: string;
  path: string;
  name: string;
  objectId: string;
  since: string;
}) {
  const { workspaceId, objectId, since } = props;
  const theme = useTheme();
  const signIn = useSignIn();
  const { data } = useAccountStores();
  const problemText = useProblemText();
  const visible = useVisible();
  const read = useCallback(
    (client: ServerClient) => readFileChanges(client, workspaceId, objectId, since),
    [workspaceId, objectId, since],
  );
  const { load, reload } = useServerList(signIn, read);
  // It stays right while it shows: a change saved meanwhile is read too, and so is one missed while it was covered.
  const covered = useRef(false);
  useEffect(() => {
    if (!visible) {
      covered.current = true;
      return;
    }
    if (covered.current) reload();
    covered.current = false;
    return data?.subscribeChanges((changed) => {
      if (changed === null || changed.files?.length === 0 || changed.files?.includes(objectId))
        reload();
    });
  }, [visible, data, objectId, reload]);
  if (load.status === "loading")
    return (
      <Shown>
        <HoldScreen />
      </Shown>
    );
  if (load.status === "failed")
    return (
      <Shown>
        <ScreenFailure text={words.failed} cause={problemText(load.problem)} onRetry={reload} />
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
          onAction={reload}
        />
      ) : null}
      <Changes name={props.name} path={props.path} answer={load.value.answer} />
    </Shown>
  );
}

/** Why nothing is compared, in the words for the kind of work it is. */
function notCompared(kind: Exclude<FileChangesAnswer["comparison"]["kind"], "text">, path: string) {
  if (kind !== "unsupported") return words.notCompared[kind];
  if (fileKindForPath(path).displayKind === "drawing") return words.notCompared.sketch;
  return path.endsWith("/collection.yaml") ? words.notCompared.list : words.notCompared.unsupported;
}

function Changes({
  name,
  path,
  answer,
}: {
  name: string;
  path: string;
  answer: FileChangesAnswer;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { comparison, since } = answer;
  const nothing = answer.changes.length === 0 && !answer.more;
  const lines = useMemo(
    () =>
      comparison.kind === "text" && !nothing
        ? buildUnifiedDiffLines(computeTextDiff(comparison.before, comparison.after, MAX_LINES))
        : [],
    [comparison, nothing],
  );
  const muted = [styles.note, { color: theme.muted }];
  // With the earlier version unknown, the line above already says why nothing is compared.
  const compared = nothing
    ? null
    : comparison.kind === "text"
      ? since && words.comparedWith(when(since.atMs))
      : since === null && comparison.kind === "not-kept"
        ? null
        : notCompared(comparison.kind, path);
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
            {name}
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
          {answer.renamedFrom ? (
            <Text style={muted}>{words.renamedFrom(answer.renamedFrom)}</Text>
          ) : null}
          {compared ? (
            <Text
              accessibilityRole={comparison.kind === "text" ? "header" : undefined}
              style={[styles.compared, { color: theme.ink, borderColor: theme.line }]}
            >
              {compared}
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
