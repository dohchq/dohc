import { workspaceWords } from "@dohc/interface-words/workspace";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { useRouter } from "expo-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { createPictureCache, type PictureCache } from "../server/binaryFiles";
import { views } from "../server/workspaceData";
import { useView } from "../workspace/useView";
import type { Theme } from "../theme";
import type { LinkedFile } from "./serverMessages";
import { KindGlyph } from "../KindGlyph";
import { RipplePressable } from "../RipplePressable";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";

const PICTURE_HEIGHT = 192;

const Pictures = createContext<PictureCache | null | undefined>(undefined);
/**
 * Each file's current path by its object, subscribed once a linked file with an object ID mounts in the conversation.
 * Keeps the previous map while no object ID's path changed, so unrelated file list updates don't redraw chips.
 */
const FilePaths = createContext<{
  readonly paths: ReadonlyMap<string, string> | null;
  readonly need: () => void;
} | null>(null);

export function PicturesProvider({ children }: { children: ReactNode }) {
  const { signIn, data } = useAccountStores();
  const client = signIn?.client ?? null;
  const [cache, setCache] = useState<PictureCache | null>(null);
  useEffect(() => {
    if (!client || !data) return;
    const next = createPictureCache(client, data.workspaceId);
    setCache(next);
    return () => {
      next.close();
      setCache(null);
    };
  }, [client, data]);
  const instance = data?.instance ?? null;
  const [neededFor, setNeededFor] = useState<number | null>(null);
  const needed = instance !== null && neededFor === instance;
  const need = useCallback(() => {
    if (instance !== null) setNeededFor(instance);
  }, [instance]);
  const files = useView(needed ? views.files : null).state.value;
  const kept = useRef<ReadonlyMap<string, string> | null>(null);
  let paths = kept.current;
  if (!files) {
    paths = null;
  } else if (
    !paths ||
    paths.size !== files.length ||
    files.some((file) => paths!.get(file.objectId) !== file.path)
  ) {
    paths = new Map(files.map((file) => [file.objectId, file.path]));
  }
  kept.current = paths;
  const value = useRef<{
    readonly paths: ReadonlyMap<string, string> | null;
    readonly need: () => void;
  }>({ paths, need });
  if (value.current.paths !== paths || value.current.need !== need) {
    value.current = { paths, need };
  }
  return (
    <Pictures.Provider value={cache}>
      <FilePaths.Provider value={value.current}>{children}</FilePaths.Provider>
    </Pictures.Provider>
  );
}

/** Where a linked file is now: its attached object's current path, after a rename too, or the path as linked. */
function useResolvedPath(path: string, objectId: string | undefined): string {
  const store = useContext(FilePaths);
  useEffect(() => {
    if (objectId) store?.need();
  }, [objectId, store]);
  return (objectId ? store?.paths?.get(objectId) : undefined) ?? path;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function useOpenFile(path: string) {
  const router = useRouter();
  const { data } = useAccountStores();
  return () => {
    const kind = fileKindForPath(path).displayKind;
    if (kind === "markdown")
      router.push({ pathname: "/page", params: { path, t0: String(Date.now()) } });
    else if (kind === "drawing" && data !== null && !data.joined)
      router.push({ pathname: "/sketch", params: { path } });
    else router.push({ pathname: "/file", params: { path } });
  };
}

/** A file in a message's text. Inside a control that opens something else, it's only its name. */
export function FileChip({
  file,
  theme,
  interactive = true,
}: {
  file: LinkedFile;
  theme: Theme;
  interactive?: boolean;
}) {
  const path = useResolvedPath(file.path, file.objectId);
  const open = useOpenFile(path);
  const name = nameOf(path);
  return (
    <Text
      {...(interactive
        ? {
            onPress: open,
            onLongPress: () => {},
            accessibilityRole: "link" as const,
            accessibilityLabel: workspaceWords.openFile(name),
          }
        : {})}
      style={[styles.chip, { backgroundColor: theme.panel2, color: theme.ink }]}
    >
      {" "}
      {name}
      {file.heading ? <Text style={{ color: theme.muted }}>{` #${file.heading}`}</Text> : null}
      {" "}
    </Text>
  );
}

export function FileButtons({ files, theme }: { files: readonly LinkedFile[]; theme: Theme }) {
  return (
    <View style={styles.buttons}>
      {files.map((file, index) => (
        <FileButton key={`${index}:${file.path}`} file={file} theme={theme} />
      ))}
    </View>
  );
}

function FileButton({ file, theme }: { file: LinkedFile; theme: Theme }) {
  const path = useResolvedPath(file.path, file.objectId);
  const open = useOpenFile(path);
  const name = nameOf(path);
  return (
    <RipplePressable
      radius={8}
      clipStyle={styles.buttonClip}
      onPress={open}
      android_ripple={ripple(theme)}
      accessibilityRole="button"
      accessibilityLabel={workspaceWords.openFile(name)}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: theme.panel, borderColor: theme.line },
        pressFill(theme, pressed),
      ]}
    >
      <KindGlyph path={path} size={16} color={theme.muted} />
      <Text numberOfLines={1} style={[styles.buttonText, { color: theme.ink }]}>
        {name}
        {file.heading ? <Text style={{ color: theme.muted }}>{` #${file.heading}`}</Text> : null}
      </Text>
    </RipplePressable>
  );
}

type Picture =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly uri: string; readonly aspect: number | null }
  | { readonly status: "failed" };

export function FilePicture({
  path: linkedPath,
  objectId,
  theme,
}: {
  path: string;
  objectId?: string | undefined;
  theme: Theme;
}) {
  const path = useResolvedPath(linkedPath, objectId);
  const pictures = useContext(Pictures);
  const open = useOpenFile(path);
  const [picture, setPicture] = useState<Picture>({ status: "loading" });
  useEffect(() => {
    if (!pictures) return;
    let current = true;
    setPicture({ status: "loading" });
    pictures.picture(path).then(
      (uri) => current && setPicture({ status: "ready", uri, aspect: null }),
      () => current && setPicture({ status: "failed" }),
    );
    return () => {
      current = false;
    };
  }, [pictures, path]);
  if (picture.status === "failed" || pictures === undefined)
    return <FileButtons files={[{ path }]} theme={theme} />;
  const name = nameOf(path);
  return (
    <Pressable
      onPress={open}
      accessibilityRole="imagebutton"
      accessibilityLabel={workspaceWords.openFile(name)}
      android_ripple={{ ...ripple(theme), foreground: true }}
      style={({ pressed }) => [styles.pictureFrame, styles.clip, pressOpacity(pressed)]}
    >
      {picture.status === "ready" ? (
        <Image
          source={{ uri: picture.uri }}
          resizeMode="contain"
          onLoad={({ nativeEvent: { source } }) =>
            source.height > 0 && setPicture({ ...picture, aspect: source.width / source.height })
          }
          onError={() => setPicture({ status: "failed" })}
          style={[
            styles.picture,
            { borderColor: theme.line },
            picture.aspect === null ? styles.pictureUnsized : { aspectRatio: picture.aspect },
          ]}
        />
      ) : (
        <View style={[styles.picture, styles.pictureUnsized, { backgroundColor: theme.panel2 }]} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: { fontWeight: "500" },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 },
  buttonClip: { maxWidth: "100%" },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: TOUCH,
    maxWidth: "100%",
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  buttonText: { flexShrink: 1, fontSize: 15, fontWeight: "500" },
  pictureFrame: { alignSelf: "flex-start", maxWidth: "100%", marginVertical: 4 },
  picture: { height: PICTURE_HEIGHT, maxWidth: "100%", borderRadius: 6, borderWidth: 1 },
  pictureUnsized: { width: PICTURE_HEIGHT },
  clip: { borderRadius: 6, overflow: "hidden" },
});
