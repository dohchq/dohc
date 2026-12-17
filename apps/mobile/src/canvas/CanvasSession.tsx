import { canvasWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { views } from "../server/workspaceData";
import { ScreenFailure } from "../workspace/ListStates";
import { useView } from "../workspace/useView";
import { useConnectedCanvases } from "./connected";
import { roomBinding, type RoomPin } from "./overview";
import { RoomConversation } from "./room/RoomConversation";

type Session = {
  home: ReturnType<typeof useConnectedCanvases>;
  openRoom(pin: RoomPin): void;
  clearPending: () => void;
  pending: { ticket: string; pin: RoomPin } | null;
};

const Context = createContext<Session | null>(null);

export function useCanvasSession() {
  const session = useContext(Context);
  if (!session) throw new Error("CanvasSession is missing");
  return session;
}

// The stack carries only a lookup key. A link cannot manufacture the binding or
// reopen a previous account's Room. The screen keeps its original selection.
export function CanvasSession({ children }: { children: ReactNode }) {
  const router = useRouter();
  const home = useConnectedCanvases();
  const [pending, setPending] = useState<Session["pending"]>(null);
  const { data } = useAccountStores();
  const signIn = useSignIn();
  function openRoom(pin: RoomPin) {
    if (!data?.isOpen() || !signIn.isCurrent() || !roomBinding(pin, home)) return;
    const ticket = Crypto.randomUUID();
    setPending({ ticket, pin });
    router.push({ pathname: "/room", params: { ticket } });
  }
  useEffect(() => setPending(null), [data, signIn]);
  return (
    <Context value={{ home, openRoom, pending, clearPending: () => setPending(null) }}>
      {children}
    </Context>
  );
}

export function RoomScreen() {
  const router = useRouter();
  const { ticket } = useLocalSearchParams<{ ticket?: string }>();
  const { home, pending, clearPending } = useCanvasSession();
  const [opened] = useState(() => (pending && pending.ticket === ticket ? pending : null));
  useEffect(() => {
    if (opened && pending === opened) clearPending();
  }, [opened, pending, clearPending]);
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const [phase, setPhase] = useState<"opening" | "mounted" | "lost">("opening");
  const valid = opened && opened.ticket === ticket;
  // A reset or Group change can arrive while the inventory still reports the same loading state.
  const mounted = phase === "mounted";
  const files = useView(mounted ? views.files : null).state;
  const chats = useView(mounted ? views.chats : null).state;
  useFocusEffect(
    useCallback(() => {
      // A cold link already has the canvas underneath it. Replacing Room would duplicate it.
      if (!valid) router.dismissTo("/");
    }, [router, valid]),
  );
  const match =
    valid &&
    phase !== "lost" &&
    data?.isOpen() &&
    data.role === "owner" &&
    signIn.isCurrent() &&
    data.instance === home.instance &&
    data.workspaceId === home.workspaceId
      ? roomBinding(opened.pin, home, mounted ? { files, chats } : undefined)
      : null;
  const next = match ? "mounted" : "lost";
  useLayoutEffect(() => setPhase(next), [next]);
  if (!valid) return null;
  if (!match)
    return (
      <>
        <Stack.Screen options={{ title: canvasWords.room, headerTitle: canvasWords.room }} />
        <ScreenFailure text={canvasWords.changedRoom} />
      </>
    );
  return <RoomConversation {...match} />;
}
