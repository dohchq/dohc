import { useLayoutEffect, useRef } from "react";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { ActionSheetIOS, Alert, Platform } from "react-native";

export interface Choice {
  readonly label: string;
  /** The current value in a picker. Action menus leave this unset. */
  readonly selected?: boolean;
  readonly destructive?: boolean;
}

export interface Choices {
  readonly title?: string;
  readonly message?: string;
  readonly options: readonly Choice[];
  /** A menu even when only one choice is left, so `dismissChoices` can close it. */
  readonly menu?: boolean;
}

type Sheet = (choices: Choices, answer: (index: number | null) => void) => void;
let sheet: Sheet | null = null;
let closeSheet: (() => void) | null = null;

/** Android's menu sheet registers here while it's mounted (src/ChoiceSheet.tsx); the returned function unregisters. */
export function showSheetWith(show: Sheet, close: () => void): () => void {
  sheet = show;
  closeSheet = close;
  return () => {
    if (sheet !== show) return;
    sheet = null;
    closeSheet = null;
  };
}

/** Closes a menu whose screen has gone, as when a session ends under it. On iOS it then never answers. */
export function dismissChoices() {
  if (Platform.OS === "ios") ActionSheetIOS.dismissActionSheet();
  else closeSheet?.();
}

// The platform's own sheet: an action sheet on iOS. On Android, a menu of two or more choices is a Material bottom
// sheet, and a confirmation of one action an alert. Resolves the chosen option's index, or null when cancelled.
export function choose({ title, message, options, menu = false }: Choices): Promise<number | null> {
  return new Promise((resolve) => {
    if (Platform.OS === "ios") {
      const destructive = options.flatMap((option, index) => (option.destructive ? [index] : []));
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          message,
          // ActionSheetIOS takes plain strings and has no selected state.
          options: [
            ...options.map(({ label, selected }) => (selected ? `✓ ${label}` : label)),
            confirmWords.cancel,
          ],
          cancelButtonIndex: options.length,
          destructiveButtonIndex: destructive,
        },
        (index) => resolve(index < options.length ? index : null),
      );
      return;
    }
    if ((menu || options.length > 1) && sheet) {
      sheet({ title, message, options }, resolve);
      return;
    }
    Alert.alert(
      title ?? "",
      message,
      [
        { text: confirmWords.cancel, style: "cancel", onPress: () => resolve(null) },
        ...options.map((option, index) => ({
          text: option.label,
          style: option.destructive ? ("destructive" as const) : ("default" as const),
          onPress: () => resolve(index),
        })),
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

export interface Confirmation {
  readonly title: string;
  readonly message?: string;
  readonly confirm: string;
  readonly destructive?: boolean;
}

/** A sheet with one action. Resolves true only on confirm. */
export async function confirm({
  confirm: label,
  destructive,
  ...rest
}: Confirmation): Promise<boolean> {
  return (await choose({ ...rest, options: [{ label, destructive }] })) === 0;
}

/** Asks before closing what holds typed work. Resolves true when the person chose to discard it, false while it already asks. */
export function useAskDiscardEdits(open = true) {
  // iOS can remove a sheet without answering it. An old screen must never block a new one.
  const asking = useRef<object | null>(null);
  useLayoutEffect(
    () => () => {
      asking.current = null;
    },
    [open],
  );
  return async (): Promise<boolean> => {
    if (!open || asking.current) return false;
    const prompt = {};
    asking.current = prompt;
    try {
      const title = Platform.OS === "android" ? documentWords.discardEdits : undefined;
      return (
        (await choose({
          title,
          options: [{ label: documentWords.discardEdits, destructive: true }],
        })) === 0 && asking.current === prompt
      );
    } finally {
      if (asking.current === prompt) asking.current = null;
    }
  };
}
