// What a dohc app's files can use without importing it. An app's editor and tsc read this file as it is.

declare module "*.css";
declare module "*.png" {
  const url: string;
  export default url;
}
declare module "*.jpg" {
  const url: string;
  export default url;
}
declare module "*.jpeg" {
  const url: string;
  export default url;
}
declare module "*.gif" {
  const url: string;
  export default url;
}
declare module "*.webp" {
  const url: string;
  export default url;
}
declare module "*.avif" {
  const url: string;
  export default url;
}
declare module "*.woff2" {
  const url: string;
  export default url;
}

/** Who runs an operation, as dohc checked it. Nothing the caller sends can change it. */
type OperationCaller =
  | { readonly kind: "owner"; readonly userId: string }
  | {
      readonly kind: "named";
      readonly userId: string;
      readonly grantId: string;
      readonly access: "view" | "comment" | "edit";
      readonly helper: boolean;
    }
  | {
      readonly kind: "link";
      readonly principalId: string;
      readonly grantId: string;
      /** Set when the visitor signed in to the link's apps. */
      readonly appUserId?: string;
    }
  | { readonly kind: "automation"; readonly automationId: string }
  | { readonly kind: "webhook"; readonly webhookId: string };

type OperationSqlValue = string | number | null | undefined;

interface OperationSearchOptions {
  /** SQL names of the text columns to look in. Without it, all of them. */
  readonly columns?: readonly string[];
  /** Up to 100. Default: 20. */
  readonly limit?: number;
  /** Also find words that only start with the ones asked for. */
  readonly prefix?: boolean;
}

interface OperationSearchResult {
  /** The record's primary key. */
  readonly id: string | number;
  /** Best first. */
  readonly score: number;
}

/** What each operation in a Collection's own code gets first. The operation is one transaction. */
interface OperationContext {
  readonly caller: OperationCaller;
  readonly db: {
    // oxlint-disable-next-line typescript/no-explicit-any -- a row holds what the SQL asked for
    query<Row = Record<string, any>>(sql: string, params?: readonly OperationSqlValue[]): Row[];
    /** Not in a read-only operation. */
    execute(sql: string, params?: readonly OperationSqlValue[]): { changes: number };
  };
  /** Stops the operation, saves nothing, and tells the caller why. `code` is lowercase, such as "sold_out". */
  refuse(code: string, message: string): never;
  readonly files: {
    /** Links a file the caller uploaded to this change. */
    attach(fileId: string): {
      readonly fileId: string;
      readonly name: string;
      readonly contentType: string;
      readonly byteLength: number;
      readonly sha256: string;
    };
  };
  /** In read-only operations. */
  readonly search: {
    fts(table: string, query: string, options?: OperationSearchOptions): OperationSearchResult[];
    vector(
      table: string,
      column: string,
      vector: readonly number[],
      options?: { readonly limit?: number },
    ): OperationSearchResult[];
    hybrid(
      table: string,
      options: OperationSearchOptions & {
        readonly query: string;
        readonly column: string;
        readonly vector: readonly number[];
      },
    ): OperationSearchResult[];
  };
  /** The date now in a time zone such as "Asia/Singapore", as YYYY-MM-DD. */
  localDate(timeZone: string): string;
  /** 64 lowercase hex characters. */
  sha256(text: string): string;
  /** The same in every retry of this call. */
  readonly nowMs: number;
  /** The same in every retry of this call. */
  readonly requestId: string;
  /** 43 random characters, new each time an operation runs. */
  readonly secret: string;
}

type OperationValue = string | number | boolean | null;
/** Not a function: those have a `bind`. */
type OperationObject = object & { readonly bind?: never };

/** What an operation answers, as JSON. It must answer something, and runs in one go, so it can't be async. */
type OperationResult =
  | OperationValue
  | (OperationObject & { readonly then?: OperationValue | OperationObject });

/** A Collection's own operations. Each gets the caller's input as it was sent, so check it. */
// oxlint-disable-next-line typescript/no-explicit-any -- a caller can send anything
declare var operations: Record<string, (ctx: OperationContext, input: any) => OperationResult>;
