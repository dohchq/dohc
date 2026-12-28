import { matchesBuild, releaseAssets } from "./release-assets.ts";

const RELEASES_URL = "https://github.com/dohchq/dohc/releases";

const downloadBuilds = {
  "windows-x64": {
    platform: "windows",
    label: "Windows",
    detail: "x64, .exe",
    icon: "windows",
    matches: matchesBuild(".exe", "x64"),
  },
  "mac-arm64": {
    platform: "mac",
    label: "macOS",
    detail: "Apple silicon, .dmg",
    icon: "apple",
    matches: matchesBuild(".dmg", "arm64"),
  },
  // A Mac whose browser does not report its chip. The download card labels
  // the build as Apple silicon, so clicking it downloads the .dmg directly.
  mac: {
    platform: "mac",
    label: "macOS",
    matches: matchesBuild(".dmg", "arm64"),
  },
  "linux-x64": {
    label: "Linux",
    matches: matchesBuild(".deb", "amd64"),
  },
  "linux-rpm": {
    label: "Linux",
    matches: matchesBuild(".rpm", "x86_64"),
  },
  // The portable Linux download. Ubuntu 24.04 and later refuse to start it.
  "linux-appimage": {
    label: "Linux",
    matches: matchesBuild(".appimage", "x86_64"),
  },
};

// Each build's url stays undefined until GitHub answers. Then it is the
// installer, null when GitHub has none to offer, or the releases page when
// GitHub does not answer. Until then a link leads to the platforms below, so
// a click that opens a new tab never reaches a missing releases page.

function detectedDesktopPlatform() {
  const fingerprint = `${navigator.userAgentData?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  if (/Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(fingerprint)) return "unknown";
  if (/Macintosh|MacIntel|Mac OS/i.test(fingerprint) && navigator.maxTouchPoints > 1)
    return "unknown";
  if (/Windows|Win32|Win64/i.test(fingerprint)) return "windows";
  if (/Macintosh|MacIntel|Mac OS/i.test(fingerprint)) return "mac";
  return "unknown";
}

async function preferredDownloadKey() {
  const platform = detectedDesktopPlatform();
  if (platform === "windows") return "windows-x64";
  if (platform !== "mac") return null;

  if (/arm64|aarch64/i.test(navigator.userAgent)) return "mac-arm64";
  try {
    const values = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
    if (/arm/i.test(values?.architecture ?? "")) return "mac-arm64";
  } catch {
    // Safari and privacy-hardened browsers do not expose architecture.
  }
  return null;
}

const downloadControls = Array.from(document.querySelectorAll("[data-download-control]"));
const standaloneDownloadLinks = Array.from(document.querySelectorAll("[data-download-card]"));
// A plain link to one build. It never becomes the card for this device.
const assetDownloadLinks = Array.from(document.querySelectorAll("[data-download-asset]"));

// A build GitHub has not published keeps its place and says so, instead of
// sending the visitor to a missing or empty releases page.
function showAvailability(link, build, missingText) {
  const text = (link.querySelector(".download-card-action") ?? link).firstChild;
  link.dataset.availableText ??= text.textContent;
  link.href = build.url ?? "#downloads";
  link.toggleAttribute("data-unavailable", build.url === null);
  text.textContent =
    build.url === null ? missingText(link.dataset.availableText) : link.dataset.availableText;
}

function updateStandaloneDownloadLinks() {
  standaloneDownloadLinks.forEach((link) => {
    const build = downloadBuilds[link.dataset.downloadCard];
    if (build) showAvailability(link, build, () => "No build yet ");
  });
  assetDownloadLinks.forEach((link) => {
    const build = downloadBuilds[link.dataset.downloadAsset];
    if (build) showAvailability(link, build, (name) => `No ${name.trim()} yet`);
  });
}

function refreshDownloadLinks() {
  updateStandaloneDownloadLinks();
  downloadControls.forEach((control) => control.updateResolvedDownloads?.());
}

updateStandaloneDownloadLinks();

function configureDownloadControl(control, preferredKey) {
  const primary = control.querySelector("[data-download-primary]");
  const primaryLabel = control.querySelector("[data-download-primary-label]");
  const primaryIcon = control.querySelector("[data-download-primary-icon]");
  if (!primary || !primaryLabel || !primaryIcon) return;

  const updatePrimary = () => {
    const build = preferredKey ? downloadBuilds[preferredKey] : null;
    const missing = build?.url === null;
    primary.dataset.downloadBuild = preferredKey ?? "";
    // Without a build for this device, the button leads to every platform.
    primary.href = build?.url ?? "#downloads";
    primary.toggleAttribute("data-unavailable", missing);
    primaryLabel.textContent = !build
      ? "Download dohc"
      : missing
        ? `No ${build.label} build yet`
        : `Download for ${build.label}`;
    primaryIcon.setAttribute("href", `#os-${build?.icon ?? "download"}`);
    primary.setAttribute(
      "aria-label",
      !build || missing ? primaryLabel.textContent : `Download for ${build.label}, ${build.detail}`,
    );
  };

  control.updateResolvedDownloads = updatePrimary;
  updatePrimary();
}

void preferredDownloadKey().then((key) => {
  downloadControls.forEach((control) => configureDownloadControl(control, key));
  const platform = key ? downloadBuilds[key].platform : null;
  standaloneDownloadLinks.forEach((link) => {
    const cardPlatform = downloadBuilds[link.dataset.downloadCard]?.platform;
    const matches = platform !== null && cardPlatform === platform;
    link.classList.toggle("is-preferred", matches);
    if (matches) {
      link.dataset.downloadCard = key;
      const badge = document.createElement("span");
      badge.className = "download-card-match";
      badge.textContent = "Your platform";
      link.appendChild(badge);
    }
  });
  updateStandaloneDownloadLinks();
});

let resolvingDownloads;
let downloadPending = false;
const resolveDownloads = () =>
  (resolvingDownloads ??= releaseAssets().then((assets) => {
    Object.values(downloadBuilds).forEach((build) => {
      const asset = assets?.find((candidate) => build.matches(candidate.name));
      build.url = assets === null ? RELEASES_URL : (asset?.browser_download_url ?? null);
    });
  }));
for (const link of document.querySelectorAll(
  "[data-download-primary], [data-download-card], [data-download-asset]",
)) {
  const buildFor = () =>
    downloadBuilds[
      link.dataset.downloadCard ?? link.dataset.downloadBuild ?? link.dataset.downloadAsset
    ];
  // GitHub hears from a visitor only when they click to download.
  link.addEventListener("click", async (event) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      link.target === "_blank"
    )
      return;
    // "Download dohc" scrolls to the platforms below.
    if (!buildFor() && link.matches("[data-download-primary]")) return;
    event.preventDefault();
    if (downloadPending) return;
    downloadPending = true;
    document.querySelector("[data-download-status]")?.remove();
    const label = link.querySelector("[data-download-primary-label], .download-card-action");
    const originalText = label?.firstChild?.textContent;
    const status = document.createElement("span");
    status.dataset.downloadStatus = "";
    status.className = "visually-hidden";
    status.setAttribute("role", "status");
    link.parentElement.append(status);
    link.setAttribute("aria-busy", "true");
    link.setAttribute("aria-disabled", "true");
    if (label?.firstChild) label.firstChild.textContent = "Checking release…";
    status.textContent = "Checking the latest release…";
    try {
      await resolveDownloads();
    } finally {
      link.removeAttribute("aria-busy");
      link.removeAttribute("aria-disabled");
      if (label?.firstChild) label.firstChild.textContent = originalText;
      refreshDownloadLinks();
      downloadPending = false;
    }
    const build = buildFor();
    if (build?.url === null) {
      status.textContent = `No ${build.label} build is published yet.`;
      return;
    }
    status.remove();
    location.assign(link.href);
  });
}

const waitlist = document.querySelector("[data-waitlist]");

if (waitlist) {
  const status = waitlist.querySelector("[data-waitlist-status]");
  const submit = waitlist.querySelector('button[type="submit"]');
  const submitLabel = submit.textContent;
  let pending = false;

  const failure = async (response) => {
    if (response.status === 429) {
      return {
        outcome: "rate_limited",
        message: "Too many requests from this network. Try again in a few minutes.",
      };
    }
    const result = await response.json().catch(() => null);
    if (response.status === 200 && result?.success === true) return null;
    return {
      outcome: "failed",
      message: "Could not send your request. Check the email address and try again.",
    };
  };

  const notifyWaitlistOutcome = (outcome) => {
    document.dispatchEvent(new CustomEvent("dohc:waitlist-submitted", { detail: { outcome } }));
  };

  waitlist.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending) return;
    pending = true;
    waitlist.dataset.state = "pending";
    submit.setAttribute("aria-disabled", "true");
    submit.textContent = "Sending…";
    status.textContent = "Sending your request…";
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    const body = new URLSearchParams(new FormData(waitlist)).toString();
    try {
      const response = await fetch(waitlist.action, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout?.(10000),
      });
      const result = await failure(response);
      const focused = waitlist.contains(document.activeElement);
      waitlist.dataset.state = result ? "error" : "joined";
      status.textContent = result?.message ?? "You're on the list.";
      notifyWaitlistOutcome(result ? result.outcome : "succeeded");
      // Success hides the field; keep a keyboard user in place without pulling anyone else back.
      if (!result && focused) status.focus();
    } catch {
      waitlist.dataset.state = "error";
      status.textContent = "Could not send your request. Check your connection and try again.";
      notifyWaitlistOutcome("failed");
    } finally {
      pending = false;
      submit.removeAttribute("aria-disabled");
      submit.textContent = submitLabel;
    }
  });
}

const under = document.querySelector(".under");
const rig = under?.querySelector(".rig");
let sandbox;

// Dropping the attribute for a frame restarts the run, so a second press fires again.
function fire(cylinders) {
  delete under.dataset.ran;
  delete under.dataset.running;
  under.getBoundingClientRect();
  if (cylinders) under.dataset.ran = cylinders;
}

function report(plain, raw = "") {
  const output = rig.querySelector("output");
  const [line, code] = [document.createElement("b"), document.createElement("code")];
  line.textContent = plain;
  code.textContent = raw;
  output.replaceChildren(line, code);
}

function attempt(code) {
  const words = rig.querySelector("output").dataset;
  sandbox?.terminate();
  // Nothing loads until someone runs code.
  sandbox = new Worker(new URL("./src/sandbox.worker.ts", import.meta.url), { type: "module" });
  sandbox.onmessage = ({ data }) => {
    sandbox.terminate();
    fire(data?.reason && "3");
    if (!data) report(words.failed);
    else report(data.ok ? words.finished : (words[data.reason] ?? ""), data.text);
  };
  sandbox.onerror = () => sandbox.onmessage({ data: null });
  fire();
  under.dataset.running = "";
  report(words.running);
  sandbox.postMessage(code);
}

rig?.querySelector(".tries").addEventListener("click", ({ target }) => {
  if (!target.value) return;
  rig.querySelector("textarea").value = target.value;
  attempt(target.value);
});
rig?.addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(rig.querySelector("textarea").value);
});

under?.querySelector(".bench").addEventListener("click", () => {
  fire("all");
  const status = under.querySelector("[role=status]");
  status.textContent = "";
  setTimeout(() => (status.textContent = status.dataset.result), 100);
});
