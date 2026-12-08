// A table of contents' levels and page numbers, where a numbered list
// starts counting, and a bullet of the writer's own choosing: in the text,
// on the page, in Word files, and in the hands of an app from before them.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor, Extension, type JSONContent } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { NodeSelection } from "@tiptap/pm/state";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import JSZip from "jszip";
import * as Y from "yjs";

import { DEFAULT_SETTINGS, settingsFrom, type DocSettings } from "../src/apps/documents/docSettings";
import { TypesetSession, type DocRequest } from "../src/book/engine/run";
import type { DisplayList, DLItem, DLText } from "../src/book/engine/types";
import { loadFontFiles } from "../src/book/fonts/files";
import { buildDocModel } from "../src/doclayout/model";
import { readDocx } from "../src/docx/read";
import { writeDocx } from "../src/docx/write";
import { EDITOR_COMMANDS } from "../src/editor/commands/catalog";
import { runCommand, type CommandCtx } from "../src/editor/commands/run";
import { listStartAt, setListStart } from "../src/editor/format/commands";
import { setBulletMarker } from "../src/editor/nodes/TaskList";
import { insertToc, setTocDepth, tocAt } from "../src/editor/nodes/Toc";
import { contentSchema, docContentExtensions } from "../src/editor/schema/content";
import { levelOfJson } from "../src/editor/schema/levels";
import { bulletAttr, markerAttr, ownBullet, ownBulletValue } from "../src/editor/schema/sanitize";

const session = new TypesetSession();
const t = (text: string): JSONContent => ({ type: "text", text });
const p = (text: string): JSONContent => ({ type: "paragraph", content: [t(text)] });
const h = (level: number, text: string): JSONContent => ({ type: "heading", attrs: { level }, content: [t(text)] });
const li = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });
const ol = (attrs: Record<string, unknown> | null, ...items: JSONContent[]): JSONContent => ({ type: "orderedList", ...(attrs ? { attrs } : {}), content: items });
const ul = (marker: string | null, ...items: JSONContent[]): JSONContent => ({ type: "bulletList", ...(marker ? { attrs: { marker } } : {}), content: items });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });

async function layout(content: JSONContent, settings: Partial<DocSettings> = {}): Promise<DisplayList> {
  const model = buildDocModel(content, { title: "A Document", author: "A. Writer", settings: { ...DEFAULT_SETTINGS, ...settings }, date: "October 10, 2026", styles: {} });
  session.addFonts(await loadFontFiles(session.missingFamilies(model.families)));
  const req: DocRequest = { kind: "document", doc: model, families: model.families, images: [] };
  return (await session.layout(req)).dl;
}
const isText = (it: DLItem): it is DLText => it.t === "text";
/** A page's lines of text, top to bottom, each left to right. */
const linesOf = (dl: DisplayList, page = 0): string[] => {
  const rows = new Map<number, DLText[]>();
  for (const it of dl.pages[page].items) if (isText(it)) rows.set(Math.round(it.y * 10), [...(rows.get(Math.round(it.y * 10)) ?? []), it]);
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, items]) => items.sort((a, b) => a.x - b.x).map((i) => i.text).join(" "));
};
const editorOf = (content: JSONContent, more: unknown[] = []): Editor => new Editor({ element: mountPoint(), extensions: [...docContentExtensions(), ...(more as never[])], content });
const xmlOf = async (bytes: Uint8Array, part: string) => (await (await JSZip.loadAsync(bytes)).file(part)?.async("string")) ?? "";

// ------------------------------------------------------------ the contents: how deep

{
  const e = editorOf(doc({ type: "toc" }, h(1, "One"), h(2, "Two"), h(3, "Three"), h(4, "Four"), p("Words."), { type: "toc", attrs: { depth: 2 } }));
  const rows = (n: number) => [...e.view.dom.querySelectorAll(".wf-toc")][n].querySelectorAll(".wf-toc-row").length;
  e.commands.setTextSelection(8);
  check("with the caret in the text, the contents meant is the document's first", tocAt(e)?.pos === 0 && tocAt(e)?.depth === 3 && rows(0) === 3 && rows(1) === 2);
  check("it can list more levels", setTocDepth(e, 4) && e.getJSON().content?.[0]?.attrs?.depth === 4 && rows(0) === 4);
  check("or the chapters alone", setTocDepth(e, 1) && rows(0) === 1 && rows(1) === 2);
  check("the usual three are kept as nothing at all", setTocDepth(e, 3) && (e.getJSON().content?.[0]?.attrs?.depth ?? null) === null);
  check("the same again is no change", !setTocDepth(e, 3));
  let second = 0;
  e.state.doc.forEach((node, pos) => {
    if (node.type.name === "toc" && pos > 0) second = pos;
  });
  e.view.dispatch(e.state.tr.setSelection(NodeSelection.create(e.state.doc, second)));
  check("a contents that is selected is the one changed", tocAt(e)?.pos === second && setTocDepth(e, 6) && rows(1) === 4 && rows(0) === 3 && e.state.doc.nodeAt(second)?.attrs.depth === 6);
  check("out of range is the usual", setTocDepth(e, 9) && (e.state.doc.nodeAt(second)?.attrs.depth ?? null) === null);
  e.destroy();
  const none = editorOf(doc(p("No contents here.")));
  check("with no contents there is none to change", tocAt(none) === null && !setTocDepth(none, 2));
  none.commands.setTextSelection(1);
  check("a new one can be put in at a depth", insertToc(none, 5) && JSON.stringify(none.getJSON()).includes('"depth":5'));
  none.destroy();
}

// ------------------------------------------------------------ the contents: page numbers

{
  const content = doc({ type: "toc" }, h(1, "First chapter"), p("Some words."), { type: "heading", attrs: { level: 1, pageBreakBefore: true }, content: [t("Second chapter")] }, p("More words."));
  const withNumbers = linesOf(await layout(content));
  const dots = (line: string) => (line.match(/\./g) ?? []).length;
  check("a contents gives each heading its page, with dots up to it", withNumbers[0].startsWith("First chapter") && withNumbers[0].endsWith(" 1") && withNumbers[1].endsWith(" 2") && dots(withNumbers[0]) > 20, withNumbers.slice(0, 2).join(" | "));
  const plainDl = await layout(content, { tocNumbers: false });
  const plain = linesOf(plainDl);
  check("without page numbers it is the headings alone", plain[0] === "First chapter" && plain[1] === "Second chapter", plain.slice(0, 2).join(" | "));
  check("which are still links to them", plainDl.pages[0].items.filter((it) => it.t === "link").length === 2);
  check("the setting is on unless it says otherwise", settingsFrom(() => undefined).tocNumbers === true && settingsFrom((k) => (k === "tocNumbers" ? false : undefined)).tocNumbers === false && settingsFrom((k) => (k === "tocNumbers" ? "no" : undefined)).tocNumbers === true);
  check("a document that does not say has the same model as before", !("plain" in (buildDocModel(content, { title: "", author: "", settings: DEFAULT_SETTINGS, date: "", styles: {} }).blocks[0] as object)));

  // In a Word file.
  const numbered = await writeDocx(content, { title: "Contents", format: "none", settings: DEFAULT_SETTINGS, tocPages: ["1", "2"] });
  const bare = await writeDocx(content, { title: "Contents", format: "none", settings: { ...DEFAULT_SETTINGS, tocNumbers: false }, tocPages: ["1", "2"] });
  const a = await xmlOf(numbered.bytes, "word/document.xml");
  const b = await xmlOf(bare.bytes, "word/document.xml");
  check("Word is told to leave the page numbers out", a.includes(' TOC \\o "1-3" \\h \\z \\u ') && b.includes(' TOC \\o "1-3" \\n \\h \\z \\u '), b.match(/ TOC [^<]*/)?.[0]);
  check("and is given none", /First chapter<\/w:t><\/w:r><w:r><w:tab\/>/.test(a) && !/First chapter<\/w:t><\/w:r><w:r><w:tab\/>/.test(b) && !b.includes('w:leader="dot"'));
  const readA = await readDocx(numbered.bytes);
  const readB = await readDocx(bare.bytes);
  check("read back, the choice is the document's", readA.settings.tocNumbers === undefined && readB.settings.tocNumbers === false, JSON.stringify([readA.settings.tocNumbers, readB.settings.tocNumbers]));

  // By name.
  let settings = { ...DEFAULT_SETTINGS };
  const e = editorOf(content);
  const ctx: CommandCtx = { format: "none", rich: null, editable: true, settings, patchSettings: (patch) => (settings = { ...settings, ...patch }), shell: {} };
  check("the command list switches it", !!EDITOR_COMMANDS.find((r) => r.id === "doc.toc.numbers") && runCommand("doc.toc.numbers", e, ctx) && settings.tocNumbers === false);
  e.destroy();
}

// ------------------------------------------------------------ where a list starts

{
  const e = editorOf(doc(ol(null, li(p("One")), li(p("Two"))), p("Between."), ol({ type: "legal" }, li(p("Legal one"), ol(null, li(p("Inside")))), li(p("Legal two")))));
  e.commands.setTextSelection(4);
  check("a numbered list starts at 1", listStartAt(e)?.start === 1 && listStartAt(e)?.fixed === false);
  check("or at the number given", setListStart(e, 5) && e.getJSON().content?.[0]?.attrs?.start === 5 && listStartAt(e)?.start === 5);
  check("the same number again is no change", !setListStart(e, 5));
  check("a number out of range is brought in", setListStart(e, 0) && e.getJSON().content?.[0]?.attrs?.start === 1 && setListStart(e, 123456) && e.getJSON().content?.[0]?.attrs?.start === 9999);
  setListStart(e, 5);
  check("restart goes back to 1", setListStart(e, "restart") && e.getJSON().content?.[0]?.attrs?.start === 1);
  let betweenAt = 0;
  e.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === "Between.") betweenAt = pos;
  });
  e.commands.setTextSelection(betweenAt + 1);
  check("outside a list there is none to start", listStartAt(e) === null && !setListStart(e, 3));

  // A legal list: its numbers are a counter's, told where to begin.
  let legalAt = 0;
  let insideAt = 0;
  e.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === "Legal one") legalAt = pos;
    if (node.isText && node.text === "Inside") insideAt = pos;
  });
  e.commands.setTextSelection(legalAt + 1);
  const legalDom = () => e.view.dom.querySelector('ol[type="legal"]') as HTMLElement;
  check("a legal list from 1 needs telling nothing", !legalDom().style.counterReset);
  check("one that starts at 4 says so to its counter", setListStart(e, 4) && legalDom().style.counterReset === "wf-legal 3", legalDom().getAttribute("style") ?? "");
  e.commands.setTextSelection(insideAt + 1);
  check("a list inside it takes its numbers from it", listStartAt(e)?.fixed === true);
  e.commands.setTextSelection(legalAt + 1);
  setListStart(e, "restart");
  check("back at 1, the counter is left alone again", !legalDom().style.counterReset);
  setListStart(e, 4);

  const content = e.getJSON();
  const lines = linesOf(await layout(content));
  check("on the page the legal list counts from there, and the list inside follows", lines.some((l) => l.startsWith("4. Legal one")) && lines.some((l) => l.startsWith("4.1. Inside")) && lines.some((l) => l.startsWith("5. Legal two")), lines.join(" | "));
  const written = await writeDocx(content, { title: "Lists", format: "none", settings: DEFAULT_SETTINGS });
  const numbering = await xmlOf(written.bytes, "word/numbering.xml");
  check("in Word the legal list starts there too", /<w:multiLevelType w:val="multilevel"\/><w:lvl w:ilvl="0"><w:start w:val="4"\/>/.test(numbering), numbering.match(/<w:multiLevelType w:val="multilevel"\/>.{0,80}/)?.[0]);
  const read = await readDocx(written.bytes);
  const legalRead = read.content.content?.find((n) => n.type === "orderedList" && n.attrs?.type === "legal");
  check("and read back", legalRead?.attrs?.start === 4, JSON.stringify(legalRead?.attrs));
  e.destroy();
}

// ------------------------------------------------------------ a bullet of the writer's own

{
  check("one character is a bullet", ownBullet("ch:★") === "★" && ownBullet("ch:»") === "»" && bulletAttr("ch:★") === "ch:★" && markerAttr("ch:★") === null);
  check("a character outside the first plane is one character", ownBullet(`ch:${String.fromCodePoint(0x1f58a)}`) === String.fromCodePoint(0x1f58a));
  check("more than one is not, nor a space, nor nothing", ownBullet("ch:ab") === null && ownBullet("ch: ") === null && ownBullet("ch:") === null && ownBullet("star") === null && ownBullet(7) === null && bulletAttr("ch:ab") === null);
  check("what is typed becomes its first character", ownBulletValue(" ★★ ") === "ch:★" && ownBulletValue("") === null && ownBulletValue("  ") === null);
  check("the named bullets are as they were", bulletAttr("dash") === "dash" && bulletAttr("nope") === null);

  const e = editorOf(doc(ul(null, li(p("An item")), li(p("Another")))));
  e.commands.setTextSelection(4);
  check("a list takes it", setBulletMarker(e, "ch:★") && e.getJSON().content?.[0]?.attrs?.marker === "ch:★");
  const dom = e.view.dom.querySelector("ul") as HTMLElement;
  check("and tells the stylesheet which character to draw", dom.getAttribute("data-marker") === "ch:★" && dom.style.getPropertyValue("--wf-bullet") === '"★  "', dom.getAttribute("style") ?? "");
  const pasted = new Editor({ element: mountPoint(), extensions: docContentExtensions(), content: e.getHTML() });
  check("from its HTML it is the same list", pasted.getJSON().content?.[0]?.type === "bulletList" && pasted.getJSON().content?.[0]?.attrs?.marker === "ch:★", JSON.stringify(pasted.getJSON().content?.[0]?.attrs));
  pasted.destroy();
  setBulletMarker(e, 'ch:"');
  check("a quote mark is written so the stylesheet reads it as one", (e.view.dom.querySelector("ul") as HTMLElement).style.getPropertyValue("--wf-bullet") === '"\\"  "', (e.view.dom.querySelector("ul") as HTMLElement).getAttribute("style") ?? "");
  check("the usual bullet takes it off again", setBulletMarker(e, null) && (e.getJSON().content?.[0]?.attrs?.marker ?? null) === null && !(e.view.dom.querySelector("ul") as HTMLElement).hasAttribute("data-marker"));
  check("something that is no bullet changes it to the usual", setBulletMarker(e, "ch:ab") && (e.getJSON().content?.[0]?.attrs?.marker ?? null) === null);
  e.destroy();

  const content = doc(ul("ch:★", li(p("Starred")), li(p("Also starred"))), ul("ch:»", li(p("Guillemet"))), ul("dash", li(p("Dashed"))));
  check("it needs no newer kind of document", levelOfJson(content) <= 2 && contentSchema().nodeFromJSON(content).firstChild?.attrs.marker === "ch:★", String(levelOfJson(content)));
  const dl = await layout(content);
  const lines = linesOf(dl);
  check("on the page each item has it", lines.some((l) => l.startsWith("★ Starred")) && lines.some((l) => l.startsWith("★ Also starred")) && lines.some((l) => l.startsWith("» Guillemet")) && lines.some((l) => l.startsWith("– Dashed")), lines.join(" | "));
  const star = dl.pages[0].items.find((it) => isText(it) && it.text === "★") as DLText | undefined;
  const word = dl.pages[0].items.find((it) => isText(it) && it.text.startsWith("Starred")) as DLText | undefined;
  check("set in a face that has the character", !!star && !!word && dl.faces[star.face].family !== dl.faces[word.face].family, star && word ? `${dl.faces[star.face].family} / ${dl.faces[word.face].family}` : "not found");

  const written = await writeDocx(content, { title: "Bullets", format: "none", settings: DEFAULT_SETTINGS });
  const numbering = await xmlOf(written.bytes, "word/numbering.xml");
  check("in Word the list's bullet is that character", numbering.includes('<w:lvlText w:val="★"/>') && numbering.includes('<w:lvlText w:val="»"/>'));
  const read = await readDocx(written.bytes);
  const lists = (read.content.content ?? []).filter((n) => n.type === "bulletList").map((n) => n.attrs?.marker ?? null);
  check("and read back, each list has its own", JSON.stringify(lists) === JSON.stringify(["ch:★", "ch:»", "dash"]), JSON.stringify(lists));
  check("a plain bullet list read from Word is still plain", JSON.stringify(((await readDocx((await writeDocx(doc(ul(null, li(p("Plain"), ul(null, li(p("Inner"), ul(null, li(p("Innermost")))))))), { title: "Plain", format: "none", settings: DEFAULT_SETTINGS })).bytes)).content.content ?? []).map((n) => n.attrs?.marker ?? null)) === "[null]");
}

// ------------------------------------------------------------ in the hands of an app from before it

{
  // That app knows the named bullets only: anything else is drawn as the
  // usual bullet. What it must not do is lose the value while it edits.
  const Older = Extension.create({
    name: "olderListFormat",
    priority: 50,
    addGlobalAttributes() {
      return [{ types: ["bulletList"], attributes: { marker: { default: null, parseHTML: (el: HTMLElement) => markerAttr(el.getAttribute("data-marker")), renderHTML: (attrs: { marker?: unknown }) => (markerAttr(attrs.marker) ? { "data-marker": markerAttr(attrs.marker) } : {}) } } }];
    },
  });
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(contentSchema(), doc(ul("ch:★", li(p("Starred")), li(p("Also starred"))), p("After.")), ydoc.getXmlFragment("default"));
  const older = new Editor({ element: mountPoint(), extensions: [...docContentExtensions({ history: false }).filter((x) => x.name !== "listFormat"), Older, Collaboration.configure({ document: ydoc })] });
  const list = () => ydoc.getXmlFragment("default").get(0) as Y.XmlElement;
  check("the older app opens the list", older.getJSON().content?.[0]?.type === "bulletList" && older.state.doc.textContent.startsWith("Starred"));
  check("and draws the usual bullet", !(older.view.dom.querySelector("ul") as HTMLElement).hasAttribute("data-marker"));
  older.commands.insertContentAt(3, "Still ");
  older.commands.insertContentAt(older.state.doc.content.size - 1, " More.");
  check("it writes in the list and after it", older.state.doc.textContent === "Still StarredAlso starredAfter. More.", older.state.doc.textContent);
  check("the bullet is still the writer's own in the shared document", list().getAttribute("marker") === "ch:★", String(list().getAttribute("marker")));
  older.chain().setTextSelection(9).splitListItem("listItem").run();
  check("after a new item too", list().getAttribute("marker") === "ch:★" && list().length === 3, `${String(list().getAttribute("marker"))} ${list().length}`);
  older.destroy();
  const newer = new Editor({ element: mountPoint(), extensions: [...docContentExtensions({ history: false }), Collaboration.configure({ document: ydoc })] });
  check("an app that knows it draws it again", (newer.view.dom.querySelector("ul") as HTMLElement).getAttribute("data-marker") === "ch:★");
  newer.destroy();
}

finish();
