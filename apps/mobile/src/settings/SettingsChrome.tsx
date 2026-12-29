import { accountWords } from "@dohc/interface-words/account";
import { haptics } from "../haptics";
import { SymbolView } from "expo-symbols";
import type { LucideIcon } from "lucide-react-native";
import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScrollView, Platform, StyleSheet, Switch, Text, View } from "react-native";
import { ProblemLine } from "../account/ProblemLine";
import { countText } from "../chats/chatLabels";
import { ActionPill } from "../notices/ActionPill";
import { symbolFallback } from "../symbolFallback";
import { useAccessibilityTextSize } from "../textScale";
import { markColor, useTheme } from "../theme";
import { pressFill, ripple, slopTo, TOUCH } from "../touch";
import { RowPressable } from "../useRowPress";
import { HoldRow } from "../workspace/ListStates";
import { WorkspaceMark } from "../WorkspaceMark";
import type { ServerLoad } from "./useServerList";

export function SettingsPage({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[settingsStyles.page, { paddingBottom: 48 + insets.bottom }]}
    >
      {children}
    </ScrollView>
  );
}

const decorative = {
  accessible: false,
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants" as const,
};

type GroupProps = {
  title?: string;
  footer?: string;
  footerAction?: { label: string; disabled?: boolean; onPress(): void };
  inset?: number;
  children: ReactNode;
};

export function SettingsGroup({ title, footer, footerAction, inset = 16, children }: GroupProps) {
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
      {footerAction ? (
        <View style={styles.footerAction}>
          <ActionPill
            label={footerAction.label}
            disabled={footerAction.disabled}
            onPress={footerAction.onPress}
          />
        </View>
      ) : null}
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
          <HoldRow indicator />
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
      hitSlop={slopTo(31)}
      value={props.value}
      disabled={props.disabled}
      onValueChange={(next) => {
        haptics.toggled(next);
        props.onValueChange(next);
      }}
      accessibilityLabel={props.accessibilityLabel}
      trackColor={{ false: theme.line, true: theme.accent }}
      thumbColor={Platform.OS === "android" ? (props.value ? theme.bg : theme.muted) : undefined}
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
  /** Opens the row's own page or sheet from its lead and words, apart from its trailing control. */
  onPress?(): void;
  /** Its press shows or hides rows under it instead, and this says which. */
  expanded?: boolean;
};

export function SettingsRow(props: RowProps) {
  const theme = useTheme();
  const roomy = useAccessibilityTextSize();
  const chevron = props.expanded === true ? "chevron.down" : "chevron.right";
  const main = [styles.rowMain, roomy ? styles.stretch : styles.fill];
  const words = (
    <>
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
    </>
  );
  return (
    <View style={[styles.row, roomy && styles.roomyRow]}>
      {props.onPress ? (
        <RowPressable
          onPress={props.onPress}
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [...main, styles.pressMain, pressFill(theme, pressed)]}
        >
          {words}
          <View {...decorative}>
            <SymbolView
              name={chevron}
              size={13}
              weight="semibold"
              tintColor={theme.subtle}
              fallback={symbolFallback(chevron, 13, theme.subtle)}
            />
          </View>
        </RowPressable>
      ) : (
        <View style={main}>{words}</View>
      )}
      {props.trailing}
    </View>
  );
}

export function SettingsWorkspaceMark({
  workspaceId,
  name,
  dimmed,
}: {
  workspaceId: string;
  name: string;
  dimmed?: boolean;
}) {
  return (
    <WorkspaceMark
      color={markColor(workspaceId)}
      initial={[...name][0]?.toUpperCase() ?? ""}
      dimmed={dimmed}
    />
  );
}

type LinkRowProps = {
  icon?: LucideIcon;
  iconColor?: string;
  title: string;
  value?: string;
  valueDanger?: boolean;
  badge?: number;
  disabled?: boolean;
  onPress(): void;
};

export function SettingsLinkRow(props: LinkRowProps) {
  const theme = useTheme();
  const roomy = useAccessibilityTextSize();
  const shownBadge = props.badge && props.badge > 0 ? countText(props.badge) : null;
  const label = [props.title, props.value, shownBadge].filter(Boolean).join(", ");
  const valueColor = props.disabled ? theme.subtle : props.valueDanger ? theme.danger : theme.muted;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      android_ripple={ripple(theme)}
      onPress={props.onPress}
      style={({ pressed }) => [styles.row, pressFill(theme, pressed)]}
    >
      {props.icon ? <SettingsIconWell icon={props.icon} color={props.iconColor} /> : null}
      <View style={roomy ? styles.rowText : styles.linkTextRow}>
        <Text
          style={[
            styles.title,
            roomy ? null : styles.linkTitle,
            { color: props.disabled ? theme.subtle : theme.ink },
          ]}
        >
          {props.title}
        </Text>
        {props.value ? (
          <Text style={[styles.value, { color: valueColor }]}>{props.value}</Text>
        ) : null}
      </View>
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
    </RowPressable>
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
  footerAction: { paddingHorizontal: 16, alignItems: "flex-start" },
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
  pressMain: { minHeight: TOUCH, borderRadius: 8, overflow: "hidden" },
  linkTextRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  fill: { flex: 1 },
  linkTitle: { flexGrow: 1, flexShrink: 1 },
  stretch: { alignSelf: "stretch" },
  rowText: { flex: 1, gap: 2 },
  title: { fontSize: 17, lineHeight: 22 },
  value: { fontSize: 16, lineHeight: 21, flexShrink: 1 },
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
