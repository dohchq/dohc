import { documentWords } from "@dohc/interface-words/documents";
import { chatWords } from "@dohc/interface-words/notices";
import { memo, useMemo, type ReactNode } from "react";
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { copyText, useCopiedMark } from "../copy";
import { Check, Copy } from "../icons";
import { Landed } from "../Landed";
import type { Theme } from "../theme";
import { pressOpacity, ripple, slopTo, TOUCH } from "../touch";
import {
  hasMarkdownSyntax,
  parseChatMarkdown,
  SAFE_HREF,
  type ChatBlock,
  type InlineRun,
} from "./chatMarkdown";
import { FileChip } from "./MessageFiles";
import type { Segment } from "./types";

// A message's words with the desktop chat's Markdown. Text with no Markdown draws as one Text, as before.

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
const COPY_SIZE = 28;

// The system browser's sheet for a web link, loaded on first use as Connect.tsx does; the mail app for mailto.
function openLink(href: string) {
  if (!SAFE_HREF.test(href)) return;
  const fallback = () => void Linking.openURL(href).catch(() => {});
  if (/^mailto:/iu.test(href)) return fallback();
  void import("expo-web-browser").then((browser) => browser.openBrowserAsync(href)).catch(fallback);
}

/** A mention as the chat draws it: tinted, in the agent's or the accent's colour. */
function Mention({
  mention,
  agent,
  theme,
}: {
  mention: string;
  agent?: boolean | undefined;
  theme: Theme;
}) {
  return (
    <Text
      style={[
        styles.mention,
        agent
          ? { backgroundColor: theme.agentTint, color: theme.agent }
          : { backgroundColor: theme.mention, color: theme.accent },
      ]}
    >
      {"\u200A"}@{mention}
      {"\u200A"}
    </Text>
  );
}

/** One segment of a message's words, inside its Text. */
export function segmentNode(
  segment: Segment,
  key: number,
  theme: Theme,
  interactive = true,
): ReactNode {
  if ("mention" in segment)
    return <Mention key={key} mention={segment.mention} agent={segment.agent} theme={theme} />;
  if ("file" in segment)
    return (
      <FileChip
        key={key}
        file={{
          path: segment.file,
          ...(segment.heading ? { heading: segment.heading } : {}),
          ...(segment.objectId ? { objectId: segment.objectId } : {}),
        }}
        theme={theme}
        {...(interactive ? {} : { interactive })}
      />
    );
  return segment.text;
}

function runNodes(runs: readonly InlineRun[], theme: Theme): ReactNode[] {
  return runs.map((run, key) => {
    switch (run.kind) {
      case "text":
        return run.text;
      case "bold":
      case "italic":
      case "strike":
        return (
          <Text key={key} style={styles[run.kind]}>
            {runNodes(run.children, theme)}
          </Text>
        );
      case "code":
        return (
          <Text key={key} style={[styles.code, { backgroundColor: theme.panel2 }]}>
            {"\u200A"}
            {run.text}
            {"\u200A"}
          </Text>
        );
      case "link":
        return (
          <Text
            key={key}
            onPress={() => openLink(run.href)}
            onLongPress={() => {}}
            accessibilityRole="link"
            style={[styles.link, { color: theme.accent, textDecorationColor: theme.subtle }]}
          >
            {run.label}
          </Text>
        );
      case "mention":
        return <Mention key={key} mention={run.mention} agent={run.agent} theme={theme} />;
      case "file":
        return segmentNode(
          {
            file: run.file,
            ...(run.heading ? { heading: run.heading } : {}),
            ...(run.objectId ? { objectId: run.objectId } : {}),
          },
          key,
          theme,
        );
    }
  });
}

function CodeBlock({ code, lang, theme }: { code: string; lang?: string; theme: Theme }) {
  const [copied, markCopied] = useCopiedMark();
  return (
    <View style={[styles.codeBlock, { backgroundColor: theme.panel, borderColor: theme.line }]}>
      <View style={styles.codeTop}>
        <Text style={[styles.lang, { color: theme.subtle }]} numberOfLines={1}>
          {lang ?? ""}
        </Text>
        <Pressable
          onPress={() => {
            copyText(code);
            markCopied();
          }}
          hitSlop={{ ...slopTo(COPY_SIZE), left: 8, right: 8 }}
          android_ripple={ripple(theme, true)}
          accessibilityRole="button"
          accessibilityLabel={copied ? documentWords.copied : chatWords.copyCode}
          style={({ pressed }) => [styles.copy, pressOpacity(pressed)]}
        >
          {copied ? (
            <Landed>
              <Check size={15} color={theme.muted} strokeWidth={2} />
            </Landed>
          ) : (
            <Copy size={15} color={theme.muted} strokeWidth={2} />
          )}
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text selectable style={[styles.codeText, { color: theme.ink }]}>
          {code}
        </Text>
      </ScrollView>
    </View>
  );
}

function Block({ block, theme }: { block: ChatBlock; theme: Theme }) {
  const ink = { color: theme.ink };
  switch (block.kind) {
    case "paragraph":
      return (
        <Text selectable style={[styles.body, ink]}>
          {runNodes(block.runs, theme)}
        </Text>
      );
    case "codeBlock":
      return (
        <CodeBlock code={block.code} {...(block.lang ? { lang: block.lang } : {})} theme={theme} />
      );
    case "blockquote":
      return (
        <View style={styles.quote}>
          <View style={[styles.bar, { backgroundColor: theme.line }]} />
          <Text selectable style={[styles.body, styles.shrink, { color: theme.muted }]}>
            {block.lines.map((line, index) => (
              <Text key={index}>
                {index > 0 ? "\n" : null}
                {runNodes(line, theme)}
              </Text>
            ))}
          </Text>
        </View>
      );
    case "list":
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => (
            <View key={index} style={styles.item}>
              <Text style={[styles.body, styles.marker, { color: theme.muted }]}>
                {item.marker}
              </Text>
              <Text selectable style={[styles.body, styles.shrink, ink]}>
                {runNodes(item.runs, theme)}
              </Text>
            </View>
          ))}
        </View>
      );
  }
}

export const ChatMarkdownView = memo(function ChatMarkdownView({
  segments,
  theme,
}: {
  segments: readonly Segment[];
  theme: Theme;
}) {
  const blocks = useMemo(
    () => (hasMarkdownSyntax(segments) ? parseChatMarkdown(segments) : null),
    [segments],
  );
  // A message of only a rule or blank lines has no blocks, and shows as written.
  if (!blocks || blocks.length === 0)
    return (
      <Text selectable style={[styles.body, { color: theme.ink }]}>
        {segments.map((segment, index) => segmentNode(segment, index, theme))}
      </Text>
    );
  if (blocks.length === 1) return <Block block={blocks[0]!} theme={theme} />;
  return (
    <View style={styles.blocks}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} theme={theme} />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  blocks: { gap: 8 },
  body: { fontSize: 16, lineHeight: 22 },
  shrink: { flex: 1 },
  mention: { fontWeight: "600" },
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  link: { textDecorationLine: "underline" },
  code: { fontFamily: MONO, fontSize: 13.5 },
  codeBlock: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingBottom: 10,
    marginVertical: 2,
  },
  codeTop: { flexDirection: "row", alignItems: "center", minHeight: COPY_SIZE + 4 },
  lang: { flex: 1, fontSize: 12, fontFamily: MONO },
  copy: {
    width: Math.max(COPY_SIZE, TOUCH - 16),
    height: COPY_SIZE,
    marginRight: -8,
    alignItems: "center",
    justifyContent: "center",
  },
  codeText: { fontFamily: MONO, fontSize: 13.5, lineHeight: 19 },
  quote: { flexDirection: "row", gap: 10 },
  bar: { width: 3, borderRadius: 1.5 },
  list: { gap: 2 },
  item: { flexDirection: "row", gap: 6 },
  marker: { minWidth: 16, fontVariant: ["tabular-nums"] },
});
