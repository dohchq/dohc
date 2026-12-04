import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = join(__dirname, "..");

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entry.name === "node_modules"
        ? []
        : sources(join(directory, entry.name))
      : /\.tsx?$/.test(entry.name)
        ? [join(directory, entry.name)]
        : [],
  );
}

describe("haptics", () => {
  it("are played only through src/haptics.ts", () => {
    const direct = [...sources(join(ROOT, "app")), ...sources(join(ROOT, "src"))]
      .map((path) => relative(ROOT, path).split(sep).join("/"))
      .filter((path) => path !== "src/haptics.ts" && !path.endsWith(".test.ts"))
      .filter((path) => /["'`]expo-haptics["'`]/.test(readFileSync(join(ROOT, path), "utf8")));
    expect(direct).toEqual([]);
  });
});

const native = vi.hoisted(() => ({
  os: "ios" as "ios" | "android",
  version: 0,
  calls: [] as string[],
  fail: false,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return native.os;
    },
    get Version() {
      return native.version;
    },
  },
}));

vi.mock("expo-haptics", () => {
  const played = (name: string) => {
    native.calls.push(name);
    return native.fail ? Promise.reject(new Error("unsupported")) : Promise.resolve();
  };
  return {
    AndroidHaptics: {
      Confirm: "confirm",
      Reject: "reject",
      Toggle_On: "toggle-on",
      Toggle_Off: "toggle-off",
      Clock_Tick: "clock-tick",
      Context_Click: "context-click",
      Long_Press: "long-press",
      Segment_Tick: "segment-tick",
    },
    ImpactFeedbackStyle: { Light: "light" },
    NotificationFeedbackType: { Error: "error" },
    selectionAsync: () => played("selection"),
    impactAsync: (style: string) => played(`impact:${style}`),
    notificationAsync: (type: string) => played(`notification:${type}`),
    performAndroidHapticsAsync: (type: string) => played(`android:${type}`),
  };
});

async function playAll(os: "ios" | "android", version: number) {
  native.os = os;
  native.version = version;
  vi.resetModules();
  const { haptics } = await import("./haptics");
  haptics.tick();
  haptics.toggled(true);
  haptics.toggled(false);
  haptics.landed();
  haptics.refused();
  return native.calls;
}

describe("haptic moments", () => {
  beforeEach(() => {
    native.calls = [];
    native.fail = false;
  });
  afterEach(() => vi.resetModules());

  it("use iOS's generators", async () => {
    expect(await playAll("ios", 0)).toEqual([
      "selection",
      "selection",
      "selection",
      "impact:light",
      "notification:error",
    ]);
  });

  it("use Android's system haptics on Android 14", async () => {
    expect(await playAll("android", 34)).toEqual([
      "android:segment-tick",
      "android:toggle-on",
      "android:toggle-off",
      "android:confirm",
      "android:reject",
    ]);
  });

  it("ask an older Android only for haptics its SDK has", async () => {
    expect(await playAll("android", 29)).toEqual([
      "android:clock-tick",
      "android:clock-tick",
      "android:clock-tick",
      "android:context-click",
      "android:long-press",
    ]);
    native.calls = [];
    expect(await playAll("android", 30)).toEqual([
      "android:clock-tick",
      "android:clock-tick",
      "android:clock-tick",
      "android:confirm",
      "android:reject",
    ]);
    native.calls = [];
    expect(await playAll("android", 33)).toEqual([
      "android:clock-tick",
      "android:clock-tick",
      "android:clock-tick",
      "android:confirm",
      "android:reject",
    ]);
  });

  it("swallow a haptic the device refuses", async () => {
    native.fail = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    await playAll("android", 34);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
