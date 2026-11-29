import { workspaceWords } from "@dohc/interface-words/workspace";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { useRouter } from "expo-router";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useAccount } from "../account/AccountProvider";
import { createPictureCache, type PictureCache } from "../server/binaryFiles";
import type { Theme } from "../theme";

const PICTURE_HEIGHT = 192;

const Pictures = createContext<PictureCache | null | undefined>(undefined);

export function PicturesProvider({ children }: { children: ReactNode }) {
  const { state, data } = useAccount();
  const client = state.status === "signed-in" ? state.signIn.client : null;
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
  return <Pictures.Provider value={cache}>{children}</Pictures.Provider>;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function useOpenFile(path: string) {
  const router = useRouter();
  const { data } = useAccount();
  return () => {
    const kind = fileKindForPath(path).displayKind;
    if (kind === "markdown")
      router.push({ pathname: "/page", params: { path, t0: String(Date.now()) } });
    else if (kind === "drawing" && data !== null && !data.joined)
      router.push({ pathname: "/sketch", params: { path } });
    else router.push({ pathname: "/file", params: { path } });
  };
}

export function FileChip({ path, theme }: { path: string; theme: Theme }) {
  const open = useOpenFile(path);
  const name = nameOf(path);
  return (
    <Text
      onPress={open}
      accessibilityRole="link"
      accessibilityLabel={workspaceWords.openFile(name)}
      style={[styles.chip, { backgroundColor: theme.panel2, color: theme.ink }]}
    >
      {" "}
      {name}
      {" "}
    </Text>
  );
}

type Picture =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly uri: string; readonly aspect: number | null }
  | { readonly status: "failed" };

export function FilePicture({ path, theme }: { path: string; theme: Theme }) {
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
    return (
      <Text style={styles.chipLine}>
        <FileChip path={path} theme={theme} />
      </Text>
    );
  const name = nameOf(path);
  return (
    <Pressable
      onPress={open}
      accessibilityRole="imagebutton"
      accessibilityLabel={workspaceWords.openFile(name)}
      style={styles.pictureFrame}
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
  chipLine: { fontSize: 16, lineHeight: 22 },
  pictureFrame: { alignSelf: "flex-start", maxWidth: "100%", marginVertical: 4 },
  picture: { height: PICTURE_HEIGHT, maxWidth: "100%", borderRadius: 6, borderWidth: 1 },
  pictureUnsized: { width: PICTURE_HEIGHT },
});
