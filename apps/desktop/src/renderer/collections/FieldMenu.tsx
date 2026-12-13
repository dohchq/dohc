import { useState } from "react";
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowLeftToLine,
  ArrowRight,
  ArrowUpNarrowWide,
  ChevronDown,
  Funnel,
  MoveHorizontal,
  RotateCcw,
  X,
} from "lucide-react";
import type { TableColumnMenu } from "@dohc/collection-views";
import { IconButton } from "../ui/controls";
import { Menu, type MenuEntry } from "../ui/Menu";

export function FieldMenu({ column, filter }: { column: TableColumnMenu; filter?: () => void }) {
  const [open, setOpen] = useState(false);
  const { label, index, sorted, sort, move, count } = column;
  const items: MenuEntry[] = [];
  if (open) {
    items.push({ section: label });
    if (sort) {
      items.push(
        {
          id: "ascending",
          label: "Sort ascending",
          checked: sorted === "asc",
          onSelect: () => sort("asc"),
          icon: <ArrowUpNarrowWide size={15} aria-hidden />,
        },
        {
          id: "descending",
          label: "Sort descending",
          checked: sorted === "desc",
          onSelect: () => sort("desc"),
          icon: <ArrowDownWideNarrow size={15} aria-hidden />,
        },
      );
      if (sorted)
        items.push({
          id: "clear",
          label: "Clear sort",
          icon: <X size={15} aria-hidden />,
          onSelect: () => sort(null),
        });
    }
    if (filter)
      items.push({
        id: "filter",
        label: "Filter by this field…",
        icon: <Funnel size={15} aria-hidden />,
        onSelect: filter,
      });
    items.push({ section: column.temporary ? "Layout for this session" : "Layout on this device" });
    if (count > 1) {
      if (index > 1)
        items.push({
          id: "first",
          label: "Move to first column",
          icon: <ArrowLeftToLine size={15} aria-hidden />,
          onSelect: () => move(0),
        });
      items.push(
        {
          id: "left",
          label: "Move left",
          icon: <ArrowLeft size={15} aria-hidden />,
          disabled: index === 0,
          onSelect: () => move(index - 1),
        },
        {
          id: "right",
          label: "Move right",
          icon: <ArrowRight size={15} aria-hidden />,
          disabled: index === count - 1,
          onSelect: () => move(index + 1),
        },
      );
    }
    items.push({
      id: "fit",
      label: "Fit visible values",
      icon: <MoveHorizontal size={15} aria-hidden />,
      onSelect: column.fit,
    });
    if (column.resetWidth)
      items.push({
        id: "width",
        label: "Reset column width",
        icon: <RotateCcw size={15} aria-hidden />,
        onSelect: column.resetWidth,
      });
    if (column.resetLayout)
      items.push({
        id: "reset",
        label: "Reset column layout",
        icon: <RotateCcw size={15} aria-hidden />,
        onSelect: column.resetLayout,
      });
  }
  const name = `Options for ${label}`;
  return (
    <Menu
      label={name}
      open={open}
      onOpenChange={setOpen}
      width={236}
      align="start"
      topLayer
      items={items}
      trigger={(trigger) => (
        <IconButton {...trigger} aria-label={name} title={name}>
          <ChevronDown size={14} aria-hidden />
        </IconButton>
      )}
    />
  );
}
