export const phoneOperation = (
  workspaceId: string,
  operation: string,
  userId: string,
  body: unknown,
) =>
  new Request(`http://relay.test/sync/${encodeURIComponent(workspaceId)}/ops/${operation}`, {
    method: "POST",
    headers: {
      authorization: `Bearer phone:${userId}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
