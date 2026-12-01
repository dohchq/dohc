import type { ReactNode } from "react";
import { recordLabel, type RelationChipTarget } from "@dohc/collection-views";
import type {
  CollectionQueryCursor,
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

const PEEK_FIND_PAGE = 500;
const PEEK_FIND_LIMIT = 5000;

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
        let cursor: CollectionQueryCursor | undefined;
        let hitLimit = false;
        for (let seen = 0; seen < PEEK_FIND_LIMIT; seen += PEEK_FIND_PAGE) {
          if (signal.aborted) return { status: "unavailable" };
          const page = await bridge()
            .queryCollectionRecords({
              workspaceId,
              collectionPath: target.collectionPath,
              resolveRelations: false,
              limit: PEEK_FIND_PAGE,
              ...(cursor ? { cursor } : {}),
            })
            .catch(() => null);
          if (signal.aborted || !page) return { status: "unavailable" };
          record = page.records.find((entry) => entry.id === target.recordId);
          if (record) break;
          if (page.nextCursor === null) return { status: "unavailable" };
          cursor = page.nextCursor;
          if (seen + PEEK_FIND_PAGE >= PEEK_FIND_LIMIT) hitLimit = true;
        }
        if (!record) {
          return hitLimit
            ? { status: "limited", name: target.label, collectionName }
            : { status: "unavailable" };
        }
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
      prefer="above"
      hoverDelayMs={180}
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
