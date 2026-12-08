import type { Editor, JSONContent } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type * as Y from "yjs";

import type { DocSettings } from "../../apps/documents/docSettings";
import { HF_DOC_SET, HF_PARTS, hfShown, type HfPart } from "../../apps/documents/headers";
import { contentToHf, headerExtensions, hfToContent } from "./schema";
import { writeHeader, writeHeaderSettings } from "./write";

interface Open {
  el: HTMLElement;
  set: string;
  part: HfPart;
}

const NAMES: Record<HfPart, string> = {
  h: "Header",
  h1: "First page header",
  he: "Even page header",
  f: "Footer",
  f1: "First page footer",
  fe: "Even page footer",
};

const FIELDS: [token: string, label: string][] = [
  ["{page}", "Page number"],
  ["{pages}", "Page count"],
  ["{date}", "Date"],
  ["{title}", "Title"],
  ["{author}", "Author"],
];

/** How long after the last keystroke a header is written to the document. */
const SAVE_MS = 800;

const isPart = (v: string | undefined): v is HfPart => !!v && (HF_PARTS as readonly string[]).includes(v);

/**
 * Headers and footers written where they print (page view, desktop): a
 * double click on one opens it, with a small bar for bold, italic,
 * underline, where the line stands and the fields a page fills in. The
 * text of the page dims meanwhile. Escape, Close or a click elsewhere
 * goes back to the text.
 */
export function HeaderEditing({ editor, ydoc, settings }: { editor: Editor; ydoc: Y.Doc; settings: DocSettings }) {
  const [open, setOpen] = useState<Open | null>(null);

  useEffect(() => {
    let sheet: HTMLElement | null = null;
    try {
      sheet = editor.view.dom.closest(".wf-page");
    } catch {
      return; // not on the page yet
    }
    if (!sheet) return;
    const onDouble = (e: MouseEvent) => {
      const el = e.target instanceof Element ? (e.target.closest(".wf-rh") as HTMLElement | null) : null;
      if (!el || el.classList.contains("wf-rh-editing") || !editor.isEditable) return;
      const { set, part } = el.dataset;
      if (!set || !isPart(part)) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      setOpen({ el, set, part });
    };
    sheet.addEventListener("dblclick", onDouble);
    return () => sheet.removeEventListener("dblclick", onDouble);
  }, [editor]);

  if (!open) return null;
  return <Session key={`${open.set}.${open.part}.${open.el.dataset.page ?? ""}`} editor={editor} ydoc={ydoc} settings={settings} open={open} onClose={() => setOpen(null)} />;
}

function Session({ editor, ydoc, settings, open, onClose }: { editor: Editor; ydoc: Y.Doc; settings: DocSettings; open: Open; onClose: () => void }) {
  const [start] = useState(() => hfToContent(hfShown(settings, open.set, open.part)));
  /** What has been typed and not written yet. */
  const unsaved = useRef<JSONContent | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, redraw] = useState(0);

  const save = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const json = unsaved.current;
    if (!json) return;
    unsaved.current = null;
    writeHeader(editor, ydoc, open.set, open.part, contentToHf(json));
  }, [editor, ydoc, open.set, open.part]);

  const mini = useEditor({
    extensions: headerExtensions(),
    content: start,
    editorProps: { attributes: { class: "wf-rh-text", role: "textbox", "aria-multiline": "true", "aria-label": NAMES[open.part] } },
    onUpdate: ({ editor: e }) => {
      unsaved.current = e.getJSON();
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(save, SAVE_MS);
    },
    onBlur: () => save(),
    onTransaction: () => redraw((n) => n + 1),
  });

  const close = useCallback(() => {
    save();
    onClose();
  }, [save, onClose]);

  // Whatever ends the session, what was typed is kept.
  useEffect(() => () => save(), [save]);

  useEffect(() => {
    const el = open.el;
    const sheet = el.closest(".wf-page");
    const title = el.title;
    el.classList.add("wf-rh-editing");
    el.removeAttribute("title");
    sheet?.classList.add("wf-rh-open");
    return () => {
      el.classList.remove("wf-rh-editing");
      if (title) el.title = title;
      sheet?.classList.remove("wf-rh-open");
    };
  }, [open.el]);

  useEffect(() => {
    if (mini) mini.commands.focus("end");
  }, [mini]);

  // A click anywhere else goes back to the text. So does the page this
  // header stood on going away.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && open.el.contains(e.target)) return;
      close();
    };
    const gone = () => {
      if (!open.el.isConnected) close();
    };
    document.addEventListener("pointerdown", onDown, true);
    editor.on("transaction", gone);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      editor.off("transaction", gone);
    };
  }, [open.el, editor, close]);
  useEffect(() => {
    if (!open.el.isConnected) close();
  });

  if (!mini) return null;

  const align = (mini.getAttributes("paragraph").align as string | null) ?? "left";
  const setAlign = (a: "left" | "center" | "right") => mini.chain().focus().updateAttributes("paragraph", { align: a === "left" ? null : a }).run();
  const hold = (e: React.MouseEvent) => e.preventDefault();
  const toggle = (key: "hfFirst" | "hfEven", on: boolean) => {
    // Which header this page has changes with it: back to the text, and
    // the one it has now is a double click away.
    save();
    writeHeaderSettings(editor, ydoc, { [key]: on });
    onClose();
  };
  const band = open.part.startsWith("h") ? "header" : "footer";

  return createPortal(
    <div
      className="wf-rh-edit"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
          editor.commands.focus();
        }
      }}
    >
      <div className="wf-rh-bar" role="toolbar" aria-label={`${NAMES[open.part]} tools`}>
        <span className="wf-rh-name">{open.set === HF_DOC_SET ? NAMES[open.part] : `${NAMES[open.part]} of this section`}</span>
        <button type="button" title="Bold" aria-pressed={mini.isActive("bold")} className={mini.isActive("bold") ? "active" : ""} onMouseDown={hold} onClick={() => mini.chain().focus().toggleBold().run()}>
          <b>B</b>
        </button>
        <button type="button" title="Italic" aria-pressed={mini.isActive("italic")} className={mini.isActive("italic") ? "active" : ""} onMouseDown={hold} onClick={() => mini.chain().focus().toggleItalic().run()}>
          <i>I</i>
        </button>
        <button type="button" title="Underline" aria-pressed={mini.isActive("underline")} className={mini.isActive("underline") ? "active" : ""} onMouseDown={hold} onClick={() => mini.chain().focus().toggleUnderline().run()}>
          <u>U</u>
        </button>
        <span className="wf-rh-sep" />
        {(["left", "center", "right"] as const).map((a) => (
          <button key={a} type="button" title={a === "left" ? "Align left" : a === "center" ? "Center" : "Align right"} aria-pressed={align === a} className={align === a ? "active" : ""} onMouseDown={hold} onClick={() => setAlign(a)}>
            <svg viewBox="0 0 14 12" width="14" height="12" aria-hidden="true">
              <path d={a === "left" ? "M1 2h12M1 6h7M1 10h10" : a === "center" ? "M1 2h12M3.5 6h7M2 10h10" : "M1 2h12M6 6h7M3 10h10"} stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" />
            </svg>
          </button>
        ))}
        <span className="wf-rh-sep" />
        <select
          aria-label="Add a field"
          value=""
          onChange={(e) => {
            const token = e.target.value;
            if (token) mini.chain().focus().insertContent(token).run();
          }}
        >
          <option value="">Add a field</option>
          {FIELDS.map(([token, label]) => (
            <option key={token} value={token}>
              {label}
            </option>
          ))}
        </select>
        <span className="wf-rh-sep" />
        <label>
          <input type="checkbox" checked={settings.hfFirst} onChange={(e) => toggle("hfFirst", e.target.checked)} />
          Different first page
        </label>
        <label>
          <input type="checkbox" checked={settings.hfEven} onChange={(e) => toggle("hfEven", e.target.checked)} />
          Different odd and even pages
        </label>
        <span className="wf-rh-sep" />
        <button
          type="button"
          className="wf-rh-close"
          title={`Close the ${band} (Esc)`}
          onClick={() => {
            close();
            editor.commands.focus();
          }}
        >
          Close
        </button>
      </div>
      <EditorContent editor={mini} />
      <p className="wf-rh-hint">Press Tab to move text to the center and then to the right.</p>
    </div>,
    open.el,
  );
}
