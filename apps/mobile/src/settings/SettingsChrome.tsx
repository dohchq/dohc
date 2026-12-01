import { accountWords } from "@dohc/interface-words/account";
import * as Haptics from "expo-haptics";
import { SymbolView } from "expo-symbols";
import type { LucideIcon } from "lucide-react-native";
import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { ProblemLine } from "../account/ProblemLine";
import { countText } from "../chats/chatLabels";
import { symbolFallback } from "../symbolFallback";
import { useAccessibilityTextSize } from "../textScale";
import { useTheme, type Theme } from "../theme";
import { ripple, TOUCH } from "../touch";
import { HoldRow } from "../workspace/ListStates";
import type { ServerLoad } from "./useServerList";

const decorative = {
  accessible: false,
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants" as const,
};

export const cardPressFill = (theme: Theme) =>
  theme.raised === theme.panel2 ? theme.line : theme.panel2;

type GroupProps = { title?: string; footer?: string; inset?: number; children: ReactNode };

export function SettingsGroup({ title, footer, inset = 16, children }: GroupProps) {
  const theme = useTheme();
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return (
    <View style={styles.group}>
      {title ? (
        <Text style={[settingsStyles.heading, { color: theme.muted }]} accessibilityRole="header">
          {title}
        </Text>
      ) : null}
      <View style={[styles.card, { backgroundColor: theme.raised, borderColor: theme.raisedLine }]}>
        {items.map((item, index) => (
          <Fragment key={isValidElement(item) && item.key !== null ? item.key : index}>
            {index > 0 ? (
              <View
                style={[styles.divider, { backgroundColor: theme.raisedLine, marginLeft: inset }]}
              />
            ) : null}
            {item}
          </Fragment>
        ))}
      </View>
      {footer ? <Text style={[styles.footer, { color: theme.subtle }]}>{footer}</Text> : null}
    </View>
  );
}

export const SettingsProblem = ({ text, onRetry }: { text: string; onRetry(): void }) => (
  <View style={styles.problem}>
    <ProblemLine text={text} onRetry={onRetry} />
  </View>
);

type LoadedProps<T> = {
  load: ServerLoad<T>;
  server: string;
  onRetry(): void;
  children: (value: T) => ReactNode;
};

export function SettingsLoaded<T>({ load, server, onRetry, children }: LoadedProps<T>) {
  if (load.status === "loading")
    return (
      <SettingsGroup>
        <View style={settingsStyles.holdSlot}>
          <HoldRow />
        </View>
      </SettingsGroup>
    );
  const problem = load.problem ? (
    <SettingsGroup>
      <SettingsProblem text={accountWords.problem(load.problem, server)} onRetry={onRetry} />
    </SettingsGroup>
  ) : null;
  if (load.status === "failed") return problem;
  return (
    <>
      {problem}
      {children(load.value)}
    </>
  );
}

export function SettingsIconWell({ icon: Icon, color }: { icon: LucideIcon; color?: string }) {
  const theme = useTheme();
  return (
    <View
      {...decorative}
      style={[styles.iconWell, { backgroundColor: theme.bg, borderColor: theme.line }]}
    >
      <Icon size={17} color={color ?? theme.ink} strokeWidth={1.9} />
    </View>
  );
}

type SwitchProps = {
  value: boolean;
  disabled?: boolean;
  onValueChange(value: boolean): void;
  accessibilityLabel: string;
};

export function SettingsSwitch(props: SwitchProps) {
  const theme = useTheme();
  return (
    <Switch
      value={props.value}
      disabled={props.disabled}
      onValueChange={(next) => {
        void Haptics.selectionAsync();
        props.onValueChange(next);
      }}
      accessibilityLabel={props.accessibilityLabel}
      trackColor={{ false: theme.line, true: theme.accent }}
      ios_backgroundColor={theme.line}
    />
  );
}

type RowProps = {
  lead?: ReactNode;
  title: string;
  detail?: string;
  secondDetail?: string;
  trailing?: ReactNode;
};

export function SettingsRow(props: RowProps) {
  const theme = useTheme();
  const roomy = useAccessibilityTextSize();
  return (
    <View style={[styles.row, roomy && styles.roomyRow]}>
      <View style={[styles.rowMain, roomy ? styles.stretch : styles.fill]}>
        {props.lead}
        <View style={styles.rowText}>
          <Text style={[styles.title, { color: theme.ink }]}>{props.title}</Text>
          {props.detail ? (
            <Text style={[styles.detail, { color: theme.muted }]}>{props.detail}</Text>
          ) : null}
          {props.secondDetail ? (
            <Text style={[styles.secondDetail, { color: theme.muted }]}>{props.secondDetail}</Text>
          ) : null}
        </View>
      </View>
      {props.trailing}
    </View>
  );
}

type LinkRowProps = { icon: LucideIcon; title: string; badge?: number; onPress(): void };

export function SettingsLinkRow(props: LinkRowProps) {
  const theme = useTheme();
  const pressedFill = cardPressFill(theme);
  const shownBadge = props.badge && props.badge > 0 ? countText(props.badge) : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={shownBadge ? `${props.title}, ${shownBadge}` : props.title}
      android_ripple={ripple(theme)}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.row,
        pressed && Platform.OS === "ios" ? { backgroundColor: pressedFill } : null,
      ]}
    >
      <SettingsIconWell icon={props.icon} />
      <Text style={[styles.title, styles.fill, { color: theme.ink }]}>{props.title}</Text>
      {shownBadge ? (
        <View style={[styles.badge, { backgroundColor: theme.ink }]}>
          <Text style={[styles.badgeText, { color: theme.bg }]}>{shownBadge}</Text>
        </View>
      ) : null}
      <View {...decorative}>
        <SymbolView
          name="chevron.right"
          size={13}
          weight="semibold"
          tintColor={theme.subtle}
          fallback={symbolFallback("chevron.right", 13, theme.subtle)}
        />
      </View>
    </Pressable>
  );
}

export const settingsStyles = StyleSheet.create({
  page: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 48, gap: 24 },
  heading: { fontSize: 13, fontWeight: "600", paddingHorizontal: 16 },
  holdSlot: { minHeight: Math.max(54, TOUCH), justifyContent: "center" },
});

const styles = StyleSheet.create({
  group: { gap: 8 },
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  divider: { height: StyleSheet.hairlineWidth },
  footer: { fontSize: 13, lineHeight: 18, paddingHorizontal: 16 },
  problem: { paddingHorizontal: 16, paddingVertical: 6 },
  iconWell: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: Math.max(54, TOUCH),
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  roomyRow: { flexDirection: "column", alignItems: "flex-start" },
  rowMain: { flexDirection: "row", alignItems: "center", gap: 12 },
  fill: { flex: 1 },
  stretch: { alignSelf: "stretch" },
  rowText: { flex: 1, gap: 2 },
  title: { fontSize: 17, lineHeight: 22 },
  detail: { fontSize: 14, lineHeight: 19 },
  secondDetail: { fontSize: 13, lineHeight: 18 },
  badge: {
    minWidth: 22,
    minHeight: 22,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
