import { canonicalRelayUrl } from "./relayValues";
import { isWorkReference, workLinkServerOrigin, type WorkLink } from "./workLinks";

// Public OS URL contract. Four hosts are public:
// dohc://open/<43-character base64url code>?relay=<encoded canonical relay URL>.
// dohc://l/<43-character work reference>?server=<encoded server origin>.
// dohc://connect?server=<encoded server origin>.
// dohc://canvas/<share ID>?server=<encoded server origin>.
// Share-web and the account pages give these URLs to users. Keep the grammar
// independent of tab IDs.
export const DOHC_DEEP_LINK_SCHEME = "dohc";
const SHARE_HANDOFF_URL_PATTERN =
  /^([A-Za-z]+):\/\/([A-Za-z]+)\/([A-Za-z0-9_-]{43})\?relay=([^&#]+)$/u;
const WORK_LINK_HANDOFF_URL_PATTERN =
  /^([A-Za-z]+):\/\/([A-Za-z]+)\/([A-Za-z0-9_-]{43})\?server=([^&#]+)$/u;
// Some launchers add a slash after the host, so one is accepted.
const CONNECT_SERVER_URL_PATTERN = /^([A-Za-z]+):\/\/([A-Za-z]+)\/?\?server=([^&#]+)$/u;

const CANVAS_INVITATION_URL_PATTERN =
  /^([A-Za-z]+):\/\/([A-Za-z]+)\/([a-z0-9][a-z0-9-]{0,127})\?server=([^&#]+)$/u;
const CANVAS_INVITATION_PATH_PATTERN = /^\/s\/canvas\/([a-z0-9][a-z0-9-]{0,127})$/u;

declare const shareHandoffCodeBrand: unique symbol;
type ShareHandoffCode = string & { readonly [shareHandoffCodeBrand]: true };

export interface ShareHandoffIntent {
  readonly code: ShareHandoffCode;
  readonly relayUrl: string;
}

export function parseShareHandoffUrl(rawArgument: string): ShareHandoffIntent | null {
  const match = SHARE_HANDOFF_URL_PATTERN.exec(rawArgument);
  if (
    match?.[0] !== rawArgument ||
    match[1]?.toLowerCase() !== DOHC_DEEP_LINK_SCHEME ||
    match[2]?.toLowerCase() !== "open" ||
    match[3] === undefined ||
    match[4] === undefined
  ) {
    return null;
  }
  let decodedRelayUrl: string;
  try {
    decodedRelayUrl = decodeURIComponent(match[4]);
  } catch {
    return null;
  }
  const relayUrl = canonicalRelayUrl(decodedRelayUrl);
  if (
    relayUrl === null ||
    relayUrl !== decodedRelayUrl ||
    encodeURIComponent(relayUrl) !== match[4]
  ) {
    return null;
  }
  return { code: match[3] as ShareHandoffCode, relayUrl };
}

export function buildShareHandoffUrl(code: string, relayUrl: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(code)) {
    throw new Error("invalid handoff code");
  }
  const url = `${DOHC_DEEP_LINK_SCHEME}://open/${code}?relay=${encodeURIComponent(relayUrl)}`;
  if (parseShareHandoffUrl(url) === null) {
    throw new Error("invalid handoff relay coordinate");
  }
  return url;
}

export function parseWorkLinkHandoffUrl(rawArgument: string): WorkLink | null {
  const match = WORK_LINK_HANDOFF_URL_PATTERN.exec(rawArgument);
  if (
    match?.[0] !== rawArgument ||
    match[1]?.toLowerCase() !== DOHC_DEEP_LINK_SCHEME ||
    match[2]?.toLowerCase() !== "l" ||
    match[3] === undefined ||
    match[4] === undefined
  ) {
    return null;
  }
  let decodedServer: string;
  try {
    decodedServer = decodeURIComponent(match[4]);
  } catch {
    return null;
  }
  const server = workLinkServerOrigin(decodedServer);
  if (server === null || server !== decodedServer || encodeURIComponent(server) !== match[4]) {
    return null;
  }
  return { server, reference: match[3] };
}

export function buildWorkLinkHandoffUrl(link: WorkLink): string {
  if (!isWorkReference(link.reference)) {
    throw new Error("invalid work reference");
  }
  const url = `${DOHC_DEEP_LINK_SCHEME}://l/${link.reference}?server=${encodeURIComponent(link.server)}`;
  if (parseWorkLinkHandoffUrl(url) === null) {
    throw new Error("invalid work link server");
  }
  return url;
}

/**
 * The server a connect link asks dohc to fill in. It only names an address:
 * the desktop still checks it and waits for the person to connect.
 */
export function parseConnectServerUrl(rawArgument: string): string | null {
  const match = CONNECT_SERVER_URL_PATTERN.exec(rawArgument);
  if (
    match?.[0] !== rawArgument ||
    match[1]?.toLowerCase() !== DOHC_DEEP_LINK_SCHEME ||
    match[2]?.toLowerCase() !== "connect" ||
    match[3] === undefined
  ) {
    return null;
  }
  let decodedServer: string;
  try {
    decodedServer = decodeURIComponent(match[3]);
  } catch {
    return null;
  }
  const server = workLinkServerOrigin(decodedServer);
  if (server === null || server !== decodedServer || encodeURIComponent(server) !== match[3]) {
    return null;
  }
  return server;
}

export function buildConnectServerUrl(serverOrigin: string): string {
  const url = `${DOHC_DEEP_LINK_SCHEME}://connect?server=${encodeURIComponent(serverOrigin)}`;
  if (parseConnectServerUrl(url) === null) {
    throw new Error("invalid connect server origin");
  }
  return url;
}

/**
 * An invitation to a canvas. It names a share and grants nothing: the server
 * decides what the signed-in account can open.
 */
export interface CanvasInvitationLink {
  readonly shareId: string;
  /** The origin of the server that holds the share. */
  readonly serverUrl: string;
}

export function parseCanvasInvitationUrl(rawArgument: string): CanvasInvitationLink | null {
  const match = CANVAS_INVITATION_URL_PATTERN.exec(rawArgument);
  if (
    match?.[0] !== rawArgument ||
    match[1]?.toLowerCase() !== DOHC_DEEP_LINK_SCHEME ||
    match[2]?.toLowerCase() !== "canvas" ||
    match[3] === undefined ||
    match[4] === undefined
  ) {
    return null;
  }
  let decodedServer: string;
  try {
    decodedServer = decodeURIComponent(match[4]);
  } catch {
    return null;
  }
  const serverUrl = workLinkServerOrigin(decodedServer);
  if (
    serverUrl === null ||
    serverUrl !== decodedServer ||
    encodeURIComponent(serverUrl) !== match[4]
  ) {
    return null;
  }
  return { shareId: match[3], serverUrl };
}

export function buildCanvasInvitationUrl(link: CanvasInvitationLink): string {
  const url = `${DOHC_DEEP_LINK_SCHEME}://canvas/${link.shareId}?server=${encodeURIComponent(link.serverUrl)}`;
  if (parseCanvasInvitationUrl(url) === null) {
    throw new Error("invalid canvas invitation");
  }
  return url;
}

/** The share a server's canvas invitation page is for, or null for any other path. */
export function canvasInvitationPathShareId(pathname: string): string | null {
  return CANVAS_INVITATION_PATH_PATTERN.exec(pathname)?.[1] ?? null;
}

/** The web address of a canvas invitation, or null when it cannot have one. */
export function canvasInvitationPageUrl(link: CanvasInvitationLink): string | null {
  const pathname = `/s/canvas/${link.shareId}`;
  return workLinkServerOrigin(link.serverUrl) === link.serverUrl &&
    canvasInvitationPathShareId(pathname) !== null
    ? `${link.serverUrl}${pathname}`
    : null;
}
