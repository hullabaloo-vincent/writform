/**
 * Comments between this app and Word. In a Word file a comment sits on a
 * range of the text. Here a thread is anchored to the document by Yjs
 * positions and kept apart from it. What joins the two is the place of the
 * commented words in the text itself: how many characters of text come
 * before them.
 *
 * - The Word reader marks the text nodes a comment covers with a key of
 *   its own (`wfc`, the comment ids). `liftComments` takes the keys off
 *   again and says where each comment's words are.
 * - Those places are checked against the text once the import has done
 *   everything else to it (`locate`), so a comment is never set on other
 *   words: it is found again by the words themselves, or it goes without
 *   a place.
 * - The Word writer goes the other way: `tagSpans` marks the text nodes of
 *   each thread's range, and the writer sets Word's range marks around
 *   them.
 *
 * The key is not a mark and no schema knows it, so one that slipped
 * through would be dropped where the content is parsed.
 *
 * No DOM: this runs in workers and in Node as well as the page.
 */

import type { JSONContent } from "@tiptap/core";

/** The key on a text node: the ids of the comments that cover it, in
 *  order, with a space between. */
export const COMMENT_KEY = "wfc";

/** How much of the words, and of what stands before them, is remembered. */
const PROBE = 40;

/** One comment as a Word file has it. */
export interface WordNote {
  author: string;
  /** When, by the writer's own clock, to the minute: `2026-03-04T15:15`
   *  (empty when the file doesn't say). */
  when: string;
  text: string;
}

/** Where a comment's words are: characters of text before them and before
 *  their end, the words at each end, and what stood before them. */
export interface Span {
  start: number;
  end: number;
  head: string;
  tail: string;
  before: string;
}

/** A comment with its replies. */
export interface WordThread {
  span: Span | null;
  resolved: boolean;
  notes: WordNote[];
}

/** All of a document's text, nothing between its blocks. */
export function streamOf(doc: JSONContent): string {
  const parts: string[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === "text") parts.push(node.text ?? "");
    else node.content?.forEach(walk);
  };
  walk(doc);
  return parts.join("");
}

const idsOf = (node: JSONContent): string[] => {
  const raw = node[COMMENT_KEY];
  return typeof raw === "string" && raw ? raw.split(" ") : [];
};

/** A span of the text, with the words to find it by. */
export function spanAt(stream: string, start: number, end: number): Span {
  const size = Math.min(PROBE, end - start);
  return { start, end, head: stream.slice(start, start + size), tail: stream.slice(end - size, end), before: stream.slice(Math.max(0, start - PROBE), start) };
}

/**
 * Take the comment keys off the content. Returns the content without them
 * and where each comment's words are (a comment on several pieces of text
 * covers from the first to the last).
 */
export function liftComments(doc: JSONContent): { content: JSONContent; spans: Map<string, Span> } {
  const reach = new Map<string, [number, number]>();
  let at = 0;
  const walk = (node: JSONContent): JSONContent => {
    if (node.type === "text") {
      const len = (node.text ?? "").length;
      const ids = idsOf(node);
      for (const id of ids) {
        const was = reach.get(id);
        if (was) was[1] = at + len;
        else reach.set(id, [at, at + len]);
      }
      at += len;
      if (!(COMMENT_KEY in node)) return node;
      const bare = { ...node };
      delete bare[COMMENT_KEY];
      return bare;
    }
    if (!node.content) return node;
    let same = true;
    const content: JSONContent[] = [];
    let cut = false;
    for (const kid of node.content) {
      const next = walk(kid);
      if (next !== kid) same = false;
      // Text that was only apart for a comment's sake is one piece again.
      const prev = content[content.length - 1];
      const wasCut = kid.type === "text" && COMMENT_KEY in kid;
      if (prev?.type === "text" && next.type === "text" && (cut || wasCut) && JSON.stringify(prev.marks ?? []) === JSON.stringify(next.marks ?? [])) {
        content[content.length - 1] = { ...prev, text: (prev.text ?? "") + (next.text ?? "") };
        same = false;
      } else content.push(next);
      cut = wasCut;
    }
    return same ? node : { ...node, content };
  };
  const content = walk(doc);
  const spans = new Map<string, Span>();
  if (reach.size) {
    const stream = streamOf(content);
    for (const [id, [start, end]] of reach) if (end > start) spans.set(id, spanAt(stream, start, end));
  }
  return { content, spans };
}

/**
 * Mark the text nodes each range covers with its id, cutting a node in two
 * where a range starts or ends inside it. Ranges are in characters of text
 * (see `streamOf`). The opposite of `liftComments`.
 */
export function tagSpans(doc: JSONContent, ranges: { id: string; start: number; end: number }[]): JSONContent {
  const live = ranges.filter((r) => r.end > r.start && !/\s/.test(r.id) && r.id !== "");
  if (!live.length) return doc;
  const cuts = [...new Set(live.flatMap((r) => [r.start, r.end]))].sort((a, b) => a - b);
  let at = 0;
  let cut = 0;
  const pieces = (node: JSONContent): JSONContent[] => {
    const text = node.text ?? "";
    const from = at;
    const to = at + text.length;
    at = to;
    while (cut < cuts.length && cuts[cut] <= from) cut += 1;
    const edges = [from];
    for (let k = cut; k < cuts.length && cuts[k] < to; k += 1) edges.push(cuts[k]);
    edges.push(to);
    const out: JSONContent[] = [];
    for (let k = 0; k + 1 < edges.length; k += 1) {
      const a = edges[k];
      const b = edges[k + 1];
      if (b <= a) continue;
      const ids = live.filter((r) => r.start <= a && r.end >= b).map((r) => r.id);
      const piece: JSONContent = edges.length === 2 && !ids.length ? node : { ...node, text: text.slice(a - from, b - from) };
      if (ids.length) piece[COMMENT_KEY] = [...new Set(ids)].sort().join(" ");
      out.push(piece);
    }
    return out.length ? out : [node];
  };
  const walk = (node: JSONContent): JSONContent => {
    if (!node.content) return node;
    let same = true;
    const content: JSONContent[] = [];
    for (const kid of node.content) {
      if (kid.type === "text") {
        const cutUp = pieces(kid);
        if (cutUp.length !== 1 || cutUp[0] !== kid) same = false;
        content.push(...cutUp);
      } else {
        const next = walk(kid);
        if (next !== kid) same = false;
        content.push(next);
      }
    }
    return same ? node : { ...node, content };
  };
  return walk(doc);
}

/** Every place `probe` stands in the text (not more than a few thousand). */
function places(stream: string, probe: string): number[] {
  const out: number[] = [];
  if (!probe) return out;
  for (let at = stream.indexOf(probe); at >= 0 && out.length < 4000; at = stream.indexOf(probe, at + 1)) out.push(at);
  return out;
}

/** How much of `before` stands right before `at`. */
function lead(stream: string, at: number, before: string): number {
  let n = 0;
  while (n < before.length && n < at && stream[at - 1 - n] === before[before.length - 1 - n]) n += 1;
  return n;
}

/** Words this short are found again only by what stands before them. */
const SURE = 8;

/**
 * Where a span's words are in the text as it is now: where they were when
 * nothing moved, else the nearest place the same words stand (told apart
 * by what stood before them). Null when they can't be found for certain:
 * a comment is better off without a place than on the wrong words.
 */
export function locate(stream: string, span: Span): { start: number; end: number } | null {
  const size = span.end - span.start;
  if (size <= 0 || !span.head || !span.tail) return null;
  if (span.end <= stream.length && stream.startsWith(span.head, span.start) && stream.startsWith(span.tail, span.end - span.tail.length)) {
    return { start: span.start, end: span.end };
  }
  const pick = (probe: string, want: number, before: string, least: number): number | null => {
    const found = places(stream, probe).filter((at) => at >= least);
    if (!found.length) return null;
    let best = found[0];
    let bestLead = -1;
    for (const at of found) {
      const led = lead(stream, at, before);
      if (led > bestLead || (led === bestLead && Math.abs(at - want) < Math.abs(best - want))) {
        best = at;
        bestLead = led;
      }
    }
    if (found.length > 1 && probe.length < SURE && bestLead < SURE) return null;
    return best;
  };
  const start = pick(span.head, span.start, span.before, 0);
  if (start === null) return null;
  if (size <= span.head.length) return { start, end: start + size };
  // The end: the same last words, nearest to as far on as they were.
  const tailAt = pick(span.tail, start + size - span.tail.length, "", start + span.head.length - span.tail.length);
  if (tailAt === null) return null;
  // (Short last words that stand in many places are only trusted where
  // they were.)
  if (span.tail.length < SURE && tailAt !== start + size - span.tail.length) return null;
  return { start, end: tailAt + span.tail.length };
}

// ---- who said it, and when

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WHEN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;
const pad = (n: number) => String(n).padStart(2, "0");

/** A date from a Word file, as the clock time it names. (Word writes the
 *  writer's own clock whatever zone the value claims.) */
export function whenOf(raw: string | undefined): string {
  const m = WHEN.exec((raw ?? "").trim());
  if (!m) return "";
  const [month, day, hour, minute] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
}

/** A moment as this device's clock shows it, and back. */
export function whenOfMs(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${String(d.getFullYear()).padStart(4, "0")}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function msOfWhen(when: string): number | null {
  const m = WHEN.exec(when);
  if (!m) return null;
  const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function spoken(when: string): string {
  const m = WHEN.exec(when);
  if (!m) return "";
  const hour = Number(m[4]);
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]} at ${hour % 12 || 12}:${m[5]} ${hour < 12 ? "AM" : "PM"}`;
}

const SPOKEN = "([A-Z][a-z]{2}) (\\d{1,2}), (\\d{4}) at (\\d{1,2}):(\\d{2}) (AM|PM)";
const BY_LINE = new RegExp(`^(.+?) in Word(?: on ${SPOKEN})?$`);
const DATE_LINE = new RegExp(`^Word comment from ${SPOKEN}$`);

function unspoken(m: (string | undefined)[], from: number): string {
  const month = MONTHS.indexOf(m[from] ?? "");
  if (month < 0) return "";
  const twelve = Number(m[from + 3]);
  const hour = (twelve % 12) + (m[from + 5] === "PM" ? 12 : 0);
  return whenOf(`${m[from + 2]}-${pad(month + 1)}-${pad(Number(m[from + 1]))}T${pad(hour)}:${m[from + 4]}`);
}

/** A name as one line of a reasonable length. */
const oneLine = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * The line a comment from Word starts with here: who wrote it there and
 * when. (Here a comment belongs to the account that made it, which is
 * whoever imported the file.) Empty when the file says neither.
 */
export function attribution(note: Pick<WordNote, "author" | "when">): string {
  const author = oneLine(note.author);
  const date = spoken(note.when);
  if (author) return date ? `${author} in Word on ${date}` : `${author} in Word`;
  return date ? `Word comment from ${date}` : "";
}

/** A comment's words as they are kept here: that line, then what it says. */
export function withAttribution(note: WordNote): string {
  const line = attribution(note);
  return line ? `${line}\n${note.text}` : note.text;
}

/** The other way: a comment that starts with such a line, taken apart.
 *  Null when it doesn't. */
export function readAttribution(content: string): WordNote | null {
  const cut = content.indexOf("\n");
  const first = cut < 0 ? content : content.slice(0, cut);
  const text = cut < 0 ? "" : content.slice(cut + 1);
  const dated = DATE_LINE.exec(first);
  if (dated) return { author: "", when: unspoken(dated, 1), text };
  const by = BY_LINE.exec(first);
  if (!by) return null;
  return { author: by[1], when: by[2] ? unspoken(by, 2) : "", text };
}

/** Text cut to at most so many bytes of UTF-8, between characters. */
export function clipBytes(text: string, bytes: number): string {
  let used = 0;
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (used + size > bytes) break;
    used += size;
    out += ch;
  }
  return out;
}
