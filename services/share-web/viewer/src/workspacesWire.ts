// What the workspaces page and share-web's workspaces route say to each other.

/** GET: the signed-in account's own workspaces, as the relay lists them. */
export const WORKSPACES_API = "/api/workspaces";

/** POST `{ workspaceId, query }`: searches one of the account's own workspaces. */
export const WORKSPACE_SEARCH_API = "/api/workspaces/search";
