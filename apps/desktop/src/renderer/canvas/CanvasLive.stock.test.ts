// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../../../../../examples/stock-orders/client.ts", () => ({ connect }));

afterEach(() => {
  document.body.replaceChildren();
  vi.resetModules();
});

async function store(clearFails = false) {
  document.body.innerHTML = '<div id="root"></div>';
  const place = deferred<{ id: string; totalCents: number; status: string }>();
  let remaining = 6;
  const invoke = vi.fn(async (operation: string) =>
    operation === "listItems"
      ? [{ id: "p", name: "Print", priceCents: 125, remaining }]
      : place.promise,
  );
  const attempt = vi.fn(async (request: { action: string }) => {
    if (request.action === "save") return { attempt: { ...request, token: "saved" } };
    if (request.action === "clear" && clearFails) throw Error("Could not clear.");
    return { attempt: null };
  });
  let changed: (() => void) | undefined;
  connect.mockImplementation((notify?: () => void) => {
    changed = notify;
    return { invoke, attempt };
  });
  await import("../../../../../examples/stock-orders/frontend.ts");
  const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  const customer = document.querySelector<HTMLInputElement>('[name="customer"]')!;
  const quantity = document.querySelector<HTMLInputElement>('[name="p"]')!;
  customer.value = "Ada";
  quantity.value = "2";
  quantity.focus();
  return {
    submit,
    customer,
    quantity,
    attempt,
    invoke,
    place,
    sell() {
      remaining--;
      changed?.();
    },
  };
}

it("updates availability without touching a draft or a pending order", async () => {
  const app = await store();
  const plus = document.querySelector<HTMLButtonElement>('[aria-label="Add one Print"]')!;
  plus.click();
  expect(app.quantity.value).toBe("3");
  document.querySelector<HTMLButtonElement>('[aria-label="Remove one Print"]')!.click();
  expect(app.quantity.value).toBe("2");
  app.sell();
  app.sell();
  await vi.waitFor(() => expect(document.body.textContent).toContain("4 available"));
  expect(document.activeElement).toBe(app.quantity);
  expect(app.quantity.value).toBe("2");
  expect(app.customer.value).toBe("Ada");
  app.submit.click();
  await vi.waitFor(() =>
    expect(app.invoke).toHaveBeenCalledWith(
      "placeOrder",
      { customerName: "Ada", items: [{ itemId: "p", quantity: 2 }] },
      expect.any(String),
    ),
  );
  app.sell();
  await vi.waitFor(() => expect(document.body.textContent).toContain("3 available"));
  expect(app.quantity.disabled).toBe(true);
  expect(plus.disabled).toBe(true);
  expect(app.quantity.value).toBe("2");
  expect(app.attempt).toHaveBeenCalledTimes(2);
  app.place.resolve({ id: "O1", totalCents: 250, status: "pending" });
  await vi.waitFor(() =>
    expect(app.attempt).toHaveBeenLastCalledWith({ action: "clear", token: "saved" }),
  );
  expect(document.body.textContent).toContain("Order saved · O1");
});

it("keeps the receipt when clearing the retry fails", async () => {
  const app = await store(true);
  app.submit.click();
  app.place.resolve({ id: "O2", totalCents: 250, status: "pending" });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Could not clear."));
  expect(document.body.textContent).toContain("Order saved · O2");
  expect(document.querySelector("form")?.hidden).toBe(true);
  expect(document.querySelector<HTMLButtonElement>("#another")?.hidden).toBe(false);
});

it("retains the retry after an unconfirmed submission and a stock update", async () => {
  const app = await store();
  app.submit.click();
  await vi.waitFor(() => expect(app.invoke.mock.calls.at(-1)?.[0]).toBe("placeOrder"));
  app.place.reject(Error("No confirmation."));
  await vi.waitFor(() => expect(app.submit.textContent).toBe("Retry same order"));
  app.sell();
  await vi.waitFor(() => expect(document.body.textContent).toContain("5 available"));
  expect(app.submit.textContent).toBe("Retry same order");
  expect(app.quantity.disabled).toBe(true);
  expect(app.quantity.value).toBe("2");
  expect(app.attempt.mock.calls.map(([request]) => request.action)).toEqual(["get", "save"]);
});
