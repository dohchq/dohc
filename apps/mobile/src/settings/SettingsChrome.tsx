import { accountWords } from "@dohc/interface-words/account";
import * as Haptics from "expo-haptics";
import { SymbolView } from "expo-symbols";
import type { LucideIcon } from "lucide-react-native";
import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Switch, Text, useColorScheme, View } from "react-native";
import { ProblemLine } from "../account/ProblemLine";
import { countText } from "../chats/chatLabels";
import { symbolFallback } from "../symbolFallback";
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

function flattenChildren(children: ReactNode): ReactNode[] {
  const items: ReactNode[] = [];
  for (const child of Children.toArray(children)) {
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment)
      items.push(...flattenChildren(child.props.children));
    else items.push(child);
  }
  return items;
}

export function SettingsGroup(props: {
  title?: string;
  subtitle?: string;
  footer?: string;
  inset?: number;
  children: ReactNode;
}) {
  const theme = useTheme();
  const items = flattenChildren(props.children);
  if (items.length === 0) return null;
  const inset = props.inset ?? 16;
  return (
    <View style={styles.group}>
      {props.title ? (
        <Text style={[styles.heading, { color: theme.muted }]} accessibilityRole="header">
          {props.title}
        </Text>
      ) : null}
      {props.subtitle ? (
        <Text style={[styles.subheading, { color: theme.subtle }]} accessibilityRole="header">
          {props.subtitle}
        </Text>
      ) : null}
      <View style={[styles.card, { backgroundColor: theme.raised, borderColor: theme.raisedLine }]}>
        {items.map((item, index) => (
          <Fragment key={isValidElement(item) && item.key !== null ? item.key : index}>
            {index > 0 ? (
              <View style={[styles.divider, { backgroundColor: theme.line, marginLeft: inset }]} />
            ) : null}
            {item}
          </Fragment>
        ))}
      </View>
      {props.footer ? (
        <Text style={[styles.footer, { color: theme.subtle }]}>{props.footer}</Text>
      ) : null}
    </View>
  );
}

export function SettingsProblem({ text, onRetry }: { text: string; onRetry(): void }) {
  return (
    <View style={styles.problem}>
      <ProblemLine text={text} onRetry={onRetry} />
    </View>
  );
}

export function SettingsLoaded<T>(props: {
  load: ServerLoad<T>;
  server: string;
  onRetry(): void;
  children: (value: T) => ReactNode;
}) {
  const { load, server, onRetry, children } = props;
  if (load.status === "loading")
    return (
      <SettingsGroup>
        <HoldRow />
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

export function SettingsSwitch(props: {
  value: boolean;
  disabled?: boolean;
  onValueChange(value: boolean): void;
  accessibilityLabel: string;
}) {
  const theme = useTheme();
  const dark = useColorScheme() === "dark";
  return (
    <Switch
      value={props.value}
      disabled={props.disabled}
      onValueChange={(next) => {
        void Haptics.selectionAsync();
        props.onValueChange(next);
      }}
      accessibilityLabel={props.accessibilityLabel}
      trackColor={{ false: theme.line, true: dark ? theme.presence : theme.accent }}
      thumbColor={Platform.OS === "android" ? (dark ? theme.ink : theme.bg) : undefined}
      ios_backgroundColor={theme.line}
    />
  );
}

export function SettingsRow(props: {
  lead?: ReactNode;
  title: string;
  detail?: string;
  secondDetail?: string;
  trailing?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      {props.lead}
      <View style={styles.rowText}>
        <Text style={[styles.title, { color: theme.ink }]}>{props.title}</Text>
        {props.detail ? (
          <Text style={[styles.detail, { color: theme.muted }]}>{props.detail}</Text>
        ) : null}
        {props.secondDetail ? (
          <Text style={[styles.secondDetail, { color: theme.subtle }]}>{props.secondDetail}</Text>
        ) : null}
      </View>
      {props.trailing}
    </View>
  );
}

export function SettingsLinkRow(props: {
  icon: LucideIcon;
  title: string;
  badge?: number;
  onPress(): void;
}) {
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
      <Text style={[styles.title, styles.rowText, { color: theme.ink }]}>{props.title}</Text>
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
});

const styles = StyleSheet.create({
  group: { gap: 8 },
  heading: { fontSize: 13, fontWeight: "600", paddingHorizontal: 16 },
  subheading: { fontSize: 13, fontWeight: "500", paddingHorizontal: 16 },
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
  rowText: { flex: 1, gap: 2 },
  title: { fontSize: 17, lineHeight: 22 },
  detail: { fontSize: 14, lineHeight: 19 },
  secondDetail: { fontSize: 13, lineHeight: 18 },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
