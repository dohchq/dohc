import { z } from "zod";

// The answers to the workspace reads the phone makes through the relay, `POST /sync/:workspaceId/ops/:name`. The
// relay types each answer by its schema, and the phone parses each with it. An object drops keys it doesn't name,
// since a newer server may send more. A field older servers leave out is optional.

const text = (max = 4096) => z.string().min(1).max(max);
const revision = z.int().min(1);
const PublicationId = z.string().regex(/^[0-9a-f]{64}$/);

/** A transactional Collection as its list names it. */
export const CollectionListItem = z.object({ datasetId: text(64), name: text(1024) });

/** A Collection field as the phone keeps it: a select's colors are left out. */
const FieldDefinitionKept = z.union([
  z.object({
    name: text(65_536),
    type: z.enum(["text", "number", "checkbox", "date", "person", "url", "button"]),
  }),
  z.object({
    name: text(65_536),
    type: z.enum(["select", "multi-select"]),
    options: z.array(text(65_536)),
  }),
  z.object({
    name: text(65_536),
    type: z.literal("relation"),
    collection: text(65_536),
    many: z.boolean(),
  }),
]);

/** A document Collection: a folder of Markdown records described by its collection.yaml. */
export const DocumentCollectionSummary = z.object({
  path: text(512),
  name: text(512),
  description: z.nullable(z.string()),
  status: z.enum(["valid", "degraded"]),
  fields: z.array(FieldDefinitionKept),
});

const AppVersion = z.object({
  publicationId: PublicationId,
  authorityRevision: revision,
  appRoot: text(),
  sourceRevision: text(128),
  approved: z.boolean(),
  /** Absent reads as "link". */
  audience: z.optional(z.enum(["owner", "workspace", "link"])),
  createdAtMs: z.optional(revision),
});

/** A Member app, with its name as its author shared it. */
export const MemberAppListItem = AppVersion.extend({
  name: text(64),
  author: z.object({ name: z.nullable(text(320)) }),
  consent: z.enum(["none", "current", "changed"]),
});

export const PHONE_READS = {
  listFiles: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      files: z.array(z.object({ path: text(), objectId: text(256) })),
    }),
    z.object({ ok: z.literal(false), reason: z.string() }),
  ]),
  apps: z.object({
    apps: z.array(AppVersion),
    nextCursor: z.nullable(PublicationId),
    /** The owner's apps one of their computers couldn't send to their phones. A malformed list reads as none. */
    unsent: z.optional(z.array(z.object({ appRoot: text() }))).catch(undefined),
  }),
  memberApps: z.object({
    memberApps: z.array(MemberAppListItem),
    nextCursor: z.nullable(PublicationId),
  }),
  collections: z.object({
    collections: z.array(CollectionListItem),
    nextCursor: z.nullable(text(64)),
  }),
  documentCollections: z.object({
    ok: z.literal(true),
    collections: z.array(DocumentCollectionSummary),
    nextPath: z.optional(z.nullable(text(1024))),
  }),
};

export type PhoneReadName = keyof typeof PHONE_READS;

/** The relay's answer to a phone read, unchanged. It fails to typecheck when it doesn't fit the read's schema. */
export const phoneWire = <N extends PhoneReadName, V extends z.input<(typeof PHONE_READS)[N]>>(
  _name: N,
  value: V,
): V => value;
