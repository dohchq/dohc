import { collectionWords } from "@dohc/interface-words/collections";
import type { FieldDefinition } from "@dohc/workspace-contracts/collection";
import { PixelRatio } from "react-native";
import { TOUCH } from "../touch";

/** Gives a started web view its page. */
export const pageScript = (page: {
  readonly title: string;
  readonly markdown: string;
  readonly live?: boolean;
  readonly propertyFields?: readonly FieldDefinition[];
  readonly propertiesEditable?: boolean;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly heading?: string | undefined;
}) =>
  `window.__dohcPage = ${JSON.stringify({
    title: page.title,
    properties: [],
    propertyFields: page.propertyFields ?? [],
    propertiesEditable: page.propertiesEditable ?? false,
    relationLabels: page.relationLabels ?? {},
    emptyPropertyLabel: collectionWords.emptyProperty,
    markdown: page.markdown,
    large: false,
    editable: false,
    live: page.live ?? false,
    heading: page.heading,
    images: true,
    textScale: PixelRatio.getFontScale(),
    touchSize: TOUCH,
  })}; true;`;
