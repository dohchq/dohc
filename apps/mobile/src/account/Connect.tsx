import { accountWords } from "@dohc/interface-words/account";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { StatusBar } from "expo-status-bar";
import { ScanQrCode } from "../icons";
import Svg, { Circle, Defs, Pattern, Rect } from "react-native-svg";
import { memo, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputInstance,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHoldsLinks } from "../captureLink";
import { confirm } from "../confirm";
import { confirmDeleteDamaged } from "../conversation/DamagedKept";
import { DohcMark } from "../DohcMark";
import { ServerError } from "../server/client";
import { checkServerAddress, serverName } from "../server/origin";
import { useTheme } from "../theme";
import { useAccount } from "./AccountProvider";
import { Button } from "./Button";
import { ProblemLine } from "./ProblemLine";
import { ScanSheet } from "./ScanSheet";
import { haptics } from "../haptics";
import { TOUCH } from "../touch";

type Phase =
  | { readonly kind: "form"; readonly scannedHost?: string }
  | { readonly kind: "starting" }
  | {
      readonly kind: "code";
      readonly server: string;
      readonly userCode: string;
      readonly approvalUrl: string;
      readonly reconnecting: boolean;
      /** The code is spent. Only the account is left to read. */
      readonly approved: boolean;
    };

// Plain HTTP to the development server only in a development build.
const check = (address: string) => checkServerAddress(address, { developmentServer: __DEV__ });

const ADDRESS_PROBLEM = {
  empty: accountWords.enterAddress,
  insecure: accountWords.enterHttps,
  invalid: accountWords.enterAddressLike,
} as const;

const Brand = memo(function Brand() {
  const theme = useTheme();
  return (
    <View style={styles.brand}>
      <DohcMark size={32} color={theme.ink} />
      <Text style={[styles.wordmark, { color: theme.ink }]} allowFontScaling={false}>
        dohc
      </Text>
      <View style={styles.dots} pointerEvents="none" aria-hidden>
        <Svg width="100%" height={40}>
          <Defs>
            <Pattern id="dots" width={12} height={12} patternUnits="userSpaceOnUse">
              <Circle cx={2} cy={2} r={1.1} fill={theme.outline} />
            </Pattern>
          </Defs>
          <Rect width="100%" height="100%" fill="url(#dots)" />
        </Svg>
      </View>
    </View>
  );
});

export function Connect() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { account, state, deletion, outbox } = useAccount();
  const last = state.status === "signed-out" ? state : null;
  // A Sign out's delete failed: no sign-in starts until Try again, another Sign out, finishes it.
  const deleteFailed = deletion === "failed";
  const pendingSignOut = last?.pendingSignOut ?? null;
  const pendingServer = pendingSignOut && last?.origin ? serverName(last.origin) : null;
  const blocked = deleteFailed || pendingSignOut !== null;
  const [address, setAddress] = useState(last?.origin ?? "");
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  const [addressProblem, setAddressProblem] = useState<string | null>(null);
  // What the last attempt ended with, above the button that tries again.
  const [outcome, setOutcome] = useState<string | null>(
    last?.ended && last.origin ? accountWords.sessionEnded(serverName(last.origin)) : null,
  );
  const [focused, setFocused] = useState(false);
  const field = useRef<TextInputInstance>(null);
  // There is no screen yet for capture to open over: it would be the only one after sign-in, and fill the phone.
  useHoldsLinks(true);
  // The scanner's sheet. Each opening is a new session, so it asks for the camera again and forgets earlier scans.
  const [scan, setScan] = useState({ open: false, session: 0 });

  // Leaving this screen ends a sign-in still in progress. Once signed in, it has nothing to end.
  useEffect(() => () => account.cancelSignIn(), [account]);

  // Android Back cancels a sign-in in progress, even one still reaching its server, and returns to the server address
  // form instead of exiting.
  useEffect(() => {
    if (Platform.OS !== "android" || phase.kind === "form") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      cancel();
      return true;
    });
    return () => sub.remove();
  }, [account, phase.kind]);

  async function connect() {
    if (blocked || phase.kind !== "form") return;
    const checked = check(address);
    if ("problem" in checked) {
      setAddressProblem(ADDRESS_PROBLEM[checked.problem]);
      field.current?.focus();
      return;
    }
    const { origin } = checked;
    field.current?.blur();
    setAddress(origin);
    setAddressProblem(null);
    setOutcome(null);
    setPhase({ kind: "starting" });
    try {
      const result = await account.signIn(
        origin,
        (code) => {
          setPhase({
            kind: "code",
            server: serverName(origin),
            reconnecting: false,
            approved: false,
            ...code,
          });
          void openApproval(code.approvalUrl);
        },
        (reconnecting) => {
          setPhase((current) => (current.kind === "code" ? { ...current, reconnecting } : current));
        },
        () => {
          void closeApproval();
          setPhase((current) =>
            current.kind === "code" ? { ...current, approved: true } : current,
          );
        },
      );
      if (result === "cancelled") return;
      void closeApproval();
      if (result === "signed-in") {
        haptics.landed();
        // Connect stays on screen only while a Sign out's delete is owed, and shows its form until the delete finishes.
        setPhase({ kind: "form" });
        return;
      }
      setOutcome(result === "denied" ? accountWords.denied : accountWords.expired);
      setPhase({ kind: "form" });
    } catch (error) {
      void closeApproval();
      const server = serverName(origin);
      const problem = error instanceof ServerError ? error.problem : "refused";
      setOutcome(
        problem === "offline" || problem === "server-busy"
          ? accountWords.problem(problem, server)
          : accountWords.couldNotSignIn(server),
      );
      setPhase({ kind: "form" });
    }
  }

  // A scan only fills the address. The person confirms the destination before any request.
  function scanFound(origin: string) {
    setScan((current) => ({ ...current, open: false }));
    setPhase({ kind: "form", scannedHost: serverName(origin) });
    setAddress(origin);
    setAddressProblem(null);
    setOutcome(null);
  }

  // kept.db can be found damaged since the person agreed, and Sign out then deletes it whole.
  async function retrySignOut() {
    if (outbox.state().status === "damaged" && !(await confirmDeleteDamaged(outbox))) return;
    if (account.state() !== state) return;
    await account.signOut().catch(() => undefined);
  }

  async function forgetOnPhone(server: string) {
    if (
      !(await confirm({
        title: accountWords.forgetOnPhoneTitle(server),
        message: accountWords.forgetOnPhoneBody(Platform.OS === "ios"),
        confirm: accountWords.forgetOnPhone,
        destructive: true,
      }))
    )
      return;
    await account.forgetPendingSignOut(state);
    const current = account.state();
    if (current.status === "signed-out" && !current.pendingSignOut && !current.origin)
      setAddress("");
  }

  function cancel() {
    account.cancelSignIn();
    setPhase({ kind: "form" });
  }

  const busy = phase.kind === "starting";
  const borderColor = addressProblem ? theme.danger : focused ? theme.accent : theme.line;
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <StatusBar style="auto" />
      <KeyboardAvoidingView
        style={styles.screen}
        behavior={Platform.OS === "android" ? "padding" : undefined}
        automaticOffset
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={[
            styles.content,
            { paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24 },
          ]}
        >
          <Brand />
          {pendingSignOut === "running" ? (
            <View style={styles.waiting} accessibilityRole="text" accessibilityLiveRegion="polite">
              <ActivityIndicator color={theme.muted} />
              <Text style={[styles.note, { color: theme.muted }]}>{accountWords.signingOut}</Text>
            </View>
          ) : deleteFailed || pendingSignOut === "cleanup-failed" ? (
            <ProblemLine
              text={accountWords.signOutDeleteFailed}
              onRetry={() => void retrySignOut()}
            />
          ) : pendingServer ? (
            <View style={styles.block}>
              <ProblemLine
                text={
                  pendingSignOut === "forget-failed"
                    ? accountWords.forgetFailed
                    : accountWords.signOutUnfinished(pendingServer)
                }
                onRetry={
                  pendingSignOut === "forget-failed"
                    ? () => void forgetOnPhone(pendingServer)
                    : () => void retrySignOut()
                }
              />
              {pendingSignOut === "failed" ? (
                <Button
                  quiet
                  label={accountWords.forgetOnPhone}
                  onPress={() => void forgetOnPhone(pendingServer)}
                />
              ) : null}
            </View>
          ) : null}
          {blocked ? null : phase.kind === "code" ? (
            <View style={styles.block}>
              <Text style={[styles.title, { color: theme.ink }]}>
                {accountWords.signingInTo(phase.server)}
              </Text>
              {phase.approved ? null : (
                <>
                  <Text style={[styles.body, { color: theme.ink }]}>
                    {accountWords.approveInBrowser}
                  </Text>
                  <Text
                    style={[styles.code, { color: theme.ink }]}
                    selectable
                    accessibilityLabel={phase.userCode.split("").join(" ")}
                  >
                    {phase.userCode}
                  </Text>
                  <Button
                    label={accountWords.openBrowser}
                    onPress={() => void openApproval(phase.approvalUrl)}
                  />
                </>
              )}
              <View
                style={styles.waiting}
                accessibilityRole="text"
                accessibilityLiveRegion="polite"
              >
                <ActivityIndicator color={theme.muted} />
                <Text style={[styles.note, { color: theme.muted }]}>
                  {phase.reconnecting
                    ? accountWords.reconnecting
                    : phase.approved
                      ? accountWords.finishingSignIn
                      : accountWords.waitingForApproval}
                </Text>
              </View>
              <Button label={confirmWords.cancel} quiet onPress={cancel} />
            </View>
          ) : (
            <View style={styles.block}>
              {last?.forgetFailed ? (
                <ProblemLine
                  text={accountWords.forgetFailed}
                  onRetry={() => void account.retryForget()}
                />
              ) : null}
              <View style={styles.intro}>
                <Text
                  accessibilityRole="header"
                  dynamicTypeRamp="title1"
                  style={[styles.heading, { color: theme.ink }]}
                >
                  {accountWords.connectPhone}
                </Text>
                <Text style={[styles.body, { color: theme.muted }]}>{accountWords.sameServer}</Text>
              </View>
              <Text style={[styles.label, { color: theme.muted }]}>
                {accountWords.serverAddress}
              </Text>
              <View style={styles.address}>
                <TextInput
                  ref={field}
                  value={address}
                  onChangeText={(text) => {
                    setAddress(text);
                    setAddressProblem(null);
                    setOutcome(null);
                    if (phase.kind === "form" && phase.scannedHost) setPhase({ kind: "form" });
                  }}
                  onFocus={() => setFocused(true)}
                  onBlur={() => {
                    setFocused(false);
                    if (busy || !address.trim()) return;
                    const checked = check(address);
                    setAddressProblem(
                      "problem" in checked ? ADDRESS_PROBLEM[checked.problem] : null,
                    );
                  }}
                  onSubmitEditing={() => void connect()}
                  editable={!busy}
                  placeholder={accountWords.serverAddressExample}
                  placeholderTextColor={theme.subtle}
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  keyboardType="url"
                  textContentType="URL"
                  returnKeyType="go"
                  accessibilityLabel={accountWords.serverAddress}
                  style={[
                    styles.input,
                    {
                      color: busy ? theme.muted : theme.ink,
                      backgroundColor: theme.field,
                      borderColor,
                    },
                  ]}
                />
                {phase.kind === "form" && phase.scannedHost ? (
                  <Text style={[styles.body, { color: theme.ink }]} aria-live="polite">
                    {accountWords.checkServer(phase.scannedHost)}
                  </Text>
                ) : null}
              </View>
              {addressProblem ? (
                <Text
                  style={[styles.note, { color: theme.danger }]}
                  accessibilityLiveRegion="polite"
                >
                  {addressProblem}
                </Text>
              ) : null}
              {outcome ? (
                <Text style={[styles.body, { color: theme.danger }]} accessibilityRole="alert">
                  {outcome}
                </Text>
              ) : null}
              <Button
                label={accountWords.connectServer}
                busy={busy ? accountWords.connecting : undefined}
                onPress={() => void connect()}
              />
              {busy ? <Button label={confirmWords.cancel} quiet onPress={cancel} /> : null}
              <View style={[styles.scan, { borderColor: theme.line, opacity: busy ? 0.5 : 1 }]}>
                <Button
                  quiet
                  label={accountWords.scanCode}
                  icon={<ScanQrCode size={21} color={theme.ink} strokeWidth={1.9} />}
                  disabled={busy}
                  onPress={() => {
                    field.current?.blur();
                    setScan((current) => ({ open: true, session: current.session + 1 }));
                  }}
                />
              </View>
              <Text style={[styles.hint, { color: theme.muted }]}>
                {accountWords.scanOnComputer}
              </Text>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
      <ScanSheet
        open={scan.open}
        session={scan.session}
        onClose={() => setScan((current) => ({ ...current, open: false }))}
        onScanned={scanFound}
      />
    </View>
  );
}

// The system browser's sheet. If it can't open, Open browser stays on screen to try again. The module loads on first
// use: a sample build loads this file too, and its binary may predate the browser's native module.
const browser = () => import("expo-web-browser");

async function openApproval(url: string): Promise<void> {
  await browser()
    .then((module) => module.openBrowserAsync(url))
    .catch(() => undefined);
}

// Closes the sheet on iOS. On Android the person closes the browser's tab.
async function closeApproval(): Promise<void> {
  await browser()
    .then((module) => module.dismissBrowser())
    .catch(() => undefined);
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: 24, gap: 32, width: "100%", maxWidth: 480, alignSelf: "center" },
  brand: { flexDirection: "row", alignItems: "center", gap: 6 },
  dots: { flex: 1, marginLeft: 18, opacity: 0.6 },
  wordmark: { fontSize: 29, fontWeight: "800", letterSpacing: -1.25 },
  intro: { gap: 8, marginBottom: 12 },
  heading: { fontSize: 30, fontWeight: "700", letterSpacing: -0.8 },
  block: { gap: 12 },
  label: { fontSize: 15 },
  address: { gap: 8 },
  input: {
    paddingVertical: 12,
    minHeight: TOUCH,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 17,
  },
  scan: { marginTop: 8, borderRadius: 12, borderWidth: 1 },
  title: { fontSize: 20, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 22 },
  note: { flexShrink: 1, fontSize: 15, lineHeight: 20 },
  hint: { fontSize: 15, lineHeight: 20, textAlign: "center", paddingHorizontal: 10 },
  code: {
    fontSize: 32,
    fontWeight: "600",
    letterSpacing: 6,
    textAlign: "center",
    marginVertical: 8,
    fontVariant: ["tabular-nums"],
  },
  waiting: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
});
