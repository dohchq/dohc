export function threadRoute(
  workspaceId: string | null,
  threadId: string,
  at: { readonly message?: string; readonly reply?: string; readonly answer?: string } = {},
) {
  return {
    pathname: "/chat/[id]" as const,
    params: {
      id: threadId,
      thread: "1",
      ...(workspaceId === null ? {} : { workspace: workspaceId }),
      ...at,
    },
  };
}
