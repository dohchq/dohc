import { collectionWords } from "@dohc/interface-words/collections";
import { noticesWords } from "@dohc/interface-words/notices";
import type { DatasetColumnFieldType } from "@dohc/security-contract/dataset";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import * as Crypto from "expo-crypto";
import type { File } from "expo-file-system";
import { haptics } from "../haptics";
import { Check, ChevronRight, Paperclip } from "../icons";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { ActionPill } from "../notices/ActionPill";
import { MAX_ATTACHMENT_UPLOAD_BYTES, pickAttachment } from "../server/binaryFiles";
import { shownProblem } from "../server/client";
import type { CollectionRelation, RecordId } from "../server/phoneCollections";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { useProblemText } from "../workspace/useView";
import {
  dateOf,
  dayOf,
  materialPickerDate,
  rowText,
  shownValue,
  utcDayOf,
  type Draft,
} from "./collectionFields";
import type { WorkspaceCollections } from "./collectionStore";

type PendingAttachment = {
  readonly fieldId: string;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly contentType: string;
  readonly byteLength: number;
  /** The picker's copy, sent from disk and kept for Try again until the upload is done with it. */
  readonly file: File;
};
const discard = (file: File | undefined) => {
  try {
    if (file?.exists) file.delete();
  } catch {}
};

export function useAttachmentUpload(options: {
  readonly store: WorkspaceCollections;
  readonly tableId: string;
  readonly revision?: number;
  readonly revisionSha256?: string;
  readonly onUploaded: (fieldId: string, fileId: string, name: string) => void;
}) {
  const { store, tableId, revision, revisionSha256, onUploaded } = options;
  const problemText = useProblemText();
  const [uploadingField, setUploadingField] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [retryable, setRetryableState] = useState<PendingAttachment | null>(null);
  const retryRef = useRef<PendingAttachment | null>(null);
  const setRetryable = useCallback((next: PendingAttachment | null) => {
    if (retryRef.current !== next) discard(retryRef.current?.file);
    retryRef.current = next;
    setRetryableState(next);
  }, []);
  const abortRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);
  const pickingRef = useRef(false);
  useEffect(
    () => () => {
      genRef.current += 1;
      abortRef.current?.abort();
      discard(retryRef.current?.file);
    },
    [],
  );
  const send = useCallback(
    async (payload: PendingAttachment, gen: number) => {
      if (genRef.current !== gen) return;
      setUploadingField(payload.fieldId);
      setErrors((cur) => {
        const next = { ...cur };
        delete next[payload.fieldId];
        return next;
      });
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const answer = await store.uploadAttachment(
          {
            tableId,
            fieldId: payload.fieldId,
            ...(revision !== undefined ? { revision } : {}),
            ...(revisionSha256 !== undefined ? { revisionSha256 } : {}),
            idempotencyKey: payload.idempotencyKey,
            name: payload.name,
            contentType: payload.contentType,
            byteLength: payload.byteLength,
            file: payload.file,
          },
          controller.signal,
        );
        if (controller.signal.aborted || genRef.current !== gen) return;
        setRetryable(null);
        if (answer.kind === "uploaded") {
          onUploaded(payload.fieldId, answer.file.fileId, answer.file.name);
        } else {
          setErrors((cur) => ({
            ...cur,
            [payload.fieldId]:
              answer.kind === "rulesChanged"
                ? collectionWords.rulesChanged
                : collectionWords.refused(answer.message),
          }));
        }
      } catch (error) {
        if (controller.signal.aborted || genRef.current !== gen) return;
        const problem = shownProblem(error);
        if (problem !== null) {
          setRetryable(problem === "refused" ? null : payload);
          setErrors((cur) => ({
            ...cur,
            [payload.fieldId]: `${collectionWords.attachmentUploadFailed} ${problemText(problem)}`,
          }));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (genRef.current === gen) setUploadingField(null);
        if (retryRef.current !== payload) discard(payload.file);
      }
    },
    [onUploaded, problemText, revision, revisionSha256, setRetryable, store, tableId],
  );
  const pick = useCallback(
    async (fieldId: string) => {
      if (uploadingField !== null || pickingRef.current) return;
      pickingRef.current = true;
      const gen = genRef.current;
      try {
        const picked = await pickAttachment(MAX_ATTACHMENT_UPLOAD_BYTES);
        if (genRef.current !== gen) {
          if (picked.ok) discard(picked.file);
          return;
        }
        if (!picked.ok) {
          if (picked.reason !== "canceled") {
            if (retryRef.current?.fieldId === fieldId) setRetryable(null);
            const msg =
              picked.reason === "too-large"
                ? collectionWords.attachmentTooLarge
                : picked.reason === "empty"
                  ? collectionWords.attachmentEmpty
                  : collectionWords.attachmentUploadFailed;
            setErrors((cur) => ({ ...cur, [fieldId]: msg }));
          }
          return;
        }
        setRetryable(null);
        await send(
          {
            fieldId,
            idempotencyKey: Crypto.randomUUID(),
            name: picked.name,
            contentType: picked.mimeType,
            byteLength: picked.size,
            file: picked.file,
          },
          gen,
        );
      } finally {
        pickingRef.current = false;
      }
    },
    [send, setRetryable, uploadingField],
  );
  const retry = useCallback(() => {
    if (retryable && uploadingField === null && !pickingRef.current)
      void send(retryable, genRef.current);
  }, [retryable, send, uploadingField]);
  const clearField = useCallback(
    (fieldId: string) => {
      if (retryRef.current?.fieldId === fieldId) setRetryable(null);
      setErrors((cur) => {
        if (!Object.hasOwn(cur, fieldId)) return cur;
        const next = { ...cur };
        delete next[fieldId];
        return next;
      });
    },
    [setRetryable],
  );
  const reset = useCallback(() => {
    genRef.current += 1;
    abortRef.current?.abort();
    setUploadingField(null);
    setErrors({});
    setRetryable(null);
  }, [setRetryable]);
  return { uploadingField, errors, retryable, pick, retry, clearField, reset };
}

export interface FieldInputSpec {
  readonly name: string;
  readonly type: DatasetColumnFieldType;
  readonly options?: readonly string[];
  readonly relation?: CollectionRelation;
  readonly required?: boolean;
}

export interface FieldInputProps {
  readonly field: FieldInputSpec;
  readonly draft: Draft;
  readonly onChange: (next: Draft) => void;
  readonly onSubmit?: () => void;
  readonly onClearDate?: (() => void) | null;
  readonly inlineDate?: boolean;
  /** On Android inside a Modal, wait for Modal.onShow before auto-opening the system date dialog. */
  readonly deferAutoOpenDate?: boolean;
  readonly autoFocus?: boolean;
  readonly maxTextHeight?: number;
  readonly disabled?: boolean;
  readonly error?: string | null;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly onPickRelation?: () => void;
  readonly attachmentName?: string | null;
  readonly uploadingAttachment?: boolean;
  readonly onPickAttachment?: () => void;
  readonly onClearAttachment?: (() => void) | null;
  readonly onOpenAttachment?: (() => void) | null;
  readonly onRetryAttachment?: (() => void) | null;
}

/** Memoized, so typing in one field of a form re-renders only that field when its handlers keep their identity. */
export const FieldInput = memo(function FieldInput(props: FieldInputProps) {
  const { field, draft, onChange, error, disabled = false } = props;
  const theme = useTheme();
  let control;
  if (field.type === "checkbox")
    control = (
      <View style={[styles.row, { borderColor: theme.line }]}>
        <Text style={[styles.text, { color: theme.ink }]}>{field.name}</Text>
        <Switch
          value={draft === true}
          onValueChange={(next) => {
            haptics.toggled(next);
            onChange(next);
          }}
          disabled={disabled}
          accessibilityLabel={field.name}
          trackColor={{ false: theme.line, true: theme.accent }}
          thumbColor={
            Platform.OS === "android" ? (draft === true ? theme.bg : theme.muted) : undefined
          }
          ios_backgroundColor={theme.line}
        />
      </View>
    );
  else if (field.type === "date")
    control = (
      <DateInput
        name={field.name}
        day={typeof draft === "string" ? draft : ""}
        inline={props.inlineDate === true}
        deferAutoOpen={props.deferAutoOpenDate === true}
        disabled={disabled}
        onPick={onChange}
        onClear={disabled ? null : (props.onClearDate ?? null)}
      />
    );
  else if (field.type === "select" || field.type === "multi-select") {
    const chosen = Array.isArray(draft) ? (draft as readonly string[]) : [];
    const many = field.type === "multi-select";
    control = (field.options ?? []).map((option) => {
      const on = chosen.includes(option);
      return (
        <Pressable
          key={option}
          disabled={disabled}
          onPress={() => {
            haptics.toggled(!on);
            onChange(
              on ? chosen.filter((x) => x !== option) : many ? [...chosen, option] : [option],
            );
          }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [
            styles.row,
            { borderColor: theme.line },
            pressFill(theme, pressed),
          ]}
          accessibilityRole={many ? "checkbox" : "radio"}
          accessibilityState={many ? { checked: on, disabled } : { selected: on, disabled }}
        >
          <Text style={[styles.text, { color: disabled ? theme.muted : theme.ink }]}>{option}</Text>
          {on ? <Check size={20} color={theme.accent} strokeWidth={2} /> : null}
        </Pressable>
      );
    });
  } else if (field.type === "relation") {
    const selected = Array.isArray(draft) ? (draft as readonly RecordId[]) : [];
    const summary = selected
      .map((k) => props.relationLabels?.[JSON.stringify(k)] ?? String(k))
      .join(", ");
    const placeholder = field.relation?.many
      ? collectionWords.chooseRecords
      : collectionWords.chooseRecord;
    control = (
      <Pressable
        onPress={props.onPickRelation}
        disabled={disabled || !props.onPickRelation}
        android_ripple={ripple(theme)}
        style={({ pressed }) => [
          styles.row,
          { borderColor: theme.line },
          pressFill(theme, pressed),
        ]}
        accessibilityRole="button"
        accessibilityState={{ disabled: disabled || !props.onPickRelation }}
        accessibilityLabel={`${field.name}, ${summary || placeholder}`}
      >
        <Text
          style={[styles.text, { color: summary && !disabled ? theme.ink : theme.subtle }]}
          numberOfLines={2}
        >
          {summary || placeholder}
        </Text>
        <ChevronRight size={18} color={theme.subtle} strokeWidth={2} />
      </Pressable>
    );
  } else if (field.type === "attachment") {
    const fileId = typeof draft === "string" ? draft.trim() : "";
    const busy = props.uploadingAttachment === true;
    const shownName = props.attachmentName ?? (fileId ? collectionWords.attachedFile : null);
    control = (
      <>
        {fileId ? (
          <Pressable
            disabled={!props.onOpenAttachment}
            onPress={props.onOpenAttachment ?? undefined}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.row,
              { borderColor: theme.line },
              pressFill(theme, pressed),
            ]}
            accessibilityRole={props.onOpenAttachment ? "button" : "text"}
            accessibilityLabel={shownName ?? collectionWords.attachedFile}
          >
            <Paperclip size={18} color={theme.accent} strokeWidth={2} />
            <Text
              style={[
                styles.text,
                { flex: 1, color: props.onOpenAttachment ? theme.accent : theme.ink },
              ]}
              numberOfLines={1}
            >
              {shownName}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          disabled={disabled || busy || !props.onPickAttachment}
          onPress={props.onPickAttachment}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [
            styles.row,
            { borderColor: theme.line },
            pressFill(theme, pressed),
          ]}
          accessibilityRole="button"
        >
          <Text style={[styles.text, { color: disabled || busy ? theme.subtle : theme.accent }]}>
            {busy
              ? collectionWords.uploadingAttachment
              : fileId
                ? collectionWords.replaceFile
                : collectionWords.chooseFile}
          </Text>
          {busy ? <ActivityIndicator size="small" /> : null}
        </Pressable>
        {fileId && props.onClearAttachment && !disabled && !busy ? (
          <Pressable
            onPress={props.onClearAttachment}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.row,
              { borderColor: theme.line },
              pressFill(theme, pressed),
            ]}
            accessibilityRole="button"
          >
            <Text style={[styles.text, { color: theme.danger }]}>{collectionWords.clearValue}</Text>
          </Pressable>
        ) : null}
      </>
    );
  } else
    control = (
      <TextInput
        value={typeof draft === "string" ? draft : ""}
        onChangeText={onChange}
        editable={!disabled}
        autoFocus={props.autoFocus}
        multiline={field.type === "text"}
        keyboardType={
          field.type === "number"
            ? Platform.OS === "android"
              ? "numeric"
              : "numbers-and-punctuation"
            : field.type === "url"
              ? "url"
              : "default"
        }
        autoCapitalize={field.type === "text" ? "sentences" : "none"}
        autoCorrect={field.type === "text"}
        returnKeyType={field.type === "text" ? "default" : "done"}
        onSubmitEditing={field.type === "text" ? undefined : props.onSubmit}
        accessibilityLabel={field.name}
        style={[
          styles.input,
          field.type === "text" && styles.multiline,
          field.type === "text" &&
            props.maxTextHeight != null && { maxHeight: props.maxTextHeight },
          {
            color: disabled ? theme.muted : theme.ink,
            borderColor: error ? theme.danger : theme.line,
          },
        ]}
      />
    );
  return (
    <View style={styles.wrap}>
      {control}
      {error ? (
        <Text style={[styles.error, { color: theme.danger }]} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {props.onRetryAttachment ? (
        <ActionPill
          label={noticesWords.tryAgain}
          onPress={props.onRetryAttachment}
          disabled={disabled}
        />
      ) : null}
    </View>
  );
});

function DateInput(props: {
  name: string;
  day: string;
  inline: boolean;
  deferAutoOpen: boolean;
  disabled: boolean;
  onPick(day: string): void;
  onClear: (() => void) | null;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(props.inline);
  const autoOpened = useRef(false);
  const value = dateOf(props.day) ?? new Date();
  const pick = (_: unknown, picked: Date) => props.onPick(dayOf(picked));
  const pickAndroid = (_: unknown, picked: Date) => props.onPick(utcDayOf(picked));
  const openDialog = () => {
    if (props.disabled) return;
    DateTimePickerAndroid.open({
      value: materialPickerDate(value),
      mode: "date",
      design: "material",
      timeZoneName: "UTC",
      onValueChange: pickAndroid,
    });
  };
  useEffect(() => {
    if (
      props.inline &&
      !props.deferAutoOpen &&
      !props.disabled &&
      Platform.OS === "android" &&
      !autoOpened.current
    ) {
      autoOpened.current = true;
      openDialog();
    }
  }, [props.inline, props.deferAutoOpen, props.disabled]);
  useEffect(
    () => () => {
      if (Platform.OS === "android")
        void DateTimePickerAndroid.dismiss("date", "material").catch(() => undefined);
    },
    [],
  );
  const formatted = props.day
    ? rowText(shownValue({ type: "date" }, props.day, {}), props.name)
    : null;
  const showInline =
    Platform.OS === "ios" && !props.disabled && (props.inline || (expanded && Boolean(props.day)));
  return (
    <>
      {showInline ? (
        <DateTimePicker
          value={value}
          mode="date"
          display="inline"
          accentColor={theme.accent}
          onValueChange={pick}
          accessibilityLabel={props.name}
        />
      ) : (
        <Pressable
          disabled={props.disabled}
          onPress={() => {
            if (Platform.OS === "android") openDialog();
            else {
              if (!props.day) props.onPick(dayOf(new Date()));
              setExpanded(true);
            }
          }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [
            styles.row,
            { borderColor: theme.line },
            pressFill(theme, pressed),
          ]}
          accessibilityRole="button"
          accessibilityState={{ disabled: props.disabled }}
          accessibilityLabel={props.name}
        >
          <Text
            style={[
              styles.text,
              { color: formatted && !props.disabled ? theme.ink : theme.subtle },
            ]}
          >
            {formatted ?? collectionWords.chooseDate}
          </Text>
        </Pressable>
      )}
      {props.onClear && props.day ? (
        <Pressable
          onPress={() => {
            if (!props.inline) setExpanded(false);
            props.onClear?.();
          }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [
            styles.row,
            { borderColor: theme.line },
            pressFill(theme, pressed),
          ]}
          accessibilityRole="button"
        >
          <Text style={[styles.text, { color: theme.accent }]}>{collectionWords.clearValue}</Text>
        </Pressable>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4 },
  row: {
    minHeight: TOUCH,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  text: { fontSize: 17, flexShrink: 1 },
  input: {
    minHeight: TOUCH,
    fontSize: 17,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  multiline: { minHeight: 96, textAlignVertical: "top" },
  error: { fontSize: 14, lineHeight: 19 },
});
