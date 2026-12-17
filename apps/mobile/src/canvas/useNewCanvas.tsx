import { documentWords } from "@dohc/interface-words/documents";
import { canvasWords as words } from "@dohc/interface-words/workspace";
import { CreateCanvas } from "@dohc/workspace-contracts/canvas";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { useTheme } from "../theme";
import { TOUCH } from "../touch";
import { useLatest } from "../useLatest";
import { useFailureReport } from "../workspace/useView";
import { canvasCreation } from "./connected/create";

export function useNewCanvas(
  allowed: boolean,
  setSheet: (sheet: "new" | null) => void,
  select: (id: string) => void,
) {
  const theme = useTheme();
  const { data, signIn } = useAccountStores();
  const { report, clear } = useFailureReport();
  const [name, change] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const writable = useLatest(allowed);
  const notice = "canvas-create-" + data?.instance;
  const pending = useRef<(CreateCanvas & { run(): Promise<void> }) | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current = null;
      clear(notice);
    },
    [clear, notice, data, signIn],
  );

  function save(input: CreateCanvas) {
    if (!data || !signIn || busy.current || !writable.current) return;
    const { title, requestId } = input;
    const create = canvasCreation(data, signIn, input);
    const run = async () => {
      if (
        pending.current?.run !== run ||
        busy.current ||
        !writable.current ||
        !data.isOpen() ||
        !signIn.isCurrent()
      )
        return;
      busy.current = true;
      clear(notice);
      change(title);
      setError("");
      setSaving(true);
      setSheet("new");
      const status = await create();
      if (pending.current?.run !== run) return;
      busy.current = false;
      setSaving(false);
      setSheet(null);
      if (status === "closed" || !writable.current) return;
      if (status === "ready" || status === "occupied") {
        pending.current = null;
        if (status === "occupied") {
          report(notice, words.changed, undefined);
          return;
        }
        select(requestId);
        haptics.tick();
      } else {
        report(
          notice,
          status === "waiting" ? words.openingFailed(title) : words.createFailed(title),
          undefined,
          () => void run(),
        );
      }
    };
    pending.current = { ...input, run };
    void run();
  }

  function submit() {
    if (busy.current) return;
    const parsed = CreateCanvas.safeParse({ title: name, requestId: randomUUID() });
    if (!parsed.success) {
      haptics.refused();
      setError(name.trim() ? words.invalidTitle : documentWords.nameRequired);
      return;
    }
    // Reopening the form after a lost reply must retry the same request.
    if (pending.current?.title === parsed.data.title) void pending.current.run();
    else save(parsed.data);
  }

  return {
    start() {
      if (busy.current) return;
      change(pending.current?.title ?? "");
      setError("");
      setSheet("new");
    },
    finish({ id, title }: { id: string; title: string }) {
      save({ requestId: id, title });
    },
    sheet: {
      title: words.newCanvas,
      dirty: name.length > 0,
      saving,
      savingLabel: documentWords.creating,
      actionLabel: documentWords.create,
      onAction: submit,
      avoidKeyboard: true,
    },
    content: (
      <View style={{ gap: 12 }}>
        <TextInput
          autoFocus={!saving}
          accessibilityLabel={words.canvasName}
          placeholder={words.canvasName}
          placeholderTextColor={theme.subtle}
          value={name}
          maxLength={64}
          editable={!saving}
          onChangeText={(next) => {
            change(next);
            setError("");
          }}
          returnKeyType="done"
          onSubmitEditing={submit}
          style={{
            minHeight: TOUCH,
            padding: 12,
            borderRadius: 12,
            borderWidth: 1,
            color: theme.ink,
            backgroundColor: theme.panel,
            fontSize: 17,
            borderColor: error ? theme.danger : theme.line,
          }}
        />
        {error ? (
          <Text accessibilityRole="alert" style={{ color: theme.danger }}>
            {error}
          </Text>
        ) : null}
        {saving ? <Text style={{ color: theme.muted }}>{documentWords.coldCopyNote}</Text> : null}
      </View>
    ),
  };
}
