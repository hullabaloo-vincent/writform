import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import type * as Y from "yjs";

import { onBookChange, readBook, type Book } from "../../../book/model/bookMap";
import { bookFont, isCatalogBookFont } from "../../../book/fonts/registry";
import { blockOffsets } from "../../../book/model/structure";
import { openFormatNow } from "../../../editor/commands/catalog";
import { insertPictures, NOT_A_PICTURE, showDropPlace } from "../../../editor/format/pictureDrop";
import { showRange } from "../../../editor/ui/reveal";
import { backend, isCmdError, normalizeAttachmentSrc } from "../../../lib/backend";
import { looksLikePicture } from "../../../lib/pictureFile";
import { toast, toastError } from "../../../platform/toast";
import type { BookExportKind } from "../../../book/ui/ExportBookDialog";
import type { DocProvider, SyncState } from "../collab";
import type { ExportItem } from "./ExportMenu";
import type { SaveIndicator } from "./SyncStatus";

/**
 * A Manuscript's book outputs in the Export menu (both editors): the
 * print-ready paperback, a print-at-home booklet, the ebook, and the
 * submission manuscript as PDF or Word. All but the Word file open the
 * export dialog (preflight, then build).
 */
export function bookExportItems(open: (kind: BookExportKind) => void, word: () => Promise<unknown>, cover: () => void): ExportItem[] {
  return [
    {
      label: "Paperback PDF (print-ready)…",
      title: "The book's interior typeset in the book design for KDP or IngramSpark",
      separatorBefore: true,
      run: async () => open("paperback"),
    },
    {
      label: "Paperback cover (PDF)…",
      title: "The cover sheet for the printer (back, spine and front) from the book's artwork, and a template to make it over",
      run: async () => cover(),
    },
    {
      label: "Booklet PDF (print at home)…",
      title: "Two pages to a sheet in saddle-stitch order: print two-sided (flip on the short edge), fold, staple",
      run: async () => open("booklet"),
    },
    {
      label: "Ebook (EPUB)…",
      title: "For Kindle (through KDP), Apple Books, Kobo and Google Play",
      run: async () => open("epub"),
    },
    {
      label: "Submission manuscript (PDF)…",
      title: "Standard Manuscript Format for agents and editors: 12 pt, double-spaced, title page, running header",
      run: async () => open("submission-pdf"),
    },
    {
      label: "Submission manuscript (Word)…",
      title: "The same manuscript as a Word document for agents who ask for .docx",
      run: word,
    },
  ];
}

/** Wide enough to keep the book preview docked beside the manuscript. */
export const canDockPreview = () => window.matchMedia("(min-width: 1100px)").matches;

/** Put the cursor in a top-level block (by index) and scroll to it — the
 *  export dialog's "Show" for a preflight warning. */
export function showBlock(editor: Editor, index: number) {
  const offsets = blockOffsets(editor.state.doc);
  const pos = offsets[Math.max(0, Math.min(index, offsets.length - 2))];
  if (pos === undefined) return;
  showRange(editor.view, pos + 1, pos + 1, true);
}

/**
 * Which extensions' input rules run, per format. A book manuscript keeps
 * scene breaks (`---`, `***`), block quotes, bold/italic and smart
 * punctuation, and drops the Markdown list/heading/code rules — typing
 * "* * *" for a scene break must never start a bullet list.
 */
export function inputRulesFor(format: string): true | string[] {
  if (format === "manuscript") {
    return ["horizontalRule", "blockquote", "bold", "italic", "formatKeymap", "smartPunctuation"];
  }
  return true;
}

/** Paste rules per format: a manuscript keeps only bold/italic (no
 *  auto-links or Markdown conversion of pasted prose). */
export function pasteRulesFor(format: string): true | string[] {
  return format === "manuscript" ? ["bold", "italic"] : true;
}

/** The book's details and design (Y.Map "book"), live; `ref` is for editor
 *  extensions that read it at type time. */
export function useBook(doc: Y.Doc, fallbacks: { title?: string; author?: string }) {
  const { title, author } = fallbacks;
  const [book, setBook] = useState<Book>(() => readBook(doc, { title, author }));
  const ref = useRef(book);
  useEffect(() => {
    ref.current = book;
  }, [book]);
  useEffect(() => {
    const reread = () => setBook(readBook(doc, { title, author }));
    reread();
    return onBookChange(doc, reread);
  }, [doc, title, author]);
  // A book designed in a font from the online catalog: fetch it, so the
  // manuscript view (and the inspector's specimen) draw in it.
  const { bodyFont, headingFont } = book.design;
  useEffect(() => {
    const ids = [bodyFont, headingFont].filter(isCatalogBookFont);
    if (!ids.length) return;
    void import("../../../fonts/store")
      .then(({ resolveFont, showFamilies }) => Promise.all(ids.map((id) => resolveFont(id))).then((faces) => showFamilies(faces.map((f) => f.family))))
      .catch(() => {});
  }, [bodyFont, headingFont]);
  return { book, ref };
}

/** CSS variables that style the manuscript view from the book design. */
export function manuscriptVars(book: Book): Record<string, string> {
  const d = book.design;
  const ornament = d.sceneBreak === "blank" ? "* * *" : d.ornament || "⁂";
  const vars: Record<string, string> = {
    "--wfb-font": bookFont(d.bodyFont).css,
    "--wfb-head-font": bookFont(d.headingFont).css,
    "--wfb-ornament": JSON.stringify(ornament),
  };
  // The book's own picture at each scene break, as tall beside the text as
  // it prints.
  const art = d.sceneBreak === "picture" ? book.art?.ornament : null;
  if (art) {
    vars["--wfb-ornament"] = '""';
    vars["--wfb-ornament-img"] = `url(${JSON.stringify(normalizeAttachmentSrc(art.src))})`;
    vars["--wfb-ornament-h"] = `${Math.round((d.ornamentSize / d.bodySize) * 100) / 100}em`;
  }
  // On a dark page the break's picture is drawn inverted (styles.css,
  // under the dark papers): 1 names the picture; a typed ornament is 0 —
  // its colour is the page's ink already, and must not be turned over.
  vars["--wfb-ornament-inv"] = art ? "1" : "0";
  return vars;
}

/**
 * Editor props shared by both document editors. A module constant on
 * purpose: TipTap compares `editorProps` by identity, and an inline object
 * made every parent render reconfigure and redraw the whole editor view.
 * WebViews default contenteditable spellcheck off — writers want the squiggle
 * (on macOS the app also turns "check spelling while typing" on by default;
 * see src-tauri/src/lib.rs).
 */
export const EDITOR_PROPS = {
  attributes: {
    spellcheck: "true",
  },
};

/**
 * The language the text is written in: a book's own, else the document's
 * when it says one, else this device's. One answer for everything that
 * cares: the spell checker's dictionary (it reads the `lang` of the
 * element around the text, which is why the editors put this on the
 * scrolling area and not in `EDITOR_PROPS`, whose identity must not
 * change), the quote marks typed, the Check panel and reading aloud.
 */
export function textLanguage(format: string, book: { meta: { language: string } }, settings: { lang: string }): string {
  return (format === "manuscript" && book.meta.language) || settings.lang || (typeof navigator !== "undefined" && navigator.language) || "en";
}

/** ⌘F / Ctrl+F opens find (with the selected words); ⌥⌘F / Ctrl+H opens
 *  find and replace. Pressed again while the bar is open, they refocus it. */
export function useFindShortcut(editor: Editor | null, open: (replace: boolean, prefill: string) => void) {
  useEffect(() => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const onKey = (e: KeyboardEvent) => {
      // (The text had the key first, and may have taken it: in a Document
      // ⌥⌘F is Word's footnote.)
      if (e.defaultPrevented) return;
      const f = e.code === "KeyF" || e.key.toLowerCase() === "f";
      // In a Document, Replace is Ctrl+H on a Mac too, as in Word there.
      const ctrlH = e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "h";
      const replace = mac && openFormatNow() !== "none" ? e.metaKey && e.altKey && f : ctrlH;
      const find = (e.metaKey || e.ctrlKey) && !e.altKey && f;
      if (!find && !replace) return;
      e.preventDefault();
      open(replace, selectedPhrase(editor));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor, open]);
}

/** F7 opens the Check panel and closes it again (the key Word gives its
 *  own proofing pane). */
export function useCheckShortcut(toggle: () => void) {
  const latest = useRef(toggle);
  useEffect(() => {
    latest.current = toggle;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F7" || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** ⌘P / Ctrl+P prints the document instead of the app's window. */
/**
 * ⌘S. The words are saved as they are written, so there is nothing to
 * wait for: the key sends or stores what is still waiting, keeps a version
 * if the text changed, and the indicator says "Saved". The key is always
 * taken (in a browser it would offer to save the page), with nothing to do
 * for someone who can only read.
 */
export function useSaveShortcut(save: (() => void) | null) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = e.code === "KeyS" || e.key.toLowerCase() === "s";
      if (!s || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      if (!e.repeat) save?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);
}

export function usePrintShortcut(enabled: boolean, open: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const p = e.code === "KeyP" || e.key.toLowerCase() === "p";
      if (!p || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      open();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, open]);
}

/**
 * Picture files dropped on the text from the system's files, in the desktop
 * app. (There the system's drag never reaches the page: the app is handed
 * the files' paths and where they were let go, and the bytes are read back
 * through the core. In a browser the editor takes the drop itself.)
 */
export function usePictureDrop(editor: Editor | null) {
  useEffect(() => {
    if (!editor || !("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    // The place is given in the screen's own pixels.
    const point = (p: { x: number; y: number }) => {
      const k = window.devicePixelRatio || 1;
      return { left: p.x / k, top: p.y / k };
    };
    /** Where in the text a point is. Null when it isn't over the document
     *  at all (a panel, a dialog, the ribbon). */
    const placeAt = (p: { x: number; y: number }): number | null => {
      const at = point(p);
      const under = document.elementFromPoint(at.left, at.top);
      if (!under || !under.closest(".wf-doc-scroll")) return null;
      return editor.view.posAtCoords(at)?.pos ?? editor.state.selection.from;
    };
    const drop = async (paths: string[], at: number) => {
      const files: File[] = [];
      let others = 0;
      for (const path of paths) {
        const name = path.replace(/^.*[\\/]/, "");
        if (!looksLikePicture(name)) {
          others += 1;
          continue;
        }
        try {
          const { data_base64 } = await backend.readDroppedFile(path);
          const binary = atob(data_base64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          files.push(new File([bytes], name));
        } catch (e) {
          toastError(isCmdError(e) ? e.message : "That file couldn’t be read.");
        }
      }
      if (others > 0) toast(NOT_A_PICTURE, "info");
      if (files.length && !editor.isDestroyed) insertPictures(editor.view, files, Math.min(at, editor.state.doc.content.size), true);
    };
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (editor.isDestroyed) return;
          const payload = event.payload;
          if (!editor.isEditable || payload.type === "leave") {
            showDropPlace(editor.view, null);
            return;
          }
          const at = placeAt(payload.position);
          if (payload.type === "drop") {
            showDropPlace(editor.view, null);
            if (at !== null) void drop(payload.paths, at);
          } else showDropPlace(editor.view, at);
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        }),
    );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [editor]);
}

/** What opening find asks of the bar. `n` changes with every request. */
export interface FindRequest {
  n: number;
  replace: boolean;
  prefill: string;
}

/** The selected words, to search for (a short, single-line selection). */
export function selectedPhrase(editor: Editor | null): string {
  if (!editor) return "";
  const { from, to, empty } = editor.state.selection;
  if (empty) return "";
  const text = editor.state.doc.textBetween(from, to, "\n");
  return text.length <= 200 && !text.includes("\n") ? text : "";
}

/** The server document's save state, for the indicator. */
export function useServerSyncState(provider: DocProvider): SaveIndicator {
  const [state, setState] = useState<SyncState>(() => provider.getStatus());
  useEffect(() => {
    setState(provider.getStatus());
    return provider.subscribe(setState);
  }, [provider]);
  return serverIndicator(state);
}

export function serverIndicator(s: SyncState): SaveIndicator {
  switch (s.kind) {
    case "synced":
      return { kind: "synced" };
    case "pending":
      return { kind: "pending" };
    case "offline":
      return {
        kind: "offline",
        detail:
          s.reason === "auth"
            ? "Signed out. Your changes are kept on this device and send when you sign back in."
            : s.reason === "scope"
              ? "Connected to a different server. Your changes send when you're back on this one."
              : "Changes are kept on this device and sync when you reconnect.",
      };
    case "error":
      return { kind: "error", message: s.message };
  }
}
