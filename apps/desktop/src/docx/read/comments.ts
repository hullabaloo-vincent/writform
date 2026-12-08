/**
 * A Word file's comments: what each says (`word/comments.xml`), and which
 * answer which and which are done (`word/commentsExtended.xml`, which Word
 * and LibreOffice write and Google Docs does not).
 */

import { whenOf, type Span, type WordNote, type WordThread } from "../comments";
import type { XNode } from "../xml";

interface FileComment extends WordNote {
  id: string;
  /** The ids of its paragraphs: the extended part names a comment by its
   *  last one. */
  paras: string[];
}

/** What a comment says: its paragraphs, a line each. */
function said(comment: XNode): { text: string; paras: string[] } {
  const lines: string[] = [];
  const paras: string[] = [];
  const within = (node: XNode, line: string[]) => {
    for (const c of node.children) {
      if (c.name === "w:t") line.push(c.text);
      else if (c.name === "w:tab") line.push("\t");
      else if (c.name === "w:br" || c.name === "w:cr") line.push("\n");
      else if (c.name === "w:noBreakHyphen") line.push("-");
      // (Words struck out of a comment are not what it says.)
      else if (c.name !== "w:del" && c.name !== "w:moveFrom" && c.name !== "w:instrText") within(c, line);
    }
  };
  const blocks = (node: XNode) => {
    for (const c of node.children) {
      if (c.name === "w:p") {
        const line: string[] = [];
        within(c, line);
        lines.push(line.join(""));
        const id = c.attrs["w14:paraId"];
        if (id) paras.push(id.toUpperCase());
      } else blocks(c);
    }
  };
  blocks(comment);
  return { text: lines.join("\n").replace(/[ \t]+\n/g, "\n").trim(), paras };
}

export class FileComments {
  private list: FileComment[] = [];
  /** By a paragraph id: the comment it answers, and whether it is done. */
  private extended = new Map<string, { parent: string | null; done: boolean }>();
  /** Whether the file says which comment answers which. */
  private threaded = false;

  constructor(part: XNode | null, extended: XNode | null) {
    const walk = (node: XNode) => {
      for (const c of node.children) {
        if (c.name === "w:comment") {
          const id = c.attrs["w:id"];
          if (id === undefined || /\s/.test(id) || id === "") continue;
          this.list.push({ id, author: (c.attrs["w:author"] ?? "").trim(), when: whenOf(c.attrs["w:date"]), ...said(c) });
        } else walk(c);
      }
    };
    if (part) walk(part);
    const more = (node: XNode) => {
      for (const c of node.children) {
        const id = c.attrs["w15:paraId"];
        if (c.name === "w15:commentEx" && id) {
          this.threaded = true;
          const done = c.attrs["w15:done"];
          this.extended.set(id.toUpperCase(), { parent: c.attrs["w15:paraIdParent"]?.toUpperCase() ?? null, done: done === "1" || done === "true" });
        } else more(c);
      }
    };
    if (extended) more(extended);
  }

  /** The ids the text may be marked with. */
  ids(): Set<string> {
    return new Set(this.list.map((c) => c.id));
  }

  /** The comments as threads, given where the words of each were found. */
  threads(spans: Map<string, Span>): WordThread[] {
    const root = new Map<FileComment, FileComment>();
    const done = new Set<FileComment>();
    if (this.threaded) {
      const byPara = new Map<string, FileComment>();
      for (const c of this.list) for (const p of c.paras) byPara.set(p, c);
      const parentOf = (c: FileComment): FileComment | null => {
        for (const p of c.paras) {
          const ex = this.extended.get(p);
          if (ex?.done) done.add(c);
          const parent = ex?.parent ? byPara.get(ex.parent) : undefined;
          if (parent && parent !== c) return parent;
        }
        return null;
      };
      const parents = new Map<FileComment, FileComment | null>();
      for (const c of this.list) parents.set(c, parentOf(c));
      for (const c of this.list) {
        let top = c;
        // (A file that says a comment answers itself, in a ring, is not followed round.)
        for (let hops = 0; hops < 50; hops += 1) {
          const up = parents.get(top);
          if (!up) break;
          top = up;
        }
        root.set(c, top);
      }
    } else {
      // Nothing says which answers which: comments on the very same words
      // are one conversation.
      const first = new Map<string, FileComment>();
      for (const c of this.list) {
        const span = spans.get(c.id);
        const key = span ? `${span.start}:${span.end}` : null;
        const top = key === null ? c : (first.get(key) ?? c);
        if (key !== null && top === c) first.set(key, c);
        root.set(c, top);
      }
    }
    const grouped = new Map<FileComment, FileComment[]>();
    for (const c of this.list) {
      const top = root.get(c) ?? c;
      const group = grouped.get(top);
      if (group) group.push(c);
      else grouped.set(top, [c]);
    }
    const out: WordThread[] = [];
    for (const [top, group] of grouped) {
      // The one answered comes first, the answers after it as they came.
      const order = new Map(group.map((c, i) => [c, i]));
      const replies = group.filter((c) => c !== top).sort((a, b) => (a.when && b.when && a.when !== b.when ? (a.when < b.when ? -1 : 1) : order.get(a)! - order.get(b)!));
      const lead = this.threaded ? [top, ...replies] : [top, ...replies].sort((a, b) => (a.when && b.when && a.when !== b.when ? (a.when < b.when ? -1 : 1) : order.get(a)! - order.get(b)!));
      const notes = lead.filter((c) => c.text).map((c) => ({ author: c.author, when: c.when, text: c.text }));
      if (!notes.length) continue;
      const placed = lead.map((c) => spans.get(c.id)).find((s) => s);
      out.push({ span: placed ?? null, resolved: done.has(top), notes });
    }
    return out;
  }
}
