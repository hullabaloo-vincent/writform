/**
 * The engine's output: a display list — every page as positioned text runs,
 * rules and images, in points from the page's top-left corner. The PDF
 * writer and the on-screen preview both draw exactly this, so what you see
 * is what prints. Serializable (crosses the worker boundary).
 */

import type { Warning } from "../model/types";

export type StyleKey = "regular" | "italic" | "bold" | "boldItalic";

export interface FaceRef {
  /** Font registry id ("garamond"). */
  family: string;
  style: StyleKey;
  /** Drawn bold by stroking (the family has no bold face). */
  fakeBold: boolean;
  /** Drawn slanted (the family has no italic face). Documents only: a book
   *  design never asks a face for an italic it doesn't have. */
  fakeItalic?: boolean;
  /** The CSS font-family / style the preview uses for this face. */
  cssFamily: string;
  cssStyle: "normal" | "italic";
  cssWeight: 400 | 700;
}

export interface DLText {
  t: "text";
  x: number;
  /** Baseline, from the top of the page. */
  y: number;
  /** Index into DisplayList.faces. */
  face: number;
  size: number;
  /** Words separated by single spaces. */
  text: string;
  /** Extra space added to every space (justification), pt. */
  ws?: number;
  /** Start x of each word (for the preview). */
  xs?: number[];
  /** OpenType features (small caps, old-style figures). */
  feat?: string[];
  /** Letter spacing, pt. */
  cs?: number;
  /** Manuscript block this line came from (click-to-source). */
  src?: number;
  /** Text colour, `#rrggbb` (absent: black). */
  color?: string;
  /** Tagged documents: which element of `DisplayList.struct` these words
   *  are. -1: a running head. -2: a running foot. -3: decoration set in
   *  type (the dots that lead to a page number). Absent: decoration. */
  s?: number;
  /** A list item's marker (its bullet or number), not its words. */
  lbl?: boolean;
}

/**
 * One element of a document's structure: what a tagged PDF says a stretch
 * of the page IS (a heading, a paragraph, a list item, a table's cell, a
 * picture and what it shows), for screen readers and for text that
 * reflows. The elements are a tree, kept flat: each names its parent.
 */
export interface StructNode {
  /** A PDF structure type: Document, P, H1 to H6, L, LI, Lbl, LBody,
   *  BlockQuote, Table, TR, TH, TD, Figure, Caption, Note, TOC, TOCI, Link. */
  role: string;
  /** Its parent's index (-1: the top). */
  parent: number;
  /** What a picture shows, in words. */
  alt?: string;
  /** A table's cell: the columns and rows it covers, and (a header) what
   *  it is the header of. */
  colspan?: number;
  rowspan?: number;
  scope?: "Column";
  /** Made by the layout as it went (a link, a line of the contents): it
   *  takes its place in the tree where it is first drawn. */
  late?: boolean;
}

export interface DLRule {
  t: "rule";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  w: number;
  /** `#rrggbb` (absent: black). */
  color?: string;
  /** Drawn in dashes: on, off (points). */
  dash?: number[];
  /** Drawn as a wave this high either side of the line (points). */
  wave?: number;
}

/** A filled rectangle: a highlight, paragraph shading, a table cell. */
export interface DLRect {
  t: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
  /** `#rrggbb`. */
  color: string;
}

/** A clickable area: a web address, or a place in this document (the name
 *  of a `DLAnchor`). Drawn by nothing; a PDF annotation where links are
 *  allowed. */
export interface DLLink {
  t: "link";
  x: number;
  y: number;
  w: number;
  h: number;
  url?: string;
  to?: string;
  /** Tagged documents: its Link element. */
  s?: number;
}

/** A named place on a page that links and the outline can point at. */
export interface DLAnchor {
  t: "anchor";
  name: string;
  y: number;
}

export interface DLImage {
  t: "image";
  x: number;
  y: number;
  w: number;
  h: number;
  ref: string;
  /** The scene break's own picture (the book layout sets it, under a
   *  chapter's title as much as between scenes): a decoration, not a
   *  photograph — on a dark ground it is drawn inverted, as a typed
   *  ornament takes the ground's ink there. */
  ornament?: boolean;
  /** Documents: how round its corners are, a percentage of its shorter
   *  side (50: a circle, or an oval for a picture that isn't square). */
  round?: number;
  /** Documents: a line round it, inside its own size (`#rrggbb`, points). */
  border?: { w: number; color: string };
  /** The part of the picture shown (what is taken off its left, top, right
   *  and bottom, upright, as parts) and a quarter turn clockwise: the box is
   *  that part, turned (editor/schema/sanitize.ts `viewMatrix`). Absent: all
   *  of it, upright. */
  crop?: [number, number, number, number];
  rot?: 90 | 180 | 270;
  /** Tagged documents: its Figure element. */
  s?: number;
}

export type DLItem = DLText | DLRule | DLImage | DLRect | DLLink | DLAnchor;

export type PageRole =
  | "half-title"
  | "also-by"
  | "title"
  | "copyright"
  | "dedication"
  | "epigraph"
  | "toc"
  | "opener"
  | "part"
  | "body"
  | "blank"
  | "back"
  /** A picture alone, facing a chapter's first page. */
  | "art";

/** The bleed printers ask for, in points (0.125 in). A chapter's art is
 *  laid out this far past the page's outer edges whether or not a file
 *  has bleed: without it the page cuts it off. */
export const BLEED_PT = 9;

export interface DLPage {
  /** Physical page number (1-based). */
  n: number;
  /** The printed page number ("iv", "12"), or null when none is shown. */
  folio: string | null;
  side: "recto" | "verso";
  role: PageRole;
  /** Index into DisplayList.sections, or -1 for generated pages. */
  section: number;
  items: DLItem[];
  /** This page's size in points, when it isn't the document's `trim` (a
   *  landscape section). */
  size?: { w: number; h: number };
}

export interface DLSection {
  id: string;
  title: string;
  /** Index of its first page. */
  firstPage: number;
  folio: string;
  level: number;
}

/** Where a page begins in the editor's document: before a block (`pos` is
 *  the block's position), or inside a paragraph's text. */
export interface PageStart {
  pos: number;
  inline: boolean;
  /** A page that begins inside a table's row, cut across pages: the other
   *  cells of the row go on at these places too. */
  also?: { pos: number; inline: boolean }[];
}

/** A line of a header or footer as a page shows it (its fields filled). */
export interface BandLine {
  a?: "center" | "right";
  runs: { t: string; b?: true; i?: true; u?: true }[];
}

export interface PageBands {
  /** The header's set and part, and the footer's. */
  h: [set: string, part: string];
  f: [set: string, part: string];
  /** Their lines, where they have any (a tab goes to the middle, the next
   *  one to the right). */
  hl?: BandLine[];
  fl?: BandLine[];
  /** How much lower the text starts than the top margin, and how much
   *  higher it ends than the bottom margin. */
  top: number;
  bot: number;
}

export interface DisplayList {
  trim: { w: number; h: number };
  faces: FaceRef[];
  pages: DLPage[];
  sections: DLSection[];
  meta: { title: string; author: string; subject: string; lang: string; /** Words to find it by, as typed. */ keywords?: string };
  warnings: Warning[];
  /** Inside margin used (inches), for the inspector. */
  insideMargin: number;
  /** Documents: for each page, where its text begins in the editor's
   *  document (null where that can't be said — a page of footnotes run
   *  over, a table row cut in two), and how tall its text area is, pt. */
  starts?: (PageStart | null)[];
  bodyH?: number[];
  /** Each page's header and footer, for the screen. */
  bands?: PageBands[];
  /** The size they are set in, and how far they stand from the paper's
   *  edges, pt. */
  hf?: { size: number; hd: number; fd: number };
  /** Documents whose footnotes start again on each page: every note's label
   *  as set (all of them, in the order cited). */
  noteLabels?: string[];
  /** Documents: each page's header and footer. Which they are (a set and
   *  a part, see apps/documents/headers.ts), and how far a header or a
   *  footer taller than its margin pushed the text in, pt. */
  /** Documents, when asked for: the structure the items' `s` point into. */
  struct?: StructNode[];
}
