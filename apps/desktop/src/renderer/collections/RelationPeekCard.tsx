import type { ReactNode } from "react";
import { recordLabel, type RelationChipTarget } from "@dohc/collection-views";
import type {
  CollectionQueryCursor,
  CollectionQueryParams,
  CollectionQueryResult,
  CollectionRecord,
  CollectionSchema,
} from "@dohc/workspace-contracts";
import { bridge } from "../bridge";
import { PeekCard } from "../ui/PeekCard";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  collectionDisplayName,
  extractMarkdownPeek,
  PeekLoading,
  PeekRecordContent,
  PeekUnavailable,
  summarizeRecordFields,
  type PeekFieldRow,
} from "../workbench/peekSummary";

export const FIND_RECORD_PAGE = 500;
export const FIND_RECORD_LIMIT = 5000;

export type RecordPlace = CollectionQueryCursor | undefined;
export type CollectionRecordSearch =
  | { status: "found"; record: CollectionRecord; place: RecordPlace }
  | { status: "gone" }
  | { status: "limit" };

export async function findCollectionRecord(
  read: (params: CollectionQueryParams) => Promise<CollectionQueryResult | null>,
  collectionPath: string,
  recordId: string,
  options: {
    known?: { place: RecordPlace } | null;
    resolveRelations: boolean;
    superseded: () => boolean;
  },
): Promise<CollectionRecordSearch | null> {
  const page = (cursor: RecordPlace, limit: number) =>
    read({
      collectionPath,
      resolveRelations: options.resolveRelations,
      limit,
      ...(cursor ? { cursor } : {}),
    });
  if (options.known) {
    const first = await page(options.known.place, 1);
    if (!first || options.superseded()) return null;
    const record = first.records[0];
    if (record?.id === recordId) {
      return { status: "found", record, place: options.known.place };
    }
  }
  let cursor: RecordPlace;
  for (let seen = 0; seen < FIND_RECORD_LIMIT; seen += FIND_RECORD_PAGE) {
    if (options.superseded()) return null;
    const result = await page(cursor, FIND_RECORD_PAGE);
    if (!result || options.superseded()) return null;
    const at = result.records.findIndex((entry) => entry.id === recordId);
    if (at >= 0) {
      const before = result.records[at - 1];
      return {
        status: "found",
        record: result.records[at]!,
        place: before ? { sortValues: [], recordPath: before.path, recordId: before.id } : cursor,
      };
    }
    if (result.nextCursor === null) return { status: "gone" };
    cursor = result.nextCursor;
  }
  return { status: "limit" };
}

export interface SameCollectionPeekContext {
  schema: CollectionSchema;
  findLoaded: (recordId: string) => CollectionRecord | undefined;
  personLabel?: (userId: string) => string | null;
}

type RelationPeekState =
  | { status: "unavailable" }
  | { status: "limited"; name: string; collectionName: string }
  | {
      status: "ready";
      name: string;
      collectionName: string;
      fields: PeekFieldRow[];
      excerpt: string;
    };

function RelationPeekBody(props: {
  workspaceId: string;
  target: RelationChipTarget;
  getSameCollection?: () => SameCollectionPeekContext | null;
  includeExcerpt: boolean;
}) {
  const { workspaceId, target, getSameCollection, includeExcerpt } = props;
  const session = useWorkspaceSession();
  const query = useWorkspaceQuery<RelationPeekState>(session, {
    key: JSON.stringify([workspaceId, target.collectionPath, target.recordId, includeExcerpt]),
    load: async (signal) => {
      const sameCollection = getSameCollection?.() ?? null;
      let schema: CollectionSchema;
      let record: CollectionRecord | undefined;
      if (sameCollection) {
        schema = sameCollection.schema;
        record = sameCollection.findLoaded(target.recordId);
      } else {
        const details = await bridge()
          .getCollection({ workspaceId, collectionPath: target.collectionPath })
          .catch(() => null);
        if (signal.aborted || !details) return { status: "unavailable" };
        schema = details.schema;
      }
      const collectionName = collectionDisplayName(schema, target.collectionPath);
      if (!record) {
        const found = await findCollectionRecord(
          (params) =>
            bridge()
              .queryCollectionRecords({ workspaceId, ...params })
              .catch(() => null),
          target.collectionPath,
          target.recordId,
          { resolveRelations: false, superseded: () => signal.aborted },
        );
        if (!found || found.status === "gone") return { status: "unavailable" };
        if (found.status === "limit") {
          return { status: "limited", name: target.label, collectionName };
        }
        record = found.record;
      }
      const name = recordLabel(record);
      const valueMap = new Map(record.values.map((entry) => [entry.field, entry.value]));
      const fields = summarizeRecordFields(schema, valueMap, sameCollection?.personLabel);
      let excerpt = "";
      if (includeExcerpt) {
        const read = await bridge()
          .readWorkspaceText({ workspaceId, relativePath: record.path })
          .catch(() => null);
        if (signal.aborted) return { status: "unavailable" };
        if (read) excerpt = extractMarkdownPeek(read.text, name).excerpt;
      }
      return { status: "ready", name, collectionName, fields, excerpt };
    },
  });

  if (query.pending && !query.value) return <PeekLoading />;
  const data = query.value;
  if (!data || query.error || data.status === "unavailable") {
    return <PeekUnavailable message="This record is not available in this workspace." />;
  }
  if (data.status === "limited") {
    return (
      <PeekRecordContent
        name={data.name}
        collectionName={data.collectionName}
        hint="Open to view details"
      />
    );
  }
  return (
    <PeekRecordContent
      name={data.name}
      collectionName={data.collectionName}
      fields={data.fields}
      excerpt={data.excerpt}
    />
  );
}

export function RelationPeekCard(props: {
  workspaceId: string;
  target: RelationChipTarget;
  getSameCollection?: () => SameCollectionPeekContext | null;
  includeExcerpt: boolean;
  renderChip: (aria: { "aria-describedby"?: string }) => ReactNode;
}) {
  return (
    <PeekCard
      hoverDelayMs={180}
      className="max-w-full min-w-0"
      cardTestId="relation-peek-card"
      content={() => (
        <RelationPeekBody
          workspaceId={props.workspaceId}
          target={props.target}
          getSameCollection={props.getSameCollection}
          includeExcerpt={props.includeExcerpt}
        />
      )}
    >
      {({ descriptionId }) => props.renderChip({ "aria-describedby": descriptionId })}
    </PeekCard>
  );
}
