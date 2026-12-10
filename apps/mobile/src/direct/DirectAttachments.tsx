import { workspaceWords } from "@dohc/interface-words/workspace";
import { isSafeRasterImage, type DirectAttachment } from "@dohc/security-contract/direct-messages";
import { ExternalLink, Share as ShareIcon, Trash2, X } from "../icons";
import { KindGlyph } from "../KindGlyph";
import { useEffect, useRef, useState } from "react";
import {
  Image,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { choose } from "../confirm";
import { RipplePressable } from "../RipplePressable";
import type { SignIn } from "../server/account";
import { formatByteSize, writeCachedBinary } from "../server/binaryFiles";
import type { DirectStore } from "../server/directStore";
import { handoffDirectAttachment } from "./directAttachmentActions";
import { useTheme, type Theme } from "../theme";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";

/** Thin workspace-agnostic strip of staged DM attachments above the mobile composer. */
export function DirectStagedStrip({
  attachments,
  disabled,
  onRemove,
}: {
  readonly attachments: readonly DirectAttachment[];
  readonly disabled: boolean;
  readonly onRemove: (attachmentId: string) => void;
}) {
  const theme = useTheme();
  if (attachments.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.stagedRow}
    >
      {attachments.map((attachment) => (
        <View
          key={attachment.attachmentId}
          style={[styles.stagedChip, { backgroundColor: theme.panel2, borderColor: theme.line }]}
        >
          <KindGlyph path={attachment.filename} size={14} color={theme.muted} />
          <Text numberOfLines={1} style={[styles.chipName, { color: theme.ink }]}>
            {attachment.filename}
          </Text>
          <Text style={[styles.chipSize, { color: theme.muted }]}>
            {formatByteSize(attachment.byteLength)}
          </Text>
          <RipplePressable
            radius={TOUCH / 2}
            disabled={disabled}
            onPress={() => onRemove(attachment.attachmentId)}
            android_ripple={ripple(theme)}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${attachment.filename}`}
            style={({ pressed }) => [styles.removeBtn, pressFill(theme, pressed)]}
          >
            <X size={14} color={theme.muted} />
          </RipplePressable>
        </View>
      ))}
    </ScrollView>
  );
}

function DirectPreviewImage({
  direct,
  signIn,
  conversationId,
  attachment,
  theme,
  onPress,
}: {
  readonly direct: DirectStore;
  readonly signIn: Pick<SignIn, "isCurrent">;
  readonly conversationId: string;
  readonly attachment: DirectAttachment;
  readonly theme: Theme;
  readonly onPress: () => void;
}) {
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let remove: (() => void) | null = null;
    setUri(null);
    setFailed(false);
    void (async () => {
      try {
        const bytes = await direct.downloadAttachment(
          conversationId,
          attachment.attachmentId,
          controller.signal,
        );
        if (controller.signal.aborted || !signIn.isCurrent()) return;
        if (!isSafeRasterImage(attachment.mimeType, bytes)) {
          setFailed(true);
          return;
        }
        const cached = await writeCachedBinary(attachment.filename, bytes);
        if (!cached || controller.signal.aborted || !signIn.isCurrent()) {
          cached?.remove();
          return;
        }
        remove = cached.remove;
        setUri(cached.uri);
      } catch {
        if (!controller.signal.aborted && signIn.isCurrent()) setFailed(true);
      }
    })();
    return () => {
      controller.abort();
      remove?.();
      remove = null;
    };
  }, [
    direct,
    signIn,
    conversationId,
    attachment.attachmentId,
    attachment.filename,
    attachment.mimeType,
  ]);

  if (failed) return null;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="imagebutton"
      accessibilityLabel={workspaceWords.openFile(attachment.filename)}
      android_ripple={{ ...ripple(theme), foreground: true }}
      style={({ pressed }) => [styles.previewFrame, pressOpacity(pressed)]}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="contain"
          onError={() => setFailed(true)}
          style={[styles.previewImage, { borderColor: theme.line }]}
        />
      ) : (
        <View style={[styles.previewPlaceholder, { backgroundColor: theme.panel2 }]} />
      )}
    </Pressable>
  );
}

/** Workspace-agnostic attachment previews, native share/open chips, and sender-only delete for mobile DMs. */
export function DirectMessageAttachments({
  direct,
  signIn,
  conversationId,
  attachments,
  canDelete,
  onDelete,
  onError,
}: {
  readonly direct: DirectStore;
  readonly signIn: Pick<SignIn, "isCurrent">;
  readonly conversationId: string;
  readonly attachments: readonly DirectAttachment[];
  readonly canDelete: boolean;
  readonly onDelete: (attachment: DirectAttachment) => Promise<void>;
  readonly onError: (title: string) => void;
}) {
  const theme = useTheme();
  const [busyId, setBusyId] = useState<string | null>(null);
  const androidRemovers = useRef<(() => void)[]>([]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    const removers = androidRemovers.current;
    return () => {
      mountedRef.current = false;
      for (const remove of removers.splice(0)) remove();
    };
  }, []);

  const openAttachment = async (attachment: DirectAttachment) => {
    if (busyId !== null) return;
    setBusyId(attachment.attachmentId);
    try {
      const bytes = await direct.downloadAttachment(conversationId, attachment.attachmentId);
      if (!signIn.isCurrent() || !mountedRef.current) return;
      await handoffDirectAttachment({
        platform: Platform.OS,
        filename: attachment.filename,
        bytes,
        writeCached: writeCachedBinary,
        shareIos: (opts) => Share.share(opts),
        retainAndroidCleanup: (remove) => {
          if (mountedRef.current) androidRemovers.current.push(remove);
          else remove();
        },
      });
    } catch {
      if (signIn.isCurrent() && mountedRef.current)
        onError(`dohc could not open "${attachment.filename}".`);
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const confirmDelete = async (attachment: DirectAttachment) => {
    const picked = await choose({
      title: `Delete "${attachment.filename}"?`,
      message: `Remove "${attachment.filename}" from this conversation for both people. This cannot be undone.`,
      options: [{ label: "Delete attachment", destructive: true }],
    });
    if (picked === 0) await onDelete(attachment);
  };

  const actionVerb =
    Platform.OS === "ios" ? workspaceWords.shareFile : workspaceWords.openInAnotherApp;

  return (
    <View style={styles.list}>
      {attachments.map((attachment) => (
        <View key={attachment.attachmentId} style={styles.item}>
          {attachment.previewable ? (
            <DirectPreviewImage
              direct={direct}
              signIn={signIn}
              conversationId={conversationId}
              attachment={attachment}
              theme={theme}
              onPress={() => void openAttachment(attachment)}
            />
          ) : null}
          <View style={styles.chipRow}>
            <RipplePressable
              radius={8}
              disabled={busyId === attachment.attachmentId}
              onPress={() => void openAttachment(attachment)}
              android_ripple={ripple(theme)}
              accessibilityRole="button"
              accessibilityLabel={`${actionVerb}: ${attachment.filename}`}
              style={({ pressed }) => [
                styles.fileChip,
                { backgroundColor: theme.panel, borderColor: theme.line },
                pressFill(theme, pressed),
              ]}
            >
              <KindGlyph path={attachment.filename} size={16} color={theme.muted} />
              <Text numberOfLines={1} style={[styles.fileName, { color: theme.ink }]}>
                {attachment.filename}
              </Text>
              <Text style={[styles.fileSize, { color: theme.muted }]}>
                {formatByteSize(attachment.byteLength)}
              </Text>
              {Platform.OS === "ios" ? (
                <ShareIcon size={14} color={theme.muted} />
              ) : (
                <ExternalLink size={14} color={theme.muted} />
              )}
            </RipplePressable>
            {canDelete ? (
              <RipplePressable
                radius={8}
                onPress={() => void confirmDelete(attachment)}
                android_ripple={ripple(theme)}
                accessibilityRole="button"
                accessibilityLabel={`Delete ${attachment.filename}`}
                style={({ pressed }) => [
                  styles.deleteBtn,
                  { borderColor: theme.line },
                  pressFill(theme, pressed),
                ]}
              >
                <Trash2 size={16} color={theme.danger} />
              </RipplePressable>
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  stagedRow: { flexDirection: "row", gap: 8, paddingBottom: 8 },
  stagedChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: TOUCH,
    paddingLeft: 10,
    paddingRight: 2,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipName: { maxWidth: 160, fontSize: 13, fontWeight: "500" },
  chipSize: { fontSize: 12 },
  removeBtn: {
    width: TOUCH,
    height: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: TOUCH / 2,
  },
  list: { gap: 8, marginTop: 6 },
  item: { gap: 4 },
  previewFrame: { alignSelf: "flex-start", borderRadius: 8, overflow: "hidden" },
  previewImage: { width: 220, height: 180, borderRadius: 8, borderWidth: 1 },
  previewPlaceholder: { width: 220, height: 140, borderRadius: 8 },
  chipRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: TOUCH,
    flexShrink: 1,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fileName: { flexShrink: 1, fontSize: 15, fontWeight: "500" },
  fileSize: { fontSize: 12 },
  deleteBtn: {
    width: TOUCH,
    height: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
