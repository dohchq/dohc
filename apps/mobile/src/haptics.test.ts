import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";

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

const native = vi.hoisted(() => ({ fail: false }));

vi.mock("expo-haptics", () => {
  const played = () => (native.fail ? Promise.reject(new Error("unavailable")) : Promise.resolve());
  return {
    ImpactFeedbackStyle: { Light: "light" },
    NotificationFeedbackType: { Error: "error" },
    selectionAsync: played,
    impactAsync: played,
    notificationAsync: played,
  };
});

describe("haptic moments", () => {
  it("swallow a haptic the device refuses", async () => {
    native.fail = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const { haptics } = await import("./haptics");
    haptics.tick();
    haptics.landed();
    haptics.refused();
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
