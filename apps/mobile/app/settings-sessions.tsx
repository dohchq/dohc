import { accountWords } from "@dohc/interface-words/account";
import { Globe, Laptop, Smartphone, Tablet, type LucideIcon } from "lucide-react-native";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { deviceKind, deviceName, type DeviceKind } from "../src/account/deviceName";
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

const sessionName = (session: AccountSession) =>
  (session.client === null ? null : deviceName(session.client)) ?? accountWords.unknownDevice;

const signedInDate = (ms: number) =>
  accountWords.signedInOn(
    new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }),
  );

function SessionsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const server = serverName(signIn.origin);
  const sessions = useServerList(signIn, listSessions);
  const { pending, act } = useRowPending(signIn);

  const end = (session: AccountSession) =>
    act(session.sessionId, async () => {
      const device = sessionName(session);
      if (
        !(await confirm({
          title: accountWords.endSessionTitle(device),
          message: accountWords.endSessionBody(server),
          confirm: accountWords.endSession,
          destructive: true,
        })) ||
        !signIn.isCurrent()
      )
        return;
      await endSession(signIn.client, session.sessionId).then(
        () =>
          sessions.update((list) => list.filter((entry) => entry.sessionId !== session.sessionId)),
        sessions.fail,
      );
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
                    detail={signedInDate(current.createdAtMs)}
                  />
                </SettingsGroup>
              ) : null}
              <SettingsGroup title={accountWords.otherDevices} inset={58}>
                {others.length === 0 ? (
                  <EmptyLine text={accountWords.noOtherDevices} />
                ) : (
                  others.map((session) => {
                    const device = sessionName(session);
                    return (
                      <SettingsRow
                        key={session.sessionId}
                        lead={<SettingsIconWell icon={DEVICE_ICONS[deviceKind(session.client)]} />}
                        title={device}
                        detail={signedInDate(session.createdAtMs)}
                        trailing={
                          <ActionPill
                            label={accountWords.endSession}
                            destructive
                            busy={pending.has(session.sessionId)}
                            accessibilityLabel={`${accountWords.endSession}: ${device}`}
                            onPress={() => void end(session)}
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
