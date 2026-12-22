export type NamedFolder = { readonly path: string; readonly name: string };

/** A Document Collection's own name, as Home and its screen show it, or its folder's until the list is read. */
export const documentCollectionName = (
  folder: string,
  collections: readonly NamedFolder[] | null,
) =>
  collections?.find((each) => each.path === folder)?.name ??
  folder.slice(folder.lastIndexOf("/") + 1);
