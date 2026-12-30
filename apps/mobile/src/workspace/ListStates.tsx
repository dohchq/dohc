import { accountWords } from "@dohc/interface-words/account";
import { documentWords } from "@dohc/interface-words/documents";
import { noticesWords } from "@dohc/interface-words/notices";
import { TriangleAlert } from "../icons";
import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useAccountStatus, useAccountStores, useSignIn } from "../account/AccountProvider";
import { ProblemLine } from "../account/ProblemLine";
import { DohcMark } from "../DohcMark";
import { ActionPill } from "../notices/ActionPill";
import { serverName } from "../server/origin";
import { workspaceGap, type WorkspaceGap } from "../server/workspaceList";
import { useTheme } from "../theme";
import { TOUCH } from "../touch";

// The states a list shows in its own place, as the desktop's Home and chat list do.

/**
 * A list that could not load: the desktop's RetryRow, a warning mark and Try again. The cause is in the toast and the
 * Notices row, so VoiceOver hears the toast's title here instead.
 */
export function RetryRow({ label, onRetry }: { label: string; onRetry(): void }) {
  const theme = useTheme();
  return (
    <View
      style={styles.retry}
      accessible
      accessibilityLabel={label}
      accessibilityActions={[{ name: "activate", label: noticesWords.tryAgain }]}
      onAccessibilityAction={onRetry}
    >
      <TriangleAlert size={16} color={theme.danger} strokeWidth={2} />
      <ActionPill label={noticesWords.tryAgain} onPress={onRetry} />
    </View>
  );
}

/**
 * Reserve one row while reading. After 150 ms announce the wait and, for lists without other feedback, show it.
 */
export function HoldRow({ indicator = false }: { indicator?: boolean }) {
  const shown = useHeld();
  return (
    <View
      style={styles.hold}
      accessible={shown}
      accessibilityLabel={shown ? documentWords.loading : undefined}
    >
      {shown && indicator ? <ActivityIndicator size="small" accessible={false} /> : null}
    </View>
  );
}

export function HoldScreen() {
  const shown = useHeld();
  return (
    <View
      style={styles.screen}
      accessible={shown}
      accessibilityLabel={shown ? documentWords.loading : undefined}
    >
      {shown ? <ActivityIndicator size="large" /> : null}
    </View>
  );
}

/** True once 150 ms have passed since mounting, so a quick wait never flashes. */
export function useHeld() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return shown;
}

/** One muted line where a list has nothing: `No pages yet.` */
export function EmptyLine({ text }: { text: string }) {
  const theme = useTheme();
  return <Text style={[styles.empty, { color: theme.muted }]}>{text}</Text>;
}

/** Why no workspace is open, once the account's list says (workspaceGap); null while it loads or one is open. */
export function useWorkspaceGap(): WorkspaceGap | null {
  const { workspaces, currentWorkspaceId, choosingWorkspace } = useAccountStatus();
  return workspaceGap(workspaces, { currentWorkspaceId, choosing: choosingWorkspace });
}

/**
 * What a screen shows without a workspace open, on a canvas, page or chat: why the account's list could not load,
 * with Try again, or why no workspace shows on the phone. Null while the list loads, or once a workspace is open.
 */
export function NoWorkspace() {
  const theme = useTheme();
  const { reloadWorkspaces } = useAccountStores();
  const gap = useWorkspaceGap();
  const server = serverName(useSignIn().origin);
  if (!gap) return null;
  if (gap.kind === "failed")
    return (
      <View style={styles.message}>
        <ProblemLine text={accountWords.problem(gap.problem, server)} onRetry={reloadWorkspaces} />
      </View>
    );
  const text =
    gap.kind === "no-workspaces"
      ? accountWords.noWorkspaces(server)
      : gap.kind === "none-synced"
        ? accountWords.noneSynced
        : accountWords.noneShown;
  return (
    <View style={styles.message}>
      <Text style={[styles.text, { color: theme.muted }]}>{text}</Text>
    </View>
  );
}

/**
 * A failed read shows a warning. Something that's gone shows the dohc mark, even when the
 * screen lets the person refresh to check whether access has returned.
 */
export function ScreenFailure({
  text,
  cause,
  onRetry,
  retryLabel = noticesWords.tryAgain,
  status = onRetry ? "failed" : "gone",
}: {
  text: string;
  cause?: string;
  onRetry?(): void;
  retryLabel?: string;
  status?: "failed" | "gone";
}) {
  const theme = useTheme();
  return (
    <View style={styles.failure}>
      {status === "failed" ? (
        <TriangleAlert size={22} color={theme.danger} strokeWidth={1.9} />
      ) : (
        <DohcMark size={30} color={theme.line} />
      )}
      <Text
        style={[styles.failureText, { color: theme.muted }]}
        accessibilityRole={status === "failed" ? "alert" : undefined}
      >
        {text}
      </Text>
      {cause ? <Text style={[styles.failureText, { color: theme.muted }]}>{cause}</Text> : null}
      {onRetry ? <ActionPill label={retryLabel} onPress={onRetry} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  failure: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    paddingHorizontal: 32,
    paddingBottom: 80,
  },
  failureText: { fontSize: 15, lineHeight: 20, textAlign: "center" },
  retry: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: TOUCH,
    paddingHorizontal: 16,
  },
  hold: { height: 44, justifyContent: "center" },
  screen: { flex: 1, alignItems: "center", justifyContent: "center" },
  empty: { fontSize: 15, lineHeight: 20, paddingHorizontal: 16, paddingVertical: 12 },
  message: { paddingHorizontal: 16, paddingTop: 24 },
  text: { fontSize: 17, lineHeight: 22 },
});
