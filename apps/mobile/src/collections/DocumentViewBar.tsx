import { collectionWords } from "@dohc/interface-words/collections";
import type { ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { haptics } from "../haptics";
import { CalendarDays, List, ListFilter, SquareKanban, X } from "../icons";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { viewKeyOf, type PhoneView, type RecordFilter } from "./documentViews";
import { SpringPressable } from "../SpringPressable";

const VIEW_ICONS = { list: List, board: SquareKanban, calendar: CalendarDays } as const;

/** A pill: filled while chosen. Android draws its ripple under the Pressable's own clip, so the clip is a wrapper. */
function Pill(props: {
  readonly label: string;
  readonly chosen: boolean;
  readonly icon?: ReactNode;
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.clip}>
      <SpringPressable
        onPress={props.onPress}
        android_ripple={ripple(theme, false, props.chosen ? theme.bg : theme.ink)}
        style={({ pressed }) => [
          styles.pill,
          { borderColor: theme.line },
          props.chosen ? { backgroundColor: theme.ink, borderColor: theme.ink } : null,
          pressOpacity(pressed, props.chosen ? 0.85 : 0.7),
        ]}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityState={{ selected: props.chosen }}
      >
        {props.icon}
        <Text
          style={[styles.label, { color: props.chosen ? theme.bg : theme.ink }]}
          numberOfLines={1}
        >
          {props.label}
        </Text>
      </SpringPressable>
    </View>
  );
}

/** Under the search field: the Collection's views to switch between, then its filter, with a reset beside it. */
export function DocumentViewBar(props: {
  readonly views: readonly PhoneView[];
  readonly active: PhoneView | null;
  readonly onPickView: (view: PhoneView) => void;
  readonly canFilter: boolean;
  readonly filter: RecordFilter | null;
  readonly onPickFilter: () => void;
  readonly onClearFilter: () => void;
}) {
  const theme = useTheme();
  const { views, active, filter } = props;
  if (views.length < 2 && !props.canFilter) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.wrap}
      contentContainerStyle={styles.strip}
      keyboardShouldPersistTaps="handled"
    >
      {views.length > 1
        ? views.map((view) => {
            const Icon = VIEW_ICONS[view.kind];
            const chosen = view === active;
            return (
              <Pill
                key={viewKeyOf(view)}
                label={view.name}
                chosen={chosen}
                icon={<Icon size={16} color={chosen ? theme.bg : theme.muted} strokeWidth={2} />}
                onPress={() => {
                  haptics.tick();
                  props.onPickView(view);
                }}
              />
            );
          })
        : null}
      {props.canFilter ? (
        <View style={styles.filter}>
          <Pill
            label={filter ? filter.label : collectionWords.filter}
            chosen={filter !== null}
            icon={<ListFilter size={16} color={filter ? theme.bg : theme.muted} strokeWidth={2} />}
            accessibilityLabel={
              filter ? `${collectionWords.filter}, ${filter.label}` : collectionWords.filter
            }
            onPress={props.onPickFilter}
          />
          {filter ? (
            <SpringPressable
              onPress={() => {
                haptics.tick();
                props.onClearFilter();
              }}
              android_ripple={ripple(theme, true)}
              style={({ pressed }) => [styles.clear, pressOpacity(pressed, 0.7)]}
              accessibilityRole="button"
              accessibilityLabel={collectionWords.clearFilter}
            >
              <X size={18} color={theme.muted} strokeWidth={2} />
            </SpringPressable>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

/** A row's linked records, each a pill that opens it. Only links whose record the server placed show. */
export function RelationPills(props: {
  readonly links: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly path: string;
  }>;
  readonly onOpen: (path: string) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.links}>
      {props.links.map((link) => (
        <View key={link.id} style={styles.linkClip}>
          <SpringPressable
            onPress={() => props.onOpen(link.path)}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.link,
              { backgroundColor: theme.panel, borderColor: theme.line },
              pressOpacity(pressed, 0.7),
            ]}
            accessibilityRole="link"
            accessibilityLabel={collectionWords.openRecord(link.label)}
          >
            <Text style={[styles.linkText, { color: theme.accent }]} numberOfLines={1}>
              {link.label}
            </Text>
          </SpringPressable>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexGrow: 0 },
  strip: { gap: 8, paddingHorizontal: 16, paddingBottom: 8, alignItems: "center" },
  clip: { borderRadius: 22, overflow: "hidden" },
  pill: {
    minHeight: TOUCH,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: { fontSize: 15, maxWidth: 220 },
  filter: { flexDirection: "row", alignItems: "center" },
  clear: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  links: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  linkClip: { borderRadius: 10, overflow: "hidden", maxWidth: "100%" },
  link: {
    minHeight: TOUCH,
    minWidth: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  linkText: { fontSize: 15 },
});
