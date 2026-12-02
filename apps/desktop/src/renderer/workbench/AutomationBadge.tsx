import { Zap } from "lucide-react";
import { PeekCard } from "../ui/PeekCard";

type AutomationAuthor = {
  authorDisplayName: string;
  authorOwnerDisplayName?: string;
  authorUserId?: string;
  automation?: { automationId: string; collectionPath: string | null };
};

function automationsFile(collectionPath: string): string {
  return `${collectionPath}/automations.yaml`;
}

export function AutomationBadge(props: {
  testIdPrefix: string;
  author: AutomationAuthor;
  viewerAuthorId?: string;
  onOpenPath?: (path: string) => void;
}) {
  const { author } = props;
  const ranOn = author.automation
    ? "Ran on your computer"
    : author.authorUserId !== undefined && author.authorUserId === props.viewerAuthorId
      ? "Ran on another of your computers"
      : author.authorOwnerDisplayName
        ? `Ran on ${author.authorOwnerDisplayName}'s computer`
        : "Ran on another computer";
  const collectionPath = author.automation?.collectionPath ?? null;
  const openPath =
    collectionPath !== null && props.onOpenPath ? automationsFile(collectionPath) : undefined;
  return (
    <span className="inline-flex" onClick={(event) => event.stopPropagation()}>
      <PeekCard
        openOnClick={openPath === undefined}
        className="text-muted"
        content={() => (
          <>
            <span className="font-medium">{author.authorDisplayName}</span>
            <span className="text-muted">{ranOn}</span>
          </>
        )}
      >
        {({ descriptionId }) =>
          openPath ? (
            <button
              type="button"
              data-testid={`${props.testIdPrefix}-automation-badge`}
              aria-label="Open automation"
              aria-describedby={descriptionId}
              onClick={() => props.onOpenPath?.(openPath)}
              className="inline-flex rounded transition-colors hover:text-ink"
            >
              <Zap size={12} strokeWidth={1.9} aria-hidden />
            </button>
          ) : (
            <span
              data-testid={`${props.testIdPrefix}-automation-badge`}
              tabIndex={0}
              aria-label="Automation"
              aria-describedby={descriptionId}
              className="inline-flex rounded"
            >
              <Zap size={12} strokeWidth={1.9} aria-hidden />
              <span className="sr-only">Automation</span>
            </span>
          )
        }
      </PeekCard>
    </span>
  );
}
