import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

const FallbackContext = createContext<ReactNode>(null);

export function PreloadableFallback(props: {
  fallback: ReactNode;
  children: ReactNode;
}): ReactNode {
  return (
    <FallbackContext.Provider value={props.fallback}>{props.children}</FallbackContext.Provider>
  );
}

type ViewState<Props extends object> =
  | { status: "ready"; Component: ComponentType<Props> }
  | { status: "loading" }
  | { status: "failed"; error: unknown };

export type PreloadableView<Props extends object> = ComponentType<Props> & {
  preload: () => Promise<void>;
  useView: () => ComponentType<Props> | null;
};

export function preloadableLazy<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
): PreloadableView<Props> {
  let loaded: ComponentType<Props> | null = null;
  let loading: Promise<ComponentType<Props>> | null = null;
  const start = () =>
    (loading ??= load().then(
      (component) => {
        loaded = component;
        return component;
      },
      (error: unknown) => {
        loading = null;
        throw error;
      },
    ));

  function useView(): ComponentType<Props> | null {
    const [state, setState] = useState<ViewState<Props>>(() =>
      loaded ? { status: "ready", Component: loaded } : { status: "loading" },
    );
    useEffect(() => {
      if (state.status !== "loading") return;
      if (loaded) {
        setState({ status: "ready", Component: loaded });
        return;
      }
      let active = true;
      start().then(
        (Component) => {
          if (active) setState({ status: "ready", Component });
        },
        (error: unknown) => {
          if (active) setState({ status: "failed", error });
        },
      );
      return () => {
        active = false;
      };
    }, [state.status]);
    if (loaded) return loaded;
    if (state.status === "failed") throw state.error;
    return state.status === "ready" ? state.Component : null;
  }

  function PreloadableComponent(props: Props) {
    const View = useView();
    const fallback = useContext(FallbackContext);
    if (!View) return fallback;
    return (
      <FallbackContext.Provider value={null}>
        <View {...props} />
      </FallbackContext.Provider>
    );
  }

  const preload = (): Promise<void> =>
    start().then(
      () => undefined,
      () => undefined,
    );

  return Object.assign(PreloadableComponent, { preload, useView });
}
