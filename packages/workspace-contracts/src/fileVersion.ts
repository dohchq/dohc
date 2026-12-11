/** Version check for workspace files people and agents edit. */
export function fileVersionError(version: unknown, file: string): string | null {
  const reason = fileVersionReason(version);
  if (reason === null) return null;
  if (reason === "unsupported-version") {
    return `${file} uses a newer version. Update dohc to read this file.`;
  }
  return `${file} has an invalid version. Set version to 1.`;
}

export function fileVersionReason(
  version: unknown,
  newest = 1,
): "unsupported-version" | "invalid-version" | null {
  if (version === undefined) return null;
  if (typeof version === "number" && Number.isSafeInteger(version) && version >= 1) {
    return version > newest ? "unsupported-version" : null;
  }
  return "invalid-version";
}

/**
 * The newest app level this build runs. `app.publish.json`'s `version` names the oldest level an app needs.
 * Raise it by one when apps gain something an older build lacks: a kit export or behavior, a compiler
 * feature, a manifest key, or a Collection feature an app depends on.
 */
export const APP_PUBLISH_VERSION = 4;

/** Refuses an app that needs a newer dohc, by its folder, before dohc reads anything else of it. */
export function appPublishVersionError(version: unknown, appRoot: string): string | null {
  const reason = fileVersionReason(version, APP_PUBLISH_VERSION);
  if (reason === null) return null;
  if (reason === "unsupported-version")
    return `${appRoot} needs a newer version of dohc. Update dohc to open it.`;
  return `${appRoot}/app.publish.json has an invalid version. Set version to ${APP_PUBLISH_VERSION}.`;
}
