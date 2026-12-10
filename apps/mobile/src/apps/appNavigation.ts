// What an app's WebView may load, and the only links it hands to the system browser.
//
// The WebView loads the exact bootstrap address once, at the top, as native code submits it. After that it loads only
// `about:srcdoc` and `about:blank` in a frame: the bootstrap puts the app in a srcdoc frame and opens nothing else.
// Every other load is refused, the bootstrap again included, and no scheme reaches the system from here. The rule never
// reads `navigationType` or a load event, which the app's frame can fire itself.
//
// One refused load is a request: the bootstrap asks the phone to show a table or record the app reaches by navigating
// its own page to `/open-collection` on the launch host (services/share-web/src/appLaunch.ts). The app's sandboxed frame
// can't navigate the page, so only the bootstrap can ask; a frame's own load of that address does nothing. The same
// way, `/ended` says the session ended with the app still there, and the phone opens it again.

export interface LoadRequest {
  readonly url: string;
  /**
   * react-native-webview's guess, from the address alone: on iOS, whether it is the page's own address. A frame's
   * load keeps the page's address, so the guess holds for a top load of `/open-collection`.
   */
  readonly isTopFrame: boolean;
}

/** A table, and optionally one record, the running app asked the phone to show. */
export interface CollectionRequest {
  readonly table: string;
  readonly dataset?: string;
  readonly record?: string | number;
}

const TABLE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATASET = /^[a-z][a-z0-9_-]{0,63}$/;

/** Whether a load is the bootstrap's own page saying its session ended with its app still there. */
export function sessionEnded(request: LoadRequest, bootstrap: string): boolean {
  try {
    const url = new URL(request.url);
    return (
      request.isTopFrame &&
      url.protocol === "https:" &&
      url.host === new URL(bootstrap).host &&
      url.pathname === "/ended" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/** What a load asks the phone to show, as the broker checked it, or null for any other load. */
export function collectionRequest(
  request: LoadRequest,
  bootstrap: string,
): CollectionRequest | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const params = url.searchParams;
  const table = params.get("table") ?? "";
  const dataset = params.get("dataset");
  const raw = params.get("record");
  let record: unknown;
  try {
    record = raw === null ? undefined : JSON.parse(raw);
  } catch {
    return null;
  }
  return request.isTopFrame &&
    url.protocol === "https:" &&
    url.host === new URL(bootstrap).host &&
    url.pathname === "/open-collection" &&
    !url.hash &&
    !url.username &&
    !url.password &&
    [...params.keys()].every((key) => ["table", "dataset", "record"].includes(key)) &&
    new Set(params.keys()).size === [...params.keys()].length &&
    TABLE.test(table) &&
    (dataset === null || DATASET.test(dataset)) &&
    (record === undefined ||
      Number.isSafeInteger(record) ||
      (typeof record === "string" && record !== "" && record.length <= 1024))
    ? {
        table,
        ...(dataset === null ? {} : { dataset }),
        ...(record === undefined ? {} : { record: record as string | number }),
      }
    : null;
}

/** One launch's rule. A new launch, with its new WebView, makes a new one. */
export function createNavigationRule(bootstrap: string): (request: LoadRequest) => boolean {
  let started = false;
  return (request) => {
    if (!started) {
      started = request.isTopFrame && request.url === bootstrap;
      return started;
    }
    return !request.isTopFrame && (request.url === "about:srcdoc" || request.url === "about:blank");
  };
}

/** A host without the one trailing dot that names the same host. */
const bare = (host: string) => host.replace(/\.$/, "");
const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/**
 * The address to open in the system browser for a link the person tapped in the app, or null. Only an HTTPS address
 * opens, never one on the dohc server or the app domain, where it could act as the person. `bootstrap` is on a random
 * host under the app domain.
 */
export function externalLink(url: string, bootstrap: string, serverOrigin: string): string | null {
  return outsideLink(
    url,
    serverOrigin,
    bare(new URL(bootstrap).hostname).split(".").slice(1).join("."),
  );
}

/**
 * The address to open in the system browser for a link the person tapped, or null: only HTTPS, never on the dohc
 * server or, when one is given, the app domain.
 */
export function outsideLink(url: string, serverOrigin: string, appDomain = ""): string | null {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  const host = bare(target.hostname);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    !host ||
    (appDomain && within(host, appDomain)) ||
    within(host, bare(new URL(serverOrigin).hostname))
  )
    return null;
  return target.href;
}
