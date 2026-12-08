/**
 * Comments on their way between a Word file and a document's threads.
 *
 * Coming in: the reader says where each comment's words are in the text
 * (docx/comments.ts). Here those places become the Yjs positions a thread
 * is anchored by, on the very Yjs document the import seeds, and the
 * threads are stored (on this device in one write, on a server one request
 * at a time).
 *
 * Going out: a thread's range in the open editor becomes a place in the
 * text again, for the Word writer.
 */

import { absolutePositionToRelativePosition } from "@tiptap/y-tiptap";
import type { Node as PmNode } from "@tiptap/pm/model";
import * as Y from "yjs";

import { clipBytes, locate, msOfWhen, readAttribution, whenOfMs, withAttribution, type WordNote, type WordThread } from "../../docx/comments";
import type { DocxComment } from "../../docx/write";
import { documentsApi } from "./api";
import { b64encode } from "./collab";
import { writeLocalThreads, type LocalThread } from "./feedbackLocal";

/** What a server keeps of a comment, and of the words it is on (bytes). */
const MAX_CONTENT_BYTES = 4000;
const MAX_EXCERPT_BYTES = 500;
const MAX_EXCERPT_CHARS = 300;

/** A thread ready to store: anchored where its words are, or on none. */
export interface SeededThread {
  anchor_b64: string | null;
  head_b64: string | null;
  excerpt: string | null;
  resolved: boolean;
  notes: WordNote[];
}

/** Every piece of text in a document: where it is, and how much text
 *  comes before it. */
function textPlaces(doc: PmNode): { pos: number; off: number; len: number }[] {
  const out: { pos: number; off: number; len: number }[] = [];
  let off = 0;
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const len = node.text?.length ?? 0;
    out.push({ pos, off, len });
    off += len;
    return false;
  });
  return out;
}

/** The document position of a place in the text: where the character there
 *  starts (`edge` "start"), or where the one before it ends. */
function posOf(places: { pos: number; off: number; len: number }[], at: number, edge: "start" | "end"): number | null {
  let lo = 0;
  let hi = places.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = places[mid];
    const inside = edge === "start" ? at >= p.off && at < p.off + p.len : at > p.off && at <= p.off + p.len;
    if (inside) return p.pos + (at - p.off);
    if (at < p.off || (edge === "end" && at === p.off)) hi = mid - 1;
    else lo = mid + 1;
  }
  return null;
}

/** How many characters of text come before a document position. */
function offsetOf(places: { pos: number; off: number; len: number }[], pos: number): number {
  let lo = 0;
  let hi = places.length - 1;
  let before = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = places[mid];
    if (pos < p.pos) hi = mid - 1;
    else {
      before = p.off + Math.min(p.len, pos - p.pos);
      lo = mid + 1;
    }
  }
  return before;
}

const streamOfNode = (doc: PmNode, places: { pos: number; len: number }[]): string => places.map((p) => doc.textBetween(p.pos, p.pos + p.len)).join("");

/**
 * Anchor a file's comments on the document being seeded. `doc` is the
 * content as it will be stored, `fragment` the Yjs copy of it and
 * `mapping` what the conversion left behind (which Yjs piece is which
 * node). A comment whose words can't be found for certain has no anchor.
 */
export function seedAnchors(doc: PmNode, fragment: Y.XmlFragment, mapping: Map<unknown, unknown>, threads: WordThread[]): SeededThread[] {
  if (!threads.length) return [];
  const places = textPlaces(doc);
  const stream = streamOfNode(doc, places);
  return threads.map((thread) => {
    const loose: SeededThread = { anchor_b64: null, head_b64: null, excerpt: thread.span?.head ? clipBytes(thread.span.head, MAX_EXCERPT_BYTES) : null, resolved: thread.resolved, notes: thread.notes };
    const found = thread.span ? locate(stream, thread.span) : null;
    if (!found) return loose;
    const from = posOf(places, found.start, "start");
    const to = posOf(places, found.end, "end");
    if (from === null || to === null || to <= from) return loose;
    try {
      const a = absolutePositionToRelativePosition(from, fragment as never, mapping as never);
      const h = absolutePositionToRelativePosition(to, fragment as never, mapping as never);
      if (!a || !h) return loose;
      return {
        anchor_b64: b64encode(Y.encodeRelativePosition(a)),
        head_b64: b64encode(Y.encodeRelativePosition(h)),
        excerpt: clipBytes(doc.textBetween(from, to, " ").slice(0, MAX_EXCERPT_CHARS), MAX_EXCERPT_BYTES),
        resolved: thread.resolved,
        notes: thread.notes,
      };
    } catch {
      return loose;
    }
  });
}

/** A comment as it is kept here: who wrote it in Word and when, then what
 *  it says, within what a server takes. */
export function storedContent(note: WordNote): string {
  const whole = withAttribution(note);
  const clipped = clipBytes(whole, MAX_CONTENT_BYTES);
  return clipped.length === whole.length ? whole : `${clipBytes(whole, MAX_CONTENT_BYTES - 4)}…`;
}

/** How many comments (replies too) a set of threads holds. */
export const countNotes = (threads: { notes: unknown[] }[]): number => threads.reduce((n, t) => n + t.notes.length, 0);

/** Keep a file's comments beside a new document on this device. */
export async function storeLocalComments(docId: string, threads: SeededThread[]): Promise<void> {
  if (!threads.length) return;
  const now = Date.now();
  const local: LocalThread[] = threads.map((thread, k) => {
    const times = thread.notes.map((note, i) => msOfWhen(note.when) ?? now + k + i);
    return {
      id: crypto.randomUUID(),
      anchor_b64: thread.anchor_b64,
      head_b64: thread.head_b64,
      excerpt: thread.excerpt,
      resolved: thread.resolved,
      created_at: times[0] ?? now,
      messages: thread.notes.map((note, i) => ({ id: crypto.randomUUID(), content: storedContent(note), created_at: times[i] })),
    };
  });
  await writeLocalThreads(docId, local);
}

/** How many threads are sent to a server at once. */
const AT_ONCE = 4;

/**
 * Store a file's comments as threads of a new server document. One that
 * the server won't take (after a second try) is left out. Returns how many
 * comments were kept and how many were not.
 */
export async function storeServerComments(docId: number, threads: SeededThread[]): Promise<{ kept: number; lost: number }> {
  let kept = 0;
  let lost = 0;
  const twice = async <T>(send: () => Promise<T>): Promise<T> => {
    try {
      return await send();
    } catch {
      return await send();
    }
  };
  const one = async (thread: SeededThread) => {
    const [first, ...replies] = thread.notes;
    if (!first) return;
    let id: number;
    try {
      id = (await twice(() => documentsApi.createThread(docId, { content: storedContent(first), anchor_b64: thread.anchor_b64, head_b64: thread.head_b64, excerpt: thread.excerpt }))).id;
      kept += 1;
    } catch {
      lost += thread.notes.length;
      return;
    }
    // (Replies one after another: their order is the conversation.)
    for (const reply of replies) {
      try {
        await twice(() => documentsApi.replyThread(id, storedContent(reply)));
        kept += 1;
      } catch {
        lost += 1;
      }
    }
    if (thread.resolved) await twice(() => documentsApi.setThreadResolved(id, true)).catch(() => {});
  };
  let next = 0;
  const worker = async () => {
    while (next < threads.length) {
      const thread = threads[next];
      next += 1;
      await one(thread);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, threads.length) }, worker));
  return { kept, lost };
}

/** What the import note says of the file's comments. */
export function commentsNote(kept: number, lost: number, loose: number): string[] {
  const out: string[] = [];
  if (kept) out.push(`${kept} comment${kept === 1 ? "" : "s"} kept${loose ? ` (${loose} without ${loose === 1 ? "its" : "their"} place in the text)` : ""}`);
  if (lost) out.push(`${lost} comment${lost === 1 ? "" : "s"} couldn't be stored`);
  return out;
}

// ---- going out

/** A thread as an editor has it, from a server or from this device. */
export interface ThreadToWrite {
  /** Where its words are in the open document, when they still are. */
  range: { from: number; to: number } | null;
  resolved: boolean;
  messages: { content: string; created_at: number; author?: string }[];
}

/**
 * Threads as the Word writer takes them. A comment that came from Word
 * goes back under the name and time it had there. Any other is by whoever
 * wrote it here (`me` for a note on this device).
 */
export function commentsForWord(doc: PmNode, threads: ThreadToWrite[], me: string): DocxComment[] {
  const places = textPlaces(doc);
  return threads
    .filter((t) => t.messages.length)
    .map((thread) => {
      const start = thread.range ? offsetOf(places, thread.range.from) : 0;
      const end = thread.range ? offsetOf(places, thread.range.to) : 0;
      return {
        range: end > start ? { start, end } : null,
        resolved: thread.resolved,
        notes: thread.messages.map((m) => readAttribution(m.content) ?? { author: m.author ?? me, when: whenOfMs(m.created_at), text: m.content }),
      };
    });
}
