import { accountWords } from "@dohc/interface-words/account";
import { chatWords } from "@dohc/interface-words/notices";
import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import { useRouter } from "expo-router";
import { Bell, BellOff, Bot, Globe, Inbox, Smartphone } from "lucide-react-native";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, useSignIn } from "../src/account/AccountProvider";
import { Mark } from "../src/account/SettingsButton";
import { useAccountName } from "../src/account/useAccountName";
import { workspaceName } from "../src/chats/workspaceName";
import { confirm } from "../src/confirm";
import { recoveryRows } from "../src/conversation/outboxMessages";
import { useOutboxState } from "../src/conversation/useOutbox";
import { pageTimings, timingOwner } from "../src/pages/pageTimings";
import { alertsSummary, type Alerts, type AlertsSummaryKind } from "../src/push/alerts";
import { useAlertsNow } from "../src/push/useAlertsNow";
import { signedInOnly } from "../src/sampleOnly";
import type { AccountWorkspace } from "../src/server/api";
import { serverName } from "../src/server/origin";
import { OutboxError } from "../src/server/outbox";
import { phoneWrites } from "../src/server/phoneWrites";
import { workspaceGroups, type WorkspaceList } from "../src/server/workspaceList";
import {
  cardPressFill,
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
import { ripple, TOUCH } from "../src/touch";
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
  ["chats", "Chats shown"],
];

function SettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const { account, outbox, captureQueue, workspaces, reloadWorkspaces, setShowOnPhone, alerts } =
    useAccount();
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
        ? workspaces.workspaces
            .filter((w) => w.role === "owner" && w.showOnPhone)
            .map((w) => w.workspaceId)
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
    const message = accountWords.signOutBody(outbox.signOutCounts(), captureQueue.signOutCount());
    if (
      await confirm({
        title: accountWords.signOutTitle(server),
        message,
        confirm: accountWords.signOut,
        destructive: true,
      })
    )
      leave();
  }, [captureQueue, leave, outbox, server]);

  const pressedFill = cardPressFill(theme);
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
          title={accountWords.sessions}
          onPress={() => router.push("/settings-sessions")}
        />
        <SettingsLinkRow
          icon={Bot}
          title={accountWords.agents}
          onPress={() => router.push("/settings-agents")}
        />
        {phoneWrites ? (
          <SettingsLinkRow
            icon={Inbox}
            title={chatWords.messagesOnPhone}
            badge={waiting > 0 ? waiting : undefined}
            onPress={() => router.push("/outbox")}
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup>
        {signOutFailed ? <SettingsProblem text={signOutFailed} onRetry={leave} /> : null}
        <Pressable
          accessibilityRole="button"
          android_ripple={ripple(theme)}
          onPress={() => void signOut()}
          style={({ pressed }) => [
            styles.signOut,
            pressed && Platform.OS === "ios" ? { backgroundColor: pressedFill } : null,
          ]}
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
  const theme = useTheme();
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
  const { own, shared } = workspaceGroups(workspaces.workspaces);
  const sections: readonly (readonly [string, readonly AccountWorkspace[]])[] =
    shared.length === 0
      ? [[accountWords.showOnPhone, own]]
      : [
          [accountWords.yourWorkspaces, own],
          [accountWords.sharedWithYou, shared],
        ];
  return (
    <View style={styles.splitSection}>
      {problem}
      {shared.length > 0 ? (
        <Text style={[settingsStyles.heading, { color: theme.muted }]} accessibilityRole="header">
          {accountWords.showOnPhone}
        </Text>
      ) : null}
      {sections.map(([title, list]) => (
        <SettingsGroup key={title} title={title} inset={60}>
          {list.map((workspace) => (
            <ShowOnPhoneRow
              key={workspace.workspaceId}
              workspace={workspace}
              pending={workspaces.pending.has(workspace.workspaceId)}
              onChange={onChange}
            />
          ))}
        </SettingsGroup>
      ))}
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
  const roleLabel = workspace.role === "owner" ? undefined : accountWords.roles[workspace.role];
  const notSynced = !workspace.canOpen ? accountWords.notSyncedYet : undefined;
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
      detail={roleLabel ?? notSynced}
      secondDetail={roleLabel ? notSynced : undefined}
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
  splitSection: { gap: 12 },
  signOut: {
    minHeight: Math.max(52, TOUCH),
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  signOutLabel: { fontSize: 17, fontWeight: "600" },
});

export default signedInOnly(SettingsScreen);
