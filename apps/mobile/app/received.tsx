import { accountWords } from "@dohc/interface-words/account";
import { receivedWho, sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords, workspaceWords } from "@dohc/interface-words/workspace";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSignIn } from "../src/account/AccountProvider";
import { useVisible } from "../src/conversation/useVisible";
import { ZoomableImage } from "../src/files/ZoomableImage";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { ServerError, shownProblem } from "../src/server/client";
import { serverName } from "../src/server/origin";
import {
  openReceivedCanvas,
  previewLimitMessage,
  receivedCanvases,
  type OpenedCanvas,
  type ReceivedCanvas,
} from "../src/server/receivedCanvases";
import { readReceivedFile, type ReceivedFile } from "../src/server/receivedFile";
import { useTheme } from "../src/theme";
import { pressFill, ripple, TOUCH } from "../src/touch";
import { EmptyLine, HoldScreen, ScreenFailure } from "../src/workspace/ListStates";

function Received() {
  const { shareId, fileId } = useLocalSearchParams<{ shareId?: string; fileId?: string }>();
  const { origin, userId } = useSignIn();
  const visible = useVisible();
  return (
    <>
      <Stack.Screen
        options={
          fileId
            ? { title: canvasWords.file, headerTransparent: false, headerLargeTitle: false }
            : { title: shareId ? canvasWords.canvas : words.receivedCanvases }
        }
      />
      {visible ? (
        <Reader
          key={JSON.stringify([origin, userId, shareId, fileId])}
          shareId={shareId}
          fileId={fileId}
        />
      ) : null}
    </>
  );
}

function Label({ canvas }: { canvas: ReceivedCanvas }) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      <Text style={[styles.title, { color: theme.ink }]}>{canvas.title || canvasWords.canvas}</Text>
      <Text style={{ color: theme.muted }}>{receivedWho(canvas.sender, canvas.access).text}</Text>
    </View>
  );
}

// Only one request runs at a time. Leaving the foreground discards the entire reader.
function Reader({ shareId, fileId }: { shareId?: string; fileId?: string }) {
  const signIn = useSignIn();
  const router = useRouter();
  const theme = useTheme();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    ReceivedCanvas[] | OpenedCanvas | { name: string; preview: ReceivedFile } | string | null
  >(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision: string | undefined;
    async function read() {
      let readingFile = false;
      try {
        const answer = shareId
          ? await openReceivedCanvas(signIn.client, shareId, signal)
          : await receivedCanvases(signIn.client, signal);
        if (signal.aborted || !signIn.isCurrent()) return;
        if (fileId && !Array.isArray(answer)) {
          const file = answer.files.find((item) => item.fileId === fileId);
          if (!file) return setResult(workspaceWords.fileMissing);
          if (!file.revision) return setResult(words.previewUnavailable);
          if (revision !== file.revision) {
            readingFile = true;
            setResult(null);
            const preview = await readReceivedFile(signIn.client, answer, file, signal);
            if (signal.aborted || !signIn.isCurrent()) return;
            revision = file.revision;
            setResult({ name: file.path.slice(file.path.lastIndexOf("/") + 1), preview });
          }
        } else setResult(answer);
        if (shareId) timer = setTimeout(read, 30_000);
      } catch (error) {
        if (signal.aborted || !signIn.isCurrent()) return;
        const problem = shownProblem(error);
        if (!problem) return;
        if (error instanceof ServerError && error.problem === "not-found")
          setResult(
            readingFile
              ? workspaceWords.fileMissing
              : shareId
                ? words.canvasUnavailable
                : words.receivedUnavailable,
          );
        else if (shareId && error instanceof ServerError && error.status === 413)
          setResult(previewLimitMessage(error));
        else
          setResult(
            problem === "offline"
              ? words.checkAccess
              : accountWords.problem(problem, serverName(signIn.origin)),
          );
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [shareId, fileId, signIn, attempt]);
  function refresh() {
    setResult(null);
    setAttempt((n) => n + 1);
  }
  if (result === null) return <HoldScreen />;
  if (typeof result === "string") return <ScreenFailure text={result} onRetry={refresh} />;
  if ("preview" in result) {
    const { name, preview } = result;
    return (
      <>
        <Stack.Screen options={{ title: name }} />
        {preview.kind === "unavailable" ? (
          <ScreenFailure text={preview.reason} />
        ) : preview.kind === "picture" ? (
          <ZoomableImage
            uri={preview.uri}
            title={name}
            onError={() => setResult(workspaceWords.filePreviewUnavailable)}
          />
        ) : (
          <ScrollView contentInsetAdjustmentBehavior="automatic">
            <Text style={[styles.row, { fontSize: 17, color: theme.ink }]}>{preview.text}</Text>
          </ScrollView>
        )}
      </>
    );
  }
  const footer = (
    <View style={styles.actions}>
      <ActionPill label={canvasWords.refresh} onPress={refresh} />
    </View>
  );
  return Array.isArray(result) ? (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      data={result}
      keyExtractor={(item) => item.shareId}
      ListEmptyComponent={<EmptyLine text={words.noCanvases} />}
      ListFooterComponent={footer}
      renderItem={({ item }) => (
        <Pressable
          accessibilityRole="button"
          android_ripple={ripple(theme)}
          style={({ pressed }) => pressFill(theme, pressed)}
          onPress={() => router.push({ pathname: "/received", params: { shareId: item.shareId } })}
        >
          <Label canvas={item} />
        </Pressable>
      )}
    />
  ) : (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      data={result.files}
      keyExtractor={(item) => item.path}
      ListHeaderComponent={
        <>
          <Label canvas={result} />
          <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap", padding: 16 }}>
            <ActionPill
              label={canvasWords.room}
              onPress={() =>
                router.push({ pathname: "/received-room", params: { shareId: result.shareId } })
              }
            />
            <ActionPill
              label={words.lists}
              onPress={() =>
                router.push({ pathname: "/received-lists", params: { shareId: result.shareId } })
              }
            />
          </View>
          <Text accessibilityRole="header" style={[styles.row, styles.title, { color: theme.ink }]}>
            {words.canvasFiles}
          </Text>
        </>
      }
      ListEmptyComponent={<EmptyLine text={words.noCanvasFiles} />}
      ListFooterComponent={footer}
      renderItem={({ item }) => (
        <Pressable
          accessibilityRole="button"
          android_ripple={ripple(theme)}
          style={({ pressed }) => pressFill(theme, pressed)}
          onPress={() =>
            item.fileId
              ? router.push({
                  pathname: "/received",
                  params: { shareId: result.shareId, fileId: item.fileId },
                })
              : setResult(words.previewUnavailable)
          }
        >
          <Text style={[styles.row, { color: theme.ink, fontSize: 17 }]}>{item.path}</Text>
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 16, paddingVertical: 12, minHeight: TOUCH, gap: 4 },
  title: { fontSize: 17, fontWeight: "600" },
  actions: { alignItems: "center", padding: 20 },
});

export default signedInOnly(Received);
