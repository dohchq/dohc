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
  it("normalizes a declaration into the form an approval binds", () => {
    const [op] = parseAppExternalDeclaration(posthog);
    expect(op).toMatchObject({
      name: "recentEvents",
      method: "POST",
      host: "us.posthog.com",
      path: "/api/projects/{{project}}/query/",
      access: "owner",
      response: { maxBytes: 192 * 1024 },
      secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
    });
    expect(parseAppExternalOperation(op)).toEqual(op);
  });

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
    [{ project: 42, days: 7 }, 'Input "refresh" is missing.'],
    [
      { project: 42, days: 91, refresh: "blocking" },
      'Input "days" must be a whole number from 1 to 90.',
    ],
    [{ project: "42", days: 7, refresh: "blocking" }, 'Input "project" must be a whole number'],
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
    [{ method: "HEAD" }, "method must be GET, POST, PUT, PATCH, or DELETE"],
    [{ method: "GET" }, "sends a body, so its method must be POST, PUT, or PATCH"],
    [{ method: "DELETE" }, "sends a body, so its method must be POST, PUT, or PATCH"],
    [{ url: "http://us.posthog.com/x" }, "url must be https://host/path"],
    [{ url: "https://localhost/x" }, "host must be a lowercase public hostname"],
    [{ url: "https://127.0.0.1/x" }, "host must be a lowercase public hostname"],
    [{ url: "https://us.posthog.com/a?x=1" }, "no query or fragment"],
    [{ url: "https://us.posthog.com/a/../b" }, 'path segment ".." is not allowed'],
    [{ url: "https://us.posthog.com/a/%2e%2e/b" }, "is not allowed"],
    [{ url: "https://us.posthog.com/a//b" }, 'path segment "" is not allowed'],
    [{ url: "https://US.posthog.com/{{project}}/" }, "host must be a lowercase"],
    [{ headers: { Authorization: "x" } }, 'header "Authorization" can\'t be set here'],
    [{ headers: { Host: "evil.example" } }, "can't be set"],
    [{ headers: { "X-Note": "caf\u00e9" } }, "must be printable text"],
    [{ headers: { "X-Note": "{{days}" } }, 'holds "{{" or "}}" outside an {{input}}'],
    [{ secret: { name: "POSTHOG_KEY", header: "Cookie" } }, "can't be set"],
    [{ secret: { name: "POSTHOG_KEY", header: "Accept" } }, "clashes with another header"],
    [{ secret: { name: "posthog", header: "Authorization" } }, "secret name must look like"],
    [
      { secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer\r\n" } },
      "secret prefix",
    ],
    [{ body: { q: "select {{days} }" } }, 'holds "{{" or "}}" outside an {{input}}'],
    [{ body: { q: "{{missing}}" } }, "uses {{missing}} but doesn't declare it"],
    [
      { params: { ...posthog.recentEvents.params, extra: { type: "boolean" } } },
      'declares input "extra" but never uses it',
    ],
    [{ access: "anyone" }, 'access must be "owner" or "viewers"'],
    [{ maxResponseBytes: 2 * 1024 * 1024 }, "response limit must be from"],
    [{ timeoutMs: 60_000 }, 'unknown field "timeoutMs"'],
    [{ bodyFormat: "xml" }, 'bodyFormat must be "json" or "form"'],
    [{ method: "GET", body: undefined, bodyFormat: "form" }, 'bodyFormat must be "json" or "form"'],
    [{ bodyFormat: "form" }, 'form field "query" must be text, a number, or true or false'],
    [{ bodyFormat: "form", body: { "a b": "1" } }, 'form field "a b" is not allowed'],
    [
      { params: { ...posthog.recentEvents.params, days: { type: "boolean", optional: false } } },
      "optional must be true when set",
    ],
    [
      {
        params: {
          ...posthog.recentEvents.params,
          project: { type: "integer", min: 1, max: 9, optional: true },
        },
      },
      'input "project" is optional, so it can\'t fill a path segment',
    ],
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

  it("drops an omitted optional input wherever it stands, and refuses it inside a text", () => {
    const [op] = parseAppExternalDeclaration({
      update: {
        method: "PATCH",
        url: "https://api.example.com/items/{{id}}",
        query: { expand: "{{expand}}" },
        headers: { "If-Match": "{{etag}}" },
        body: { name: "{{name}}", tags: ["fixed", "{{tag}}", null, [1]], keep: true },
        params: {
          id: { type: "integer", min: 1, max: 99 },
          expand: { type: "boolean", optional: true },
          etag: { type: "string", maxLength: 64, optional: true },
          name: { type: "string", maxLength: 64, optional: true },
          tag: { type: "enum", values: ["a", "b"], optional: true },
        },
        secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      },
    });
    const bare = renderAppExternalRequest(op!, { id: 3 });
    expect(bare).toEqual({
      method: "PATCH",
      url: "https://api.example.com/items/3",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["fixed", null, [1]], keep: true }),
    });
    const full = renderAppExternalRequest(op!, {
      id: 3,
      expand: true,
      etag: 'W/"1"',
      name: "Pat",
      tag: "b",
    });
    expect(full.url).toBe("https://api.example.com/items/3?expand=true");
    expect(full.headers["If-Match"]).toBe('W/"1"');
    expect(JSON.parse(full.body!)).toEqual({
      name: "Pat",
      tags: ["fixed", "b", null, [1]],
      keep: true,
    });
    expect(() =>
      stripe({
        params: { ...checkout.params, order: { type: "string", maxLength: 9, optional: true } },
      }),
    ).toThrow('input "order" is optional, so it can\'t fill a path segment, the whole body');
    expect(() =>
      parseAppExternalDeclaration({
        note: {
          method: "POST",
          url: "https://api.example.com/notes",
          body: "{{note}}",
          params: { note: { type: "string", maxLength: 9, optional: true } },
          secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
        },
      }),
    ).toThrow('input "note" is optional, so it can\'t fill a path segment, the whole body');
  });

  it("never renders an accepted text whose web address host is the input, from any start", () => {
    const pieces = ["https:", "HTTP:", "ws:", "file:", "//", "/", "\\", "%2f", "%5C", "%3a", "@"];
    pieces.push("?", "#", ":", "shop.example", "a", ".", " ", "=", ZWNBSP, "8443", "{{order}}");
    pieces.push("%", "%2", "%09", "%0A", "%68", "%3A");
    const inputs = ["evil.example", "2Fevil.example", "3Aevil.example", "Fevil.example"];
    let seed = 7;
    const pick = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return pieces[(seed >>> 16) % pieces.length]!;
    };
    const hostAt = (text: string) => {
      for (const base of [undefined, "https://base.example/"])
        try {
          return new URL(text, base).hostname;
        } catch {}
      return "";
    };
    for (let round = 0; round < 6000; round += 1) {
      const text = Array.from({ length: 2 + (round % 7) }, pick).join("") + "{{order}}";
      let op;
      try {
        op = stripe({ body: { ...checkout.body, success_url: text } });
      } catch {
        continue;
      }
      const request = renderAppExternalRequest(op, {
        order: inputs[round % inputs.length]!,
        price: "price_pro",
        quantity: 1,
      });
      const url = new URLSearchParams(request.body!).get("success_url")!;
      const decoded = url.replace(/%([0-9a-f]{2})/giu, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
      for (const rendered of [url, decoded])
        for (let start = 0; start < rendered.length; start += 1)
          expect(hostAt(rendered.slice(start)), `${text} from ${start}`).not.toContain("evil");
    }
  }, 30_000);

  it("sends DELETE and PUT, with a body only for PUT", () => {
    const [remove, put] = parseAppExternalDeclaration({
      remove: {
        method: "DELETE",
        url: "https://api.example.com/items/{{id}}",
        params: { id: { type: "integer", min: 1, max: 99 } },
        secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      },
      put: {
        method: "PUT",
        url: "https://api.example.com/items/1",
        body: { done: "{{done}}" },
        params: { done: { type: "boolean" } },
        secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      },
    });
    expect(renderAppExternalRequest(remove!, { id: 4 })).toMatchObject({
      method: "DELETE",
      url: "https://api.example.com/items/4",
      body: null,
    });
    expect(renderAppExternalRequest(put!, { done: true })).toMatchObject({
      method: "PUT",
      body: '{"done":true}',
    });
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
