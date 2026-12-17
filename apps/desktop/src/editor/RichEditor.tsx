import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor, type Editor, type JSONContent } from "@tiptap/react";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Asterisk,
  Bold,
  ChevronDown,
  ChevronUp,
  Code,
  Heading1,
  Heading2,
  ImagePlus,
  Italic,
  List,
  ListOrdered,
  Minus,
  PanelBottomClose,
  PanelBottomOpen,
  Quote,
  Redo2,
  SeparatorHorizontal,
  Strikethrough,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { attachmentRef, isCmdError } from "../lib/backend";
import { uploadBlob, type ImageUploader } from "../lib/upload";
import { toastError } from "../platform/toast";
import {
  curTypography,
  DOC_FONT_SIZES,
  DOC_FONTS,
  setDocAlign,
  setDocFont,
  setDocFontSize,
  togglePageBreakBefore,
} from "./TextFormat";
import { opensSection } from "./DocElement";
import { useIsPhone } from "./ui/Flyout";
import { toggleWordMark } from "./format/wordMark";
import { quoteStyleFor, SmartPunctuation } from "./SmartPunctuation";
import { LEVEL1_EXTENSIONS } from "./schema/level1";
import { withKeys, keyLabel } from "./commands/catalog";

/**
 * Shared TipTap editor — used for prompts and submissions (and later by the
 * `editor` plugin API). Docs are TipTap JSON; the server sanitizes size/depth.
 */
export function RichEditor({
  value,
  onChange,
  editable = true,
  placeholder,
  autoFocus,
  toolbar = false,
  format,
  smart = false,
}: {
  value: JSONContent | null;
  onChange?: (doc: JSONContent) => void;
  editable?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Show the formatting toolbar (WYSIWYG controls + image upload). */
  toolbar?: boolean;
  /** A document format whose styling applies (manuscript, screenplay…). */
  format?: string;
  /** Curly quotes and dashes as they are typed (rules for typing only,
   *  so nothing an older app would not know). */
  smart?: boolean;
}) {
  const editor = useEditor({
    // Prompts and submissions aren't documents: they stay on the vocabulary
    // every released client knows.
    extensions: [
      ...LEVEL1_EXTENSIONS,
      Placeholder.configure({ placeholder: placeholder ?? "Write…" }),
      ...(smart ? [SmartPunctuation.configure({ quotes: () => quoteStyleFor(typeof navigator !== "undefined" ? navigator.language : "en") })] : []),
    ],
    content: value ?? undefined,
    editable,
    autofocus: autoFocus ? "end" : false,
    // WebViews default contenteditable spellcheck off — writers want the
    // squiggle, so ask for it explicitly.
    editorProps: { attributes: { spellcheck: "true" } },
    onUpdate: ({ editor }) => onChange?.(editor.getJSON()),
  });

  // Keep read-only renderers in sync when the doc changes externally.
  useEffect(() => {
    if (editor && !editable && value) {
      editor.commands.setContent(value);
    }
  }, [editor, editable, value]);

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  return (
    <div className={`wf-rich-wrap${format ? ` wf-fmt-${format}` : ""}`}>
      {toolbar && editable && editor && <Toolbar editor={editor} />}
      <EditorContent className={`wf-rich ${editable ? "editable" : ""}`} editor={editor} />
    </div>
  );
}

export function Toolbar({
  editor,
  leading,
  trailing,
  richBlocks = true,
  allowImages = true,
  uploadImage,
  typography = false,
  manuscript = false,
}: {
  editor: Editor;
  leading?: ReactNode;
  trailing?: ReactNode;
  richBlocks?: boolean;
  /** Whether pictures can be added at all. */
  allowImages?: boolean;
  /** Where a picture goes. Without one it is an attachment on the server
   *  (prompts and submissions). */
  uploadImage?: ImageUploader;
  /** Paragraph typography controls (align/font/size/page break) — document
   *  editors only, and only for the Document format. */
  typography?: boolean;
  /** The book manuscript's few direct controls: left/center/right (meaning,
   *  not styling), block quote, scene break, and page break. */
  manuscript?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  // Re-render on selection/content changes so active states track the cursor.
  const [, bump] = useState(0);
  useEffect(() => {
    const update = () => bump((n) => n + 1);
    editor.on("transaction", update);
    return () => {
      editor.off("transaction", update);
    };
  }, [editor]);

  const chain = () => editor.chain().focus();
  const insertImage = async (file: File) => {
    setUploading(true);
    try {
      const src = uploadImage ? await uploadImage(file) : attachmentRef((await uploadBlob(file, file.name)).id);
      chain().setImage({ src }).run();
    } catch (e) {
      // Nothing was added. A document's own uploader says why.
      if (uploadImage) toastError(isCmdError(e) ? e.message : "That picture couldn’t be added.");
    } finally {
      setUploading(false);
    }
  };

  const btn = (
    title: string,
    icon: React.ReactNode,
    run: () => void,
    active = false,
    disabled = false,
  ) => (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={active ? "active" : ""}
      disabled={disabled}
      // Mousedown only keeps the editor's focus; the action runs on click,
      // so the keyboard (Enter/Space on a focused button) works too.
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {icon}
    </button>
  );

  // On a phone the manuscript's strip is a thumb strip, not the desktop
  // row shrunk: what a writer reaches for mid-sentence (the element, bold,
  // italic, a scene break, undo) stays on it, and the rest folds under one
  // toggle — folded unless it was left open (the app's dropdown law). The
  // pieces are named here so the two arrangements share the very same
  // buttons; off a phone, or off a manuscript, the row is built exactly
  // as it always was.
  const phone = useIsPhone();
  const fold = phone && manuscript;
  const [more, setMore] = useState(() => {
    try {
      return localStorage.getItem("wf-strip-more") === "on";
    } catch {
      return false;
    }
  });
  const toggleMore = () =>
    setMore((m) => {
      const n = !m;
      try {
        localStorage.setItem("wf-strip-more", n ? "on" : "off");
      } catch {
        // A convenience only.
      }
      return n;
    });
  // The whole strip folds away by its own button when the paper wants
  // the room; the button stays resting in the bar's blank stretch (see
  // styles.css), and the fold is remembered like every other fold here.
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem("wf-strip-hidden") === "on";
    } catch {
      return false;
    }
  });
  const toggleHidden = () =>
    setHidden((h) => {
      const n = !h;
      try {
        localStorage.setItem("wf-strip-hidden", n ? "on" : "off");
      } catch {
        // A convenience only.
      }
      return n;
    });
  const hideBtn = (resting: boolean) => (
    <button
      type="button"
      className="wf-strip-hide"
      title={resting ? "Show the toolbar" : "Hide the toolbar"}
      aria-label={resting ? "Show the toolbar" : "Hide the toolbar"}
      aria-expanded={!hidden}
      onMouseDown={(e) => e.preventDefault()}
      onClick={toggleHidden}
    >
      {resting ? <PanelBottomOpen size={19} /> : <PanelBottomClose size={19} />}
    </button>
  );
  const alignTrio = manuscript
    ? (() => {
        const cur = curTypography(editor);
        return (
          <>
            {btn(
              withKeys("Align left", "Mod-Shift-l"),
              <AlignLeft size={15} />,
              () => setDocAlign(editor, "left"),
              cur.align === null,
            )}
            {btn(
              withKeys("Center", "Mod-Shift-e"),
              <AlignCenter size={15} />,
              () => setDocAlign(editor, "center"),
              cur.align === "center",
            )}
            {btn(
              withKeys("Align right", "Mod-Shift-r"),
              <AlignRight size={15} />,
              () => setDocAlign(editor, "right"),
              cur.align === "right",
            )}
          </>
        );
      })()
    : null;
  const quoteBtn = manuscript
    ? btn(
        "Block quote for letters, signs and extracts",
        <Quote size={15} />,
        () => chain().toggleBlockquote().run(),
        editor.isActive("blockquote"),
      )
    : null;
  const sceneBtn = manuscript
    ? btn("Scene break (or type * * * and press Enter)", <Asterisk size={15} />, () =>
        chain().setHorizontalRule().run(),
      )
    : null;
  const pageBtn = manuscript
    ? (() => {
        const opens = opensSection(editor.state.selection.$from.parent);
        return btn(
          opens ? "Chapters always start on a new page" : withKeys("Page break: start this paragraph on a new page", "Mod-Enter"),
          <SeparatorHorizontal size={15} />,
          () => togglePageBreakBefore(editor),
          !opens && curTypography(editor).pageBreakBefore === true,
          opens,
        );
      })()
    : null;
  const imageBtn = allowImages
    ? btn(
        uploading ? "Uploading…" : "Insert image",
        <ImagePlus size={15} />,
        () => fileRef.current?.click(),
        false,
        uploading,
      )
    : null;
  const undoBtn = btn("Undo", <Undo2 size={15} />, () => chain().undo().run(), false, !editor.can().undo());
  const redoBtn = btn("Redo", <Redo2 size={15} />, () => chain().redo().run(), false, !editor.can().redo());

  if (fold && hidden) {
    return <div className="wf-editor-toolbar wf-strip wf-strip-resting">{hideBtn(true)}</div>;
  }

  if (fold) {
    return (
      <div className="wf-editor-toolbar wf-strip">
        <div className="wf-strip-core">
          {leading}
          {leading && <span className="wf-toolbar-sep" />}
          {btn("Bold", <Bold size={15} />, () => toggleWordMark(editor, "bold"), editor.isActive("bold"))}
          {btn(
            "Italic",
            <Italic size={15} />,
            () => toggleWordMark(editor, "italic"),
            editor.isActive("italic"),
          )}
          {sceneBtn}
          {allowImages && (
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void insertImage(file);
                e.target.value = "";
              }}
            />
          )}
          <span className="wf-toolbar-sep" />
          {undoBtn}
          <button
            type="button"
            className="wf-strip-toggle"
            title={more ? "Fewer tools" : "More tools"}
            aria-label={more ? "Fewer tools" : "More tools"}
            aria-expanded={more}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleMore}
          >
            {more ? <ChevronUp size={19} /> : <ChevronDown size={19} />}
          </button>
        </div>
        {more && (
          <div className="wf-strip-more">
            {alignTrio}
            {quoteBtn}
            {pageBtn}
            {imageBtn}
            {redoBtn}
            {trailing && <span className="wf-toolbar-tail">{trailing}</span>}
          </div>
        )}
        {hideBtn(false)}
      </div>
    );
  }

  return (
    <div className="wf-editor-toolbar">
      {leading}
      {leading && <span className="wf-toolbar-sep" />}
      {btn("Bold", <Bold size={15} />, () => toggleWordMark(editor, "bold"), editor.isActive("bold"))}
      {btn(
        "Italic",
        <Italic size={15} />,
        () => toggleWordMark(editor, "italic"),
        editor.isActive("italic"),
      )}
      {richBlocks && (
        <>
          {btn(
            "Strikethrough",
            <Strikethrough size={15} />,
            () => chain().toggleStrike().run(),
            editor.isActive("strike"),
          )}
          {btn(
            "Inline code",
            <Code size={15} />,
            () => chain().toggleCode().run(),
            editor.isActive("code"),
          )}
        </>
      )}
      {typography && (
        <>
          <span className="wf-toolbar-sep" />
          {(() => {
            const cur = curTypography(editor);
            return (
              <>
                {btn(
                  withKeys("Align left", "Mod-Shift-l"),
                  <AlignLeft size={15} />,
                  () => setDocAlign(editor, "left"),
                  cur.align === null,
                )}
                {btn(
                  withKeys("Center", "Mod-Shift-e"),
                  <AlignCenter size={15} />,
                  () => setDocAlign(editor, "center"),
                  cur.align === "center",
                )}
                {btn(
                  withKeys("Align right", "Mod-Shift-r"),
                  <AlignRight size={15} />,
                  () => setDocAlign(editor, "right"),
                  cur.align === "right",
                )}
                {btn(
                  withKeys("Justify", "Mod-Shift-j"),
                  <AlignJustify size={15} />,
                  () => setDocAlign(editor, "justify"),
                  cur.align === "justify",
                )}
                {/* Native selects: no popover to position inside the
                    overflow-x toolbar, and mousedown must NOT be prevented
                    or they never open. */}
                <select
                  className="wf-doc-typo"
                  title="Paragraph font"
                  value={cur.font ?? ""}
                  onChange={(e) => setDocFont(editor, e.target.value || null)}
                >
                  <option value="">Font</option>
                  {DOC_FONTS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <select
                  className="wf-doc-typo"
                  title="Paragraph size"
                  value={cur.size ?? ""}
                  onChange={(e) =>
                    setDocFontSize(editor, e.target.value ? Number(e.target.value) : null)
                  }
                >
                  <option value="">Size</option>
                  {DOC_FONT_SIZES.map((s) => (
                    <option key={s} value={s}>
                      {s} pt
                    </option>
                  ))}
                </select>
                {btn(
                  `Page break before this paragraph (${keyLabel("Mod-Enter")} inserts one)`,
                  <SeparatorHorizontal size={15} />,
                  () => togglePageBreakBefore(editor),
                  cur.pageBreakBefore === true,
                )}
              </>
            );
          })()}
        </>
      )}
      {manuscript && !fold && (
        <>
          <span className="wf-toolbar-sep" />
          {alignTrio}
          <span className="wf-toolbar-sep" />
          {quoteBtn}
          {sceneBtn}
          {pageBtn}
        </>
      )}
      {richBlocks && (
        <>
          <span className="wf-toolbar-sep" />
          {btn(
            "Heading 1",
            <Heading1 size={15} />,
            () => chain().toggleHeading({ level: 1 }).run(),
            editor.isActive("heading", { level: 1 }),
          )}
          {btn(
            "Heading 2",
            <Heading2 size={15} />,
            () => chain().toggleHeading({ level: 2 }).run(),
            editor.isActive("heading", { level: 2 }),
          )}
          {btn(
            "Bullet list",
            <List size={15} />,
            () => chain().toggleBulletList().run(),
            editor.isActive("bulletList"),
          )}
          {btn(
            "Numbered list",
            <ListOrdered size={15} />,
            () => chain().toggleOrderedList().run(),
            editor.isActive("orderedList"),
          )}
          {btn(
            "Quote",
            <Quote size={15} />,
            () => chain().toggleBlockquote().run(),
            editor.isActive("blockquote"),
          )}
          {btn("Divider", <Minus size={15} />, () => chain().setHorizontalRule().run())}
        </>
      )}
      {allowImages && (
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void insertImage(file);
            e.target.value = "";
          }}
        />
      )}
      {allowImages && (
        <>
          <span className="wf-toolbar-sep" />
          {imageBtn}
        </>
      )}
      <span className="wf-toolbar-sep" />
      {undoBtn}
      {redoBtn}
      {trailing && <span className="wf-toolbar-tail">{trailing}</span>}
    </div>
  );
}

/** Render a stored TipTap doc read-only (prompt display, final outputs). */
export function RichDoc({ doc, format }: { doc: JSONContent | null; format?: string }) {
  return <RichEditor value={doc} editable={false} format={format} />;
}
