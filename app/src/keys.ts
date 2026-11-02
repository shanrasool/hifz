import { useEffect, useRef } from "react";
import { isTypingTarget } from "./ui";

/** The shortcut sheet (docs/design/keymap.dc.html) + the mission-control extras. */
export const KEYMAP: { title: string; rows: [string, string][] }[] = [
  { title: "Global", rows: [["Summon hifz from any app", "⌥ Space"], ["Command palette", "⌘ K"], ["Agentic search (ask)", "/"], ["Quick capture memory", "⌥⇧ M"], ["Switch project", "P"], ["Settings", "⌘ ,"]] },
  { title: "Views", rows: [["Radar · Agents · Inbox", "1 2 3"], ["Graph · Timeline · Lessons", "4 5 6"], ["Collapse sidebar", "⌘ B"], ["Next / previous item", "J K"], ["Open / back", "⏎ Esc"], ["Filter by kind", "F"], ["Toggle inspector", "⌘ I"]] },
  { title: "Memory", rows: [["New memory", "N"], ["Edit = supersede", "E"], ["Mark done", "D"], ["Link to memory / file", "⇧ L"], ["Inbox: keep / edit / drop", "Y E X"], ["Copy id", "C"]] },
  { title: "Agents", rows: [["Launch in terminal", "L"], ["Run headless", "⇧ ⌘ L"], ["Watch selected (live log)", "A"], ["Hand context to agent", "⌘ ⏎"], ["Terminal tabs", "⌘ 1–9"], ["New / close terminal", "⌘ T  ⌘ W"], ["Stop agent", "⌘ ."]] },
  { title: "Radar", rows: [["Enlarge / collapse", "R"], ["Zoom", "+ −"], ["Rotate", "[ ]"], ["Focus project sector", "⌥ 1–4"], ["Pause sweep", "Space"], ["Reset view", "0"], ["Show this sheet", "?"]] },
];

/** Normalised combo string, e.g. "mod+k", "shift+mod+l", "alt+1", "j", "?". Uses e.code for ⌥ combos (macOS rewrites e.key). */
export function combo(e: KeyboardEvent): string {
  const mod = e.metaKey || e.ctrlKey;
  let k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.altKey && /^(Digit|Key)/.test(e.code)) k = e.code.replace(/^(Digit|Key)/, "").toLowerCase();
  if (e.code === "Space") k = "space";
  const parts = [];
  if (e.shiftKey && !(e.key.length === 1 && !/[a-z]/i.test(e.key) && !mod && !e.altKey)) parts.push("shift");
  if (mod) parts.push("mod");
  if (e.altKey) parts.push("alt");
  parts.push(k);
  return parts.join("+");
}

// ⌘ combos that still work while a field or the terminal has focus; everything else goes to the focused element.
const PASS_THROUGH = new Set(["mod+k", "mod+b", "mod+,", "mod+t", "mod+w", "mod+i", "mod+.", "mod+Enter", "shift+mod+l", ...Array.from({ length: 9 }, (_, i) => `mod+${i + 1}`)]);

export type KeyHandler = (c: string, e: KeyboardEvent) => boolean | void; // return true = handled

/** Registers a window keydown handler. Single keys are ignored while typing / in the terminal. */
export function useKeys(handler: KeyHandler, enabled = true) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const c = combo(e);
      if (isTypingTarget(e.target) && !PASS_THROUGH.has(c)) return;
      if (ref.current(c, e)) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [enabled]);
}
