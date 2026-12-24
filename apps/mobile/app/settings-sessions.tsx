import { accountWords } from "@dohc/interface-words/account";
import { deviceKind, deviceName, type DeviceKind } from "@dohc/interface-words/devices";
import { Globe, Laptop, Smartphone, Tablet, type LucideIcon } from "../src/icons";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { confirm } from "../src/confirm";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { endSession, listSessions, type AccountSession } from "../src/server/api";
import { serverName } from "../src/server/origin";
import {
  SettingsGroup,
  SettingsIconWell,
  SettingsLoaded,
  SettingsRow,
  settingsStyles,
} from "../src/settings/SettingsChrome";
import { useRowPending, useServerList } from "../src/settings/useServerList";
import { useTheme } from "../src/theme";
import { EmptyLine } from "../src/workspace/ListStates";

const DEVICE_ICONS: Record<DeviceKind, LucideIcon> = {
  phone: Smartphone,
  tablet: Tablet,
  computer: Laptop,
  unknown: Globe,
};

// The time tells two sign-ins of one kind of device apart.
const signedInAt = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function SessionsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const server = serverName(signIn.origin);
  const sessions = useServerList(signIn, listSessions);
  const { pending, act } = useRowPending(signIn);

  const remove = (session: AccountSession) =>
    act(session.sessionId, async () => {
      if (
        !(await confirm({
          title: accountWords.removeDeviceTitle(deviceName(session)),
          message: accountWords.removeDeviceBody({
            kind: session.kind,
            when: signedInAt(session.createdAtMs),
            server,
          }),
          confirm: accountWords.removeDevice,
          destructive: true,
        })) ||
        !signIn.isCurrent()
      )
        return;
      const same = (entry: AccountSession) => entry.sessionId === session.sessionId;
      const gone = () => sessions.update((list) => list.filter((entry) => !same(entry)));
      try {
        await endSession(signIn.client, session.sessionId);
        gone();
      } catch (error) {
        // The server may have removed it before the answer was lost. Only a fresh list can say so.
        const left = await listSessions(signIn.client).catch(() => null);
        if (left && !left.some(same)) gone();
        else sessions.fail(error);
      }
    });

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[settingsStyles.page, { paddingBottom: 48 + insets.bottom }]}
    >
      <SettingsLoaded load={sessions.load} server={server} onRetry={sessions.reload}>
        {(list) => {
          const current = list.find((session) => session.current) ?? null;
          const others = list.filter((session) => !session.current);
          return (
            <>
              {current ? (
                <SettingsGroup>
                  <SettingsRow
                    lead={<SettingsIconWell icon={Smartphone} />}
                    title={accountWords.thisPhone}
                    detail={accountWords.signedInOn(signedInAt(current.createdAtMs))}
                  />
                </SettingsGroup>
              ) : null}
              <SettingsGroup title={accountWords.otherDevices} inset={58}>
                {others.length === 0 ? (
                  <EmptyLine text={accountWords.noOtherDevices} />
                ) : (
                  others.map((session) => {
                    const device = deviceName(session);
                    return (
                      <SettingsRow
                        key={session.sessionId}
                        lead={<SettingsIconWell icon={DEVICE_ICONS[deviceKind(session)]} />}
                        title={device}
                        detail={accountWords.signedInOn(signedInAt(session.createdAtMs))}
                        trailing={
                          <ActionPill
                            label={accountWords.removeDevice}
                            destructive
                            busy={pending.has(session.sessionId)}
                            accessibilityLabel={`${accountWords.removeDevice}: ${device}`}
                            onPress={() => void remove(session)}
                          />
                        }
                      />
                    );
                  })
                )}
              </SettingsGroup>
            </>
          );
        }}
      </SettingsLoaded>
    </ScrollView>
  );
}

export default signedInOnly(SessionsScreen);
