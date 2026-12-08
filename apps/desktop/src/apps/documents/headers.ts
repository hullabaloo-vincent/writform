/**
 * Headers and footers as small documents of their own: several lines, each
 * left, centered or right, with bold, italic and underlined words, tabs
 * (the middle and the right of the page, as Word's header style has them)
 * and the same fields a one-line header has (`{page}`, `{pages}`,
 * `{title}`, `{author}`, `{date}`).
 *
 * WHERE THEY ARE KEPT. In the document's settings, a key each:
 * `hf.<set>.<part>`, the value a JSON string. A SET is one header and
 * footer design. Set `0` is the document's. A section can name another
 * (`hdr:<set>` and `ftr:<set>` in its `sect` string, see sanitize.ts) and
 * a section that names none has the one before it. A PART is which pages
 * of the set: `h` and `f` every page, `h1` and `f1` the first page, `he`
 * and `fe` even pages.
 *
 * OLDER APPS know only the eighteen one-line slots (`hL` … `feR`). So set
 * 0 keeps them filled with a one-line stand-in of each part, and each part
 * remembers the stand-in it wrote (`fb`). While the slots still say that,
 * the part stands. Once they say anything else an older app has changed
 * them, and its words win: no clocks are compared. Other sets have no
 * slots, and an older app prints the document's header in their sections.
 *
 * No DOM and nothing imported but types: the page layout reads these in a
 * worker.
 */

import type { DocSettings, SlotKey } from "./docSettings";

export const HF_PARTS = ["h", "h1", "he", "f", "f1", "fe"] as const;
export type HfPart = (typeof HF_PARTS)[number];

/** The most a part may hold: characters of its stored value, lines, and
 *  characters on a line. */
export const HF_MAX = 12000;
export const HF_LINES_MAX = 12;
export const HF_LINE_MAX = 400;

/** The document's own set. */
export const HF_DOC_SET = "0";
const SET_ID = /^[a-z0-9]{1,8}$/;
export const hfSetId = (v: unknown): string | null => (typeof v === "string" && SET_ID.test(v) ? v : null);

export interface HfRun {
  /** Words, with fields as `{page}` and tabs as tabs. */
  t: string;
  b?: true;
  i?: true;
  u?: true;
}

export type HfAlign = "left" | "center" | "right";

export interface HfLine {
  /** Left when unsaid. */
  a?: "center" | "right";
  runs: HfRun[];
}

export interface HfDoc {
  lines: HfLine[];
  /** Set 0: the one-line stand-in this part wrote to the old slots (left,
   *  center, right). */
  fb?: [string, string, string];
}

/** The settings key of a part, and the short form `DocSettings.hf` uses. */
export const hfKey = (set: string, part: HfPart): string => `hf.${set}.${part}`;
const KEY = /^hf\.([a-z0-9]{1,8})\.(h|h1|he|f|f1|fe)$/;
export function parseHfKey(key: string): { set: string; part: HfPart } | null {
  const m = KEY.exec(key);
  return m ? { set: m[1], part: m[2] as HfPart } : null;
}

/** A line's words with nothing a line can't hold. */
function cleanText(v: unknown): string {
  if (typeof v !== "string") return "";
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 9 || (c >= 0x20 && c !== 0x7f)) out += ch;
  }
  return out;
}

const sameLook = (a: HfRun, b: HfRun) => !!a.b === !!b.b && !!a.i === !!b.i && !!a.u === !!b.u;

/** Runs with equal neighbors joined, nothing empty, and no more than a
 *  line holds. */
function cleanRuns(raw: unknown): HfRun[] {
  const out: HfRun[] = [];
  let room = HF_LINE_MAX;
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!r || typeof r !== "object" || room <= 0) continue;
    const text = cleanText((r as HfRun).t).slice(0, room);
    if (!text) continue;
    room -= text.length;
    const run: HfRun = { t: text, ...((r as HfRun).b === true ? { b: true as const } : {}), ...((r as HfRun).i === true ? { i: true as const } : {}), ...((r as HfRun).u === true ? { u: true as const } : {}) };
    const prev = out[out.length - 1];
    if (prev && sameLook(prev, run)) prev.t += run.t;
    else out.push(run);
  }
  return out;
}

const slotText = (v: unknown): string => cleanText(v).replace(/\t/g, " ").slice(0, 200);

/** A part as it is to be used: only what a part may hold. */
export function cleanHf(doc: { lines?: unknown; fb?: unknown }): HfDoc {
  const lines: HfLine[] = [];
  for (const l of Array.isArray(doc.lines) ? doc.lines.slice(0, HF_LINES_MAX) : []) {
    if (!l || typeof l !== "object") continue;
    const a = (l as HfLine).a;
    lines.push({ ...(a === "center" || a === "right" ? { a } : {}), runs: cleanRuns((l as HfLine).runs) });
  }
  // (Empty lines at the end are no part of it. In the middle they are space.)
  while (lines.length && !lines[lines.length - 1].runs.length) lines.pop();
  const fb = Array.isArray(doc.fb) && doc.fb.length === 3 ? ([slotText(doc.fb[0]), slotText(doc.fb[1]), slotText(doc.fb[2])] as [string, string, string]) : null;
  return { lines, ...(fb ? { fb } : {}) };
}

/** A stored value read. Null when it isn't one. */
export function parseHf(raw: unknown): HfDoc | null {
  if (typeof raw !== "string" || raw.length > HF_MAX || raw[0] !== "{") return null;
  try {
    const v = JSON.parse(raw) as { lines?: unknown; fb?: unknown };
    if (!v || typeof v !== "object" || !Array.isArray(v.lines)) return null;
    return cleanHf(v);
  } catch {
    return null;
  }
}

export function encodeHf(doc: HfDoc): string {
  return JSON.stringify(cleanHf(doc));
}

export const hfText = (line: HfLine): string => line.runs.map((r) => r.t).join("");
export const hfEmpty = (doc: HfDoc | null): boolean => !doc || doc.lines.every((l) => !hfText(l).trim());

/**
 * A line's words by where they stand: one piece when it has no tab (set
 * the way the line says), else what is before the first tab at the left,
 * what follows it in the middle and what follows the second at the right.
 * (Further tabs are spaces.)
 */
export function hfPieces(line: HfLine): HfRun[][] {
  const pieces: HfRun[][] = [[]];
  for (const run of line.runs) {
    const parts = run.t.split("\t");
    parts.forEach((text, k) => {
      if (k > 0) {
        if (pieces.length < 3) pieces.push([]);
        else if (pieces[2].length) pieces[2].push({ ...run, t: " " });
      }
      if (text) pieces[pieces.length - 1].push({ ...run, t: text });
    });
  }
  return pieces;
}

/** The one line an older app prints for a part: left, center, right. */
export function standIn(doc: HfDoc): [string, string, string] {
  const line = doc.lines.find((l) => hfText(l).trim());
  if (!line) return ["", "", ""];
  const pieces = hfPieces(line).map((runs) => slotText(runs.map((r) => r.t).join("")).trim());
  if (pieces.length > 1) return [pieces[0] ?? "", pieces[1] ?? "", pieces[2] ?? ""];
  return line.a === "center" ? ["", pieces[0], ""] : line.a === "right" ? ["", "", pieces[0]] : [pieces[0], "", ""];
}

/** A one-line header as a part: the same words in the same places. */
export function hfFromSlots(left: string, center: string, right: string): HfDoc {
  const [l, c, r] = [left, center, right].map((s) => cleanText(s).replace(/\t/g, " "));
  if (!l.trim() && !c.trim() && !r.trim()) return { lines: [] };
  if (!c.trim() && !r.trim()) return { lines: [{ runs: [{ t: l }] }] };
  if (!l.trim() && !r.trim()) return { lines: [{ a: "center", runs: [{ t: c }] }] };
  if (!l.trim() && !c.trim()) return { lines: [{ a: "right", runs: [{ t: r }] }] };
  return { lines: [{ runs: [{ t: r.trim() ? `${l}\t${c}\t${r}` : `${l}\t${c}` }] }] };
}

/** The three old slots of a part of the document's set. */
export const slotKeysOf = (part: HfPart): [SlotKey, SlotKey, SlotKey] => {
  const band = part[0];
  const variant = part.slice(1);
  return [`${band}${variant}L` as SlotKey, `${band}${variant}C` as SlotKey, `${band}${variant}R` as SlotKey];
};

type Stored = Pick<DocSettings, "hf"> & Record<SlotKey, string>;

/**
 * The part a set has, when it has one that stands. For the document's set
 * that is while the old slots still hold the stand-in it wrote.
 */
export function hfOf(s: Stored, set: string, part: HfPart): HfDoc | null {
  const doc = parseHf(s.hf[`${set}.${part}`]);
  if (!doc) return null;
  if (set === HF_DOC_SET && doc.fb) {
    const keys = slotKeysOf(part);
    if (keys.some((key, k) => s[key].trim() !== doc.fb![k].trim())) return null;
  }
  return doc;
}

/** The part to show and to change: the one that stands, else (in the
 *  document's set) the old one-line header as a part. */
export function hfShown(s: Stored, set: string, part: HfPart): HfDoc {
  const own = hfOf(s, set, part);
  if (own) return own;
  if (set !== HF_DOC_SET) return { lines: [] };
  const [l, c, r] = slotKeysOf(part);
  return hfFromSlots(s[l], s[c], s[r]);
}

/**
 * What to write to the settings for a part: its value and, for the
 * document's set, the stand-in in the three old slots. An empty part of
 * the document's set is no key at all (the empty slots say it).
 */
export function hfPatch(set: string, part: HfPart, doc: HfDoc): Record<string, string | null> {
  const clean = cleanHf({ lines: doc.lines });
  if (set !== HF_DOC_SET) return { [hfKey(set, part)]: encodeHf(clean) };
  const fb = standIn(clean);
  const keys = slotKeysOf(part);
  return {
    [hfKey(set, part)]: clean.lines.length ? encodeHf({ ...clean, fb }) : null,
    [keys[0]]: fb[0],
    [keys[1]]: fb[1],
    [keys[2]]: fb[2],
  };
}

// ---- which pages have which

/** What a section says of its header and footer (see `parseSection`). */
export interface SectionHf {
  hdr?: string;
  ftr?: string;
  first?: boolean;
}

export interface SectionBands {
  /** The set its header is from, and its footer. */
  hdr: string;
  ftr: string;
  /** Its first page has a header and footer of its own. */
  first: boolean;
}

/**
 * Each section's header and footer: its own where it names one, else the
 * section before's (the first: the document's). The document's first page
 * is the first section's, so "different first page" there is the
 * document's setting.
 */
export function headerPlan(sections: (SectionHf | null)[], s: Pick<DocSettings, "hfFirst">): SectionBands[] {
  const out: SectionBands[] = [];
  let hdr = HF_DOC_SET;
  let ftr = HF_DOC_SET;
  sections.forEach((sect, k) => {
    hdr = hfSetId(sect?.hdr) ?? hdr;
    ftr = hfSetId(sect?.ftr) ?? ftr;
    out.push({ hdr, ftr, first: k === 0 ? s.hfFirst : sect?.first === true });
  });
  if (!out.length) out.push({ hdr, ftr, first: s.hfFirst });
  return out;
}

/** Which part a page shows: the first page's, even pages', or every page's. */
export function partFor(band: "h" | "f", firstOfSection: boolean, bands: Pick<SectionBands, "first">, s: Pick<DocSettings, "hfEven">, pageNumber: number): HfPart {
  if (firstOfSection && bands.first) return `${band}1` as HfPart;
  if (s.hfEven && pageNumber % 2 === 0) return `${band}e` as HfPart;
  return band;
}

/** A set id no section and no stored part uses yet. */
export function newSetId(used: Iterable<string>): string {
  const taken = new Set(used);
  for (let n = 1; n < 100000; n += 1) {
    const id = n.toString(36);
    if (id !== HF_DOC_SET && !taken.has(id)) return id;
  }
  return "zz";
}
