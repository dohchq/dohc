import { accountWords } from "@dohc/interface-words/account";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useShownWorkspaces } from "../chats/Workspaces";
import { useShowing, useVisible } from "../conversation/useVisible";
import { haptics } from "../haptics";
import { NotYet } from "../NotYet";
import { shownProblem } from "../server/client";
import { directInitials, type DirectMemberEntry } from "../server/directStore";
import { serverName } from "../server/origin";
import { phoneWrites } from "../server/phoneWrites";
import { useTheme, workspaceMarkFills } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { useRowPress } from "../useRowPress";
import { HoldRow, ScreenFailure } from "../workspace/ListStates";

interface Roster {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly people: readonly DirectMemberEntry[];
}

export function NewDirectSheet() {
  const { direct } = useAccountStores();
  const signIn = useSignIn();
  const { workspaces } = useShownWorkspaces();
  const theme = useTheme();
  const router = useRouter();
  const visible = useVisible();
  const showing = useShowing(visible);
  const server = serverName(signIn.origin);
  const [rosters, setRosters] = useState<readonly Roster[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pickAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!visible) pickAbort.current?.abort();
  }, [visible]);
  useEffect(() => () => pickAbort.current?.abort(), []);

  useEffect(() => {
    if (!phoneWrites || !direct) return;
    if (workspaces.length === 0) {
      setRosters([]);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setRosters(null);
    setError(null);
    void Promise.allSettled(
      workspaces.map(async (ws) => ({
        workspaceId: ws.id,
        workspaceName: ws.name,
        people: await direct.listWorkspaceMembers(ws.id, controller.signal),
      })),
    ).then((results) => {
      if (controller.signal.aborted || !signIn.isCurrent()) return;
      const loaded: Roster[] = [];
      let firstProblem: string | null = null;
      for (const r of results) {
        if (r.status === "fulfilled") {
          if (r.value.people.length > 0) loaded.push(r.value);
        } else if (firstProblem === null) {
          const p = shownProblem(r.reason);
          if (p !== null) firstProblem = accountWords.problem(p, server);
        }
      }
      if (loaded.length === 0 && firstProblem && results.every((r) => r.status === "rejected"))
        setError(firstProblem);
      setRosters(loaded);
    });
    return () => controller.abort();
  }, [direct, signIn, workspaces, server, attempt]);

  const pick = useCallback(
    async (entry: DirectMemberEntry) => {
      if (!phoneWrites || !direct || busy) return;
      const stillShowing = showing();
      const controller = new AbortController();
      pickAbort.current?.abort();
      pickAbort.current = controller;
      setBusy(true);
      setError(null);
      try {
        const res = await direct.resolvePerson(
          { workspaceId: entry.workspaceId, memberId: entry.memberId },
          controller.signal,
        );
        if (controller.signal.aborted || !stillShowing() || !signIn.isCurrent()) return;
        haptics.tick();
        const name = res.person.name ?? entry.name ?? "Someone";
        router.replace(
          res.conversationId !== null
            ? { pathname: "/direct/[id]", params: { id: res.conversationId, name } }
            : {
                pathname: "/direct/[id]",
                params: {
                  id: "new",
                  workspaceId: entry.workspaceId,
                  memberId: entry.memberId,
                  name,
                  blocked: res.person.blocked ? "1" : "0",
                },
              },
        );
      } catch (cause) {
        if (controller.signal.aborted || !stillShowing() || !signIn.isCurrent()) return;
        const p = shownProblem(cause);
        setError(p ? accountWords.problem(p, server) : "dohc could not start this message.");
      } finally {
        if (pickAbort.current === controller) {
          pickAbort.current = null;
          setBusy(false);
        }
      }
    },
    [direct, busy, showing, signIn, router, server],
  );

  if (!phoneWrites) return <NotYet symbol="hammer" />;

  return (
    <ScrollView contentContainerStyle={styles.sheet}>
      <Text style={[styles.title, { color: theme.ink }]} accessibilityRole="header">
        New message
      </Text>
      {rosters === null ? (
        <HoldRow />
      ) : error && rosters.length === 0 ? (
        <ScreenFailure
          text="dohc could not read your workspace members."
          cause={error}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : workspaces.length === 0 ? (
        <Text style={[styles.empty, { color: theme.muted }]}>
          Turn on Show on phone for a workspace in Settings to message its people.
        </Text>
      ) : rosters.length === 0 ? (
        <Text style={[styles.empty, { color: theme.muted }]}>
          No one else in your workspaces yet.
        </Text>
      ) : (
        <>
          {error ? (
            <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          {rosters.map((roster) => (
            <View key={roster.workspaceId} style={styles.group}>
              {rosters.length > 1 ? (
                <Text style={[styles.heading, { color: theme.muted }]} accessibilityRole="header">
                  {roster.workspaceName}
                </Text>
              ) : null}
              {roster.people.map((person) => (
                <PersonRow
                  key={`${person.workspaceId}:${person.memberId}`}
                  entry={person}
                  busy={busy}
                  onPick={pick}
                />
              ))}
            </View>
          ))}
        </>
      )}
    </ScrollView>
  );
}

function PersonRow({
  entry,
  busy,
  onPick,
}: {
  entry: DirectMemberEntry;
  busy: boolean;
  onPick(entry: DirectMemberEntry): void;
}) {
  const theme = useTheme();
  const name = entry.name ?? "Someone";
  const fill = workspaceMarkFills[entry.paletteSlot % workspaceMarkFills.length] ?? theme.subtle;
  const press = useRowPress({ onPress: () => onPick(entry) });
  return (
    <Pressable
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityState={{ disabled: busy }}
      android_ripple={ripple(theme)}
      {...press.handlers}
      style={[styles.row, pressFill(theme, press.pressed)]}
    >
      <View style={[styles.avatar, { backgroundColor: fill }]}>
        <Text style={styles.initials} allowFontScaling={false}>
          {directInitials(name)}
        </Text>
      </View>
      <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
        {name}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sheet: { paddingHorizontal: 8, paddingTop: 20, paddingBottom: 32 },
  title: { fontSize: 17, fontWeight: "600", paddingHorizontal: 12, paddingBottom: 8 },
  empty: { fontSize: 15, lineHeight: 20, paddingHorizontal: 12, paddingVertical: 8 },
  error: { fontSize: 15, lineHeight: 20, paddingHorizontal: 12, paddingBottom: 8 },
  group: { paddingTop: 6 },
  heading: { fontSize: 13, fontWeight: "600", paddingHorizontal: 12, paddingVertical: 6 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: TOUCH + 4,
    paddingHorizontal: 12,
    borderRadius: 12,
    overflow: "hidden",
  },
  avatar: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  initials: { color: "#fff", fontSize: 12, fontWeight: "700" },
  name: { flex: 1, fontSize: 17 },
});
