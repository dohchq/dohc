import { workspaceWords } from "@dohc/interface-words/workspace";
import { X } from "../icons";
import { KindGlyph } from "../KindGlyph";
import { ActivityIndicator, Image, ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme";
import type { AddedFile } from "./useChatFiles";
import { pressOpacity, ripple } from "../touch";
import { SpringPressable } from "../SpringPressable";

const TILE = 56;

/** The files added to a message, above its words: a picture's thumbnail, or a file's name, each with a remove ×. */
export function ComposerFiles({
  files,
  onRemove,
}: {
  files: readonly AddedFile[];
  onRemove(id: string): void;
}) {
  const theme = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={styles.row}
      accessibilityLabel={workspaceWords.addFiles}
    >
      {files.map((file) => (
        <View
          key={file.id}
          style={[
            styles.tile,
            file.picture ? styles.picture : styles.named,
            { backgroundColor: theme.panel2, borderColor: theme.line },
          ]}
        >
          {file.picture ? (
            <Image
              source={{ uri: file.picture }}
              style={styles.thumbnail}
              accessibilityLabel={file.name}
            />
          ) : (
            <>
              <KindGlyph path={file.name} size={16} color={theme.muted} />
              <Text numberOfLines={1} style={[styles.name, { color: theme.ink }]}>
                {file.name}
              </Text>
            </>
          )}
          {file.path === null ? (
            <View style={styles.saving}>
              <ActivityIndicator color="#ffffff" />
            </View>
          ) : null}
          <SpringPressable
            onPress={() => onRemove(file.id)}
            accessibilityRole="button"
            accessibilityLabel={workspaceWords.removeFile(file.name)}
            hitSlop={14}
            android_ripple={ripple(theme, true)}
            style={({ pressed }) => [styles.remove, pressOpacity(pressed)]}
          >
            <X size={12} color="#ffffff" strokeWidth={2.6} />
          </SpringPressable>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { gap: 8, paddingTop: 10, paddingBottom: 6, paddingRight: 8 },
  tile: {
    height: TILE,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  picture: { width: TILE },
  named: {
    maxWidth: 180,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingLeft: 10,
    paddingRight: 28,
  },
  thumbnail: { width: "100%", height: "100%" },
  name: { flexShrink: 1, fontSize: 13, fontWeight: "500" },
  saving: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.35)",
  },
  remove: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.7)",
  },
});
