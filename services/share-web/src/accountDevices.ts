import { readBoundedJson } from "@dohc/service-http";
import {
  BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE,
  BROWSER_ACCOUNT_DEVICES_ROUTE,
  isAccountSessionId,
  parseBrowserAccountDeviceRemoved,
  parseBrowserAccountDevices,
} from "@dohc/security-contract/account-devices";
import { isRecord } from "@dohc/workspace-core/records";
import { ACCOUNT_DEVICE_REMOVE_API, ACCOUNT_DEVICES_API } from "../viewer/src/workspacesWire";
import { fromThisOrigin } from "./fetchSite";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

const MAX_REQUEST_BYTES = 1024;
// A row is about 300 bytes with a common browser's user agent, so this holds more than 1,500 sign-ins.
const MAX_RESPONSE_BYTES = 512 * 1024;

const headers = { "cache-control": "private, no-store" };
const signedOut = () => Response.json({ ok: false, code: "signed_out" }, { status: 401, headers });
const unavailable = () =>
  Response.json({ ok: false, code: "unavailable" }, { status: 503, headers });
const refuse = () => Response.json({ ok: false, error: "not found" }, { status: 404, headers });
const contentType = (response: Response) =>
  response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();

/**
 * Forwards a signed-in browser's list of its account's devices, and removing one, to the relay. Only this origin's own
 * pages reach it, never a sibling host's. The relay derives the account and the asking device from the forwarded
 * session cookie, never from anything the browser names.
 */
export function createAccountDevicesClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(options, "Invalid account devices configuration.");
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: false,
    refuse,
    unavailable,
    fetchRelay: (input) => options.fetchRelay(input),
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const removing = url.pathname === ACCOUNT_DEVICE_REMOVE_API;
    if (
      (!removing && url.pathname !== ACCOUNT_DEVICES_API) ||
      request.method !== (removing ? "POST" : "GET") ||
      url.search ||
      !fromThisOrigin(request) ||
      !door.admits(request)
    )
      return refuse();
    if (calls.full) return unavailable();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return signedOut();
    return calls.run(request, async (signal, relay) => {
      let sessionId: string | undefined;
      if (removing) {
        const input: unknown = await readBoundedJson(request, MAX_REQUEST_BYTES, signal);
        if (
          !isRecord(input) ||
          Object.keys(input).join() !== "sessionId" ||
          !isAccountSessionId(input.sessionId)
        )
          return refuse();
        sessionId = input.sessionId;
      }
      const response = await relay(
        door.relayRequest(
          removing ? BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE : BROWSER_ACCOUNT_DEVICES_ROUTE,
          {
            method: "POST",
            signal,
            cookie,
            body: JSON.stringify(removing ? { sessionId } : {}),
          },
        ),
      );
      if (response.redirected || response.headers.has("location")) return unavailable();
      if (response.status === 401) return signedOut();
      if (response.status === 404) return refuse();
      if (response.status !== 200 || contentType(response) !== "application/json")
        return unavailable();
      // An answer cut short or too long is the server's failure, not a refusal.
      const answer: unknown = await readBoundedJson(response, MAX_RESPONSE_BYTES, signal).catch(
        () => null,
      );
      // Only the fields the page reads pass, whatever else the relay's answer holds.
      if (!removing) {
        const list = parseBrowserAccountDevices(answer);
        return list ? Response.json(list, { headers }) : unavailable();
      }
      const removed = parseBrowserAccountDeviceRemoved(answer);
      return removed?.sessionId === sessionId ? Response.json(removed, { headers }) : unavailable();
    });
  };
}
