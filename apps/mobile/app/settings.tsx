import { accountWords } from "@dohc/interface-words/account";
import { chatWords } from "@dohc/interface-words/notices";
import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import { useRouter } from "expo-router";
import { Bell, BellOff, Bot, Globe, Inbox, Smartphone } from "lucide-react-native";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAccount, useSignIn } from "../src/account/AccountProvider";
import { Mark } from "../src/account/SettingsButton";
import { useAccountName } from "../src/account/useAccountName";
import { workspaceName } from "../src/chats/workspaceName";
import { confirm } from "../src/confirm";
import { recoveryRows } from "../src/conversation/outboxMessages";
import { useOutboxState } from "../src/conversation/useOutbox";
import { ActionPill } from "../src/notices/ActionPill";
import { pageTimings, timingOwner } from "../src/pages/pageTimings";
import type { Alerts } from "../src/push/alerts";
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
} from "../src/settings/SettingsChrome";
import { launchTimings, type LaunchStep } from "../src/startup";
import { markColor, useTheme } from "../src/theme";
import { ripple, TOUCH } from "../src/touch";
import { EmptyLine, HoldRow } from "../src/workspace/ListStates";

const LAUNCH_STEPS: readonly (readonly [LaunchStep, string])[] = [
  ["keychain", "Keychain read"],
  ["databases", "Databases open"],
  ["chosen", "Workspace chosen"],
  ["chats", "Chats shown"],
];

function SettingsScreen() {
  const theme = useTheme();
  const signIn = useSignIn();
  const { account, outbox, captureQueue, workspaces, reloadWorkspaces, setShowOnPhone, alerts } =
    useAccount();
  const displayName = accountDisplayNameOf(useAccountName(signIn));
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
      contentContainerStyle={settingsStyles.page}
    >
      <SettingsGroup>
        <View style={styles.profileRow}>
          <Mark color={theme.accent} ink={theme.bg} initial={initial} size={52} />
          <View style={styles.profileText}>
            <Text
              style={[styles.profileName, { color: theme.ink }]}
              numberOfLines={1}
              ellipsizeMode={displayName ? "tail" : "middle"}
            >
              {displayName ?? signIn.email}
            </Text>
            {displayName ? (
              <Text
                style={[styles.profileEmail, { color: theme.muted }]}
                numberOfLines={1}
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
          trailing={
            <Text
              style={[styles.serverValue, { color: theme.muted }]}
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {server}
            </Text>
          }
        />
      </SettingsGroup>

      <WorkspacesSection
        workspaces={workspaces}
        server={server}
        onRetry={reloadWorkspaces}
        onChange={setShowOnPhone}
      />

      {alerts ? <AlertsSection alerts={alerts} server={server} /> : null}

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
      </SettingsGroup>

      {phoneWrites ? (
        <SettingsGroup inset={58}>
          <SettingsLinkRow
            icon={Inbox}
            title={chatWords.messagesOnPhone}
            badge={waiting > 0 ? waiting : undefined}
            onPress={() => router.push("/outbox")}
          />
        </SettingsGroup>
      ) : null}

      <View style={styles.signOutGroup}>
        {signOutFailed ? (
          <SettingsGroup>
            <SettingsProblem text={signOutFailed} onRetry={leave} />
          </SettingsGroup>
        ) : null}
        <SettingsGroup>
          <Pressable
            accessibilityRole="button"
            android_ripple={ripple(theme)}
            onPress={() => void signOut()}
            style={({ pressed }) => [
              styles.signOut,
              pressed && Platform.OS === "ios" ? { backgroundColor: pressedFill } : null,
            ]}
          >
            <Text style={[styles.signOutLabel, { color: theme.danger }]}>
              {accountWords.signOut}
            </Text>
          </Pressable>
        </SettingsGroup>
      </View>

      {launchTimings ? (
        <SettingsGroup title="Launch">
          {LAUNCH_STEPS.map(([step, title]) => {
            const mark = launchTimings?.marks().get(step);
            return (
              <SettingsRow
                key={step}
                title={mark?.from ? `${title} (${mark.from})` : title}
                trailing={
                  <Text style={[styles.metric, { color: theme.muted }]}>
                    {`${mark?.ms ?? "-"} ms`}
                  </Text>
                }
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

function WorkspacesSection({
  workspaces,
  server,
  onRetry,
  onChange,
}: {
  workspaces: WorkspaceList;
  server: string;
  onRetry(): void;
  onChange(workspaceId: string, showOnPhone: boolean): void;
}) {
  const theme = useTheme();
  if (workspaces.status === "loading")
    return (
      <SettingsGroup title={accountWords.showOnPhone}>
        <HoldRow />
      </SettingsGroup>
    );
  if (workspaces.status === "failed")
    return (
      <SettingsGroup title={accountWords.showOnPhone}>
        <SettingsProblem
          text={accountWords.problem(workspaces.problem, server)}
          onRetry={onRetry}
        />
      </SettingsGroup>
    );
  const problem = workspaces.problem ? (
    <SettingsProblem text={accountWords.problem(workspaces.problem, server)} onRetry={onRetry} />
  ) : null;
  if (workspaces.workspaces.length === 0)
    return (
      <SettingsGroup title={accountWords.showOnPhone}>
        {problem}
        <EmptyLine text={accountWords.noWorkspaces(server)} />
      </SettingsGroup>
    );
  const groups = workspaceGroups(workspaces.workspaces);
  const rows = (list: readonly AccountWorkspace[]) =>
    list.map((workspace) => (
      <ShowOnPhoneRow
        key={workspace.workspaceId}
        workspace={workspace}
        pending={workspaces.pending.has(workspace.workspaceId)}
        onChange={onChange}
      />
    ));
  if (groups.shared.length === 0)
    return (
      <SettingsGroup title={accountWords.showOnPhone} inset={60}>
        {problem}
        {rows(groups.own)}
      </SettingsGroup>
    );
  return (
    <View style={styles.splitSection}>
      <Text style={[styles.sectionHeading, { color: theme.muted }]} accessibilityRole="header">
        {accountWords.showOnPhone}
      </Text>
      {problem ? <SettingsGroup>{problem}</SettingsGroup> : null}
      {groups.own.length > 0 ? (
        <SettingsGroup subtitle={accountWords.yourWorkspaces} inset={60}>
          {rows(groups.own)}
        </SettingsGroup>
      ) : null}
      <SettingsGroup subtitle={accountWords.sharedWithYou} inset={60}>
        {rows(groups.shared)}
      </SettingsGroup>
    </View>
  );
}

function AlertsSection({ alerts, server }: { alerts: Alerts; server: string }) {
  const theme = useTheme();
  const state = useSyncExternalStore(alerts.subscribe, alerts.state);
  if (state.status === "loading")
    return (
      <SettingsGroup>
        <HoldRow />
      </SettingsGroup>
    );
  if (state.status === "unavailable")
    return (
      <SettingsGroup>
        <SettingsRow
          lead={<SettingsIconWell icon={BellOff} color={theme.muted} />}
          title={accountWords.alerts}
          detail={accountWords.alertsUnavailable(server)}
        />
      </SettingsGroup>
    );
  return (
    <SettingsGroup footer={state.denied ? undefined : accountWords.alertsDetail}>
      {state.problem ? (
        <SettingsProblem
          text={
            state.problem === "kept"
              ? accountWords.alertsNotSaved
              : accountWords.problem(state.problem, server)
          }
          onRetry={alerts.retry}
        />
      ) : null}
      <SettingsRow
        lead={
          <SettingsIconWell
            icon={state.denied ? BellOff : Bell}
            color={state.denied ? theme.warning : theme.ink}
          />
        }
        title={accountWords.alerts}
        detail={state.denied ? accountWords.alertsDenied : undefined}
        trailing={
          state.denied ? (
            <ActionPill
              label={accountWords.openSettings}
              onPress={() => void Linking.openSettings()}
            />
          ) : (
            <SettingsSwitch
              value={state.on}
              disabled={state.busy}
              onValueChange={(on) => (on ? alerts.turnOn() : alerts.turnOff())}
              accessibilityLabel={accountWords.alerts}
            />
          )
        }
      />
    </SettingsGroup>
  );
}

function ShowOnPhoneRow({
  workspace,
  pending,
  onChange,
}: {
  workspace: AccountWorkspace;
  pending: boolean;
  onChange(workspaceId: string, showOnPhone: boolean): void;
}) {
  const name = workspaceName(workspace);
  const initial = [...name][0]?.toUpperCase() ?? "";
  const roleLabel = workspace.role === "owner" ? undefined : accountWords.roles[workspace.role];
  const detail = roleLabel ?? (!workspace.canOpen ? accountWords.notSyncedYet : undefined);
  const secondDetail = roleLabel && !workspace.canOpen ? accountWords.notSyncedYet : undefined;
  return (
    <SettingsRow
      lead={
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            styles.workspaceMark,
            { backgroundColor: markColor(workspace.workspaceId) },
            !workspace.canOpen ? styles.dimmed : null,
          ]}
        >
          <Text style={styles.workspaceInitial} allowFontScaling={false}>
            {initial}
          </Text>
        </View>
      }
      title={name}
      detail={detail}
      secondDetail={secondDetail}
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
  profileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  profileText: { flex: 1, gap: 2 },
  profileName: { fontSize: 20, lineHeight: 25, fontWeight: "600" },
  profileEmail: { fontSize: 15, lineHeight: 20 },
  serverValue: { fontSize: 15, flexShrink: 1, maxWidth: "60%" },
  splitSection: { gap: 12 },
  sectionHeading: { fontSize: 13, fontWeight: "600", paddingHorizontal: 16, marginBottom: -4 },
  workspaceMark: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  workspaceInitial: { color: "#fff", fontSize: 15, fontWeight: "700" },
  dimmed: { opacity: 0.45 },
  signOutGroup: { gap: 10 },
  signOut: {
    minHeight: Math.max(52, TOUCH),
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  signOutLabel: { fontSize: 17, fontWeight: "600" },
  metric: { fontSize: 14, fontVariant: ["tabular-nums"] },
});

export default signedInOnly(SettingsScreen);
