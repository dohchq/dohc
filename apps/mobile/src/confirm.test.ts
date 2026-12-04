import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  os: "ios" as "ios" | "android",
  sheets: [] as { title?: string; options: string[]; answer: (index: number) => void }[],
  alerts: [] as { title: string; buttons: { text: string; onPress?: () => void }[] }[],
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return native.os;
    },
  },
  ActionSheetIOS: {
    showActionSheetWithOptions: (
      options: { title?: string; options: string[] },
      answer: (index: number) => void,
    ) => native.sheets.push({ title: options.title, options: options.options, answer }),
  },
  Alert: {
    alert: (title: string, _message: string, buttons: { text: string; onPress?: () => void }[]) =>
      native.alerts.push({ title, buttons }),
  },
}));

const { askDiscardEdits } = await import("./confirm");

describe("asking before typed work is discarded", () => {
  beforeEach(() => {
    native.sheets = [];
    native.alerts = [];
  });

  it("asks once while it's already asking, and discards only on Discard edits", async () => {
    native.os = "ios";
    const first = askDiscardEdits();
    expect(await askDiscardEdits()).toBe(false);
    expect(native.sheets).toHaveLength(1);
    expect(native.sheets[0]?.options).toEqual([documentWords.discardEdits, confirmWords.cancel]);
    native.sheets[0]?.answer(0);
    expect(await first).toBe(true);
    const kept = askDiscardEdits();
    native.sheets[1]?.answer(1);
    expect(await kept).toBe(false);
  });

  it("gives Android's dialog a title", async () => {
    native.os = "android";
    const asked = askDiscardEdits();
    expect(native.alerts[0]?.title).toBe(documentWords.discardEdits);
    native.alerts[0]?.buttons
      .find((button) => button.text === documentWords.discardEdits)
      ?.onPress?.();
    expect(await asked).toBe(true);
  });
});
