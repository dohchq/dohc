import { accountWords } from "@dohc/interface-words/account";
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  canonicalTimeZoneName,
  isTimeZoneShape,
  type PushNotificationCategory,
  type PushNotificationPreferences,
  type PushQuietHours,
} from "@dohc/workspace-contracts/push-subscriptions";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { Bell, BellOff } from "../src/icons";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAccount, useAccountStores, useSignIn } from "../src/account/AccountProvider";
import { workspaceName } from "../src/chats/workspaceName";
import { choose } from "../src/confirm";
import { ActionPill } from "../src/notices/ActionPill";
import { NotYet } from "../src/NotYet";
import type { Alerts } from "../src/push/alerts";
import { useAlertsNow } from "../src/push/useAlertsNow";
import { signedInOnly } from "../src/sampleOnly";
import { serverName } from "../src/server/origin";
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
import { useTheme } from "../src/theme";
import { pressFill, ripple, TOUCH } from "../src/touch";
import { HoldRow } from "../src/workspace/ListStates";

const DEFAULT_QUIET_START = 22 * 60;
const DEFAULT_QUIET_END = 8 * 60;
const PAUSE_OPTIONS = [
  [accountWords.alertsPause30m, 30 * 60_000],
  [accountWords.alertsPause1h, 60 * 60_000],
  [accountWords.alertsPause4h, 4 * 60 * 60_000],
  [accountWords.alertsPause24h, 24 * 60 * 60_000],
] as const;
const CATEGORY_ROWS: readonly (readonly [PushNotificationCategory, string])[] = [
  ["mention", accountWords.alertsCategoryMention],
  // The same chats the Chats screen lists under People.
  ["dm", workspaceWords.people],
  ["reply", accountWords.alertsCategoryReply],
  ["agent", accountWords.alertsCategoryAgent],
];

const PREVIEWS_ON =
  Platform.OS === "android" ? accountWords.alertsPreviewsOnAndroid : accountWords.alertsPreviewsOn;
const PREVIEWS_OFF =
  Platform.OS === "android"
    ? accountWords.alertsPreviewsOffAndroid
    : accountWords.alertsPreviewsOff;

function deviceTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isTimeZoneShape(zone)) return zone;
  } catch {
    return "UTC";
  }
  return "UTC";
}

const fixedTimeDate = (minute: number) =>
  new Date(2026, 0, 1, Math.floor(minute / 60), minute % 60, 0, 0);

function formatPauseUntil(untilMs: number, nowMs: number): string {
  const target = new Date(untilMs);
  const current = new Date(nowMs);
  const sameDay =
    target.getFullYear() === current.getFullYear() &&
    target.getMonth() === current.getMonth() &&
    target.getDate() === current.getDate();
  return sameDay
    ? target.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : target.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}

function SettingsNotificationsScreen() {
  const { alerts } = useAccountStores();
  return alerts ? <NotificationsContent alerts={alerts} /> : <NotYet symbol="hammer" />;
}

function NotificationsContent({ alerts }: { alerts: Alerts }) {
  const theme = useTheme();
  const signIn = useSignIn();
  const { workspaces, reloadWorkspaces } = useAccount();
  const server = serverName(signIn.origin);
  const state = useSyncExternalStore(alerts.subscribe, alerts.state);
  const now = useAlertsNow(state);
  const ownedShown = useMemo(
    () => (workspaces.status === "ready" ? workspaces.workspaces.filter((w) => w.showOnPhone) : []),
    [workspaces],
  );

  if (state.status === "loading") {
    return (
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: theme.bg }}
        contentContainerStyle={settingsStyles.page}
      >
        <SettingsGroup>
          <View style={settingsStyles.holdSlot}>
            <HoldRow />
          </View>
        </SettingsGroup>
      </ScrollView>
    );
  }
  if (state.status === "unavailable") {
    return (
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: theme.bg }}
        contentContainerStyle={settingsStyles.page}
      >
        <SettingsGroup>
          <SettingsRow
            lead={<SettingsIconWell icon={BellOff} color={theme.muted} />}
            title={accountWords.alerts}
            detail={
              state.needsPlayServices
                ? accountWords.alertsNeedPlayServices
                : accountWords.alertsUnavailable(server)
            }
          />
        </SettingsGroup>
      </ScrollView>
    );
  }

  const alertProblem =
    state.problem === "kept"
      ? accountWords.alertsNotSaved
      : state.problem === "not-registered"
        ? accountWords.alertsNotRegistered
        : state.problem
          ? accountWords.problem(state.problem, server)
          : null;
  const prefs = state.preferences;
  const busy = state.preferencesBusy;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={settingsStyles.page}
    >
      <SettingsGroup
        title={accountWords.alertsThisPhone}
        footer={state.denied ? undefined : accountWords.alertsDetail}
      >
        {alertProblem ? <SettingsProblem text={alertProblem} onRetry={alerts.retry} /> : null}
        {state.denied ? (
          <SettingsRow
            lead={<SettingsIconWell icon={BellOff} color={theme.danger} />}
            title={accountWords.alertsAllow}
            detail={accountWords.alertsDenied}
            trailing={
              <ActionPill
                label={accountWords.openSettings}
                onPress={() => void Linking.openSettings()}
              />
            }
          />
        ) : (
          <SettingsRow
            lead={<SettingsIconWell icon={state.on ? Bell : BellOff} />}
            title={accountWords.alertsAllow}
            trailing={
              <SettingsSwitch
                value={state.on}
                disabled={state.busy}
                onValueChange={(on) => (on ? alerts.turnOn() : alerts.turnOff())}
                accessibilityLabel={accountWords.alertsAllow}
              />
            }
          />
        )}
        {state.denied ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: state.busy }}
            disabled={state.busy}
            android_ripple={ripple(theme)}
            onPress={alerts.turnOff}
            style={({ pressed }) => [styles.turnOffRow, pressFill(theme, pressed)]}
          >
            <Text
              style={[styles.turnOffLabel, { color: state.busy ? theme.subtle : theme.danger }]}
            >
              {accountWords.alertsTurnOff}
            </Text>
          </Pressable>
        ) : null}
      </SettingsGroup>

      {state.preferencesProblem ? (
        <SettingsGroup>
          <SettingsProblem
            text={accountWords.problem(state.preferencesProblem, server)}
            onRetry={alerts.retryPreferences}
          />
        </SettingsGroup>
      ) : null}

      {prefs ? (
        <>
          <ScheduleSection
            alerts={alerts}
            prefs={prefs}
            busy={busy}
            now={now}
            clockOffsetMs={state.clockOffsetMs}
          />

          <SettingsGroup
            title={accountWords.alertsCategories}
            footer={accountWords.alertsAccountScope}
          >
            {CATEGORY_ROWS.map(([category, label]) => (
              <SettingsRow
                key={category}
                title={label}
                trailing={
                  <SettingsSwitch
                    value={prefs.categories[category]}
                    disabled={busy.has(`cat:${category}`)}
                    onValueChange={(v) =>
                      alerts.updatePreferences(`cat:${category}`, { categories: { [category]: v } })
                    }
                    accessibilityLabel={label}
                  />
                }
              />
            ))}
          </SettingsGroup>

          <SettingsGroup title={accountWords.alertsDelivery}>
            <SettingsRow
              title={accountWords.alertsShowPreviews}
              detail={prefs.showPreviews ? PREVIEWS_ON : PREVIEWS_OFF}
              trailing={
                <SettingsSwitch
                  value={prefs.showPreviews}
                  disabled={busy.has("showPreviews")}
                  onValueChange={(showPreviews) =>
                    alerts.updatePreferences("showPreviews", { showPreviews })
                  }
                  accessibilityLabel={accountWords.alertsShowPreviews}
                />
              }
            />
            <SettingsRow
              title={accountWords.alertsSound}
              trailing={
                <SettingsSwitch
                  value={prefs.sound}
                  disabled={busy.has("sound")}
                  onValueChange={(sound) => alerts.updatePreferences("sound", { sound })}
                  accessibilityLabel={accountWords.alertsSound}
                />
              }
            />
          </SettingsGroup>

          {workspaces.status === "failed" ? (
            <SettingsGroup title={accountWords.workspaces}>
              <SettingsProblem
                text={accountWords.problem(workspaces.problem, server)}
                onRetry={reloadWorkspaces}
              />
            </SettingsGroup>
          ) : ownedShown.length > 0 ? (
            <SettingsGroup
              title={accountWords.workspaces}
              footer={accountWords.alertsWorkspacesDetail}
              inset={60}
            >
              {ownedShown.map((w) => {
                const name = workspaceName(w);
                return (
                  <SettingsRow
                    key={w.workspaceId}
                    lead={
                      <SettingsWorkspaceMark
                        workspaceId={w.workspaceId}
                        name={name}
                        dimmed={!w.canOpen}
                      />
                    }
                    title={name}
                    trailing={
                      <SettingsSwitch
                        value={!prefs.mutedWorkspaceIds.includes(w.workspaceId)}
                        disabled={busy.has(`ws:${w.workspaceId}`)}
                        onValueChange={(enabled) =>
                          alerts.updatePreferences(`ws:${w.workspaceId}`, {
                            workspaceMute: { workspaceId: w.workspaceId, muted: !enabled },
                          })
                        }
                        accessibilityLabel={accountWords.alertsWorkspaceLabel(name)}
                      />
                    }
                  />
                );
              })}
            </SettingsGroup>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

const canonicalZone = (zone: string) => canonicalTimeZoneName(zone) ?? zone;

function ScheduleSection({
  alerts,
  prefs,
  busy,
  now,
  clockOffsetMs,
}: {
  alerts: Alerts;
  prefs: PushNotificationPreferences;
  busy: ReadonlySet<string>;
  now: number;
  clockOffsetMs: number;
}) {
  const theme = useTheme();
  const localZone = useMemo(() => deviceTimeZone(), []);
  const quiet = prefs.quietHours;
  const [draft, setDraft] = useState<{ start: number; end: number } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingQuietRef = useRef<PushQuietHours | null>(null);

  useEffect(() => {
    setDraft(null);
  }, [quiet?.startMinute, quiet?.endMinute, quiet?.timeZone]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (pendingQuietRef.current) {
        alerts.updatePreferences("quiet", { quietHours: pendingQuietRef.current });
        pendingQuietRef.current = null;
      }
    },
    [alerts],
  );

  const startMinute = draft?.start ?? quiet?.startMinute ?? DEFAULT_QUIET_START;
  const endMinute = draft?.end ?? quiet?.endMinute ?? DEFAULT_QUIET_END;
  const commitQuiet = (start: number, end: number, timeZone: string) => {
    setDraft({ start, end });
    if (timerRef.current) clearTimeout(timerRef.current);
    if (start === end) {
      pendingQuietRef.current = null;
      return;
    }
    const next: PushQuietHours = { startMinute: start, endMinute: end, timeZone };
    pendingQuietRef.current = next;
    timerRef.current = setTimeout(() => {
      pendingQuietRef.current = null;
      timerRef.current = null;
      alerts.updatePreferences("quiet", { quietHours: next });
    }, 350);
  };

  const paused = prefs.pausedUntilMs !== null && prefs.pausedUntilMs > now + clockOffsetMs;
  const pickPause = async () => {
    const picked = await choose({
      title: accountWords.alertsPause,
      options: PAUSE_OPTIONS.map(([label]) => ({ label })),
    });
    const option = picked === null ? undefined : PAUSE_OPTIONS[picked];
    if (option) alerts.updatePreferences("pause", { pauseForMs: option[1] });
  };

  const showZoneButton =
    quiet !== null && canonicalZone(quiet.timeZone) !== canonicalZone(localZone);
  return (
    <SettingsGroup
      title={accountWords.alertsSchedule}
      footer={quiet ? accountWords.alertsQuietTimeZone(quiet.timeZone) : undefined}
      footerAction={
        showZoneButton
          ? {
              label: accountWords.alertsUseTimeZone(localZone),
              disabled: busy.has("quiet"),
              onPress: () => {
                if (timerRef.current) clearTimeout(timerRef.current);
                pendingQuietRef.current = null;
                const valid = startMinute !== endMinute;
                alerts.updatePreferences("quiet", {
                  quietHours: {
                    startMinute: valid ? startMinute : quiet.startMinute,
                    endMinute: valid ? endMinute : quiet.endMinute,
                    timeZone: localZone,
                  },
                });
              },
            }
          : undefined
      }
    >
      {paused ? (
        <SettingsRow
          title={accountWords.alertsPause}
          detail={accountWords.alertsPausedUntil(
            formatPauseUntil(prefs.pausedUntilMs! - clockOffsetMs, now),
          )}
          trailing={
            <ActionPill
              label={accountWords.alertsResume}
              disabled={busy.has("pause")}
              onPress={() => alerts.updatePreferences("pause", { pauseForMs: null })}
            />
          }
        />
      ) : (
        <SettingsLinkRow
          title={accountWords.alertsPause}
          value={accountWords.alertsStatus.off}
          disabled={busy.has("pause")}
          onPress={() => void pickPause()}
        />
      )}
      <SettingsRow
        title={accountWords.alertsQuietHours}
        trailing={
          <SettingsSwitch
            value={quiet !== null}
            disabled={busy.has("quiet")}
            onValueChange={(on) => {
              if (timerRef.current) clearTimeout(timerRef.current);
              pendingQuietRef.current = null;
              alerts.updatePreferences("quiet", {
                quietHours: on
                  ? {
                      startMinute: DEFAULT_QUIET_START,
                      endMinute: DEFAULT_QUIET_END,
                      timeZone: localZone,
                    }
                  : null,
              });
            }}
            accessibilityLabel={accountWords.alertsQuietHours}
          />
        }
      />
      {quiet ? (
        <TimeRow
          title={accountWords.alertsQuietStarts}
          minute={startMinute}
          disabled={busy.has("quiet")}
          onChange={(m) => commitQuiet(m, endMinute, quiet.timeZone)}
        />
      ) : null}
      {quiet ? (
        <TimeRow
          title={accountWords.alertsQuietEnds}
          minute={endMinute}
          disabled={busy.has("quiet")}
          onChange={(m) => commitQuiet(startMinute, m, quiet.timeZone)}
        />
      ) : null}
      {quiet && startMinute === endMinute ? (
        <View style={styles.inlineErrorRow}>
          <Text style={[styles.inlineError, { color: theme.danger }]} accessibilityRole="alert">
            {accountWords.alertsQuietSameTime}
          </Text>
        </View>
      ) : null}
    </SettingsGroup>
  );
}

function TimeRow(props: {
  title: string;
  minute: number;
  disabled: boolean;
  onChange(m: number): void;
}) {
  const theme = useTheme();
  const value = fixedTimeDate(props.minute);
  const pick = (_: unknown, picked: Date) =>
    props.onChange(picked.getHours() * 60 + picked.getMinutes());
  useEffect(
    () => () => {
      if (Platform.OS === "android")
        void DateTimePickerAndroid.dismiss("time", "material").catch(() => undefined);
    },
    [],
  );
  // The picker opens a dialog as soon as it is drawn on Android.
  if (Platform.OS === "android")
    return (
      <SettingsLinkRow
        title={props.title}
        value={value.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        disabled={props.disabled}
        onPress={() =>
          DateTimePickerAndroid.open({
            value,
            mode: "time",
            design: "material",
            onValueChange: pick,
          })
        }
      />
    );
  return (
    <SettingsRow
      title={props.title}
      trailing={
        <DateTimePicker
          value={value}
          mode="time"
          display="compact"
          accentColor={theme.accent}
          disabled={props.disabled}
          onValueChange={pick}
          accessibilityLabel={props.title}
        />
      }
    />
  );
}

const styles = StyleSheet.create({
  turnOffRow: {
    minHeight: Math.max(52, TOUCH),
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  turnOffLabel: { fontSize: 17, fontWeight: "600" },
  inlineErrorRow: { paddingHorizontal: 16, paddingVertical: 11 },
  inlineError: { fontSize: 14, lineHeight: 19 },
});

export default signedInOnly(SettingsNotificationsScreen);
