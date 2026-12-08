/**
 * Pictures pasted into the text and dropped onto it.
 *
 * A picture is stored first (on the document's server, or on this device)
 * and only then becomes part of the document. While it is being stored a
 * dimmed preview stands where it will go. That preview is a decoration: it
 * is never in the document, so nothing half done is saved or sent to anyone.
 *
 * Three ways in:
 *  - picture files on the clipboard (a screenshot, a picture copied in
 *    another program, a file copied in the system's file manager);
 *  - picture files dropped on the text (the desktop app is handed paths
 *    instead of the drop itself: see `usePictureDrop`, which ends up in
 *    `insertPictures` too);
 *  - pictures named in pasted HTML. One written into the HTML itself (a
 *    `data:` address) is stored like a file. One on the web is fetched and
 *    stored, so the document doesn't depend on someone else's site. One
 *    that can't be fetched is left out, and the writer is told how many.
 */

import { Extension } from "@tiptap/core";
import { Fragment, Slice, type Node as PmNode, type NodeType } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { dropPoint } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";

import { isCmdError, localDocMediaId, normalizeAttachmentSrc } from "../../lib/backend";
import { looksLikePicture } from "../../lib/pictureFile";
import type { ImageUploader } from "../../lib/upload";
import { toast } from "../../platform/toast";

export interface PictureDropOptions {
  /** Where a picture goes (it is made ready first: see lib/pictureFile). */
  upload: ImageUploader | null;
  /** A picture on the web, fetched. */
  fetchPicture: (url: string) => Promise<Blob>;
  /** What the writer is told when something can't be added. */
  notify: (message: string, kind?: "info" | "error") => void;
}

/** What a waiting picture is made from. */
type Source = { file: File } | { data: string } | { url: string } | { none: true };

interface Pending {
  id: number;
  pos: number;
  from: Source;
  /** The pictures of one paste or drop are told about together. */
  batch: number;
}

interface DropState {
  items: Pending[];
  /** Where a file held over the text would land. */
  over: number | null;
}

type Meta = { add: Pending[] } | { done: number } | { over: number | null };

export const pictureDropKey = new PluginKey<DropState>("wf-picture-drop");

/** Set on the step that puts a stored picture in: it is the app finishing
 *  an earlier paste or drop, not something the writer did next. */
export const PICTURE_PLACED = "wf-picture-placed";

export const NOT_A_PICTURE = "Only pictures can be dropped into the text. To bring in a document, drop it on the list of documents.";

let nextId = 1;
let nextBatch = 1;

// ------------------------------------------------------------------ addresses

/** Pictures written into pasted HTML, kept aside until they are stored
 *  (the HTML that is parsed names them by number). */
const stash = new Map<string, string>();
const PENDING = "wf-pending:";

/** Pasted HTML with each picture it carries inside itself set aside. */
export function stashInlinePictures(html: string): string {
  if (!html || html.indexOf("data:image/") < 0) return html;
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    tag.replace(/(\bsrc\s*=\s*)(["'])(data:image\/[^"']*)\2/i, (_all, lead: string, quote: string, data: string) => {
      const name = `${PENDING}${nextId++}`;
      stash.set(name, data);
      // (Nothing waits here for long: a paste is parsed at once.)
      setTimeout(() => stash.delete(name), 60_000);
      return `${lead}${quote}${name}${quote}`;
    }),
  );
}

/** A picture this app stored: an attachment, or one kept on this device. */
function isStored(src: string): boolean {
  return normalizeAttachmentSrc(src) !== src || /^writform-att:/i.test(src) || /^https?:\/\/writform-att\.localhost\//i.test(src) || /^\/api\/v1\/attachments\/\d+/.test(src) || localDocMediaId(src) !== null;
}

function sourceOf(src: string): Source | null {
  if (isStored(src)) return null;
  if (src.startsWith(PENDING)) {
    const data = stash.get(src);
    stash.delete(src);
    return data ? { data } : { none: true };
  }
  if (/^https?:\/\//i.test(src)) return { url: src };
  if (/^\/\//.test(src)) return { url: `https:${src}` };
  // A file on the computer it was copied on, or a page's own scratch: out of reach.
  return { none: true };
}

function dataToBlob(data: string): Blob {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),/.exec(data);
  if (!m) throw new Error("bad data address");
  const body = data.slice(m[0].length);
  if (/;base64/i.test(m[2])) {
    const binary = atob(body.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
  }
  return new Blob([decodeURIComponent(body)], { type: m[1] });
}

const FETCH_LIMIT = 64 * 1024 * 1024;

/** A picture on the web, as the webview may read it. */
export async function fetchPicture(url: string): Promise<Blob> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 20_000);
  try {
    const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: stop.signal });
    if (!res.ok) throw new Error(`fetch failed (${res.status})`);
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > FETCH_LIMIT) throw new Error("not a picture that can be kept");
    return blob;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ placing

/** Where a block of this kind goes for a drop at `pos`: between the blocks
 *  nearest to it. */
function dropPlace(doc: PmNode, pos: number, type: NodeType): number {
  const at = Math.max(0, Math.min(pos, doc.content.size));
  try {
    const node = type.createAndFill();
    const found = node ? dropPoint(doc, at, new Slice(Fragment.from(node), 0, 0)) : null;
    return found ?? at;
  } catch {
    return at;
  }
}

/** Put a picture at `pos`. An empty paragraph gives way to it, the start or
 *  the end of a paragraph puts it before or after, and the middle of one
 *  splits the paragraph around it (as the Picture button does). */
export function placePicture(tr: Transaction, pos: number, node: PmNode): void {
  const at = Math.max(0, Math.min(pos, tr.doc.content.size));
  const $pos = tr.doc.resolve(at);
  const parent = $pos.parent;
  if (parent.isTextblock && $pos.depth > 0) {
    const d = $pos.depth;
    const holder = $pos.node(d - 1);
    const index = $pos.index(d - 1);
    if (parent.content.size === 0 && holder.canReplaceWith(index, index + 1, node.type)) {
      tr.replaceWith($pos.before(d), $pos.after(d), node);
      return;
    }
    if ($pos.parentOffset === 0 && holder.canReplaceWith(index, index, node.type)) {
      tr.insert($pos.before(d), node);
      return;
    }
    if ($pos.parentOffset === parent.content.size && holder.canReplaceWith(index + 1, index + 1, node.type)) {
      tr.insert($pos.after(d), node);
      return;
    }
  }
  tr.replaceWith(at, at, node);
}

// ------------------------------------------------------------------ the plugin

interface YSync {
  doc: { on: (name: string, f: () => void) => void; off: (name: string, f: () => void) => void };
  type: unknown;
  binding: { mapping: unknown } | null;
}
const ySync = (state: EditorState): YSync | null => (ySyncPluginKey.getState(state) as YSync | undefined) ?? null;

function holderFor(item: Pending, previews: Map<number, string>): HTMLElement {
  const el = document.createElement("span");
  el.className = "wf-pic-pending";
  el.setAttribute("aria-label", "A picture being added");
  if ("file" in item.from) {
    let url = previews.get(item.id);
    if (!url && typeof URL.createObjectURL === "function") {
      url = URL.createObjectURL(item.from.file);
      previews.set(item.id, url);
    }
    if (url) {
      const img = document.createElement("img");
      img.alt = "";
      img.draggable = false;
      img.src = url;
      el.append(img);
      return el;
    }
  }
  el.classList.add("plain");
  el.textContent = "Adding the picture…";
  return el;
}

function dropLine(): HTMLElement {
  const el = document.createElement("span");
  el.className = "wf-pic-dropline";
  return el;
}

/** Pictures pasted and dropped: see the top of this file. */
export const PictureDrop = Extension.create<PictureDropOptions>({
  name: "pictureDrop",
  // Ahead of the clipboard's other readers: a picture is not their business.
  priority: 200,

  addOptions() {
    return { upload: null, fetchPicture, notify: (message, kind = "error") => toast(message, kind) };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    if (!options.upload) return [];
    const upload = options.upload;
    /** Where each waiting picture is, as Yjs tells places (see `apply`). */
    const rels = new Map<number, unknown>();
    const previews = new Map<number, string>();
    const batches = new Map<number, { left: number; failed: number; fromPage: boolean; said: Set<string> }>();

    const settle = (item: Pending, error: unknown) => {
      const batch = batches.get(item.batch);
      if (!batch) return;
      batch.left -= 1;
      if (error !== null) {
        batch.failed += 1;
        if (!batch.fromPage) {
          const message = isCmdError(error) ? error.message : "That picture couldn’t be added.";
          if (!batch.said.has(message)) {
            batch.said.add(message);
            options.notify(message);
          }
        }
      }
      if (batch.left > 0) return;
      batches.delete(item.batch);
      if (batch.fromPage && batch.failed > 0) {
        options.notify(
          batch.failed === 1
            ? "1 picture couldn’t be brought in with the paste. Save it to this device and drop it on the text."
            : `${batch.failed} pictures couldn’t be brought in with the paste. Save them to this device and drop them on the text.`,
        );
      }
    };

    const fileOf = async (from: Source): Promise<File> => {
      if ("file" in from) return from.file;
      if ("data" in from) return new File([dataToBlob(from.data)], "picture", {});
      if ("url" in from) {
        const blob = await options.fetchPicture(from.url);
        const name = /([^/?#]+)(?:[?#].*)?$/.exec(from.url)?.[1] ?? "picture";
        return new File([blob], name.slice(0, 80), { type: blob.type });
      }
      throw new Error("out of reach");
    };

    const store = async (view: EditorView, item: Pending) => {
      let error: unknown = null;
      try {
        const src = await upload(await fileOf(item.from));
        if (view.isDestroyed) return;
        const now = pictureDropKey.getState(view.state)?.items.find((it) => it.id === item.id);
        const type = view.state.schema.nodes.image;
        // What it was waiting in is gone (deleted, or undone): so is it.
        if (now && type) {
          const tr = view.state.tr;
          placePicture(tr, now.pos, type.create({ src }));
          view.dispatch(tr.setMeta(pictureDropKey, { done: item.id } satisfies Meta).setMeta(PICTURE_PLACED, true));
        }
      } catch (e) {
        error = e ?? new Error("failed");
        if (!view.isDestroyed && pictureDropKey.getState(view.state)?.items.some((it) => it.id === item.id)) {
          view.dispatch(view.state.tr.setMeta(pictureDropKey, { done: item.id } satisfies Meta));
        }
      } finally {
        const url = previews.get(item.id);
        if (url) URL.revokeObjectURL(url);
        previews.delete(item.id);
        rels.delete(item.id);
        settle(item, error);
      }
    };

    return [
      new Plugin<DropState>({
        key: pictureDropKey,
        state: {
          init: () => ({ items: [], over: null }),
          apply(tr, value, _old, state) {
            let { items, over } = value;
            if (tr.docChanged && (items.length || over !== null)) {
              const sync = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
              if (sync?.isChangeOrigin) {
                // What comes from Yjs (someone else's edit, an undo) replaces
                // the whole text in one step, which says nothing of where a
                // place went. Yjs's own account of each place does.
                const y = ySync(state);
                items = items.map((it) => {
                  let pos: number | null = null;
                  const rel = rels.get(it.id);
                  if (y?.binding && rel) {
                    try {
                      pos = relativePositionToAbsolutePosition(y.doc as never, y.type as never, rel as never, y.binding.mapping as never);
                    } catch {
                      pos = null;
                    }
                  }
                  return { ...it, pos: Math.max(0, Math.min(pos ?? it.pos, tr.doc.content.size)) };
                });
                over = null;
              } else {
                items = items.flatMap((it) => {
                  const mapped = tr.mapping.mapResult(it.pos, 1);
                  return mapped.deletedAcross ? [] : [{ ...it, pos: mapped.pos }];
                });
                if (over !== null) over = tr.mapping.map(over, 1);
              }
            }
            const meta = tr.getMeta(pictureDropKey) as Meta | undefined;
            if (meta) {
              if ("add" in meta) {
                items = [...items, ...meta.add];
                over = null;
              } else if ("done" in meta) items = items.filter((it) => it.id !== meta.done);
              else over = meta.over;
            }
            return items === value.items && over === value.over ? value : { items, over };
          },
        },
        props: {
          decorations(state) {
            const s = pictureDropKey.getState(state);
            if (!s || (s.items.length === 0 && s.over === null)) return null;
            const size = state.doc.content.size;
            const decos = s.items
              .filter((it) => !("none" in it.from))
              .map((it) => Decoration.widget(Math.min(it.pos, size), () => holderFor(it, previews), { key: `wf-pic-${it.id}`, side: 1 }));
            if (s.over !== null) decos.push(Decoration.widget(Math.min(s.over, size), dropLine, { key: "wf-pic-over", side: -1 }));
            return DecorationSet.create(state.doc, decos);
          },
          transformPastedHTML: (html) => stashInlinePictures(html),
          handlePaste(view, event) {
            const data = event.clipboardData;
            const files = pictureFiles(data);
            if (!files.length) return false;
            // Words copied in a word processor come with a picture of
            // themselves. The words are what was meant.
            if (hasWords(data?.getData("text/html") ?? "")) return false;
            return insertPictures(view, files, null);
          },
          handleDrop(view, event, _slice, moved) {
            const data = event.dataTransfer;
            if (moved || !data || !data.files || data.files.length === 0) return false;
            const all = Array.from(data.files);
            const pictures = all.filter((f) => looksLikePicture(f.name, f.type));
            event.preventDefault();
            if (pictures.length < all.length) options.notify(NOT_A_PICTURE, "info");
            if (pictures.length) {
              insertPictures(view, pictures, placeUnder(view, event.clientX, event.clientY) ?? view.state.selection.from, true);
            }
            return true;
          },
        },
        // Pictures named in what was just pasted: each one that isn't
        // stored here is taken out again, and stored, before anything of
        // the paste is saved or sent.
        appendTransaction(trs, _old, state) {
          const type = state.schema.nodes.image;
          if (!type) return null;
          const ranges: [number, number][] = [];
          trs.forEach((tr, i) => {
            if (!tr.docChanged || tr.getMeta(ySyncPluginKey)) return;
            if (!tr.getMeta("paste") && tr.getMeta("uiEvent") !== "drop") return;
            tr.steps.forEach((step, j) => {
              step.getMap().forEach((_from, _to, from, to) => {
                const rest = tr.mapping.slice(j + 1);
                let a = rest.map(from, -1);
                let b = rest.map(to, 1);
                for (let k = i + 1; k < trs.length; k += 1) {
                  a = trs[k].mapping.map(a, -1);
                  b = trs[k].mapping.map(b, 1);
                }
                if (b > a) ranges.push([a, b]);
              });
            });
          });
          if (!ranges.length) return null;
          const found = new Map<number, { node: PmNode; from: Source }>();
          const size = state.doc.content.size;
          for (const [from, to] of ranges) {
            state.doc.nodesBetween(Math.max(0, from), Math.min(to, size), (node, pos) => {
              if (node.type !== type || found.has(pos) || typeof node.attrs.src !== "string") return;
              const source = sourceOf(node.attrs.src);
              if (source) found.set(pos, { node, from: source });
            });
          }
          if (!found.size) return null;
          const tr = state.tr;
          const batch = nextBatch++;
          const places: { orig: number; inside: boolean; from: Source }[] = [];
          // From the last to the first, so the ones before stay where they are.
          for (const pos of [...found.keys()].sort((a, b) => b - a)) {
            const { node, from } = found.get(pos)!;
            const $pos = tr.doc.resolve(pos);
            const index = $pos.index();
            const para = state.schema.nodes.paragraph;
            if ($pos.parent.canReplace(index, index + 1)) {
              tr.delete(pos, pos + node.nodeSize);
              places.push({ orig: pos, inside: false, from });
            } else if (para && $pos.parent.canReplaceWith(index, index + 1, para)) {
              // (A cell or a list item has to hold something.)
              tr.replaceWith(pos, pos + node.nodeSize, para.create());
              places.push({ orig: pos, inside: true, from });
            }
          }
          if (!places.length) return null;
          const add: Pending[] = places
            .map((p) => ({ id: nextId++, pos: tr.mapping.map(p.orig, -1) + (p.inside ? 1 : 0), from: p.from, batch }))
            .sort((a, b) => a.pos - b.pos);
          return tr.setMeta(pictureDropKey, { add } satisfies Meta);
        },
        view(view) {
          const started = new Set<number>();
          let line: Promise<void> = Promise.resolve();
          const start = () => {
            const s = pictureDropKey.getState(view.state);
            if (!s) return;
            for (const item of s.items) {
              if (started.has(item.id)) continue;
              started.add(item.id);
              const batch = batches.get(item.batch) ?? { left: 0, failed: 0, fromPage: !("file" in item.from), said: new Set<string>() };
              batch.left += 1;
              batches.set(item.batch, batch);
              // One after another, so they land in the order they came in.
              line = line.then(() => store(view, item));
            }
          };
          // Each waiting place as Yjs tells it, taken just before anything
          // of Yjs's changes (see `apply`).
          const y = ySync(view.state);
          const remember = () => {
            const s = pictureDropKey.getState(view.state);
            const now = ySync(view.state);
            if (!s || !s.items.length || !now?.binding) return;
            for (const item of s.items) {
              try {
                rels.set(item.id, absolutePositionToRelativePosition(item.pos, now.type as never, now.binding.mapping as never));
              } catch {
                rels.delete(item.id);
              }
            }
          };
          y?.doc.on("beforeAllTransactions", remember);
          start();
          return {
            update: start,
            destroy() {
              y?.doc.off("beforeAllTransactions", remember);
              for (const url of previews.values()) URL.revokeObjectURL(url);
              previews.clear();
            },
          };
        },
      }),
    ];
  },
});

/** Where in the text a point of the window is. Null when it can't be told. */
function placeUnder(view: EditorView, left: number, top: number): number | null {
  try {
    return view.posAtCoords({ left, top })?.pos ?? null;
  } catch {
    return null;
  }
}

/** The picture files on a clipboard. */
function pictureFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files = data.files ? Array.from(data.files) : [];
  if (!files.length && data.items) {
    for (const item of Array.from(data.items)) {
      const file = item.kind === "file" ? item.getAsFile() : null;
      if (file) files.push(file);
    }
  }
  return files.filter((f) => looksLikePicture(f.name, f.type));
}

/** Whether pasted HTML says anything (and isn't only pictures). */
function hasWords(html: string): boolean {
  if (!html.trim()) return false;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const el of [...doc.querySelectorAll("style, script, title")]) el.remove();
    return (doc.body?.textContent ?? "").trim().length > 0;
  } catch {
    return true;
  }
}

/**
 * Add picture files to the text. With `at` null they go where the caret is
 * (what is selected gives way to them, as with any paste). With a place,
 * they go between the blocks nearest to it when `between` is set.
 */
export function insertPictures(view: EditorView, files: File[], at: number | null, between = false): boolean {
  if (!pictureDropKey.get(view.state) || !view.editable || files.length === 0) return false;
  const type = view.state.schema.nodes.image;
  if (!type) return false;
  if (at === null && !view.state.selection.empty) view.dispatch(view.state.tr.deleteSelection());
  const state = view.state;
  const pos = at === null ? state.selection.from : between ? dropPlace(state.doc, at, type) : Math.max(0, Math.min(at, state.doc.content.size));
  const batch = nextBatch++;
  const add: Pending[] = files.map((file) => ({ id: nextId++, pos, from: { file }, batch }));
  view.dispatch(state.tr.setMeta(pictureDropKey, { add } satisfies Meta).setMeta("addToHistory", false));
  return true;
}

/** Show where files held over the text would land (null: nowhere). */
export function showDropPlace(view: EditorView, at: number | null): void {
  const s = pictureDropKey.getState(view.state);
  const type = view.state.schema.nodes.image;
  if (!s || !type) return;
  const over = at === null || !view.editable ? null : dropPlace(view.state.doc, at, type);
  if (over !== s.over) view.dispatch(view.state.tr.setMeta(pictureDropKey, { over } satisfies Meta).setMeta("addToHistory", false));
}
