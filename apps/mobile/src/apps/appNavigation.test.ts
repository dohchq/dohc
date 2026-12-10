import { describe, expect, it } from "vitest";
import {
  collectionRequest,
  createNavigationRule,
  externalLink,
  sessionEnded,
} from "./appNavigation";

const BOOTSTRAP = `https://${"a".repeat(48)}.apps.example.net/bootstrap`;
const SERVER = "https://dohc.example.com";

describe("an app's navigation rule", () => {
  it("loads the exact bootstrap once at the top, then only about:srcdoc and about:blank in frames", () => {
    const allows = createNavigationRule(BOOTSTRAP);
    const table: [string, boolean, boolean][] = [
      // Before the bootstrap, nothing else loads, a frame's about:srcdoc included.
      ["about:srcdoc", false, false],
      [`${BOOTSTRAP}?x=1`, true, false],
      [BOOTSTRAP, false, false],
      [BOOTSTRAP, true, true],
      // Once only, at the top or reported as a frame.
      [BOOTSTRAP, true, false],
      [BOOTSTRAP, false, false],
      ["about:srcdoc", false, true],
      ["about:blank", false, true],
      ["about:srcdoc", true, false],
      ["about:blank", true, false],
      // Everything else, in a frame or at the top: the launch host, other HTTPS, dohc's own scheme and the rest.
      [`https://${"a".repeat(48)}.apps.example.net/status`, false, false],
      ["https://example.org/", false, false],
      ["https://example.org/", true, false],
      [`${SERVER}/sync/ws/ops/apps`, true, false],
      ["dohc://page?path=a.md", false, false],
      ["dohc://app-run", true, false],
      ["tel:+15555550100", false, false],
      ["sms:+15555550100", true, false],
      ["file:///etc/hosts", false, false],
      ["data:text/html,<p>x</p>", false, false],
      ["javascript:alert(1)", true, false],
      ["blob:https://example.org/1", false, false],
    ];
    for (const [url, isTopFrame, allowed] of table)
      expect(allows({ url, isTopFrame }), `${url} top=${isTopFrame}`).toBe(allowed);
  });

  it("starts again with each launch's own rule", () => {
    const first = createNavigationRule(BOOTSTRAP);
    expect(first({ url: BOOTSTRAP, isTopFrame: true })).toBe(true);
    const second = createNavigationRule(BOOTSTRAP);
    expect(second({ url: BOOTSTRAP, isTopFrame: true })).toBe(true);
    expect(first({ url: BOOTSTRAP, isTopFrame: true })).toBe(false);
  });
});

describe("a table the app asks the phone to show", () => {
  const HOST = `https://${"a".repeat(48)}.apps.example.net`;
  const TABLE = "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c";
  const ask = (path: string, isTopFrame = true) =>
    collectionRequest({ url: HOST + path, isTopFrame }, BOOTSTRAP);

  it("reads only the bootstrap's own top load of /open-collection, which the rule still refuses", () => {
    expect(ask(`/open-collection?table=${TABLE}&record=7`)).toEqual({ table: TABLE, record: 7 });
    expect(ask(`/open-collection?table=${TABLE}&dataset=ledger&record=%22a+b%22`)).toEqual({
      table: TABLE,
      dataset: "ledger",
      record: "a b",
    });
    expect(ask(`/open-collection?table=${TABLE}`)).toEqual({ table: TABLE });
    const allows = createNavigationRule(BOOTSTRAP);
    allows({ url: BOOTSTRAP, isTopFrame: true });
    expect(allows({ url: `${HOST}/open-collection?table=${TABLE}`, isTopFrame: true })).toBe(false);
  });

  it("ignores a frame's own load, another host, and anything the broker wouldn't send", () => {
    const refused = [
      ask(`/open-collection?table=${TABLE}`, false),
      collectionRequest(
        {
          url: `https://${"b".repeat(48)}.apps.example.net/open-collection?table=${TABLE}`,
          isTopFrame: true,
        },
        BOOTSTRAP,
      ),
      collectionRequest(
        {
          url: `http://${"a".repeat(48)}.apps.example.net/open-collection?table=${TABLE}`,
          isTopFrame: true,
        },
        BOOTSTRAP,
      ),
      ask(`/open-collection/?table=${TABLE}`),
      ask(`/open-collection?table=${TABLE}#x`),
      ask("/open-collection?table=things"),
      ask(`/open-collection?table=${TABLE}&history=true`),
      ask(`/open-collection?table=${TABLE}&table=${TABLE}`),
      ask(`/open-collection?table=${TABLE}&dataset=Ledger`),
      ask(`/open-collection?table=${TABLE}&record=7.5`),
      ask(`/open-collection?table=${TABLE}&record=%22%22`),
      ask(`/open-collection?table=${TABLE}&record=%7B%7D`),
      ask(`/open-collection?table=${TABLE}&record=x`),
      collectionRequest({ url: "not a url", isTopFrame: true }, BOOTSTRAP),
    ];
    expect(refused).toEqual(refused.map(() => null));
  });
});

describe("an app's session that ended", () => {
  it("is only the bootstrap's own top load of /ended on its host", () => {
    const host = `https://${"a".repeat(48)}.apps.example.net`;
    expect(sessionEnded({ url: `${host}/ended`, isTopFrame: true }, BOOTSTRAP)).toBe(true);
    for (const [url, isTopFrame] of [
      [`${host}/ended`, false],
      [`${host}/ended?x=1`, true],
      [`${host}/ended#x`, true],
      [`${host}/ended/`, true],
      [`https://${"b".repeat(48)}.apps.example.net/ended`, true],
      ["not a url", true],
    ] as const)
      expect(sessionEnded({ url, isTopFrame }, BOOTSTRAP), url).toBe(false);
  });
});

describe("a link the person taps in an app", () => {
  it("opens outside only over HTTPS, never on the dohc server or the app domain", () => {
    const table: [string, string | null][] = [
      ["https://example.org/trip?day=2", "https://example.org/trip?day=2"],
      ["https://maps.example.org/", "https://maps.example.org/"],
      ["http://example.org/", null],
      ["https://user:pass@example.org/", null],
      [SERVER, null],
      [`${SERVER}/sync/ws/ops/apps`, null],
      ["https://share.dohc.example.com/s/x", null],
      ["https://apps.example.net/", null],
      ["https://dohc.example.com./", null],
      ["https://x.apps.example.net./", null],
      [`https://${"b".repeat(48)}.apps.example.net/bootstrap`, null],
      ["dohc://page?path=a.md", null],
      ["tel:+15555550100", null],
      ["mailto:someone@example.org", null],
      ["file:///etc/hosts", null],
      ["data:text/html,<p>x</p>", null],
      ["javascript:alert(1)", null],
      ["not a url", null],
    ];
    for (const [url, opened] of table)
      expect(externalLink(url, BOOTSTRAP, SERVER), url).toBe(opened);
  });
});
