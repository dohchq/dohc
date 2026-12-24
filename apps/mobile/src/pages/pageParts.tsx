import { documentWords } from "@dohc/interface-words/documents";
import { LoaderCircle, Lock, TriangleAlert, User } from "../icons";
import type { ReactNode } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { ActionPill } from "../notices/ActionPill";
import type { Theme } from "../theme";
import { TOUCH } from "../touch";
import { HoldScreen } from "../workspace/ListStates";
import type { PagePeople } from "./pagePeople";

// The page screen's parts: the state mark, the loading cover, and a strip over the text. A sketch draws the last two.

export type MarkKey = keyof typeof documentWords.mark | "opening";
type MarkShape = "held" | "attention" | "working" | "calm";

export function labelOf(key: MarkKey): string {
  return key === "opening" ? documentWords.opening : documentWords.mark[key].label;
}
export function explanationOf(key: MarkKey): string {
  return key === "opening" ? documentWords.openingExplanation : documentWords.mark[key].explanation;
}
function shapeOf(key: MarkKey): MarkShape {
  return key === "opening"
    ? "working"
    : key === "saved" || key === "saving"
      ? "calm"
      : key === "deleted" || key === "couldntSave"
        ? "attention"
        : "held";
}

// The desktop's StateMark: a lock for held, a triangle for attention, a ring for working; the label beside it. Saved
// and Saving draw nothing, and the title's label and explanation still say which it is.
export function Mark({ markKey, theme }: { markKey: MarkKey; theme: Theme }) {
  const shape = shapeOf(markKey);
  if (shape === "calm") return null;
  const color = shape === "attention" ? theme.danger : theme.muted;
  const icon: ReactNode =
    shape === "held" ? (
      <Lock size={11} color={color} strokeWidth={2.5} />
    ) : shape === "attention" ? (
      <TriangleAlert size={11} color={color} strokeWidth={2.5} />
    ) : (
      <LoaderCircle size={11} color={color} strokeWidth={2.5} />
    );
  return (
    <View style={pageStyles.mark}>
      {icon}
      <Text style={[pageStyles.markText, { color }]}>{labelOf(markKey)}</Text>
    </View>
  );
}

const FACES = 3;
/** The most the header's two lines grow with the system's text size, so both fit the bar. */
export const HEADER_TEXT_SCALE = 1.2;

/** The others who have the page open, where a mark would be: an initial each, then the words. */
export function OthersHere({ people, theme }: { people: PagePeople; theme: Theme }) {
  const unnamed = Array<null>(Math.min(people.more, FACES)).fill(null);
  return (
    <View style={[pageStyles.mark, pageStyles.others]}>
      {[...people.names, ...unnamed].slice(0, FACES).map((name, index) => (
        <View
          key={index}
          style={[pageStyles.face, { backgroundColor: theme.panel2, borderColor: theme.outline }]}
        >
          {name ? (
            <Text style={[pageStyles.initial, { color: theme.ink }]} allowFontScaling={false}>
              {[...name][0]!.toUpperCase()}
            </Text>
          ) : (
            <User size={9} color={theme.muted} strokeWidth={2.5} />
          )}
        </View>
      ))}
      <Text
        style={[pageStyles.markText, pageStyles.here, { color: theme.muted }]}
        numberOfLines={1}
        maxFontSizeMultiplier={HEADER_TEXT_SCALE}
      >
        {documentWords.othersHereBriefly(people.names, people.more)}
      </Text>
    </View>
  );
}

export function PageLoading({ theme }: { theme: Theme }) {
  return (
    <View style={[pageStyles.loading, { backgroundColor: theme.bg }]}>
      <HoldScreen />
    </View>
  );
}

// A notice across the top of the page, as the desktop's strip above a document.
// A held page takes the lock in warning; a failed read, the triangle in danger.
export function Strip({
  theme,
  icon,
  text,
  action,
  onAction,
}: {
  theme: Theme;
  icon: "lock" | "failed";
  text: string;
  action?: string;
  onAction?(): void;
}) {
  const color = icon === "lock" ? theme.warning : theme.danger;
  return (
    <View
      style={[pageStyles.strip, { backgroundColor: theme.panel2, borderBottomColor: theme.line }]}
    >
      <View style={pageStyles.stripIcon}>
        {icon === "lock" ? (
          <Lock size={16} color={color} strokeWidth={2} />
        ) : (
          <TriangleAlert size={16} color={color} strokeWidth={2} />
        )}
      </View>
      <View style={pageStyles.stripMain}>
        <Text style={[pageStyles.stripText, { color }]}>{text}</Text>
        {action ? (
          <View style={pageStyles.stripActions}>
            <ActionPill label={action} onPress={onAction} disabled={!onAction} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export const pageStyles = StyleSheet.create({
  screen: { flex: 1 },
  web: { flex: 1 },
  loading: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  headerTitle: {
    alignItems: Platform.OS === "android" ? "flex-start" : "center",
    maxWidth: 220,
  },
  titleTarget: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: 8 },
  name: { fontSize: 17, fontWeight: "600" },
  mark: { flexDirection: "row", alignItems: "center", gap: 4 },
  markText: { fontSize: 12, fontWeight: "500" },
  others: { maxWidth: "100%" },
  here: { flexShrink: 1 },
  face: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  initial: { fontSize: 9, fontWeight: "700" },
  popover: {
    position: "absolute",
    alignSelf: "center",
    left: 40,
    right: 40,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    // Five long names in the largest text are taller than a small phone, so it scrolls inside the screen.
    maxHeight: "94%",
    elevation: 6,
    shadowColor: "#1c1b18",
    shadowOpacity: 0.14,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
  },
  popoverScroll: { flexGrow: 0 },
  popoverContent: { padding: 12, gap: 8 },
  popoverText: { fontSize: 15, lineHeight: 20 },
  strip: {
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stripIcon: { paddingTop: 2 },
  stripMain: { flex: 1, gap: 8 },
  stripText: { fontSize: 15, lineHeight: 20 },
  stripActions: { flexDirection: "row" },
});
