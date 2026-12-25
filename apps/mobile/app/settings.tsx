import { accountWords } from "@dohc/interface-words/account";
import { chatWords } from "@dohc/interface-words/notices";
import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import { useRouter } from "expo-router";
import { Bell, BellOff, Bot, Globe, Inbox, Smartphone } from "../src/icons";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, useSignIn } from "../src/account/AccountProvider";
import { Mark } from "../src/account/SettingsButton";
import { useAccountName } from "../src/account/useAccountName";
import { workspaceName } from "../src/chats/workspaceName";
import { confirm } from "../src/confirm";
import { recoveryRows } from "../src/conversation/outboxMessages";
import { useOutboxState } from "../src/conversation/useOutbox";
import { countUnsent } from "../src/home/unsentCapture";
import { pageTimings, timingOwner } from "../src/pages/pageTimings";
import { alertsSummary, type Alerts, type AlertsSummaryKind } from "../src/push/alerts";
import { useAlertsNow } from "../src/push/useAlertsNow";
import { signedInOnly } from "../src/sampleOnly";
import type { AccountWorkspace } from "../src/server/api";
import { serverName } from "../src/server/origin";
import { OutboxError } from "../src/server/outbox";
import type { WorkspaceList } from "../src/server/workspaceList";
import {
  SettingsGroup,
  SettingsIconWell,
  SettingsLinkRow,
  SettingsProblem,
  SettingsRow,
  settingsStyles,
  SettingsSwitch,
  SettingsWorkspaceMark,
} from "../src/settings/SettingsChrome";
import { launchTimings, type LaunchStep } from "../src/startup";
import { useLineClamp } from "../src/textScale";
import { useTheme } from "../src/theme";
import { pressFill, ripple, TOUCH } from "../src/touch";
import { EmptyLine, HoldRow } from "../src/workspace/ListStates";

const ALERT_STATUS_LABEL: Record<AlertsSummaryKind, string> = {
  on: accountWords.alertsStatus.on,
  off: accountWords.alertsStatus.off,
  paused: accountWords.alertsStatus.paused,
  "quiet-hours": accountWords.alertsStatus.quietHours,
  muted: accountWords.alertsStatus.muted,
  blocked: accountWords.alertsStatus.blocked,
  "needs-attention": accountWords.alertsStatus.needsAttention,
  unavailable: accountWords.alertsStatus.unavailable,
};

const LAUNCH_STEPS: readonly (readonly [LaunchStep, string])[] = [
  ["keychain", "Keychain read"],
  ["databases", "Databases open"],
  ["chosen", "Workspace chosen"],
  ["canvas", "Canvas shown"],
];

function SettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const {
    account,
    outbox,
    captureQueue,
    sketchDrafts,
    drafts,
    tappedReplies,
    pageDrafts,
    keptChanges,
    unsentCaptures,
    workspaces,
    reloadWorkspaces,
    setShowOnPhone,
    alerts,
  } = useAccount();
  const displayName = accountDisplayNameOf(useAccountName(signIn));
  const singleLine = useLineClamp(1);
  const initial = [...(displayName ?? signIn.email)][0]?.toUpperCase() ?? "";
  const server = serverName(signIn.origin);
  const router = useRouter();
  const outboxState = useOutboxState(outbox);
  const waiting = useMemo(() => {
    if (!outboxState) return 0;
    const { rows, unreadable } = recoveryRows(outboxState, {
      origin: signIn.origin,
      accountId: signIn.userId,
    });
    return rows.length + unreadable.length;
  }, [outboxState, signIn]);
  const ownedShownIds = useMemo(
    () =>
      workspaces.status === "ready"
        ? workspaces.workspaces.filter((w) => w.showOnPhone).map((w) => w.workspaceId)
        : [],
    [workspaces],
  );

  const [signOutFailed, setSignOutFailed] = useState<string | null>(null);
  const leave = useCallback(() => {
    setSignOutFailed(null);
    account.signOut().catch((error: unknown) => {
      if (signIn.isCurrent())
        setSignOutFailed(
          error instanceof OutboxError
            ? accountWords.signOutFailed
            : accountWords.signOutNotStarted,
        );
    });
  }, [account, signIn]);
  const signOut = useCallback(async () => {
    // Asked again after, as one can reach its draft, or be tapped, while the drafts are counted.
    const unplaced = tappedReplies.unplaced();
    const [sketches, unsent, pages, listChanges] = await Promise.all([
      sketchDrafts.count(signIn).catch(() => null),
      drafts.count(signIn).catch(() => null),
      pageDrafts.count(signIn).catch(() => null),
      keptChanges.count(signIn).catch(() => null),
    ]);
    const counts = unplaced || tappedReplies.unplaced() ? null : outbox.signOutCounts();
    const captures = captureQueue.signOutCount();
    // A damaged file goes whole, with what every account left in it.
    const damaged = outbox.state().status === "damaged";
    const message = damaged
      ? chatWords.deleteDamagedBody
      : accountWords.signOutBody(
          counts && unsent !== null ? { ...counts, unsent: counts.unsent + unsent } : null,
          captures === null ? null : captures + countUnsent(unsentCaptures, signIn),
          sketches,
          pages,
          listChanges,
        );
    if (
      await confirm({
        title: accountWords.signOutTitle(server),
        message,
        confirm: accountWords.signOut,
        destructive: true,
      })
    ) {
      if (damaged) outbox.agreeToDestroy();
      leave();
    }
  }, [
    captureQueue,
    drafts,
    keptChanges,
    leave,
    outbox,
    pageDrafts,
    server,
    signIn,
    sketchDrafts,
    tappedReplies,
    unsentCaptures,
  ]);
  // kept.db can be found damaged since the person agreed, and it goes whole, so they are told so first.
  const retrySignOut = () => (outbox.state().status === "damaged" ? void signOut() : leave());

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[settingsStyles.page, { paddingBottom: 48 + insets.bottom }]}
    >
      <SettingsGroup>
        <View style={styles.profileRow}>
          <Mark color={theme.accent} ink={theme.bg} initial={initial} size={52} />
          <View style={styles.profileText}>
            <Text
              style={[styles.profileName, { color: theme.ink }]}
              numberOfLines={singleLine}
              ellipsizeMode={displayName ? "tail" : "middle"}
            >
              {displayName ?? signIn.email}
            </Text>
            {displayName ? (
              <Text
                style={[styles.profileEmail, { color: theme.muted }]}
                numberOfLines={singleLine}
                ellipsizeMode="middle"
              >
                {signIn.email}
              </Text>
            ) : null}
          </View>
        </View>
        <SettingsRow
          lead={<SettingsIconWell icon={Globe} />}
          title={accountWords.server}
          detail={server}
        />
      </SettingsGroup>

      <WorkspacesSection
        workspaces={workspaces}
        server={server}
        onRetry={reloadWorkspaces}
        onChange={setShowOnPhone}
      />

      {alerts ? (
        <AlertsLinkSection
          alerts={alerts}
          ownedShownIds={ownedShownIds}
          onOpen={() => router.push("/settings-notifications")}
        />
      ) : null}

      <SettingsGroup title={accountWords.access} inset={58}>
        <SettingsLinkRow
          icon={Smartphone}
          title={accountWords.signedInDevices}
          onPress={() => router.push("/settings-sessions")}
        />
        <SettingsLinkRow
          icon={Bot}
          title={accountWords.agents}
          onPress={() => router.push("/settings-agents")}
        />
        <SettingsLinkRow
          icon={Inbox}
          title={chatWords.messagesOnPhone}
          badge={waiting > 0 ? waiting : undefined}
          onPress={() => router.push("/outbox")}
        />
      </SettingsGroup>

      <SettingsGroup>
        {signOutFailed ? <SettingsProblem text={signOutFailed} onRetry={retrySignOut} /> : null}
        <Pressable
          accessibilityRole="button"
          android_ripple={ripple(theme)}
          onPress={() => void signOut()}
          style={({ pressed }) => [styles.signOut, pressFill(theme, pressed)]}
        >
          <Text style={[styles.signOutLabel, { color: theme.danger }]}>{accountWords.signOut}</Text>
        </Pressable>
      </SettingsGroup>

      {launchTimings ? (
        <SettingsGroup title="Launch">
          {LAUNCH_STEPS.map(([step, title]) => {
            const mark = launchTimings?.marks().get(step);
            return (
              <SettingsRow
                key={step}
                title={mark?.from ? `${title} (${mark.from})` : title}
                detail={`${mark?.ms ?? "-"} ms`}
              />
            );
          })}
        </SettingsGroup>
      ) : null}
      {pageTimings ? (
        <SettingsGroup title="Page opens">
          {pageTimings.opens(timingOwner(signIn)).map((open, index) => (
            <SettingsRow
              key={index}
              title={open.name}
              detail={`read ${open.read ?? "-"}, editor ${open.started ?? "-"}, painted ${open.painted ?? "-"} ms`}
            />
          ))}
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

type WorkspacesProps = {
  workspaces: WorkspaceList;
  server: string;
  onRetry(): void;
  onChange(workspaceId: string, showOnPhone: boolean): void;
};

function WorkspacesSection({ workspaces, server, onRetry, onChange }: WorkspacesProps) {
  if (workspaces.status !== "ready")
    return (
      <SettingsGroup title={accountWords.showOnPhone}>
        {workspaces.status === "loading" ? (
          <View style={settingsStyles.holdSlot}>
            <HoldRow />
          </View>
        ) : (
          <SettingsProblem
            text={accountWords.problem(workspaces.problem, server)}
            onRetry={onRetry}
          />
        )}
      </SettingsGroup>
    );
  const problem = workspaces.problem ? (
    <SettingsGroup>
      <SettingsProblem text={accountWords.problem(workspaces.problem, server)} onRetry={onRetry} />
    </SettingsGroup>
  ) : null;
  if (workspaces.workspaces.length === 0)
    return (
      <>
        {problem}
        <SettingsGroup title={accountWords.showOnPhone}>
          <EmptyLine text={accountWords.noWorkspaces(server)} />
        </SettingsGroup>
      </>
    );
  return (
    <View style={styles.section}>
      {problem}
      <SettingsGroup title={accountWords.showOnPhone} inset={60}>
        {workspaces.workspaces.map((workspace) => (
          <ShowOnPhoneRow
            key={workspace.workspaceId}
            workspace={workspace}
            pending={workspaces.pending.has(workspace.workspaceId)}
            onChange={onChange}
          />
        ))}
      </SettingsGroup>
    </View>
  );
}

function AlertsLinkSection({
  alerts,
  ownedShownIds,
  onOpen,
}: {
  alerts: Alerts;
  ownedShownIds: readonly string[];
  onOpen(): void;
}) {
  const theme = useTheme();
  const state = useSyncExternalStore(alerts.subscribe, alerts.state);
  const now = useAlertsNow(state);
  if (state.status === "loading")
    return (
      <SettingsGroup>
        <View style={settingsStyles.holdSlot}>
          <HoldRow />
        </View>
      </SettingsGroup>
    );
  const summary = alertsSummary(state, ownedShownIds, now);
  const warning = summary === "blocked" || summary === "needs-attention";
  const offIcon =
    summary === "off" || summary === "blocked" || summary === "muted" || summary === "unavailable";
  const iconColor = warning ? theme.danger : summary === "unavailable" ? theme.muted : theme.ink;
  return (
    <SettingsGroup>
      <SettingsLinkRow
        icon={offIcon ? BellOff : Bell}
        iconColor={iconColor}
        title={accountWords.alerts}
        value={summary ? ALERT_STATUS_LABEL[summary] : undefined}
        valueDanger={warning}
        onPress={onOpen}
      />
    </SettingsGroup>
  );
}

type WorkspaceRowProps = {
  workspace: AccountWorkspace;
  pending: boolean;
  onChange(workspaceId: string, showOnPhone: boolean): void;
};

function ShowOnPhoneRow({ workspace, pending, onChange }: WorkspaceRowProps) {
  const name = workspaceName(workspace);
  return (
    <SettingsRow
      lead={
        <SettingsWorkspaceMark
          workspaceId={workspace.workspaceId}
          name={name}
          dimmed={!workspace.canOpen}
        />
      }
      title={name}
      detail={workspace.canOpen ? undefined : accountWords.notSyncedYet}
      trailing={
        <SettingsSwitch
          value={workspace.showOnPhone}
          disabled={pending}
          onValueChange={(value) => onChange(workspace.workspaceId, value)}
          accessibilityLabel={accountWords.showOnPhoneLabel(name)}
        />
      }
    />
  );
}

const styles = StyleSheet.create({
  profileRow: { flexDirection: "row", alignItems: "center", gap: 14, padding: 16 },
  profileText: { flex: 1, gap: 2 },
  profileName: { fontSize: 20, lineHeight: 25, fontWeight: "600" },
  profileEmail: { fontSize: 15, lineHeight: 20 },
  section: { gap: 12 },
  signOut: {
    minHeight: Math.max(52, TOUCH),
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  signOutLabel: { fontSize: 17, fontWeight: "600" },
});

export default signedInOnly(SettingsScreen);
