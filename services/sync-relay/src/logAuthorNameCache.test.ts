import { expect, it, vi } from "vitest";
import { cacheLogAuthorNames } from "./logAuthorNameCache";

it("shares an in-flight lookup and expires names after five seconds", async () => {
  let now = 0;
  let finish!: (name: string) => void;
  const lookup = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const cached = cacheLogAuthorNames(lookup, () => now);
  const first = cached("alice"),
    second = cached("alice");
  await Promise.resolve();
  expect(lookup).toHaveBeenCalledExactlyOnceWith("alice");
  finish("Alice");
  expect(await first).toBe("Alice");
  expect(await second).toBe("Alice");
  now = 4999;
  expect(await cached("alice")).toBe("Alice");
  now = 5000;
  const renamed = cached("alice");
  await Promise.resolve();
  finish("Renamed");
  expect(await renamed).toBe("Renamed");
  expect(lookup).toHaveBeenCalledTimes(2);
});
