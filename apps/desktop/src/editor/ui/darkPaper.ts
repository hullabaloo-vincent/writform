import type { Editor } from "@tiptap/core";
import { useEffect, useState } from "react";
import { create } from "zustand";

import { parseBorder } from "../schema/sanitize";

/**
 * Dark paper: the page shown dark with light text while writing, for the
 * eyes at night. A choice of this device, and of the screen only. Print,
 * PDF and Word files are what they always were.
 *
 * Text that was given a colour keeps it where it can still be read, and is
 * made lighter where it could not (a navy heading on a dark page). Inside a
 * highlight, a shaded paragraph or a shaded cell the text keeps its own
 * colours and dark ink: those carry their own light ground with them.
 */

const KEY = "wf-doc-paper";

/**
 * The writing surface: light paper, dark paper, or Row's Own — a
 * near-black paper with silver ink. `paper` is the source of truth;
 * `dark` is kept in step with it (dark = any paper but light) so every
 * reader that only asks "is it dark?" keeps working unchanged. An
 * unset choice is Light paper, as the client has always opened.
 */
export type PaperChoice = "light" | "dark" | "rows-own";

function initialPaper(): PaperChoice {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "dark" || stored === "light" || stored === "rows-own") return stored;
    return "light";
  } catch {
    return "light";
  }
}

function persist(paper: PaperChoice) {
  try {
    localStorage.setItem(KEY, paper);
  } catch {
    // A convenience only.
  }
}

export const useDarkPaper = create<{
  paper: PaperChoice;
  dark: boolean;
  setPaper: (paper: PaperChoice) => void;
  set: (dark: boolean) => void;
}>((set) => {
  const paper = initialPaper();
  return {
    paper,
    dark: paper !== "light",
    setPaper: (next) => {
      set({ paper: next, dark: next !== "light" });
      persist(next);
    },
    // The legacy boolean setter, kept for the desk / zoom / command
    // toggles: true is Dark paper, false is Light, exactly as before.
    set: (dark) => {
      const next: PaperChoice = dark ? "dark" : "light";
      set({ paper: next, dark });
      persist(next);
    },
  };
});

/** The dark page and the ink on it. */
export const DARK_PAPER = "#1d1d22";
export const DARK_INK = "#dcdce2";

/** Row's Own paper: a near-black ground with silver ink — one step up
 *  the theme's surface ladder from the desk (#05090b) so the page stays
 *  a distinct sheet. Ink on ground measures 18.02:1 by this file's own
 *  contrast(). */
export const ROWS_OWN_PAPER = "#0b1216";
export const ROWS_OWN_INK = "#e6fffa";

const rgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const lin = (v: number) => (v <= 10.31475 ? v / 3294.6 : Math.pow((v + 14.025) / 269.025, 2.4));
const luminance = ([r, g, b]: [number, number, number]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

/** How far apart two colours are to the eye (1 to 21, as accessibility guidance counts it). */
export function contrast(a: string, b: string): number {
  const la = luminance(rgb(a));
  const lb = luminance(rgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const hex = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");

/**
 * A text colour as it is shown on dark paper: itself when it can be read
 * there, else mixed towards white until it can. Near black and near grey
 * with no colour to speak of becomes the page's own ink.
 */
export function onPaper(color: string, ground: string, ink: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return ink;
  const c = color.toLowerCase();
  if (contrast(c, ground) >= 4.5) return c;
  const [r, g, b] = rgb(c);
  if (Math.max(r, g, b) - Math.min(r, g, b) < 24) return ink;
  for (let step = 1; step <= 20; step += 1) {
    const t = step / 20;
    const mixed = `#${hex(r + (255 - r) * t)}${hex(g + (255 - g) * t)}${hex(b + (255 - b) * t)}`;
    if (contrast(mixed, ground) >= 4.5) return mixed;
  }
  return ink;
}

export function onDarkPaper(color: string): string {
  return onPaper(color, DARK_PAPER, DARK_INK);
}

/** A text colour as it is shown on Row's Own paper. */
export function onRowsOwnPaper(color: string): string {
  return onPaper(color, ROWS_OWN_PAPER, ROWS_OWN_INK);
}

/**
 * The rules that show each of these text colours, and each of these colours
 * of a paragraph's border, as it should be on dark paper. (The colour is on
 * the text itself, as a style, so each rule must be marked important to be
 * heard. The second rule of a pair gives it back unchanged on a light
 * ground of its own.)
 */
export function darkPaperCss(
  colors: readonly string[],
  lines: readonly string[] = [],
  scope = ".wf-paper-dark",
  ground: string = DARK_PAPER,
  ink: string = DARK_INK,
): string {
  const remap = (color: string) => onPaper(color, ground, ink);
  let css = "";
  for (const color of colors) {
    if (!/^#[0-9a-f]{6}$/.test(color)) continue;
    const shown = remap(color);
    if (shown === color) continue;
    css += `${scope} [data-tc="${color}"]{--wf-tc:${shown} !important}`;
    css += `${scope} :is([data-hl],[data-shade],td[data-bg]) [data-tc="${color}"]{--wf-tc:${color} !important}`;
  }
  for (const color of lines) {
    if (!/^#[0-9a-f]{6}$/.test(color)) continue;
    const shown = remap(color);
    if (shown === color) continue;
    // (The colour is the last word of what the paragraph says of its border.)
    const said = `[data-bdr-v$=" ${color}"]`;
    css += `${scope} ${said}{--wf-bc:${shown} !important}`;
    css += `${scope} :is([data-shade]${said},td[data-bg] ${said}){--wf-bc:${color} !important}`;
  }
  return css;
}

/** The text colours a document uses. */
export function textColors(editor: Editor): string[] {
  const seen = new Set<string>();
  editor.state.doc.descendants((node) => {
    for (const mark of node.marks) {
      if (mark.type.name === "textColor" && typeof mark.attrs.c === "string") seen.add(mark.attrs.c.toLowerCase());
    }
  });
  return [...seen].sort();
}

/** The colours of the borders its paragraphs have. */
export function lineColors(editor: Editor): string[] {
  const seen = new Set<string>();
  editor.state.doc.descendants((node) => {
    if (!node.isTextblock) return;
    const border = parseBorder(node.attrs.bdr);
    if (border) seen.add(border.color.toLowerCase());
  });
  return [...seen].sort();
}

/** The rules for the document that is open, kept up as colours are used
 *  (looked at again a moment after the text changes). Empty on light paper. */
export function useDarkPaperCss(editor: Editor | null, dark: boolean | PaperChoice): string {
  const [css, setCss] = useState("");
  // A boolean keeps its old meaning (true = dark paper); a PaperChoice
  // names the paper, and the rules are scoped and grounded for it.
  const active: PaperChoice | null =
    dark === true ? "dark" : dark === false || dark === "light" ? null : dark;
  useEffect(() => {
    if (!editor || !active) {
      setCss("");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      timer = null;
      if (editor.isDestroyed) return;
      if (active === "rows-own") {
        setCss(darkPaperCss(textColors(editor), lineColors(editor), ".wf-paper-rows-own", ROWS_OWN_PAPER, ROWS_OWN_INK));
      } else {
        setCss(darkPaperCss(textColors(editor), lineColors(editor)));
      }
    };
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(read, 400);
    };
    read();
    editor.on("update", soon);
    return () => {
      if (timer) clearTimeout(timer);
      editor.off("update", soon);
    };
  }, [editor, active]);
  return css;
}
