import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { isSingleEmoji } from "@dohc/workspace-contracts/names";
import { rankEmoji } from "./editor/emojiData";
import { modalFocusableElements, switchModalRegion, trapModalTabKey } from "./modalFocus";
import { announceOverlayClose, announceOverlayOpen } from "./overlayStack";
import { useFocusReturn } from "./ui/focusReturn";
import { isComposingKey } from "./ui/keys";

function searchIconChoices(query: string): readonly string[] {
  const text = query.trim();
  if (!text) return EMOJI_CHOICES;
  if (isSingleEmoji(text)) return [text];
  const icons = new Set<string>();
  for (const entry of rankEmoji(text)) {
    icons.add(entry.emoji);
    if (icons.size === 60) break;
  }
  return [...icons];
}

const EMOJI_CHOICES = [
  "📄",
  "📝",
  "📓",
  "📔",
  "📚",
  "📖",
  "🗒️",
  "🗂️",
  "📁",
  "📌",
  "✅",
  "☑️",
  "🔖",
  "🏷️",
  "📋",
  "🧾",
  "📊",
  "📈",
  "📉",
  "🗓️",
  "💡",
  "🔥",
  "⭐",
  "🌟",
  "✨",
  "🎯",
  "🚀",
  "🧠",
  "❤️",
  "⚡",
  "🎨",
  "🎬",
  "🎵",
  "📷",
  "🕹️",
  "🧩",
  "🛠️",
  "⚙️",
  "🔧",
  "🔨",
  "💰",
  "💳",
  "🏦",
  "📦",
  "🛒",
  "🧮",
  "📐",
  "📎",
  "✏️",
  "🖊️",
  "🌱",
  "🌿",
  "🍀",
  "🌍",
  "☀️",
  "🌙",
  "⛅",
  "❄️",
  "🔒",
  "🔑",
  "🏠",
  "🏢",
  "🏝️",
  "🧳",
  "✈️",
  "🚗",
  "🍽️",
  "☕",
  "🏃",
  "💪",
  "🐛",
  "🎓",
  "👤",
  "👥",
  "💬",
  "📣",
  "🔔",
  "❓",
  "❗",
  "⏰",
] as const;

export function IconPicker(props: {
  icon: string | undefined;
  onChoose: (icon: string) => void;
  onRemove: () => void;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null | undefined;
  className?: string;
  style?: CSSProperties;
}) {
  const { onClose } = props;
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const [emojiInput, setEmojiInput] = useState("");
  useFocusReturn(true, pickerRef, props.returnFocus);

  // role="dialog" implies focus moves inside on open and is constrained
  // (trapped) to the picker while it's open, then returns on close —
  // otherwise a screen reader announces a dialog the user isn't actually
  // inside, and a keyboard user who selects an emoji loses their place.
  useEffect(() => {
    // Notices closes, as it does for any dialog.
    announceOverlayOpen();
    const container = pickerRef.current;
    if (container) modalFocusableElements(container)[0]?.focus();

    // Inside a shadow root, the document sees the host as the target.
    function onPointerDown(event: MouseEvent) {
      if (pickerRef.current && !event.composedPath().includes(pickerRef.current)) onClose();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (isComposingKey(event)) return;
      // Escape from a toast returns to the picker.
      if (switchModalRegion(event, pickerRef.current)) return;
      if (event.key === "Escape") {
        onClose();
        return;
      }
      trapModalTabKey(event, pickerRef.current);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  useEffect(() => announceOverlayClose, []);

  const iconChoices = useMemo(() => searchIconChoices(emojiInput), [emojiInput]);
  return (
    <div
      ref={pickerRef}
      data-testid="page-icon-picker"
      className={`dohc-page-identity__picker dohc-popover dohc-pop-in ${props.className ?? ""}`}
      style={props.style}
      role="dialog"
      aria-modal="true"
      aria-label="Choose an icon"
    >
      <div className="dohc-page-identity__picker-grid">
        {iconChoices.length > 0 ? (
          iconChoices.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-label={`Use ${choice}`}
              onClick={() => props.onChoose(choice)}
              className="dohc-page-identity__picker-emoji"
            >
              <span aria-hidden>{choice}</span>
            </button>
          ))
        ) : (
          <div className="col-span-full px-2 py-2 text-center text-[12px] text-muted">
            No matching emoji
          </div>
        )}
      </div>
      <div className="dohc-page-identity__picker-actions">
        <input
          data-testid="page-icon-input"
          aria-label="Search or paste an emoji"
          placeholder="Search or paste emoji"
          value={emojiInput}
          spellCheck={false}
          onChange={(event) => setEmojiInput(event.target.value)}
          onKeyDown={(event) => {
            const trimmed = emojiInput.trim();
            if (event.key === "Enter" && !isComposingKey(event) && trimmed) {
              event.preventDefault();
              if (iconChoices[0]) props.onChoose(iconChoices[0]);
            }
          }}
          className="dohc-page-identity__picker-field"
        />
        {props.icon ? (
          <button
            type="button"
            data-testid="page-icon-remove"
            onClick={props.onRemove}
            className="dohc-page-identity__picker-remove"
          >
            Remove
          </button>
        ) : null}
      </div>
    </div>
  );
}
