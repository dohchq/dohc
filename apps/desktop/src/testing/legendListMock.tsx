import {
  Fragment,
  createElement,
  useImperativeHandle,
  useRef,
  type Ref,
  type ComponentType,
  type ReactElement,
} from "react";
import { vi } from "vitest";
import type { LegendListProps, LegendListRef } from "@legendapp/list/react";

// jsdom has no layout. Host unit tests render the rows and exercise actions;
// the browser and Electron suites verify actual virtualization and scrolling.
vi.mock("@legendapp/list/react", () => ({
  LegendList: function LegendList<Item>(
    props: LegendListProps<Item> & {
      ref?: Ref<Pick<LegendListRef, "getScrollableNode" | "scrollToEnd" | "scrollToIndex">>;
    },
  ) {
    const root = useRef<HTMLDivElement>(null);
    useImperativeHandle(props.ref, () => ({
      getScrollableNode: () => root.current!,
      scrollToEnd: async () => {
        root.current?.lastElementChild?.scrollIntoView({ block: "end" });
      },
      scrollToIndex: async ({
        index,
        viewPosition,
      }: Parameters<LegendListRef["scrollToIndex"]>[0]) => {
        // Legend defaults to end alignment for its last item, even if it is the only one.
        const position = viewPosition ?? (index === (props.data?.length ?? 0) - 1 ? 1 : 0);
        root.current?.children[index]?.scrollIntoView({
          block: position === 0 ? "start" : position === 1 ? "end" : "center",
        });
      },
    }));
    const renderComponent = (component: ComponentType | ReactElement | null | undefined) =>
      typeof component === "function" ? createElement(component) : component;
    return (
      <div
        ref={root}
        role={props.role}
        className={props.className}
        data-testid={(props as { "data-testid"?: string })["data-testid"]}
        onFocusCapture={props.onFocusCapture}
        onBlurCapture={props.onBlurCapture}
        onKeyDown={props.onKeyDown}
      >
        {renderComponent(props.ListHeaderComponent)}
        {!props.data?.length ? renderComponent(props.ListEmptyComponent) : null}
        {props.data?.map((item, index) => (
          <Fragment key={props.keyExtractor?.(item, index) ?? index}>
            {props.renderItem?.({
              item,
              index,
              data: props.data ?? [],
              extraData: props.extraData,
              type: undefined,
            })}
          </Fragment>
        ))}
        {renderComponent(props.ListFooterComponent)}
      </div>
    );
  },
}));
