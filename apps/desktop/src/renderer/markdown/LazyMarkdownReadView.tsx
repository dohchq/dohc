import { useCallback, useState } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import { PreloadableFallback, preloadableLazy } from "../preloadableLazy";
import { PendingState } from "../ui/PendingState";
import type { MarkdownReadViewProps } from "./IncrementalMarkdownDocument";

const DefaultMarkdownReadView = preloadableLazy<MarkdownReadViewProps>(() =>
  import("./IncrementalMarkdownDocument").then((mod) => mod.default),
);

export function preloadMarkdownReadView(): Promise<void> {
  return DefaultMarkdownReadView.preload();
}

export function LazyMarkdownReadView(
  props: MarkdownReadViewProps & {
    resetKey: string;
  },
) {
  const { resetKey, ...viewProps } = props;
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  return (
    <ErrorBoundary scope="markdown-read-view" resetKeys={[resetKey, attempt]} onRetry={retry}>
      <PreloadableFallback
        fallback={
          <PendingState
            testId="markdown-read-loading"
            label="Loading document…"
            className="min-h-48"
          />
        }
      >
        <DefaultMarkdownReadView
          key={attempt}
          {...viewProps}
          documentKey={viewProps.documentKey ?? resetKey}
        />
      </PreloadableFallback>
    </ErrorBoundary>
  );
}
