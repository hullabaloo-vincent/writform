/**
 * Word counts that cost nothing per keystroke on a 100k-word book.
 * ProseMirror shares every unchanged node between successive states, so a
 * count cached per node object only re-counts the paragraphs that changed.
 */

import type { Node as PmNode } from "@tiptap/pm/model";

import { countWords } from "../../lib/wordCount";

const cache = new WeakMap<PmNode, number>();

/** Words someone has suggested deleting aren't counted: the count is of the
 *  text as it would stand. (Suggested insertions are.) */
const struck = (node: PmNode) => node.marks.some((m) => m.type.name === "deletion");

function nodeWords(node: PmNode): number {
  const hit = cache.get(node);
  if (hit !== undefined) return hit;
  let words: number;
  if (node.isTextblock) {
    // Leaves (line breaks, images) count as spaces: "end⏎start" is two
    // words. A note's own words aren't the text's: its number is a space.
    let text = "";
    node.forEach((child) => {
      text += child.isText && !struck(child) ? (child.text ?? "") : " ";
    });
    words = countWords(text);
  } else {
    words = 0;
    node.forEach((child) => {
      words += nodeWords(child);
    });
  }
  cache.set(node, words);
  return words;
}

/** Characters, counting the spaces and not. */
export interface CharCount {
  all: number;
  bare: number;
}

const charCache = new WeakMap<PmNode, CharCount>();

/** The characters of a piece of text as a reader would count them: a
 *  letter with its accent written after it, or a character outside the
 *  first plane, is one. Spaces are every kind of blank, tabs included. */
const inRange = (cp: number, from: number, to: number) => cp >= from && cp <= to;
/** A mark that sits on the letter before it, or a joiner: no character of its own. */
const silent = (cp: number) => inRange(cp, 0x300, 0x36f) || inRange(cp, 0x200b, 0x200d) || cp === 0x2060 || inRange(cp, 0xfe00, 0xfe0f) || cp === 0xfeff;

function textChars(text: string): CharCount {
  let all = 0;
  let bare = 0;
  for (const ch of text) {
    if (silent(ch.codePointAt(0) ?? 0)) continue;
    all += 1;
    if (!/\s/.test(ch)) bare += 1;
  }
  return { all, bare };
}

function nodeChars(node: PmNode): CharCount {
  const hit = charCache.get(node);
  if (hit) return hit;
  const sum: CharCount = { all: 0, bare: 0 };
  // (As with words: not what is suggested for deletion, nor a note's own
  // text. A line break or a picture is no character. Nor is the end of a
  // paragraph, as in Word.)
  node.forEach((child) => {
    const part = child.isText ? (struck(child) ? null : textChars(child.text ?? "")) : child.isLeaf || child.type.name === "footnote" ? null : nodeChars(child);
    if (!part) return;
    sum.all += part.all;
    sum.bare += part.bare;
  });
  charCache.set(node, sum);
  return sum;
}

/** Characters in a whole document (or any node). */
export function countDocChars(doc: PmNode): CharCount {
  return nodeChars(doc);
}

/** Characters in a selection, or null when it's just a cursor. */
export function countRangeChars(doc: PmNode, from: number, to: number): CharCount | null {
  if (to <= from) return null;
  let text = "";
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === "footnote") return false;
    if (node.isText && !struck(node)) text += (node.text ?? "").slice(Math.max(0, from - pos), Math.max(0, to - pos));
    return true;
  });
  return textChars(text);
}

/** Words in a whole document (or any node). */
export function countDocWords(doc: PmNode): number {
  return nodeWords(doc);
}

/** Words in a selection, or null when it's just a cursor. */
export function countRangeWords(doc: PmNode, from: number, to: number): number | null {
  if (to <= from) return null;
  // (As above: the text of the paragraphs, not of the notes they cite.)
  let text = "";
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === "footnote") {
      text += " ";
      return false;
    }
    if (node.isText) text += struck(node) ? " " : (node.text ?? "").slice(Math.max(0, from - pos), Math.max(0, to - pos));
    else if (node.isLeaf || node.isTextblock) text += " ";
    return true;
  });
  return countWords(text);
}
