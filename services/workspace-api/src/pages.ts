import { ACCOUNT_CSS_PATH, ACCOUNT_JS_PATH } from "./assets";
import { buildConnectServerUrl } from "@dohc/workspace-contracts/deep-links";

// The browser half of the account lifecycle: server-rendered HTML with one
// stylesheet and one script, no framework and no build step. Each page carries
// its state in `body[data-*]`; the script reads it and calls same-origin
// /api/auth endpoints. Nothing here talks to a third party.

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] as string);
}

interface Shell {
  title: string;
  page: string;
  /** Rendered into `body[data-*]`, read by the page script. */
  data?: Record<string, string | undefined>;
  main: string;
}

const DOHC_MARK =
  '<svg class="brand-mark" width="18" height="20" viewBox="0 0 96 104" aria-hidden="true">' +
  '<path d="M48 10c14 0 25 9 25 23 0 5-2 9-4 13 10 5 17 15 17 27 0 16-12 27-29 27-12 0-22-5-31-12L12 78C8 68 7 56 10 44 15 23 29 10 48 10Z" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="8"/>' +
  '<circle cx="38" cy="58" r="9" fill="currentColor"/></svg>';

function shell({ title, page, data = {}, main }: Shell): string {
  const attributes = Object.entries({ page, ...data })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` data-${key}="${escapeHtml(value as string)}"`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · dohc</title>
<link rel="stylesheet" href="${ACCOUNT_CSS_PATH}">
</head>
<body${attributes}>
<main>
<p class="brand">${DOHC_MARK}<span>dohc</span></p>
<p class="server">This account belongs to <span id="server-host">this server</span>.</p>
${main}
</main>
<script src="${ACCOUNT_JS_PATH}" defer></script>
</body>
</html>
`;
}

const STATUS = '<p class="status" id="status" role="status" aria-live="polite"></p>';

function field(id: string, label: string, attributes: string): string {
  return `<div class="field"><label for="${id}">${escapeHtml(label)}</label><input id="${id}" ${attributes}></div>`;
}

// On a closed server a person chooses their password from the emailed link,
// which also verifies the address. The pages ask for no password before that
// and offer no plain verification link.
const CLOSED = "closed";

const DOWNLOAD_URL = "https://dohc.computer/#downloads";

// For someone who typed the server's address or followed an invite, who may not
// have the app yet. The app's sign-in and share links send their own `next`,
// so their visitors skip it. The self-host recipe names a server "dohc" by default.
function newHere(next: string | undefined, serverName: string | undefined): string {
  if (next !== undefined && next !== "/account") return "";
  const server = serverName && serverName !== "dohc" ? serverName : "This server";
  return `<div class="intro"><p>${escapeHtml(server)} syncs and shares your dohc workspaces.</p>
<p>New here? <a href="${DOWNLOAD_URL}">Download dohc</a>, then choose Connect server in the app.</p></div>`;
}

export function signInPage(options: { next?: string; serverName?: string } = {}): string {
  const next = options.next;
  const signUpHref = next
    ? `/account/sign-up?next=${encodeURIComponent(next)}`
    : "/account/sign-up";
  return shell({
    title: "Sign in",
    page: "sign-in",
    data: { next },
    main: `<h1>Sign in to dohc</h1>
${newHere(next, options.serverName)}
<form id="form">
${field("email", "Email", 'type="email" name="email" autocomplete="username" required autofocus')}
${field("password", "Password", 'type="password" name="password" autocomplete="current-password" required')}
<button type="submit">Sign in</button>
</form>
${STATUS}
<p class="links"><a href="${escapeHtml(signUpHref)}">Create an account</a><a href="/account/forgot-password">Forgot your password?</a></p>`,
  });
}

export function signUpPage(
  options: { next?: string; closed?: boolean; serverName?: string } = {},
): string {
  const { next, closed } = options;
  return shell({
    title: "Create an account",
    page: "sign-up",
    data: { next },
    main: `<h1>Create your dohc account</h1>
${newHere(next, options.serverName)}
<form id="form">
${closed ? "" : field("name", "Name", 'type="text" name="name" autocomplete="name" required autofocus')}
${field("email", "Email", `type="email" name="email" autocomplete="username" required${closed ? " autofocus" : ""}`)}
${closed ? "" : field("password", "Password", 'type="password" name="password" autocomplete="new-password" minlength="8" required')}
<button type="submit">Create account</button>
</form>
${STATUS}
<p class="links"><a href="${escapeHtml(next ? `/account/sign-in?next=${encodeURIComponent(next)}` : "/account/sign-in")}">Sign in instead</a>${closed ? "" : `<a href="${escapeHtml(`/account/verify-email?next=${encodeURIComponent(next ?? "/account")}`)}">Send a verification link</a>`}</p>`,
  });
}

export function verifyEmailPage(
  options: {
    token?: string;
    email?: string;
    next?: string;
    closed?: boolean;
    /** Sign-up just sent the link, so the page offers a new one only on request. */
    sent?: boolean;
  } = {},
): string {
  const { token, email, next, closed } = options;
  const sent = options.sent === true && !token;
  const heading = sent ? "Check your email" : closed ? "Choose your password" : "Verify your email";
  const then = next === "/join" ? " Then open your invite link again to join the workspace." : "";
  const lead = token
    ? "dohc is checking your link."
    : sent
      ? `dohc sent you a link to ${closed ? "choose your password" : "verify your email"}. It works for one hour.${then}`
      : `Open the link dohc sent to your email. It works for one hour.${then}`;
  const resend = `/account/verify-email${next ? `?next=${encodeURIComponent(next)}` : ""}`;
  return shell({
    title: heading,
    page: "verify-email",
    data: { token, next, "sign-up": closed ? CLOSED : undefined },
    main: `<h1>${heading}</h1>
<p>${lead}</p>
<p id="verified" hidden><a href="${escapeHtml(next ?? "/account")}">${next?.startsWith("/device?") ? "Continue connecting your device" : next === "/join" ? "Continue joining the workspace" : next === "/workspaces" ? "Open your workspaces" : "Go to your account"}</a></p>
<form id="form"${token || sent ? " hidden" : ""}>
${field("email", "Email", `type="email" name="email" autocomplete="username" required value="${escapeHtml(email ?? "")}"`)}
<button type="submit">Send a new link</button>
</form>
${STATUS}
<p class="links">${sent ? `<a href="${escapeHtml(resend)}">Send a new link</a>` : ""}<a href="/account">Your account</a><a href="/account/sign-in">Sign in</a></p>`,
  });
}

export function forgotPasswordPage(): string {
  return shell({
    title: "Reset your password",
    page: "forgot-password",
    main: `<h1>Reset your password</h1>
<p>dohc sends a reset link to the address on your account. The link works for one hour.</p>
<form id="form">
${field("email", "Email", 'type="email" name="email" autocomplete="username" required autofocus')}
<button type="submit">Send the reset link</button>
</form>
${STATUS}
<p class="links"><a href="/account/sign-in">Back to sign in</a></p>`,
  });
}

// A closed server's first emailed link finishes setting up the account, so the
// page also asks for the name other people see. The server ignores the name
// once the address is verified.
export function resetPasswordPage(
  options: { token?: string; next?: string; setup?: boolean } = {},
): string {
  const { token, next, setup } = options;
  if (!token) {
    return shell({
      title: "Reset your password",
      page: "reset-password-invalid",
      main: `<h1>This reset link is incomplete</h1>
<p>Open the link straight from the email, or ask dohc for a new one.</p>
<p class="links"><a href="/account/forgot-password">Send a new reset link</a><a href="/account/sign-in">Back to sign in</a></p>`,
    });
  }
  const heading = setup ? "Finish setting up your account" : "Choose a new password";
  return shell({
    title: heading,
    page: "reset-password",
    data: { token },
    main: `<h1>${heading}</h1>
<form id="form">
${setup ? field("name", "Name", 'type="text" name="name" autocomplete="name" required autofocus') : ""}
${field("password", setup ? "Password" : "New password", `type="password" name="password" autocomplete="new-password" minlength="8" required${setup ? "" : " autofocus"}`)}
${field("confirm", setup ? "Confirm password" : "Confirm new password", 'type="password" name="confirm" autocomplete="new-password" minlength="8" required')}
<button type="submit">${setup ? "Finish setup" : "Save password"}</button>
</form>
<p id="after" hidden><a href="${escapeHtml(next ? `/account/sign-in?next=${encodeURIComponent(next)}` : "/account/sign-in")}">Sign in with your new password</a></p>
${STATUS}`,
  });
}

export type DeviceState =
  | { kind: "prompt"; serverUrl: string }
  | { kind: "review"; userCode: string; email: string; deviceKind: "phone" | "desktop" }
  | { kind: "expired" }
  | { kind: "invalid" }
  | { kind: "phone"; userCode: string }
  | { kind: "handled"; status: string };

export function devicePage(state: DeviceState): string {
  if (state.kind === "review") {
    const phone = state.deviceKind === "phone";
    const device = phone ? "phone" : "computer";
    return shell({
      title: "Connect your device",
      page: "device",
      data: { "user-code": state.userCode, "device-kind": state.deviceKind },
      main: `<h1>Connect this ${device} to dohc?</h1>
<p class="code">${escapeHtml(state.userCode)}</p>
<p>Connect the ${device} showing this code as <span class="meta">${escapeHtml(state.email)}</span>. ${phone ? "It can read the workspaces you show on your phone, write in their chats, and sign out your other devices and agents." : "It can read and change your workspaces."}</p>
<p>Only approve this if you just started signing in on your ${device}.</p>
<div class="actions" id="actions">
<button type="button" id="deny" class="secondary">Deny</button>
<button type="button" id="approve">Approve</button>
</div>
${STATUS}`,
    });
  }
  if (state.kind === "prompt") {
    return shell({
      title: "Connect your device",
      page: "device-prompt",
      main: `<h1>Connect a device</h1>
<p>Connect dohc on your computer to this server.</p>
<div class="server-address"><span id="server-address">${escapeHtml(state.serverUrl)}</span><button type="button" id="copy-server" class="secondary">Copy</button></div>
<a class="button-link open-dohc" href="${escapeHtml(buildConnectServerUrl(state.serverUrl))}">Open in dohc</a>
<p>Then enter the code dohc shows.</p>
<form method="get" action="/device">
${field("user_code", "Device code", 'type="text" name="user_code" autocomplete="off" autocapitalize="characters" spellcheck="false" required')}
<button type="submit">Continue</button>
</form>
${STATUS}`,
    });
  }
  if (state.kind === "expired") {
    return shell({
      title: "Connect your device",
      page: "device-expired",
      main: `<h1>This code has expired</h1>
<p>Device codes last ten minutes. Start the sign-in again on your device to get a new one.</p>
<p class="links"><a href="/device">Enter another code</a></p>`,
    });
  }
  if (state.kind === "invalid") {
    return shell({
      title: "Connect your device",
      page: "device-invalid",
      main: `<h1>dohc does not know that code</h1>
<p>Check the code on your device, or start the sign-in again to get a new one.</p>
<p class="links"><a href="/device">Enter another code</a></p>`,
    });
  }
  if (state.kind === "phone") {
    const next = `/device?user_code=${encodeURIComponent(state.userCode)}`;
    // A phone's session may only read and end itself, so signing in with a password here starts by ending it.
    return shell({
      title: "Connect your device",
      page: "device-phone",
      data: { next: `/account/sign-in?next=${encodeURIComponent(next)}` },
      main: `<h1>Approve this on a computer</h1>
<p>A phone's sign-in can't connect another device. Open this page on a computer, or sign out of the phone's sign-in here and sign in with your email and password.</p>
<div class="actions"><button type="button" id="sign-out-sign-in" class="secondary">Sign out and sign in</button></div>
${STATUS}`,
    });
  }
  const connected = state.status === "approved";
  return shell({
    title: "Connect your device",
    page: "device-handled",
    main: `<h1>${connected ? "This code is already used" : "dohc did not connect this device"}</h1>
<p>${connected ? "The device holding this code is connected. Return to dohc on that device." : "Someone refused this code. Start the sign-in again on your device to get a new one."}</p>
<p class="links"><a href="/device">Enter another code</a></p>`,
  });
}

export function accountPage(
  user: { name: string; email: string; emailVerified: boolean },
  closed = false,
  serverName?: string,
): string {
  return shell({
    title: "Your account",
    page: "account",
    data: { email: user.email, "sign-up": closed ? CLOSED : undefined },
    main: `<h1>Your dohc account</h1>
<dl>
<dt>Name</dt><dd>${escapeHtml(user.name)}</dd>
<dt>Email</dt><dd>${escapeHtml(user.email)}${user.emailVerified ? "" : " (not verified)"}</dd>
</dl>
${
  user.emailVerified
    ? ""
    : `<p>Until you verify this address, other people cannot share work with you at it.</p>
<button type="button" id="resend" class="secondary">Send a verification link</button>`
}
${newHere(undefined, serverName)}
${STATUS}
<p class="links"><a href="/account/forgot-password">Change your password</a><a href="/device">Connect a device</a></p>
<button type="button" id="sign-out" class="secondary">Sign out</button>`,
  });
}

export function notFoundPage(): string {
  return shell({
    title: "Page not found",
    page: "not-found",
    main: `<h1>dohc has no page here</h1>
<p class="links"><a href="/account/sign-in">Sign in</a><a href="/account">Your account</a></p>`,
  });
}
