import { create } from "zustand";

import { DARK_INK, DARK_PAPER, ROWS_OWN_INK, ROWS_OWN_PAPER } from "../../editor/ui/darkPaper";

/**
 * The paper a book is shown and printed on: Light, as books have
 * always been; Midnight — a black-page edition, the dark writing
 * paper carried into the book; or Row's Own — the same dress as the
 * Row's Own writing paper. An edition colours the sheet and the
 * ink; it never touches the typesetting, so every edition of a book
 * has the same pages in the same places.
 *
 * The choice is this device's, kept the way the app keeps its other
 * per-device choices (the writing-paper store is the model): a
 * zustand store backed by localStorage. An unset choice is Light, and
 * nothing is written to storage until the user picks.
 *
 * This store is the book's alone: it neither reads nor writes the
 * writing surface's store (editor/ui/darkPaper.ts), whose constants
 * and colour helpers it borrows.
 */
export type BookPaper = "light" | "midnight" | "rows-own";

/** A dark edition's name for the press options (Light is their absence). */
export type DarkEdition = "midnight" | "rows-own";

const KEY = "wf-book-paper";

function initialPaper(): BookPaper {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "midnight" || stored === "rows-own") return stored;
    return "light";
  } catch {
    return "light";
  }
}

export const useBookPaper = create<{ paper: BookPaper; set: (paper: BookPaper) => void }>((set) => ({
  paper: initialPaper(),
  set: (paper) => {
    set({ paper });
    try {
      localStorage.setItem(KEY, paper);
    } catch {
      // A convenience only.
    }
  },
}));

/** The dark edition a choice names, or null for Light. */
export function darkEdition(paper: BookPaper): DarkEdition | null {
  return paper === "light" ? null : paper;
}

/** A dark edition's ground and ink, from the papers of record. */
export function editionPalette(edition: DarkEdition): { ground: string; ink: string } {
  return edition === "midnight" ? { ground: DARK_PAPER, ink: DARK_INK } : { ground: ROWS_OWN_PAPER, ink: ROWS_OWN_INK };
}

/** How an edition is named in a summary line. */
export function editionName(edition: DarkEdition): string {
  return edition === "midnight" ? "midnight edition" : "Row's Own edition";
}

/** How an edition is named in a file name. */
export function editionSuffix(edition: DarkEdition): string {
  return edition === "midnight" ? " (midnight)" : " (rows-own)";
}
