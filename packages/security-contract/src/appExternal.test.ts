import { describe, expect, it } from "vitest";
import {
  AppExternalInputError,
  parseAppExternalDeclaration,
  parseAppExternalOperation,
  renderAppExternalRequest,
} from "./appExternal";

const posthog = {
  recentEvents: {
    method: "POST",
    url: "https://us.posthog.com/api/projects/{{project}}/query/",
    query: { format: "json" },
    headers: { Accept: "application/json" },
    body: {
      query: {
        kind: "HogQLQuery",
        query: "select event, count() from events where timestamp > now() - interval {days} day",
        values: { days: "{{days}}" },
      },
      refresh: "{{refresh}}",
    },
    params: {
      project: { type: "integer", min: 1, max: 99_999_999 },
      days: { type: "integer", min: 1, max: 90 },
      refresh: { type: "enum", values: ["blocking", "force_cache"] },
    },
    secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
  },
};

const declare = (patch: Record<string, unknown>) =>
  parseAppExternalDeclaration({ op: { ...posthog.recentEvents, ...patch } });

describe("declared external operations", () => {
  it("renders only the declared request, with typed values in their slots", () => {
    const [op] = parseAppExternalDeclaration(posthog);
    const request = renderAppExternalRequest(op!, { project: 42, days: 7, refresh: "blocking" });
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://us.posthog.com/api/projects/42/query/?format=json");
    expect(request.headers).toEqual({
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(request.body!)).toEqual({
      query: {
        kind: "HogQLQuery",
        query: "select event, count() from events where timestamp > now() - interval {days} day",
        values: { days: 7 },
      },
      refresh: "blocking",
    });
  });

  it.each([
    [
      { project: 42, days: 91, refresh: "blocking" },
      'Input "days" must be a whole number from 1 to 90.',
    ],
    [{ project: 42, days: 7, refresh: "drop" }, 'Input "refresh" must be one of'],
    [{ project: 42, days: 7, refresh: "blocking", host: "evil.example" }, 'has no input "host"'],
  ])("refuses input outside the declaration: %j", (input, message) => {
    const [op] = parseAppExternalDeclaration(posthog);
    expect(() => renderAppExternalRequest(op!, input)).toThrow(AppExternalInputError);
    expect(() => renderAppExternalRequest(op!, input)).toThrow(message);
  });

  it("keeps a text input from leaving its path segment", () => {
    const [op] = declare({
      method: "GET",
      url: "https://api.linear.app/teams/{{team}}",
      body: undefined,
      query: undefined,
      params: { team: { type: "string", maxLength: 64 } },
    });
    expect(renderAppExternalRequest(op!, { team: "ENG-1" }).url).toBe(
      "https://api.linear.app/teams/ENG-1",
    );
    for (const team of ["..", ".", "a/b", "a%2fb", "a?b", "a b"])
      expect(() => renderAppExternalRequest(op!, { team })).toThrow("can't go in the address");
  });

  it.each([
    [{ url: "http://us.posthog.com/x" }, "url must be https://host/path"],
    [{ url: "https://localhost/x" }, "host must be a lowercase public hostname"],
    [{ url: "https://127.0.0.1/x" }, "host must be a lowercase public hostname"],
    [{ url: "https://us.posthog.com/a/../b" }, 'path segment ".." is not allowed'],
    [{ url: "https://us.posthog.com/a/%2e%2e/b" }, "is not allowed"],
    [{ headers: { Authorization: "x" } }, 'header "Authorization" can\'t be set here'],
    [
      { secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer\r\n" } },
      "secret prefix",
    ],
    [{ maxResponseBytes: 2 * 1024 * 1024 }, "response limit must be from"],
  ])("refuses a declaration that isn't fixed: %j", (patch, message) => {
    expect(() => declare(patch)).toThrow(message);
  });
});

describe("rich external operations", () => {
  const checkout = {
    method: "POST",
    url: "https://api.stripe.com/v1/checkout/sessions",
    bodyFormat: "form",
    headers: { "Idempotency-Key": "checkout-{{order}}" },
    body: {
      mode: "payment",
      "line_items[0][price]": "{{price}}",
      "line_items[0][quantity]": "{{quantity}}",
      success_url: "https://shop.example/paid?session={CHECKOUT_SESSION_ID}&order={{order}}",
      cancel_url: "https://shop.example/cart/{{order}}",
      customer_email: "{{email}}",
      "metadata[order]": "{{order}}",
    },
    params: {
      order: { type: "string", maxLength: 64 },
      price: { type: "enum", values: ["price_basic", "price_pro"] },
      quantity: { type: "integer", min: 1, max: 10 },
      email: { type: "string", maxLength: 254, optional: true },
    },
    secret: { name: "STRIPE_KEY", header: "Authorization", prefix: "Bearer " },
  };
  const stripe = (patch: Record<string, unknown> = {}) =>
    parseAppExternalDeclaration({ checkout: { ...checkout, ...patch } })[0]!;
  // URL parsers skip U+FEFF in a host, and JavaScript's \s counts it as space.
  const ZWNBSP = String.fromCodePoint(0xfeff);

  it("sends a Stripe Checkout form with a keyed retry and a session placeholder", () => {
    const op = stripe();
    expect(op).toMatchObject({ bodyFormat: "form", params: { email: { optional: true } } });
    expect(parseAppExternalOperation(op)).toEqual(op);
    const request = renderAppExternalRequest(op, {
      order: "A-17",
      price: "price_pro",
      quantity: 2,
      email: "pat@example.com",
    });
    expect(request.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(request.headers).toEqual({
      "Idempotency-Key": "checkout-A-17",
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(Object.fromEntries(new URLSearchParams(request.body!))).toEqual({
      mode: "payment",
      "line_items[0][price]": "price_pro",
      "line_items[0][quantity]": "2",
      success_url: "https://shop.example/paid?session={CHECKOUT_SESSION_ID}&order=A-17",
      cancel_url: "https://shop.example/cart/A-17",
      customer_email: "pat@example.com",
      "metadata[order]": "A-17",
    });
    const bare = renderAppExternalRequest(op, { order: "A-17", price: "price_basic", quantity: 1 });
    expect(new URLSearchParams(bare.body!).has("customer_email")).toBe(false);
  });

  it("keeps embedded input from moving the host or leaving its place", () => {
    const op = stripe();
    for (const order of ["@evil.example", "a/b", "x?y", "a#b", "a b", "a:b"])
      expect(() =>
        renderAppExternalRequest(op, { order, price: "price_pro", quantity: 1 }),
      ).toThrow("can only hold letters, digits, and _ . ~ -");
    for (const url of [
      "https://shop.example{{order}}/x",
      "https://{{order}}.shop.example/x",
      "https://shop.example:{{order}}/x",
      "//{{order}}/x",
      "https:{{order}}",
      "https:/{{order}}",
      "Visit https://user@{{order}}/",
      "HTTPS:\\\\shop.example{{order}}",
      "https://shop.example/r?next=https://{{order}}/",
      "https://shop.example/{{order}}?next=https://{{order}}/",
      "https://shop.example/r?next=https:{{order}}",
      "https://shop.example/r?next=https%3A%2F%2F{{order}}/",
      "x https:{{order}}",
      "{{order}}:{{order}}",
      "{{order}}://{{order}}/paid",
      "h{{order}}tps://shop.example{{order}}/paid",
      "https://shop.example%2f@{{order}}/paid",
      "https://shop.example%5C@{{order}}/paid",
      "https://shop.example\\@{{order}}/",
      "https://user:a%2fb@{{order}}/",
      "https:a%2fb@{{order}}/",
      "//a%2fb@{{order}}/",
      `https:${ZWNBSP}{{order}}/paid`,
      `https://shop.example/r?next=https:${ZWNBSP}{{order}}/`,
      "https://shop.example/r?next=%68ttp%3a{{order}}/",
      "https://shop.example/r?next=http%73%3a{{order}}/",
    ])
      expect(() => stripe({ body: { ...checkout.body, success_url: url } })).toThrow(
        'before the "/" that ends its host',
      );
    for (const back of [
      "https://shop.example\t{{days}}/",
      "/\t/{{days}}",
      "\u0001https:/{{days}}",
      "https://shop.example/r?next=/%09/{{days}}/",
      "https://shop.example/r?next=https%09:{{days}}/",
      "https://shop.example/r?next=/%0A/{{days}}/",
    ])
      expect(() => declare({ body: { back } })).toThrow("control character next to an {{input}}");
    for (const text of [
      "%2F%{{order}}",
      "https%2{{order}}",
      "\\%{{order}}//",
      "name LIKE '%{{order}}%'",
    ])
      expect(() => stripe({ body: { ...checkout.body, success_url: text } })).toThrow(
        'right after "%"',
      );
    for (const url of [
      "https://shop.example?o={{order}}",
      "https://shop.example:8443/{{order}}",
      "https://shop.example/r?next=https://back.example/{{order}}",
      "https://shop.example/paid?src=app:web&order={{order}}",
      "my-org:{{order}}",
      "user:{{order}}",
      "status:'{{order}}'",
      "is:open author:{{order}}",
      "checkout:{{order}}",
      "name LIKE concat('%', '{{order}}', '%')",
      "Order: {{order}}",
      "ord-{{order}}",
    ])
      expect(() => stripe({ body: { ...checkout.body, success_url: url } })).not.toThrow();
  });

  it("puts a whole input in a header only as printable text", () => {
    const [op] = parseAppExternalDeclaration({
      list: {
        method: "GET",
        url: "https://api.example.com/items",
        headers: { "X-Request-Note": "{{note}}" },
        params: { note: { type: "string", maxLength: 64 } },
        secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      },
    });
    expect(renderAppExternalRequest(op!, { note: "k 1" }).headers).toEqual({
      "X-Request-Note": "k 1",
    });
    expect(() => renderAppExternalRequest(op!, { note: "caf\u00e9" })).toThrow(
      'Input for header "X-Request-Note" must be printable text.',
    );
  });
});
