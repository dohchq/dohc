// What the workspaces page and share-web's workspaces route say to each other.

/** GET: the signed-in account's own workspaces, as the relay lists them. */
export const WORKSPACES_API = "/api/workspaces";

/** POST `{ workspaceId, query }`: searches one of the account's own workspaces. */
export const WORKSPACE_SEARCH_API = "/api/workspaces/search";

/** GET: the devices the account is signed in on. */
export const ACCOUNT_DEVICES_API = "/api/account-devices";
/** POST { sessionId }: signs one of them out. */
export const ACCOUNT_DEVICE_REMOVE_API = "/api/account-devices/remove";

/** Where the workspaces page lists those devices. The account page links to it. */
export const DEVICES_HASH = "#devices";
