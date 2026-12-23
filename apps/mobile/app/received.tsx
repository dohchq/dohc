import { accountWords } from "@dohc/interface-words/account";
import { receivedWho, sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords } from "@dohc/interface-words/workspace";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { useSignIn } from "../src/account/AccountProvider";
import { useVisible } from "../src/conversation/useVisible";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { ServerError, shownProblem } from "../src/server/client";
import { serverName } from "../src/server/origin";
import {
  openReceivedCanvas,
  receivedCanvases,
  type OpenedCanvas,
  type ReceivedCanvas,
} from "../src/server/receivedCanvases";
import { useTheme } from "../src/theme";
import { pressFill, ripple, TOUCH } from "../src/touch";
import { EmptyLine, HoldScreen, ScreenFailure } from "../src/workspace/ListStates";

function Received() {
  const { shareId } = useLocalSearchParams<{ shareId?: string }>();
  const { origin, userId } = useSignIn();
  const visible = useVisible();
  return (
    <>
      <Stack.Screen options={{ title: shareId ? canvasWords.canvas : words.receivedCanvases }} />
      {visible ? (
        <Reader key={JSON.stringify([origin, userId, shareId])} shareId={shareId} />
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
function Reader({ shareId }: { shareId?: string }) {
  const signIn = useSignIn();
  const router = useRouter();
  const theme = useTheme();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<ReceivedCanvas[] | OpenedCanvas | string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const answer = shareId
          ? await openReceivedCanvas(signIn.client, shareId, signal)
          : await receivedCanvases(signIn.client, signal);
        if (signal.aborted || !signIn.isCurrent()) return;
        setResult(answer);
        if (shareId) timer = setTimeout(read, 30_000);
      } catch (error) {
        if (signal.aborted || !signIn.isCurrent()) return;
        const problem = shownProblem(error);
        if (!problem) return;
        if (error instanceof ServerError && error.problem === "not-found")
          setResult(shareId ? words.canvasUnavailable : words.receivedUnavailable);
        else if (error instanceof ServerError && error.status === 413)
          setResult(words.tooManyFiles);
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
  }, [shareId, signIn, attempt]);
  function refresh() {
    setResult(null);
    setAttempt((n) => n + 1);
  }
  if (result === null) return <HoldScreen />;
  if (typeof result === "string") return <ScreenFailure text={result} onRetry={refresh} />;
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
          <Text accessibilityRole="header" style={[styles.row, styles.title, { color: theme.ink }]}>
            {words.canvasFiles}
          </Text>
        </>
      }
      ListEmptyComponent={<EmptyLine text={words.noCanvasFiles} />}
      ListFooterComponent={footer}
      renderItem={({ item }) => (
        <Text style={[styles.row, { color: theme.ink, fontSize: 17 }]}>{item.path}</Text>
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
