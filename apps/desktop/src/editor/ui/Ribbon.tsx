import type { Editor } from "@tiptap/react";
import {
  AArrowDown,
  AArrowUp,
  ArrowDown,
  ArrowUp,
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  ArrowDownAZ,
  ArrowRightToLine,
  Asterisk,
  Palette,
  Baseline,
  Bold,
  CalendarDays,
  CaseSensitive,
  Check,
  ChevronDown,
  ChevronUp,
  Code,
  Columns2,
  Columns3,
  Eye,
  FileCog,
  GitCompareArrows,
  Highlighter,
  History,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  MessageSquare,
  Minus,
  MoreHorizontal,
  Omega,
  PaintBucket,
  Paintbrush,
  PanelTop,
  Pilcrow,
  Printer,
  Quote,
  Redo2,
  RemoveFormatting,
  Rows3,
  Search,
  SpellCheck,
  SeparatorHorizontal,
  Square,
  SquareCode,
  Strikethrough,
  Subscript,
  Superscript,
  TableCellsMerge,
  TableCellsSplit,
  TableOfContents,
  Trash2,
  Underline,
  Undo2,
  UnfoldVertical,
  Volume2,
  WrapText,
  X,
  Crop,
  RotateCcw,
  RotateCw,
  Replace,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  bodyLook,
  CUSTOM_PAGE,
  pageDims,
  PAGE_SIZES,
  type DocSettings,
  type SetupSection,
} from "../../apps/documents/docSettings";
import type { FontInfo } from "../../fonts/css";
import { fontKey } from "../../fonts/docFonts";
import { FontPicker } from "../../fonts/ui/FontPicker";
import { isCmdError } from "../../lib/backend";
import type { ImageUploader } from "../../lib/upload";
import { toast, toastError } from "../../platform/toast";
import { changeCase, clearFormatting, insertDate, insertSpecial, LIST_START_MAX, listStartAt, setListStart, setNumbering, sortBlocks, type CaseKind } from "../format/commands";
import { curRun, type FormatContext } from "../format/effective";
import { paintFormat, pickUpFormat, usePainter } from "../format/painter";
import { curParaFormat, setBorder, setLineHeight, setSection, setShade, stepIndent, toggleColumnBreak } from "../format/ParaFormat";
import { setHighlight, setRunColor, setRunFont, setRunSize, stepRunSize, toggleScript } from "../format/run";
import { toggleWordMark } from "../format/wordMark";
import { insertNote } from "../nodes/Footnote";
import { convertNotes } from "../nodes/NoteNumbers";
import type { NoteFormat, NoteRestart } from "../schema/sanitize";
import { curPictureView, imageAlign, replacePicture, selectedImage, setImageAttrs, turnPicture, type ImageAlign } from "../nodes/Image";
import { startCrop } from "../nodes/imageCrop";
import { sniff } from "../../book/engine/pictures";
import { canMovePicture, movePicture } from "../format/movePicture";
import { setBulletMarker, toggleChecklist } from "../nodes/TaskList";
import { insertToc, setTocDepth, tocAt } from "../nodes/Toc";
import { NumberField } from "./NumberField";
import { resolveAll, resolveInEditor, selectedChanges, stepChange, type ReviewMode } from "../review/Suggesting";
import type { ReviewState } from "../review/useReview";
import { curTable, isInTable, setTableAttrs, stepColumn, tableCommands, type TableLines } from "../tables/Table";
import { BULLET_MARKERS, MARKER_GLYPH, ownBullet, ownBulletValue, parseBorder, type BulletMarker, type UnderlineKind } from "../schema/sanitize";
import { LEGAL, resolveStyles, styleFonts, type StyleEntry } from "../styles/sheet";
import { curTypography, insertPageBreak, setDocAlign, setTypography, SIZE_LADDER } from "../TextFormat";
import { CaptionFlyout } from "./CaptionFlyout";
import { PictureAlt, PictureBorder, PictureCorners, PictureSize } from "./PictureFlyouts";
import { ColorFlyout, HIGHLIGHT_COLORS, SHADE_COLORS, TEXT_COLORS } from "./ColorFlyout";
import { Flyout, FlyoutItem, useIsPhone } from "./Flyout";
import { LinkFlyout, useLinkAsk } from "./LinkFlyout";
import { SectionFlyout } from "./SectionFlyout";
import { StyleGallery } from "./StyleGallery";
import { TableFlyout } from "./TableFlyout";
import { TabsPanel } from "./TabsDialog";
import { TablePlacePanel } from "./TablePlace";
import { curDepth, setLetterSpacing, setUnderlineColor, setUnderlineKind, toggleCaps, toggleDoubleStrike } from "../marks/RunDepth";
import { TableBorders } from "./TableBorders";
import { applyTableLook, TABLE_LOOKS } from "../tables/borders";
import { sortRows, splitTable, tableToText } from "../tables/convert";
import { SPECIAL_CHARACTERS, SYMBOL_GROUPS } from "./symbols";
import { withKeys, keyFor, keyLabel, titleFor } from "../commands/catalog";

/** How notes may be numbered, and where footnotes start again. */
const NOTE_FORMAT_NAMES: [NoteFormat, string][] = [
  ["1", "1 2 3"],
  ["i", "i ii iii"],
  ["I", "I II III"],
  ["a", "a b c"],
  ["A", "A B C"],
  ["*", "* \u2020 \u2021"],
];
const NOTE_RESTART_NAMES: [NoteRestart, string][] = [
  ["doc", "Numbered through the document"],
  ["section", "From 1 again at each section"],
  ["page", "From 1 again on each page"],
];

export type RibbonTab = "home" | "insert" | "layout" | "review" | "table" | "picture";

const TABS: { id: RibbonTab; label: string }[] = [
  { id: "home", label: "Home" },
  { id: "insert", label: "Insert" },
  { id: "layout", label: "Layout" },
  { id: "review", label: "Review" },
];
/** Tabs that are there while there is something for them to act on. */
const TABLE_TAB = { id: "table" as const, label: "Table" };
const PICTURE_TAB = { id: "picture" as const, label: "Picture" };

/** The underlines offered by name. */
const UNDERLINE_NAMES: [UnderlineKind | "single", string][] = [
  ["single", "Underline"],
  ["double", "Double underline"],
  ["dotted", "Dotted underline"],
  ["dashed", "Dashed underline"],
  ["wavy", "Wavy underline"],
];

/** Letter spacing offered by name, points. */
const LETTER_SPACINGS: [number, string][] = [
  [-0.5, "Letters closer"],
  [0, "Letters as the font sets them"],
  [1, "Letters wider apart"],
  [2, "Letters much wider apart"],
];

const TABLE_LINES_NAMES: [TableLines, string][] = [
  ["all", "All lines"],
  ["rows", "Lines between rows"],
  ["box", "A box around it"],
  ["none", "No lines"],
];

export interface RibbonActions {
  find?: () => void;
  comments?: () => void;
  /** Open the list of suggested changes. */
  changes?: () => void;
  /** Open the Check panel. */
  check?: () => void;
  history?: () => void;
  /** Open the inspector at a part of it (see DocSettingsPanel). */
  pageSetup?: (section?: SetupSection) => void;
  preview?: () => void;
  print?: () => void;
  readAloud?: () => void;
  /** Compare with a Word file. */
  compareFile?: () => void;
}

interface Group {
  id: string;
  /** What the group is called in the "more" menu. */
  label: string;
  content: ReactNode;
}

const MARGINS: { label: string; hint: string; patch: Partial<DocSettings> }[] = [
  { label: "Normal", hint: "1″ all round", patch: { mt: 1, mb: 1, ml: 1, mr: 1 } },
  { label: "Narrow", hint: "0.5″ all round", patch: { mt: 0.5, mb: 0.5, ml: 0.5, mr: 0.5 } },
  { label: "Moderate", hint: "1″ top and bottom, 0.75″ sides", patch: { mt: 1, mb: 1, ml: 0.75, mr: 0.75 } },
  { label: "Wide", hint: "1″ top and bottom, 2″ sides", patch: { mt: 1, mb: 1, ml: 2, mr: 2 } },
  { label: "Writing sheet", hint: "the app's own: a wide left margin", patch: { mt: 0.86, mb: 1, ml: 1.5, mr: 1 } },
];

const CASES: { kind: CaseKind; label: string }[] = [
  { kind: "sentence", label: "Sentence case." },
  { kind: "lower", label: "lowercase" },
  { kind: "upper", label: "UPPERCASE" },
  { kind: "title", label: "Capitalize Each Word" },
  { kind: "toggle", label: "tOGGLE cASE" },
];

const NUMBERINGS: { type: string | null; label: string }[] = [
  { type: null, label: "1.  2.  3." },
  { type: "a", label: "a.  b.  c." },
  { type: "A", label: "A.  B.  C." },
  { type: "i", label: "i.  ii.  iii." },
  { type: "I", label: "I.  II.  III." },
  { type: LEGAL, label: "1.  1.1.  1.1.1." },
];

const MARKER_NAMES: Record<BulletMarker, string> = {
  disc: "Bullet",
  circle: "Hollow bullet",
  square: "Square",
  dash: "Dash",
  arrow: "Arrow",
  check: "Tick",
};

/** A bullet of the writer's own: one character, typed or pasted. */
function OwnBullet({ value, onCommit }: { value: string; onCommit: (marker: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const marker = draft === null ? null : ownBulletValue(draft);
    setDraft(null);
    if (marker && ownBullet(marker) !== value) onCommit(marker);
  };
  return (
    <label className="wf-flyout-field">
      <span>Your own</span>
      <input
        type="text"
        className="wf-own-bullet"
        aria-label="Your own bullet: one character"
        title="Type or paste one character to use as the bullet"
        placeholder="★"
        // (Room for a character that takes two code units.)
        maxLength={4}
        value={draft ?? value}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.blur();
          } else if (e.key === "Escape") setDraft(null);
        }}
      />
    </label>
  );
}

const BORDERS: { sides: string; label: string }[] = [
  { sides: "tblr", label: "Box" },
  { sides: "b", label: "Line below" },
  { sides: "t", label: "Line above" },
  { sides: "tb", label: "Lines above and below" },
  { sides: "l", label: "Bar at the left" },
];

const LINES = [1, 1.15, 1.5, 2];

const ALIGNMENTS: { value: "left" | "center" | "right" | "justify"; label: string; icon: ReactNode }[] = [
  { value: "left", label: "Left", icon: <AlignLeft size={14} /> },
  { value: "center", label: "Center", icon: <AlignCenter size={14} /> },
  { value: "right", label: "Right", icon: <AlignRight size={14} /> },
  { value: "justify", label: "Justified", icon: <AlignJustify size={14} /> },
];
/** A command's name with its keys in a Document (the ribbon is a Document's). */
const tip = (id: string, name?: string, ...also: string[]) => titleFor(id, "none", name, ...also);
const hintOf = (id: string) => keyFor(id, "none") || undefined;

/**
 * The Document format's ribbon: Home, Insert, Layout and Review, each a row
 * of groups. Groups that don't fit move into a "more" menu, last first; on
 * a phone the row scrolls instead and menus open as sheets.
 *
 * Formatting on part of a paragraph, colours, indents, borders and
 * checklists are schema level 2: where the document is held to level 1 (its
 * server hasn't been updated) those controls aren't shown, and typeface and
 * size apply to whole paragraphs as they always did.
 */
export function Ribbon({
  editor,
  settings,
  onPatchSettings,
  uploadImage,
  actions,
  showMarks,
  onToggleMarks,
  fontTable = {},
  onFontUsed,
  format,
  onSaveStyle,
  review,
  trailing,
}: {
  editor: Editor;
  settings: DocSettings;
  onPatchSettings: (patch: Partial<DocSettings>) => void;
  /** Where a picture goes when one is added (a server's attachments, or
   *  beside the document on this device). Absent: no Picture button. */
  uploadImage?: ImageUploader;
  actions: RibbonActions;
  showMarks: boolean;
  onToggleMarks: () => void;
  /** What the document knows about the fonts it uses (names, kinds). */
  fontTable?: Record<string, FontInfo>;
  /** A font was applied: record it with the document. */
  onFontUsed?: (id: string, info?: FontInfo) => void;
  /** The document's styles, and the schema level it may use here. */
  format: FormatContext;
  /** Change one of the document's styles (absent: it can't be edited). */
  onSaveStyle?: (id: string, entry: StyleEntry | null) => void;
  /** Editing / Suggesting / Viewing, and the suggested changes. */
  review?: ReviewState;
  trailing?: ReactNode;
}) {
  const [tab, setTab] = useState<RibbonTab>("home");
  // A picture selected brings its tab up — until another tab is chosen
  // while it's still selected.
  const [pictureAside, setPictureAside] = useState(false);
  const phone = useIsPhone();
  const fileRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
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

  // ⌘K in the text, or the command list: the link form, wherever the
  // ribbon is.
  const [linkSignal, setLinkSignal] = useState(0);
  useEffect(
    () =>
      useLinkAsk.subscribe(() => {
        setTab("insert");
        setLinkSignal((n) => n + 1);
      }),
    [],
  );

  // The format painter: in hand with what it picked up, it paints the next
  // selection made in the text, or each one when it was picked up with a
  // double click (Escape puts it down).
  const paint = usePainter((s) => s.paint);
  const painting = usePainter((s) => s.sticky);
  useEffect(() => () => usePainter.getState().putDown(), []);
  useEffect(() => {
    if (!paint) return;
    const dom = editor.view.dom;
    dom.classList.add("wf-painting");
    const apply = () => {
      // After the browser has settled the selection the pointer made.
      setTimeout(() => {
        if (editor.isDestroyed || usePainter.getState().paint !== paint) return;
        paintFormat(editor, paint);
        if (!usePainter.getState().sticky) usePainter.getState().putDown();
      }, 0);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") usePainter.getState().putDown();
    };
    dom.addEventListener("pointerup", apply);
    window.addEventListener("keydown", onKey);
    return () => {
      dom.classList.remove("wf-painting");
      dom.removeEventListener("pointerup", apply);
      window.removeEventListener("keydown", onKey);
    };
  }, [paint, editor]);

  const chain = () => editor.chain().focus();
  const cur = curTypography(editor);
  const rich = format.level >= 2;
  const inTable = rich && isInTable(editor.state);
  const tableNow = inTable ? curTable(editor) : null;
  const picture = rich ? selectedImage(editor) : null;
  const hasPicture = !!picture;
  useEffect(() => {
    if (!hasPicture) setPictureAside(false);
  }, [hasPicture]);
  const tabs = [...TABS, ...(inTable ? [TABLE_TAB] : []), ...(hasPicture ? [PICTURE_TAB] : [])];
  const shown: RibbonTab = hasPicture && !pictureAside ? "picture" : tab === "table" && !inTable ? "home" : tab === "picture" ? "home" : tab;
  const pickTab = (id: RibbonTab) => {
    setPictureAside(hasPicture && id !== "picture");
    if (id !== "picture") setTab(id);
  };
  const run = curRun(editor, format);
  const para = curParaFormat(editor);
  const border = parseBorder(para.bdr);

  const allowImages = !!uploadImage;
  const insertImage = async (file: File) => {
    if (!uploadImage) return;
    setUploading(true);
    try {
      chain().setImage({ src: await uploadImage(file) }).run();
    } catch (e) {
      toastError(isCmdError(e) ? e.message : "That picture couldn’t be added.");
    } finally {
      setUploading(false);
    }
  };

  /** Another picture in the selected one's place (its width and words stay). */
  const replaceImage = async (file: File) => {
    if (!uploadImage) return;
    setUploading(true);
    try {
      const info = sniff(new Uint8Array(await file.arrayBuffer()));
      const src = await uploadImage(file);
      replacePicture(editor, src, info ? { w: info.w, h: info.h } : null);
    } catch (e) {
      toastError(isCmdError(e) ? e.message : "That picture couldn’t be added.");
    } finally {
      setUploading(false);
    }
  };

  const btn = (title: string, icon: ReactNode, run: () => void, active = false, disabled = false, label?: string) => (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={`${active ? "active" : ""}${label ? " labelled" : ""}`}
      disabled={disabled}
      // Mousedown only keeps the editor's focus; the action runs on click,
      // so the keyboard (Enter/Space on a focused button) works too.
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {icon}
      {label && <span>{label}</span>}
    </button>
  );

  const sizes = [...new Set([...SIZE_LADDER, ...(run.mixed.size ? [] : [run.size])])].sort((a, b) => a - b);
  const item = editor.isActive("taskItem") ? "taskItem" : editor.isActive("listItem") ? "listItem" : null;
  const inOrdered = editor.isActive("orderedList");
  const listStart = inOrdered ? listStartAt(editor) : null;
  const toc = rich ? tocAt(editor) : null;
  const usedFonts = [
    ...(settings.bodyFont ? [settings.bodyFont] : []),
    ...styleFonts(format.styles),
    ...fontKey(editor).split("|").filter(Boolean),
  ];
  const defaults = resolveStyles(bodyLook(settings));

  const home: Group[] = [
    {
      id: "history",
      label: "Undo",
      content: (
        <>
          {btn(withKeys("Undo", "Mod-z"), <Undo2 size={15} />, () => chain().undo().run(), false, !editor.can().undo())}
          {btn(tip("doc.redo", "Redo"), <Redo2 size={15} />, () => chain().redo().run(), false, !editor.can().redo())}
          <button
            type="button"
            title={paint ? withKeys(painting ? "Stop painting" : "Put the brush down", "Escape") : tip("doc.format.copy", "Format painter. Click it, then select the text to paint. Double-click it to paint more than once")}
            aria-label="Format painter"
            aria-pressed={!!paint}
            className={paint ? "active" : ""}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              const brush = usePainter.getState();
              // The second click of a double click: what the first picked up stays in hand.
              if (e.detail >= 2) brush.pickUp(brush.paint ?? pickUpFormat(editor, format.level), true);
              else if (brush.paint) brush.putDown();
              else brush.pickUp(pickUpFormat(editor, format.level));
            }}
          >
            <Paintbrush size={15} />
          </button>
        </>
      ),
    },
    {
      id: "style",
      label: "Style",
      content: (
        <StyleGallery
          editor={editor}
          styles={format.styles}
          defaults={defaults}
          fonts={usedFonts}
          fontTable={fontTable}
          onSave={onSaveStyle}
          onFontUsed={onFontUsed}
          onBodyText={actions.pageSetup ? () => actions.pageSetup?.("body") : undefined}
        />
      ),
    },
    {
      id: "font",
      label: "Font",
      content: (
        <>
          <FontPicker
            value={run.mixed.font ? null : run.font}
            docFonts={usedFonts}
            docTable={fontTable}
            defaultLabel={run.mixed.font ? "Mixed" : "Body font"}
            title={rich ? "Font" : "Paragraph font"}
            className="wf-ribbon-font"
            onPick={(id, info) => {
              setRunFont(editor, id, format.level);
              if (id) onFontUsed?.(id, info);
            }}
          />
          <select
            className="wf-ribbon-select wf-ribbon-size"
            title={rich ? "Size" : "Paragraph size"}
            aria-label="Size"
            value={run.mixed.size ? "" : run.size}
            onChange={(e) => {
              if (e.target.value) setRunSize(editor, Number(e.target.value), format.level);
            }}
          >
            {run.mixed.size && <option value="">–</option>}
            {sizes.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </>
      ),
    },
    {
      id: "character",
      label: "Text",
      content: (
        <>
          {btn(withKeys("Bold", "Mod-b"), <Bold size={15} />, () => toggleWordMark(editor, "bold"), editor.isActive("bold"))}
          {btn(withKeys("Italic", "Mod-i"), <Italic size={15} />, () => toggleWordMark(editor, "italic"), editor.isActive("italic"))}
          {btn(withKeys("Underline", "Mod-u"), <Underline size={15} />, () => toggleWordMark(editor, "underline"), editor.isActive("underline"))}
          {rich && (
            <ColorFlyout
              title="Text color"
              icon={<Baseline size={15} />}
              value={run.mixed.color ? null : run.color}
              colors={TEXT_COLORS}
              noneLabel="Automatic"
              onPick={(c) => setRunColor(editor, c)}
            />
          )}
          {rich && (
            <ColorFlyout
              title="Highlight"
              icon={<Highlighter size={15} />}
              value={run.mixed.highlight ? null : run.highlight}
              colors={HIGHLIGHT_COLORS}
              noneLabel="No highlight"
              onPick={(c) => setHighlight(editor, c)}
            />
          )}
          {/* Used now and then: one click away, and lit when one of them is on. */}
          <Flyout
            title="More text formatting"
            icon={<MoreHorizontal size={16} />}
            caret={false}
            active={editor.isActive("strike") || editor.isActive("code") || !!run.vscript}
          >
            {(close) => (
              <>
                <FlyoutItem
                  checked={editor.isActive("strike")}
                  onPick={() => {
                    chain().toggleStrike().run();
                    close();
                  }}
                >
                  <Strikethrough size={14} /> Strikethrough
                </FlyoutItem>
                {rich && (
                  <FlyoutItem
                    checked={run.vscript === "sub"}
                    hint={keyLabel("Mod-=")}
                    onPick={() => {
                      toggleScript(editor, "sub");
                      close();
                    }}
                  >
                    <Subscript size={14} /> Subscript
                  </FlyoutItem>
                )}
                {rich && (
                  <FlyoutItem
                    checked={run.vscript === "super"}
                    hint={keyLabel("Mod-Shift-=")}
                    onPick={() => {
                      toggleScript(editor, "super");
                      close();
                    }}
                  >
                    <Superscript size={14} /> Superscript
                  </FlyoutItem>
                )}
                <FlyoutItem
                  checked={editor.isActive("code")}
                  hint={hintOf("doc.code")}
                  onPick={() => {
                    chain().toggleCode().run();
                    close();
                  }}
                >
                  <Code size={14} /> Inline code
                </FlyoutItem>
                <hr />
                {/* (These two stay open: a size is often stepped more than once.) */}
                <FlyoutItem hint={keyLabel("Mod-Shift-.")} onPick={() => stepRunSize(editor, 1, format)}>
                  <AArrowUp size={14} /> Larger
                </FlyoutItem>
                <FlyoutItem hint={keyLabel("Mod-Shift-,")} onPick={() => stepRunSize(editor, -1, format)}>
                  <AArrowDown size={14} /> Smaller
                </FlyoutItem>
                <hr />
                <div className="wf-flyout-heading">
                  <CaseSensitive size={14} /> Change case
                </div>
                {CASES.map((c) => (
                  <FlyoutItem
                    key={c.kind}
                    disabled={editor.state.selection.empty}
                    onPick={() => {
                      changeCase(editor, c.kind);
                      close();
                    }}
                  >
                    {c.label}
                  </FlyoutItem>
                ))}
                {format.level >= 4 && (
                  <>
                    <hr />
                    <div className="wf-flyout-heading">Underline and line through</div>
                    {UNDERLINE_NAMES.map(([kind, label]) => (
                      <FlyoutItem
                        key={kind}
                        checked={curDepth(editor).ul === kind}
                        onPick={() => {
                          setUnderlineKind(editor, kind === "single" ? null : kind);
                          close();
                        }}
                      >
                        {label}
                      </FlyoutItem>
                    ))}
                    <ColorFlyout title="Underline color" icon={<Underline size={14} />} label="Underline color" className="wf-flyout-row" value={curDepth(editor).ulc} colors={TEXT_COLORS} noneLabel="As the text" onPick={(c) => setUnderlineColor(editor, c)} />
                    <FlyoutItem
                      checked={curDepth(editor).dstrike}
                      onPick={() => {
                        toggleDoubleStrike(editor);
                        close();
                      }}
                    >
                      Double line through
                    </FlyoutItem>
                    <div className="wf-flyout-heading">Capitals and spacing</div>
                    <FlyoutItem
                      checked={curDepth(editor).caps === "all"}
                      hint="the letters stay as typed"
                      onPick={() => {
                        toggleCaps(editor, "all");
                        close();
                      }}
                    >
                      All capitals
                    </FlyoutItem>
                    <FlyoutItem
                      checked={curDepth(editor).caps === "small"}
                      hint={hintOf("doc.caps.small")}
                      onPick={() => {
                        toggleCaps(editor, "small");
                        close();
                      }}
                    >
                      Small capitals
                    </FlyoutItem>
                    {LETTER_SPACINGS.map(([pt, label]) => (
                      <FlyoutItem
                        key={pt}
                        checked={(curDepth(editor).ls ?? 0) === pt}
                        onPick={() => {
                          setLetterSpacing(editor, pt || null);
                          close();
                        }}
                      >
                        {label}
                      </FlyoutItem>
                    ))}
                  </>
                )}
                <hr />
                <FlyoutItem
                  onPick={() => {
                    clearFormatting(editor);
                    close();
                  }}
                >
                  <RemoveFormatting size={14} /> Clear formatting
                </FlyoutItem>
              </>
            )}
          </Flyout>
        </>
      ),
    },
    {
      id: "lists",
      label: "Lists",
      content: (
        <>
          {btn(tip("doc.bullets", "Bulleted list"), <List size={15} />, () => chain().toggleBulletList().run(), editor.isActive("bulletList"))}
          {rich && editor.isActive("bulletList") && (
            <Flyout title="Bullet style" className="wf-ribbon-narrow">
              {(close) =>
                BULLET_MARKERS.map((m) => (
                  <FlyoutItem
                    key={m}
                    checked={editor.isActive("bulletList") && (editor.getAttributes("bulletList").marker ?? "disc") === m}
                    onPick={() => {
                      setBulletMarker(editor, m === "disc" ? null : m);
                      close();
                    }}
                  >
                    <span className="wf-marker-sample">{MARKER_GLYPH[m]}</span> {MARKER_NAMES[m]}
                  </FlyoutItem>
                )).concat(
                  <hr key="own-rule" />,
                  <OwnBullet
                    key="own"
                    value={ownBullet(editor.getAttributes("bulletList").marker) ?? ""}
                    onCommit={(marker) => {
                      setBulletMarker(editor, marker);
                      close();
                    }}
                  />,
                )
              }
            </Flyout>
          )}
          {btn("Numbered list", <ListOrdered size={15} />, () => chain().toggleOrderedList().run(), inOrdered)}
          {inOrdered && (
          <Flyout title="Numbering" className="wf-ribbon-narrow">
            {(close) => (
              <>
                {NUMBERINGS.map((n) => (
                  <FlyoutItem
                    key={n.label}
                    checked={inOrdered && (editor.getAttributes("orderedList").type ?? null) === n.type}
                    onPick={() => {
                      setNumbering(editor, n.type);
                      close();
                    }}
                  >
                    {n.label}
                  </FlyoutItem>
                ))}
                <hr />
                <FlyoutItem
                  disabled={!inOrdered}
                  onPick={() => {
                    setListStart(editor, "restart");
                    close();
                  }}
                >
                  Restart at 1
                </FlyoutItem>
                <FlyoutItem
                  disabled={!inOrdered}
                  onPick={() => {
                    setListStart(editor, "continue");
                    close();
                  }}
                >
                  Continue the list before
                </FlyoutItem>
                <label className="wf-flyout-field" title={listStart?.fixed ? "A list inside a 1.1. list takes its numbers from that list" : undefined}>
                  <span>Start at</span>
                  <NumberField value={listStart?.start ?? 1} min={1} max={LIST_START_MAX} step={1} disabled={!inOrdered || !!listStart?.fixed} onCommit={(v) => v !== null && setListStart(editor, v)} />
                </label>
              </>
            )}
          </Flyout>
          )}
          {rich && btn(withKeys("Checklist", "Mod-Shift-9"), <ListChecks size={15} />, () => toggleChecklist(editor), editor.isActive("taskList"))}
          {btn(
            tip("doc.indent.less", "Decrease indent", "Shift-Tab"),
            <IndentDecrease size={15} />,
            () => (item ? chain().liftListItem(item).run() : stepIndent(editor, -1)),
            false,
            !item && (!rich || !para.indL),
          )}
          {btn(
            tip("doc.indent.more", "Increase indent", "Tab"),
            <IndentIncrease size={15} />,
            () => (item ? chain().sinkListItem(item).run() : stepIndent(editor, 1)),
            false,
            !item && !rich,
          )}
        </>
      ),
    },
    {
      id: "paragraph",
      label: "Paragraph",
      content: (
        <>
          <Flyout
            title="Alignment"
            icon={cur.align === "center" ? <AlignCenter size={15} /> : cur.align === "right" ? <AlignRight size={15} /> : cur.align === "justify" ? <AlignJustify size={15} /> : <AlignLeft size={15} />}
          >
            {(close) =>
              ALIGNMENTS.map((a) => (
                <FlyoutItem
                  key={a.value}
                  checked={(cur.align ?? "left") === a.value}
                  hint={hintOf(`doc.align.${a.value}`)}
                  onPick={() => {
                    setDocAlign(editor, a.value);
                    close();
                  }}
                >
                  {a.icon} {a.label}
                </FlyoutItem>
              ))
            }
          </Flyout>
          <Flyout title="Line and paragraph spacing" icon={<UnfoldVertical size={15} />}>
            {(close) => (
              <>
                {LINES.map((v) => (
                  <FlyoutItem
                    key={v}
                    checked={cur.line === v && !para.lineRule}
                    hint={hintOf(`doc.line.${v === 1.5 ? "15" : v}`)}
                    onPick={() => {
                      if (rich) setLineHeight(editor, { multiple: v });
                      else setTypography(editor, { line: v });
                      close();
                    }}
                  >
                    {v === 1 ? "Single" : v === 2 ? "Double" : String(v)}
                  </FlyoutItem>
                ))}
                <FlyoutItem
                  checked={cur.line === null && !para.lineRule}
                  onPick={() => {
                    if (rich) setLineHeight(editor, { multiple: null });
                    else setTypography(editor, { line: null });
                    close();
                  }}
                >
                  As the style
                </FlyoutItem>
                <hr />
                <FlyoutItem
                  onPick={() => {
                    setTypography(editor, { sa: cur.sa ? null : 12 });
                    close();
                  }}
                >
                  {cur.sa ? "Remove space before paragraph" : "Add space before paragraph"}
                </FlyoutItem>
                <FlyoutItem
                  onPick={() => {
                    setTypography(editor, { sb: cur.sb === 0 ? null : 0 });
                    close();
                  }}
                >
                  {cur.sb === 0 ? "Restore space after paragraph" : "Remove space after paragraph"}
                </FlyoutItem>
                {actions.pageSetup && (
                  <>
                    <hr />
                    <FlyoutItem
                      onPick={() => {
                        close();
                        actions.pageSetup?.("indents");
                      }}
                    >
                      Indents and spacing…
                    </FlyoutItem>
                  </>
                )}
              </>
            )}
          </Flyout>
          <Flyout title="More paragraph formatting" icon={<MoreHorizontal size={16} />} caret={false} active={showMarks || !!border || !!para.shade}>
            {(closeMore) => (
              <>
          {rich && (
            <ColorFlyout
              title="Shading"
              icon={<PaintBucket size={14} />}
              label="Shading"
              className="wf-flyout-row"
              value={para.shade}
              colors={SHADE_COLORS}
              noneLabel="No shading"
              onPick={(c) => setShade(editor, c)}
            />
          )}
          {rich && (
            <Flyout title="Borders" icon={<Square size={14} />} label="Borders" className="wf-flyout-row" active={!!border}>
              {(close) => (
                <>
                  <FlyoutItem
                    checked={!border}
                    onPick={() => {
                      setBorder(editor, null);
                      close();
                    }}
                  >
                    No border
                  </FlyoutItem>
                  {BORDERS.map((b) => (
                    <FlyoutItem
                      key={b.sides}
                      checked={border?.sides === b.sides}
                      onPick={() => {
                        setBorder(editor, { sides: b.sides, width: border?.width ?? 0.75, color: border?.color ?? "#000000" });
                        close();
                      }}
                    >
                      {b.label}
                    </FlyoutItem>
                  ))}
                  <hr />
                  {[0.5, 0.75, 1.5, 2.25].map((w) => (
                    <FlyoutItem
                      key={w}
                      disabled={!border}
                      checked={!!border && border.width === w}
                      onPick={() => {
                        if (border) setBorder(editor, { ...border, width: w });
                        close();
                      }}
                    >
                      {w} pt
                    </FlyoutItem>
                  ))}
                </>
              )}
            </Flyout>
          )}
                <FlyoutItem
                  onPick={() => {
                    sortBlocks(editor);
                    closeMore();
                  }}
                >
                  <ArrowDownAZ size={14} /> Sort A to Z
                </FlyoutItem>
                <FlyoutItem
                  checked={showMarks}
                  hint={hintOf("doc.marks")}
                  onPick={() => {
                    onToggleMarks();
                    closeMore();
                  }}
                >
                  <Pilcrow size={14} /> Show paragraph marks
                </FlyoutItem>
              </>
            )}
          </Flyout>
        </>
      ),
    },
  ];

  const topLevel = editor.state.selection.$from.depth === 1;
  const insert: Group[] = [
    {
      id: "pages",
      label: "Breaks",
      content: btn(withKeys("Page break", "Mod-Enter"), <SeparatorHorizontal size={15} />, () => insertPageBreak(editor), false, false, "Page break"),
    },
    {
      id: "table",
      label: "Table",
      content: rich ? <TableFlyout editor={editor} /> : null,
    },
    {
      id: "link",
      label: "Link",
      content: (
        <>
          {allowImages && btn(uploading ? "Uploading…" : "Picture", <ImagePlus size={15} />, () => fileRef.current?.click(), false, uploading, "Picture")}
          <LinkFlyout editor={editor} openSignal={linkSignal} label="Link" />
        </>
      ),
    },
    {
      id: "notes",
      label: "Notes",
      content: rich ? (
        <>
          {btn(tip("doc.footnote", "Footnote: a note at the foot of the page"), <Asterisk size={15} />, () => insertNote(editor, "foot"), false, false, "Footnote")}
          {btn(tip("doc.endnote", "Endnote: a note at the end of the document"), null, () => insertNote(editor, "end"), false, false, "Endnote")}
          <Flyout title="How footnotes and endnotes are numbered" label="Note numbers" active={settings.fnFormat !== "1" || settings.enFormat !== "i" || settings.fnRestart !== "doc"}>
            {(close) => (
              <>
                <p className="wf-flyout-heading">Footnotes</p>
                {NOTE_FORMAT_NAMES.map(([value, label]) => (
                  <FlyoutItem key={`f${value}`} checked={settings.fnFormat === value} onPick={() => onPatchSettings({ fnFormat: value })}>
                    {label}
                  </FlyoutItem>
                ))}
                <hr />
                {NOTE_RESTART_NAMES.map(([value, label]) => (
                  <FlyoutItem key={value} checked={settings.fnRestart === value} onPick={() => onPatchSettings({ fnRestart: value })}>
                    {label}
                  </FlyoutItem>
                ))}
                <p className="wf-flyout-heading">Endnotes</p>
                {NOTE_FORMAT_NAMES.map(([value, label]) => (
                  <FlyoutItem key={`e${value}`} checked={settings.enFormat === value} onPick={() => onPatchSettings({ enFormat: value })}>
                    {label}
                  </FlyoutItem>
                ))}
                <hr />
                <FlyoutItem
                  onPick={() => {
                    const n = convertNotes(editor, "foot");
                    toast(n ? `${n} ${n === 1 ? "footnote is" : "footnotes are"} now ${n === 1 ? "an endnote" : "endnotes"}.` : "There are no footnotes.", "info");
                    close();
                  }}
                >
                  Make every footnote an endnote
                </FlyoutItem>
                <FlyoutItem
                  onPick={() => {
                    const n = convertNotes(editor, "end");
                    toast(n ? `${n} ${n === 1 ? "endnote is" : "endnotes are"} now ${n === 1 ? "a footnote" : "footnotes"}.` : "There are no endnotes.", "info");
                    close();
                  }}
                >
                  Make every endnote a footnote
                </FlyoutItem>
              </>
            )}
          </Flyout>
          <Flyout title="Table of contents: a list of the headings that stays up to date" icon={<TableOfContents size={15} />} label="Contents" className="wf-ribbon-narrow">
            {(close) => (
              <>
                <FlyoutItem
                  disabled={!topLevel}
                  onPick={() => {
                    insertToc(editor, toc?.depth);
                    close();
                  }}
                >
                  Insert a table of contents
                </FlyoutItem>
                <hr />
                <div className="wf-flyout-heading">Headings it lists</div>
                {[1, 2, 3, 4, 5, 6].map((depth) => (
                  <FlyoutItem
                    key={depth}
                    disabled={!toc}
                    checked={toc?.depth === depth}
                    onPick={() => {
                      setTocDepth(editor, depth);
                      close();
                    }}
                  >
                    {depth === 1 ? "Heading 1 only" : `Heading 1 to ${depth}`}
                  </FlyoutItem>
                ))}
                <hr />
                <FlyoutItem
                  checked={settings.tocNumbers}
                  hint="on the printed page"
                  onPick={() => {
                    onPatchSettings({ tocNumbers: !settings.tocNumbers });
                    close();
                  }}
                >
                  Page numbers
                </FlyoutItem>
              </>
            )}
          </Flyout>
        </>
      ) : null,
    },
    {
      id: "symbols",
      label: "Symbols",
      content: (
        <Flyout title="Symbol" icon={<Omega size={15} />} label="Symbol" panelClass="wf-symbols">
          {() => (
            <>
              {SYMBOL_GROUPS.map((group) => (
                <div key={group.label} className="wf-symbol-group">
                  <span>{group.label}</span>
                  <div>
                    {group.symbols.map((s) => (
                      <button key={s} type="button" title={s} onClick={() => chain().insertContent(s).run()}>
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {/* The ones that cannot be told apart by eye, by name. */}
              <div className="wf-symbol-group wf-symbol-named">
                <span>Spaces and hyphens</span>
                {SPECIAL_CHARACTERS.map((c) => (
                  <FlyoutItem key={c.id} hint={c.hint} onPick={() => insertSpecial(editor, c.id)}>
                    {c.label}
                  </FlyoutItem>
                ))}
              </div>
            </>
          )
          }
        </Flyout>
      ),
    },
    {
      id: "more-insert",
      label: "More",
      content: (
        <Flyout title="More to insert" icon={<MoreHorizontal size={16} />} label="More">
          {(close) => {
            const pick = (run: () => void) => () => {
              run();
              close();
            };
            return (
              <>
                <FlyoutItem checked={editor.isActive("blockquote")} onPick={pick(() => chain().toggleBlockquote().run())}>
                  <Quote size={14} /> Quote
                </FlyoutItem>
                <FlyoutItem checked={editor.isActive("codeBlock")} onPick={pick(() => chain().toggleCodeBlock().run())}>
                  <SquareCode size={14} /> Code block
                </FlyoutItem>
                <FlyoutItem onPick={pick(() => chain().setHorizontalRule().run())}>
                  <Minus size={14} /> Divider line
                </FlyoutItem>
                <FlyoutItem hint={keyLabel("Shift-Enter")} onPick={pick(() => chain().setHardBreak().run())}>
                  <WrapText size={14} /> Line break
                </FlyoutItem>
                <FlyoutItem onPick={pick(() => insertDate(editor))}>
                  <CalendarDays size={14} /> Today’s date
                </FlyoutItem>
                {rich && (
                  <>
                    <hr />
                    <FlyoutItem checked={para.colBreak === true} hint="to the next column" onPick={pick(() => toggleColumnBreak(editor))}>
                      Column break
                    </FlyoutItem>
                    <FlyoutItem disabled={!topLevel} checked={!!para.sect} hint="a new page with its own setup" onPick={pick(() => setSection(editor, para.sect ? null : {}))}>
                      Section break
                    </FlyoutItem>
                  </>
                )}
              </>
            );
          }}
        </Flyout>
      ),
    },
  ];

  const landscape = settings.pageSize === CUSTOM_PAGE ? settings.pw > settings.ph : settings.landscape;
  const turn = (want: boolean) => {
    if (want === landscape) return;
    onPatchSettings(settings.pageSize === CUSTOM_PAGE ? { pw: settings.ph, ph: settings.pw } : { landscape: want });
  };
  const marginsNow = MARGINS.find((m) => Object.entries(m.patch).every(([k, v]) => settings[k as keyof DocSettings] === v));

  const layout: Group[] = [
    {
      id: "margins",
      label: "Margins",
      content: (
        <Flyout title="Margins" icon={<PanelTop size={15} />} label="Margins">
          {(close) => (
            <>
              {MARGINS.map((m) => (
                <FlyoutItem
                  key={m.label}
                  checked={marginsNow === m}
                  hint={m.hint}
                  onPick={() => {
                    onPatchSettings(m.patch);
                    close();
                  }}
                >
                  {m.label}
                </FlyoutItem>
              ))}
              {actions.pageSetup && (
                <>
                  <hr />
                  <FlyoutItem
                    onPick={() => {
                      close();
                      actions.pageSetup?.("margins");
                    }}
                  >
                    Custom margins…
                  </FlyoutItem>
                </>
              )}
            </>
          )}
        </Flyout>
      ),
    },
    {
      id: "paper",
      label: "Paper",
      content: (
        <>
          <select className="wf-ribbon-select" title="Paper size" value={settings.pageSize} onChange={(e) => onPatchSettings({ pageSize: e.target.value })}>
            {PAGE_SIZES.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
            {settings.pageSize === CUSTOM_PAGE && <option value={CUSTOM_PAGE}>Custom</option>}
          </select>
          <div className="wf-ribbon-seg" role="group" aria-label="Orientation">
            <button type="button" className={landscape ? "" : "active"} aria-pressed={!landscape} onClick={() => turn(false)}>
              Portrait
            </button>
            <button type="button" className={landscape ? "active" : ""} aria-pressed={landscape} onClick={() => turn(true)}>
              Landscape
            </button>
          </div>
        </>
      ),
    },
    {
      id: "columns",
      label: "Columns",
      content: (
        <Flyout title="Columns" icon={<Columns2 size={15} />} label="Columns">
          {(close) =>
            [1, 2, 3].map((n) => (
              <FlyoutItem
                key={n}
                checked={settings.cols === n}
                onPick={() => {
                  onPatchSettings({ cols: n });
                  close();
                }}
              >
                {n === 1 ? "One" : n === 2 ? "Two" : "Three"}
              </FlyoutItem>
            ))
          }
        </Flyout>
      ),
    },
    {
      id: "section",
      label: "Section",
      content: rich ? <SectionFlyout editor={editor} settings={settings} /> : null,
    },
    {
      id: "tabs",
      label: "Tab stops",
      content:
        format.level >= 4 ? (
          <Flyout title="Tab stops" icon={<ArrowRightToLine size={15} />} label="Tabs" active={!!curParaFormat(editor).tabs} panelClass="wf-tabs-flyout">
            {() => <TabsPanel editor={editor} settings={settings} onPatchSettings={onPatchSettings} />}
          </Flyout>
        ) : null,
    },
    {
      id: "setup",
      label: "Page setup",
      content: (
        <>
          {actions.pageSetup && btn("Headers, footers, page numbers and more", <FileCog size={15} />, () => actions.pageSetup?.("header"), false, false, "Header & footer")}
        </>
      ),
    },
    {
      id: "print-options",
      label: "Options",
      content: (
        <Flyout title="More page options" icon={<MoreHorizontal size={16} />} label="More" active={settings.hyphenate || settings.lineNumbers}>
          {(close) => (
            <>
              <FlyoutItem
                checked={settings.hyphenate}
                hint="break long words at line ends"
                onPick={() => {
                  onPatchSettings({ hyphenate: !settings.hyphenate });
                  close();
                }}
              >
                Hyphenation
              </FlyoutItem>
              <FlyoutItem
                checked={settings.lineNumbers}
                hint="in the margin"
                onPick={() => {
                  onPatchSettings({ lineNumbers: !settings.lineNumbers });
                  close();
                }}
              >
                Line numbers
              </FlyoutItem>
            </>
          )}
        </Flyout>
      ),
    },
  ];

  const pending = review?.items.length ?? 0;
  // Accept or reject what the selection is on; with nothing there, go to
  // the next change so the next click decides it.
  const decide = (verdict: "accept" | "reject") => {
    const here = selectedChanges(editor);
    if (here.length) resolveInEditor(editor, here, verdict);
    stepChange(editor, 1);
  };
  const reviewTab: Group[] = [
    {
      id: "tracking",
      label: "Changes",
      content: review ? (
        <>
          <select
            className="wf-ribbon-select wf-ribbon-mode"
            title={tip("doc.mode.toggle", "Editing changes the text. Suggesting proposes changes. Viewing shows the text with them accepted. Suggesting on or off")}
            aria-label="Mode"
            value={review.mode}
            onChange={(e) => review.setMode(e.target.value as ReviewMode)}
          >
            <option value="edit">Editing</option>
            {review.canSuggest && <option value="suggest">Suggesting</option>}
            <option value="view">Viewing</option>
          </select>
          {/* Nothing suggested: nothing to step through or decide. */}
          {pending > 0 && btn("Previous change", <ChevronUp size={15} />, () => stepChange(editor, -1))}
          {pending > 0 && btn("Next change", <ChevronDown size={15} />, () => stepChange(editor, 1))}
          {pending > 0 && btn("Accept this change", <Check size={15} />, () => decide("accept"), false, false, "Accept")}
          {pending > 0 && btn("Reject this change", <X size={15} />, () => decide("reject"), false, false, "Reject")}
          {pending > 0 && (
          <Flyout title="All changes" className="wf-ribbon-narrow">
            {(close) => (
              <>
                <FlyoutItem
                  onPick={() => {
                    resolveAll(editor, "accept");
                    close();
                  }}
                >
                  Accept all changes
                </FlyoutItem>
                <FlyoutItem
                  onPick={() => {
                    resolveAll(editor, "reject");
                    close();
                  }}
                >
                  Reject all changes
                </FlyoutItem>
              </>
            )}
          </Flyout>
          )}
          {actions.changes && btn("The list of suggested changes", null, actions.changes, false, false, pending ? `Changes (${pending})` : "Changes")}
        </>
      ) : null,
    },
    {
      id: "feedback",
      label: "Comments",
      content: actions.comments ? btn(tip("doc.comments", "Comments"), <MessageSquare size={15} />, actions.comments, false, false, "Comments") : null,
    },
    {
      id: "check",
      label: "Check",
      content: actions.check ? btn("Check the text for slips and for things written two ways (F7)", <SpellCheck size={15} />, actions.check, false, false, "Check") : null,
    },
    {
      id: "find",
      label: "Find",
      content: actions.find ? btn(withKeys("Find and replace", "Mod-f"), <Search size={15} />, actions.find, false, false, "Find") : null,
    },
    {
      id: "output",
      label: "Print",
      content: (
        <>
          {actions.preview && btn("Preview: every page as it will print", <Eye size={15} />, actions.preview, false, false, "Preview")}
          {actions.print && btn(withKeys("Print", "Mod-p"), <Printer size={15} />, actions.print, false, false, "Print")}
        </>
      ),
    },
    {
      id: "more-review",
      label: "More",
      content:
        actions.history || actions.compareFile || actions.readAloud ? (
          <Flyout title="More for reviewing" icon={<MoreHorizontal size={16} />} label="More">
            {(close) => {
              const pick = (run: () => void) => () => {
                close();
                run();
              };
              return (
                <>
                  {actions.history && (
                    <FlyoutItem hint="and compare a version with now" onPick={pick(actions.history)}>
                      <History size={14} /> Version history
                    </FlyoutItem>
                  )}
                  {actions.compareFile && (
                    <FlyoutItem hint="side by side" onPick={pick(actions.compareFile)}>
                      <GitCompareArrows size={14} /> Compare with a Word file
                    </FlyoutItem>
                  )}
                  {actions.readAloud && (
                    <FlyoutItem hint="from the caret" onPick={pick(actions.readAloud)}>
                      <Volume2 size={14} /> Read aloud
                    </FlyoutItem>
                  )}
                </>
              );
            }}
          </Flyout>
        ) : null,
    },
  ];

  const dims = pageDims(settings);
  const textWidth = (dims.w - settings.ml - settings.mr - settings.gutter) * 72;
  const table: Group[] = [
    {
      id: "rows",
      label: "Rows",
      content: (
        <>
          {btn("Insert a row above", <Rows3 size={15} />, () => tableCommands.rowAbove(editor), false, false, "Row above")}
          {btn("Insert a row below", null, () => tableCommands.rowBelow(editor), false, false, "Row below")}
        </>
      ),
    },
    {
      id: "columns",
      label: "Columns",
      content: (
        <>
          {btn("Insert a column to the left", <Columns3 size={15} />, () => tableCommands.columnLeft(editor), false, false, "Column left")}
          {btn("Insert a column to the right", null, () => tableCommands.columnRight(editor), false, false, "Column right")}
        </>
      ),
    },
    {
      id: "delete",
      label: "Delete",
      content: (
        <Flyout title="Delete" icon={<Trash2 size={15} />} label="Delete">
          {(close) => (
            <>
              <FlyoutItem
                onPick={() => {
                  tableCommands.deleteRow(editor);
                  close();
                }}
              >
                Delete row
              </FlyoutItem>
              <FlyoutItem
                onPick={() => {
                  tableCommands.deleteColumn(editor);
                  close();
                }}
              >
                Delete column
              </FlyoutItem>
              <hr />
              <FlyoutItem
                onPick={() => {
                  tableCommands.deleteTable(editor);
                  close();
                }}
              >
                Delete table
              </FlyoutItem>
            </>
          )}
        </Flyout>
      ),
    },
    {
      id: "merge",
      label: "Merge",
      content: (
        <>
          {btn("Merge the selected cells into one", <TableCellsMerge size={15} />, () => tableCommands.merge(editor), false, !inTable || !tableCommands.canMerge(editor), "Merge")}
          {btn("Split a merged cell", <TableCellsSplit size={15} />, () => tableCommands.split(editor), false, !inTable || !tableCommands.canSplit(editor), "Split")}
        </>
      ),
    },
    {
      id: "look",
      label: "Look",
      content: (
        <>
          {btn("Header row: the first row repeats when the table runs over a page", null, () => setTableAttrs(editor, { head: tableNow?.head ? null : true }), !!tableNow?.head, false, "Header row")}
          <Flyout title="Lines" icon={<Square size={15} />} label="Lines">
            {(close) =>
              TABLE_LINES_NAMES.map(([value, label]) => (
                <FlyoutItem
                  key={value}
                  checked={(tableNow?.lines ?? "all") === value}
                  onPick={() => {
                    setTableAttrs(editor, { lines: value });
                    close();
                  }}
                >
                  {label}
                </FlyoutItem>
              ))
            }
          </Flyout>
          <ColorFlyout title="Cell shading" icon={<PaintBucket size={15} />} value={tableNow?.bg ?? null} colors={SHADE_COLORS} noneLabel="No shading" onPick={(c) => tableCommands.shade(editor, c)} />
          <TableBorders editor={editor} />
          <Flyout title="Table looks" icon={<Palette size={15} />} label="Looks">
            {(close) =>
              TABLE_LOOKS.map((look) => (
                <FlyoutItem
                  key={look.id}
                  onPick={() => {
                    applyTableLook(editor, look.id);
                    close();
                  }}
                >
                  {look.name}
                </FlyoutItem>
              ))
            }
          </Flyout>
        </>
      ),
    },
    {
      id: "arrange",
      label: "Arrange",
      content: (
        <Flyout title="Sort, split and convert" icon={<ArrowDownAZ size={15} />} label="Arrange">
          {(close) => (
            <>
              <FlyoutItem
                hint="by this column"
                onPick={() => {
                  if (!sortRows(editor, 1)) toast("A cell that spans rows keeps this table from being sorted.", "info");
                  close();
                }}
              >
                Sort A to Z
              </FlyoutItem>
              <FlyoutItem
                hint="by this column"
                onPick={() => {
                  if (!sortRows(editor, -1)) toast("A cell that spans rows keeps this table from being sorted.", "info");
                  close();
                }}
              >
                Sort Z to A
              </FlyoutItem>
              <FlyoutItem
                hint="before this row"
                onPick={() => {
                  if (!splitTable(editor)) toast("A table splits before a row other than its first, where no cell spans the split.", "info");
                  close();
                }}
              >
                Split the table
              </FlyoutItem>
              <FlyoutItem
                hint="cells parted by tabs"
                onPick={() => {
                  tableToText(editor);
                  close();
                }}
              >
                Make it text
              </FlyoutItem>
            </>
          )}
        </Flyout>
      ),
    },
    {
      id: "widths",
      label: "Widths",
      content: (
        <>
          {btn("Make this column narrower", null, () => stepColumn(editor, -1, textWidth), false, false, "Narrower")}
          {btn("Make this column wider", null, () => stepColumn(editor, 1, textWidth), false, false, "Wider")}
          {btn("Share the width of the text equally between the columns", null, () => setTableAttrs(editor, { cols: null }), false, !tableNow?.sized, "Even widths")}
        </>
      ),
    },
    {
      id: "place",
      label: "Size and place",
      content:
        format.level >= 4 ? (
          <Flyout
            title="Row height, where the words sit, where the table sits"
            icon={<Rows3 size={15} />}
            label="Size and place"
            active={!!tableNow && (tableNow.rowH !== null || tableNow.keep || tableNow.va !== null || tableNow.align !== null || tableNow.ind !== null)}
          >
            {() => <TablePlacePanel editor={editor} />}
          </Flyout>
        ) : null,
    },
  ];

  const sits = imageAlign(picture?.node.attrs.align);
  const place = (side: ImageAlign) => setImageAttrs(editor, { align: sits === side ? null : side });
  const pictureTab: Group[] = [
    {
      id: "place",
      label: "Position",
      content: (
        <>
          {btn("At the left", <AlignLeft size={15} />, () => place("left"), sits === "left" || sits === null)}
          {btn("In the middle", <AlignCenter size={15} />, () => place("center"), sits === "center")}
          {btn("At the right", <AlignRight size={15} />, () => place("right"), sits === "right")}
        </>
      ),
    },
    {
      id: "move",
      label: "Move",
      content: (
        <>
          {btn(withKeys("Move the picture up, over the block above", "Alt-ArrowUp"), <ArrowUp size={15} />, () => movePicture(editor, -1), false, !canMovePicture(editor, -1), "Up")}
          {btn(withKeys("Move the picture down, under the block below", "Alt-ArrowDown"), <ArrowDown size={15} />, () => movePicture(editor, 1), false, !canMovePicture(editor, 1), "Down")}
        </>
      ),
    },
    // (An outline and rounded corners are schema level 3: not on a server
    // that hasn't been updated.)
    ...(format && format.level >= 3
      ? [
          {
            id: "frame",
            label: "Border and corners",
            content: (
              <>
                <PictureBorder editor={editor} />
                <PictureCorners editor={editor} />
              </>
            ),
          },
        ]
      : []),
    {
      id: "size",
      label: "Size",
      content: <PictureSize editor={editor} />,
    },
    {
      id: "crop",
      label: "Crop and turn",
      content:
        format.level >= 4 || allowImages ? (
          <>
            {format.level >= 4 && btn("Crop the picture: drag its edges in, then Done", <Crop size={15} />, () => startCrop(editor), !!picture && !!curPictureView(editor)?.crop, false, "Crop")}
            {format.level >= 4 && btn("Turn it a quarter to the left", <RotateCcw size={15} />, () => turnPicture(editor, -1))}
            {format.level >= 4 && btn("Turn it a quarter to the right", <RotateCw size={15} />, () => turnPicture(editor, 1))}
            {allowImages && btn(uploading ? "Uploading…" : "Put another picture in its place", <Replace size={15} />, () => replaceRef.current?.click(), false, uploading, "Replace")}
          </>
        ) : null,
    },
    {
      id: "caption",
      label: "Caption and description",
      content: (
        <>
          <CaptionFlyout editor={editor} />
          <PictureAlt editor={editor} />
        </>
      ),
    },
  ];

  const groups =
    shown === "home" ? home : shown === "insert" ? insert : shown === "layout" ? layout : shown === "table" ? table : shown === "picture" ? pictureTab : reviewTab;
  // Suggesting is easy to forget about on another tab: it says so on all.
  const suggestingChip =
    review?.mode === "suggest" ? (
      <button type="button" className="wf-ribbon-suggesting" title="Your edits are suggestions. Click for the Review tab." onMouseDown={(e) => e.preventDefault()} onClick={() => pickTab("review")}>
        Suggesting
      </button>
    ) : null;

  return (
    <div className="wf-ribbon" data-phone={phone ? "" : undefined}>
      {/* Outside the groups: they're drawn twice (once to be measured). */}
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
        <input
          ref={replaceRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void replaceImage(file);
            e.target.value = "";
          }}
        />
      )}
      {!phone && (
        <div className="wf-ribbon-tabs" role="tablist" aria-label="Ribbon">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={shown === t.id}
              className={`${shown === t.id ? "active" : ""}${t.id === "table" || t.id === "picture" ? " contextual" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickTab(t.id)}
            >
              {t.label}
            </button>
          ))}
          {suggestingChip}
          {trailing && <span className="wf-ribbon-tail">{trailing}</span>}
        </div>
      )}
      <GroupRow
        key={shown}
        groups={groups}
        phoneFold={phone}
        leading={
          phone ? (
            <>
            {suggestingChip}
            <Flyout title="Ribbon tab" label={tabs.find((t) => t.id === shown)?.label} className="wf-ribbon-tabpick">
              {(close) =>
                tabs.map((t) => (
                  <FlyoutItem
                    key={t.id}
                    checked={shown === t.id}
                    onPick={() => {
                      pickTab(t.id);
                      close();
                    }}
                  >
                    {t.label}
                  </FlyoutItem>
                ))
              }
            </Flyout>
            </>
          ) : null
        }
        trailing={phone ? trailing : null}
      />
    </div>
  );
}

/**
 * A row of groups. When the row is too narrow, whole groups move out of
 * it — last first, so what's kept is what's used most. Widths are read
 * from a hidden copy of the row, so showing and hiding never feeds back
 * into the measurement. On a desktop the overflow goes into a "more"
 * menu; on a phone it folds under a chevron instead, in place — a
 * phone's ribbon never scrolls sideways.
 */
function GroupRow({ groups, phoneFold, leading, trailing }: { groups: Group[]; phoneFold: boolean; leading: ReactNode; trailing: ReactNode }) {
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(groups.length);
  const shown = groups.filter((g) => g.content !== null);
  // The phone fold: shut unless it was left open (the app's dropdown
  // law), remembered the way the manuscript strip's fold is. The row
  // remounts on every tab change, so the state is read back from store
  // each time rather than held here.
  const [more, setMore] = useState(() => {
    try {
      return localStorage.getItem("wf-ribbon-more") === "on";
    } catch {
      return false;
    }
  });
  const toggleMore = () =>
    setMore((m) => {
      const n = !m;
      try {
        localStorage.setItem("wf-ribbon-more", n ? "on" : "off");
      } catch {
        // A convenience only.
      }
      return n;
    });
  // When the bar can't hold the groups and the tail (the word count and
  // its goal) together, the tail folds with the overflow — the same
  // trade the manuscript strip makes. Its width is remembered from when
  // it last rode the bar, since folded it can't be measured there.
  const [tailFolded, setTailFolded] = useState(false);
  const tailWidth = useRef(0);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const compute = () => {
      const widths = [...measure.children].map((el) => (el as HTMLElement).offsetWidth);
      if (!phoneFold) {
        const MORE = 44;
        let used = 0;
        let count = 0;
        for (let i = 0; i < widths.length; i += 1) {
          const rest = i === widths.length - 1 ? 0 : MORE;
          if (used + widths[i] + rest > row.clientWidth) break;
          used += widths[i];
          count += 1;
        }
        setFit(Math.max(1, count));
        return;
      }
      // On a phone: the tab picker and the suggesting chip ride this row
      // too, and the row keeps its own padding — none of that is room the
      // groups can have. First try everything on the bar, tail and all;
      // if that doesn't fit, the tail folds with the overflow and the
      // toggle takes the room instead.
      const lead = row.querySelector<HTMLElement>(".wf-ribbon-tabpick");
      const chip = row.querySelector<HTMLElement>(".wf-ribbon-suggesting");
      const tail = row.querySelector<HTMLElement>(".wf-ribbon-tail");
      if (tail) tailWidth.current = tail.offsetWidth;
      const avail =
        row.clientWidth - (lead?.offsetWidth ?? 0) - (chip?.offsetWidth ?? 0) - 24;
      const fitting = (room: number) => {
        let used = 0;
        let count = 0;
        for (const w of widths) {
          if (used + w > room) break;
          used += w;
          count += 1;
        }
        return count;
      };
      if (widths.length <= 1 || fitting(avail - tailWidth.current) === widths.length) {
        setFit(Math.max(1, widths.length));
        setTailFolded(false);
        return;
      }
      let count = fitting(avail - 44 /* the fold toggle */);
      if (count === widths.length) count = widths.length - 1;
      setFit(Math.max(1, count));
      setTailFolded(true);
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(row);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [phoneFold, shown.length]);

  const visible = shown.slice(0, fit);
  const hidden = shown.slice(fit);

  return (
    <>
      <div className="wf-ribbon-row" ref={rowRef}>
        {leading}
        {visible.map((g) => (
          <div key={g.id} className="wf-ribbon-group" data-group={g.id}>
            {g.content}
          </div>
        ))}
        {!phoneFold && hidden.length > 0 && (
          <Flyout title="More" icon={<MoreHorizontal size={16} />} caret={false} panelClass="wf-ribbon-more">
            {() =>
              hidden.map((g) => (
                <div key={g.id} className="wf-ribbon-more-group">
                  <span>{g.label}</span>
                  <div className="wf-ribbon-group">{g.content}</div>
                </div>
              ))
            }
          </Flyout>
        )}
        {phoneFold && hidden.length > 0 && (
          <button
            type="button"
            className="wf-ribbon-fold-toggle"
            title={more ? "Fewer tools" : "More tools"}
            aria-label={more ? "Fewer tools" : "More tools"}
            aria-expanded={more}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleMore}
          >
            {more ? <ChevronUp size={19} /> : <ChevronDown size={19} />}
          </button>
        )}
        {trailing && (!phoneFold || !tailFolded) && <span className="wf-ribbon-tail">{trailing}</span>}
        <div className="wf-ribbon-measure" ref={measureRef} aria-hidden="true">
          {shown.map((g) => (
            <div key={g.id} className="wf-ribbon-group" inert>
              {g.content}
            </div>
          ))}
        </div>
      </div>
      {phoneFold && more && hidden.length > 0 && (
        <div className="wf-ribbon-more-row">
          {hidden.map((g) => (
            <div key={g.id} className="wf-ribbon-group" data-group={g.id}>
              {g.content}
            </div>
          ))}
          {trailing && tailFolded && <span className="wf-ribbon-tail">{trailing}</span>}
        </div>
      )}
    </>
  );
}
