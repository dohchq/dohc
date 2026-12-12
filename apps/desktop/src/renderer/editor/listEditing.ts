import { commands, Extension, getNodeType } from "@tiptap/core";
import { changeChildList } from "@dohc/ydoc-projection/outline-editing";

// A nested list changes kind whole, under the same parent item; see changeChildList.
export const ListConversions = Extension.create({
  name: "listConversions",
  addCommands() {
    return {
      toggleList: (listName, itemName, keepMarks, attributes) => (props) => {
        const { state, tr, dispatch } = props;
        const listType = getNodeType(listName, state.schema);
        const itemType = getNodeType(itemName, state.schema);
        const changed = changeChildList(
          state,
          listType,
          itemType,
          attributes ?? null,
          dispatch ? tr : undefined,
        );
        if (changed !== null) return changed;
        return commands.toggleList(listName, itemName, keepMarks, attributes)(props);
      },
    };
  },
});
