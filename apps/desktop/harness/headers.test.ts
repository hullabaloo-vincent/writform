// Headers and footers of more than a line: how they are stored, what an
// older app makes of them, and where the page layout puts them.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor, type JSONContent } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import JSZip from "jszip";
import * as Y from "yjs";

import { readDocx } from "../src/docx/read";
import { writeDocx } from "../src/docx/write";

import { DEFAULT_SETTINGS, readDocSettings, settingsFrom, updateDocSettings, type DocSettings } from "../src/apps/documents/docSettings";
import { cleanHf, encodeHf, headerPlan, hfFromSlots, hfKey, hfOf, hfPatch, hfPieces, hfShown, HF_LINES_MAX, HF_LINE_MAX, HF_MAX, newSetId, parseHf, parseHfKey, partFor, standIn, type HfDoc } from "../src/apps/documents/headers";
import { TypesetSession, type DocRequest } from "../src/book/engine/run";
import type { DisplayList, DLItem, DLText } from "../src/book/engine/types";
import { loadFontFiles } from "../src/book/fonts/files";
import { HF_GAP } from "../src/doclayout/layout";
import { buildDocModel } from "../src/doclayout/model";
import { contentToHf, headerExtensions, hfToContent } from "../src/editor/header/schema";
import { Paginate, reflowPagination, type PageMapFor } from "../src/editor/Paginate";
import { pageSpecFor } from "../src/apps/documents/docSettings";
import { writeHeader } from "../src/editor/header/write";
import { docContentExtensions } from "../src/editor/schema/content";
import { encodeSection, parseSection } from "../src/editor/schema/sanitize";

// (jsdom lays nothing out; the paginator only needs the observer to exist.)
(globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
  observe() {}
  disconnect() {}
};

const session = new TypesetSession();
const t = (text: string): JSONContent => ({ type: "text", text });
const p = (text: string, attrs?: Record<string, unknown>): JSONContent => ({ type: "paragraph", ...(attrs ? { attrs } : {}), content: [t(text)] });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
/** Settings as a document's map holds them, read as the app reads them. */
const settingsOf = (stored: Record<string, unknown>): DocSettings => settingsFrom((k) => stored[k], Object.keys(stored));
async function layout(content: JSONContent, stored: Record<string, unknown> = {}): Promise<DisplayList> {
  const model = buildDocModel(content, { title: "A Document", author: "A. Writer", settings: settingsOf(stored), date: "October 10, 2026", styles: {} });
  session.addFonts(await loadFontFiles(session.missingFamilies(model.families)));
  const req: DocRequest = { kind: "document", doc: model, families: model.families, images: [] };
  return (await session.layout(req)).dl;
}
const isText = (it: DLItem): it is DLText => it.t === "text";
const textsOf = (dl: DisplayList, page: number) => dl.pages[page].items.filter(isText);
/** A page's lines above (or below) a height, top to bottom, each left to right. */
const linesIn = (dl: DisplayList, page: number, from: number, to: number): string[] => {
  const rows = new Map<number, DLText[]>();
  for (const it of textsOf(dl, page)) if (it.y >= from && it.y < to) rows.set(Math.round(it.y * 10), [...(rows.get(Math.round(it.y * 10)) ?? []), it]);
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, items]) => items.sort((a, b) => a.x - b.x).map((i) => i.text).join(" | "));
};
const find = (dl: DisplayList, page: number, text: string) => textsOf(dl, page).find((it) => it.text.includes(text));
const line = (text: string, more: Partial<HfDoc["lines"][number]> = {}): HfDoc["lines"][number] => ({ ...more, runs: [{ t: text }] });
const PAGE_H = 11 * 72;

// ------------------------------------------------------------ how a part is stored

{
  const part: HfDoc = { lines: [{ runs: [{ t: "Left" }, { t: "\tMiddle\t", b: true }, { t: "{page}", i: true, u: true }] }, { a: "center", runs: [{ t: "Second line" }] }] };
  const stored = encodeHf(part);
  check("a part is stored as it is read", JSON.stringify(parseHf(stored)) === JSON.stringify(part), stored);
  check("what isn't a part is none", parseHf("nope") === null && parseHf(undefined) === null && parseHf("{}") === null && parseHf(`{"lines":"x"}`) === null && parseHf(`{"lines":[]${" ".repeat(HF_MAX)}}`) === null);
  const messy = cleanHf({
    lines: [
      { a: "middle", runs: [{ t: "a" }, { t: "b" }, { t: "" }, { t: "c\u0000\u0007d", b: 1 }, "junk", null] },
      { runs: [{ t: "x".repeat(HF_LINE_MAX + 50) }, { t: "over" }] },
      ...Array.from({ length: HF_LINES_MAX + 5 }, () => ({ runs: [] })),
    ],
    fb: ["a\tb", 7, "c"],
  });
  check("only what a part may hold is kept", JSON.stringify(messy.lines[0]) === JSON.stringify({ runs: [{ t: "abcd" }] }) && messy.lines[1].runs[0].t.length === HF_LINE_MAX && messy.lines.length === 2 && JSON.stringify(messy.fb) === JSON.stringify(["a b", "", "c"]), JSON.stringify(messy).slice(0, 200));
  check("the key of a part", hfKey("0", "h1") === "hf.0.h1" && JSON.stringify(parseHfKey("hf.2a.fe")) === JSON.stringify({ set: "2a", part: "fe" }) && parseHfKey("hf.0.x") === null && parseHfKey("hf.TOO.h") === null);
  check("a line's words by where they stand", JSON.stringify(hfPieces(part.lines[0]).map((runs) => runs.map((r) => r.t).join(""))) === JSON.stringify(["Left", "Middle", "{page}"]) && hfPieces(line("a\tb\tc\td")).length === 3 && hfPieces(line("a\tb\tc\td"))[2].map((r) => r.t).join("") === "c d");
  check("the one line an older app prints", JSON.stringify(standIn(part)) === JSON.stringify(["Left", "Middle", "{page}"]) && JSON.stringify(standIn({ lines: [line(""), line("Mid", { a: "center" })] })) === JSON.stringify(["", "Mid", ""]) && JSON.stringify(standIn({ lines: [line("End", { a: "right" })] })) === JSON.stringify(["", "", "End"]) && standIn({ lines: [] }).join("") === "");
  check("a one-line header as a part, and back", ["a||", "|b|", "||c", "a|b|", "a|b|c", "|b|c", "a||c", "||"].every((s) => standIn(hfFromSlots(...(s.split("|") as [string, string, string]))).join("|") === s));
}

// ------------------------------------------------------------ with older apps

{
  const rich: HfDoc = { lines: [line("Annual report\t\t{page}"), line("Second quarter", { a: "center" })] };
  const patch = hfPatch("0", "h", rich);
  check("writing the document's header fills the old slots with its first line", patch.hL === "Annual report" && patch.hC === "" && patch.hR === "{page}" && parseHf(patch["hf.0.h"])?.fb?.join("|") === "Annual report||{page}");
  const stored: Record<string, unknown> = { ...patch };
  check("it is read back from the settings", JSON.stringify(hfOf(settingsOf(stored), "0", "h")?.lines) === JSON.stringify(rich.lines) && settingsOf(stored).hf["0.h"] !== undefined);
  check("settings read without their keys have no such headers", Object.keys(settingsFrom((k) => stored[k]).hf).length === 0);
  // An older app changes the one line it knows.
  const older = { ...stored, hR: "Page {page}" };
  check("once an older app changes the slots, its words win", hfOf(settingsOf(older), "0", "h") === null && hfShown(settingsOf(older), "0", "h").lines[0].runs[0].t === "Annual report\t\tPage {page}");
  check("…and putting them back is the part again", hfOf(settingsOf({ ...older, hR: "{page}" }), "0", "h") !== null);
  check("an emptied header of the document is no key at all", hfPatch("0", "f", { lines: [] })["hf.0.f"] === null && hfPatch("0", "f", { lines: [] }).fC === "");
  check("another set has no slots", Object.keys(hfPatch("2", "h", rich)).join() === "hf.2.h" && hfOf(settingsOf(hfPatch("2", "h", rich)), "2", "h") !== null && hfShown(settingsOf({}), "2", "h").lines.length === 0);
  check("a value under a key that isn't one is not read", Object.keys(settingsOf({ "hf.0.zz": "{}", "hf.0.h": 7, "hf.BAD.h": "{}", "hf.0.f": "x".repeat(HF_MAX + 1) }).hf).length === 0);

  // The section string: v1.3.1 read it like this (and wrote back only what it knew).
  const v131 = (v: string) => {
    const [head, ...tokens] = v.trim().split(/\s+/);
    if (head !== "sect") return null;
    const out: Record<string, unknown> = {};
    for (const token of tokens) {
      const at = token.indexOf(":");
      if (at < 1) continue;
      const key = token.slice(0, at);
      const raw = token.slice(at + 1);
      const n = Number(raw);
      if (key === "size" && /^[a-z0-9-]{1,24}$/.test(raw)) out.size = raw;
      else if (key === "land") out.landscape = raw === "1";
      else if (key === "cols" && Number.isInteger(n) && n >= 1 && n <= 3) out.cols = n;
      else if (key === "pn" && Number.isInteger(n) && n >= 0 && n <= 99999) out.pn = n;
    }
    return out;
  };
  const sect = encodeSection({ size: "a4", cols: 2, hdr: "2", ftr: "3", first: true, pn: 1 })!;
  check("a section says which header and footer it has", sect === "sect size:a4 cols:2 pn:1 hdr:2 ftr:3 first:1" && JSON.stringify(parseSection(sect)) === JSON.stringify({ size: "a4", cols: 2, pn: 1, hdr: "2", ftr: "3", first: true }), sect);
  check("…which an older app reads past", JSON.stringify(v131(sect)) === JSON.stringify({ size: "a4", cols: 2, pn: 1 }));
  check("a set's name is kept simple", parseSection("sect hdr:Bad! ftr:toolongname9")?.hdr === undefined && parseSection("sect first:0")?.first === false && encodeSection({ first: false }) === "sect");

  const plan = headerPlan([null, { hdr: "2" }, {}, { ftr: "3", first: true }, { hdr: "0" }], { hfFirst: true });
  check("a section that names no header has the one before it", plan.map((b) => `${b.hdr}${b.ftr}${b.first ? "!" : ""}`).join(" ") === "00! 20 20 23! 03", JSON.stringify(plan));
  check("which part a page shows", partFor("h", true, { first: true }, { hfEven: true }, 2) === "h1" && partFor("h", false, { first: true }, { hfEven: true }, 2) === "he" && partFor("f", false, { first: true }, { hfEven: true }, 3) === "f" && partFor("f", true, { first: false }, { hfEven: false }, 2) === "f");
  check("a new set gets a name of its own", newSetId(["1", "2", "0"]) === "3" && newSetId([]) === "1");
}

// ------------------------------------------------------------ on the page

const BODY = doc(...Array.from({ length: 70 }, (_, k) => p(`Paragraph ${k + 1} of the text runs on for a line or so of its own.`)));

{
  // The same one line, the old way and the new: in the same place.
  const slots = { hL: "The Title", hC: "Middle {page}", hR: "A. Writer", fC: "{page} of {pages}", fR: "" };
  const old = await layout(BODY, slots);
  const now = await layout(BODY, { ...hfPatch("0", "h", hfFromSlots(slots.hL, slots.hC, slots.hR)), ...hfPatch("0", "f", hfFromSlots("", slots.fC, "")) });
  const band = (dl: DisplayList, page: number) => textsOf(dl, page).filter((it) => it.y < 72 || it.y > PAGE_H - 72);
  const same = [0, 1].every((page) => {
    const a = band(old, page);
    const b = band(now, page);
    return a.length === b.length && a.length === 4 && a.every((it, k) => it.text === b[k].text && Math.abs(it.x - b[k].x) < 0.01 && Math.abs(it.y - b[k].y) < 0.01);
  });
  check("a one-line header kept the new way sits within a hundredth of a point of where it was", same, JSON.stringify([band(old, 1).map((i) => [i.text, i.x, i.y]), band(now, 1).map((i) => [i.text, i.x, i.y])]));
  check("…and the text is where it was", JSON.stringify(old.starts) === JSON.stringify(now.starts) && old.pages.length === now.pages.length && now.bands!.every((b) => b.top === 0 && b.bot === 0));
  check("its fields are filled on each page", !!find(now, 1, "Middle 2") && !!find(now, 0, `1 of ${now.pages.length}`));

  // An older app changed the slots: the old line prints, exactly as it would have.
  const fallen = await layout(BODY, { ...hfPatch("0", "h", { lines: [line("One"), line("Two"), line("Three")] }), hL: "Changed elsewhere" });
  const plain = await layout(BODY, { hL: "Changed elsewhere" });
  check("a part an older app overrode prints as the old line, and nothing moves", JSON.stringify(fallen.pages) === JSON.stringify(plain.pages) && !!find(fallen, 0, "Changed elsewhere") && !find(fallen, 0, "Three"));
}

{
  // Three lines, a fourth for good measure: taller than the half inch between the header and the text.
  const header: HfDoc = { lines: [line("Northwind Trading"), line("Quarterly report", { a: "center" }), line("Prepared by {author}", { a: "right" }), { runs: [{ t: "Confidential", b: true }, { t: " draft", i: true, u: true }] }] };
  const plain = await layout(BODY, {});
  const tall = await layout(BODY, { ...hfPatch("0", "h", header) });
  const size = Math.max(7, Math.round(12 * 0.85 * 2) / 2);
  const firstY = (dl: DisplayList) => find(dl, 0, "Paragraph 1 ")!.y;
  const lines = linesIn(tall, 0, 0, firstY(tall) - 1);
  check("a header of four lines is set line under line", lines.length === 4 && lines[0] === "Northwind Trading" && lines[2] === "Prepared by A. Writer" && lines[3].replace(/ \| /g, " ") === "Confidential draft", JSON.stringify(lines));
  const ys = [...new Set(textsOf(tall, 0).filter((it) => it.y < firstY(tall) - 1).map((it) => Math.round(it.y * 100) / 100))].sort((a, b) => a - b);
  check("…a single line apart", ys.length === 4 && ys.every((y, k) => k === 0 || Math.abs(y - ys[k - 1] - size * 1.2) < 0.01), JSON.stringify(ys));
  const mid = find(tall, 0, "Quarterly report")!;
  const right = find(tall, 0, "Prepared by")!;
  check("…each where it says: centered, at the right", mid.x > find(tall, 0, "Northwind")!.x + 40 && right.x > mid.x + 40, `${mid.x} ${right.x}`);
  const push = tall.bands![0].top;
  check("the text starts lower by what the header needs beyond its margin", push > 0 && Math.abs(firstY(tall) - firstY(plain) - push) < 0.01, `${push} ${firstY(tall) - firstY(plain)}`);
  // Half an inch down, four lines, the gap: less the margin the document has anyway.
  const margin = DEFAULT_SETTINGS.mt * 72;
  const under = margin + push - HF_GAP - ys[3];
  check("…that is: down to the header's last line, its descent and the gap", Math.abs(ys[0] - DEFAULT_SETTINGS.hd * 72 - size) < size * 0.3 && under > 0 && under < size * 0.5, `${ys[0]} ${under}`);
  check("each page has that much less room", tall.bodyH!.every((h, k) => Math.abs(h - (plain.bodyH![Math.min(k, plain.bodyH!.length - 1)] - push)) < 0.01) && tall.pages.length >= plain.pages.length);
  const short = await layout(BODY, hfPatch("0", "h", { lines: [line("One")] }));
  check("a header that fits its margin moves nothing", short.bands![0].top === 0 && Math.abs(firstY(short) - firstY(plain)) < 0.01);

  const footer: HfDoc = { lines: [line("Line one of the footer"), line("Line two"), line("Line three"), line("Page {page}", { a: "center" })] };
  const deep = await layout(BODY, { ...hfPatch("0", "f", footer) });
  const last = find(deep, 0, "Page 1")!;
  const plainFoot = find(await layout(BODY, { fC: "Page {page}" }), 0, "Page 1")!;
  check("a footer's last line stands where a one-line footer does, the others above it", Math.abs(last.y - plainFoot.y) < 0.01 && Math.abs(last.x - plainFoot.x) < 0.01 && find(deep, 0, "Line one of the footer")!.y < last.y - 3 * size);
  check("…and a tall one ends the text sooner", deep.bands![0].bot > 0 && deep.bands![0].top === 0 && Math.abs(deep.bodyH![0] - (plain.bodyH![0] - deep.bands![0].bot)) < 0.01);
  const lowest = Math.max(...textsOf(deep, 0).filter((it) => it.text.startsWith("Paragraph")).map((it) => it.y));
  check("the text keeps clear of it", lowest < find(deep, 0, "Line one of the footer")!.y - size);
}

{
  // First page, even pages, and a section with a header of its own.
  const stored = {
    hfFirst: true,
    hfEven: true,
    ...hfPatch("0", "h", { lines: [line("Odd header")] }),
    ...hfPatch("0", "h1", { lines: [line("First"), line("page"), line("header"), line("of four lines")] }),
    ...hfPatch("0", "he", { lines: [line("Even header", { a: "right" })] }),
    ...hfPatch("2", "h", { lines: [line("Appendix header")] }),
    ...hfPatch("2", "h1", { lines: [line("Appendix opens")] }),
    fC: "{page}",
  };
  const body = doc(
    ...Array.from({ length: 80 }, (_, k) => p(`Paragraph ${k + 1} of the text runs on for a line or so of its own.`)),
    p("The appendix begins.", { sect: encodeSection({ hdr: "2", first: true }) }),
    ...Array.from({ length: 60 }, (_, k) => p(`Appendix paragraph ${k + 1} runs on for a line or so of its own.`)),
    p("A last section begins.", { sect: encodeSection({}) }),
  );
  const dl = await layout(body, stored);
  const head = (page: number) => linesIn(dl, page, 0, 72 + dl.bands![page].top - 1).join(" / ");
  const appendix = dl.pages.findIndex((_, k) => !!find(dl, k, "The appendix begins."));
  const lastPage = dl.pages.length - 1;
  check("the first page has its own header, which alone pushes its text down", head(0) === "First / page / header / of four lines" && dl.bands![0].top > 0 && dl.bands![1].top === 0, head(0));
  check("even pages and odd pages have theirs", head(1) === "Even header" && head(2) === "Odd header", `${head(1)} / ${head(2)}`);
  check("a section's first page has that section's first-page header", appendix > 2 && head(appendix) === "Appendix opens" && JSON.stringify(dl.bands![appendix].h) === JSON.stringify(["2", "h1"]), head(appendix));
  check("its other pages have its header, or (even pages, where it has none) nothing", [appendix + 1, appendix + 2].map(head).sort().join("|") === "|Appendix header", [appendix + 1, appendix + 2].map(head).join("|"));
  check("a section that names none has the one before it, and no first page of its own", !!find(dl, lastPage, "A last section begins.") && dl.bands![lastPage].h[0] === "2" && dl.bands![lastPage].h[1] !== "h1");
  check("the footer is the document's throughout", dl.pages.every((_, k) => dl.bands![k].f[0] === "0" && !!find(dl, k, String(k + 1))));
}

// ------------------------------------------------------------ written on the page

{
  const part: HfDoc = { lines: [{ runs: [{ t: "Left\t" }, { t: "Middle", b: true }, { t: "\t{page}", i: true, u: true }] }, { a: "center", runs: [{ t: "Second line" }] }, { runs: [] }, { a: "right", runs: [{ t: "Last" }] }] };
  check("a part opens in its editor and comes back the same", JSON.stringify(contentToHf(hfToContent(part))) === JSON.stringify(cleanHf(part)), JSON.stringify(contentToHf(hfToContent(part))));
  check("an empty part opens as one empty line", hfToContent({ lines: [] }).content!.length === 1 && contentToHf(hfToContent({ lines: [] })).lines.every((l) => !l.runs.length));

  const mini = new Editor({ element: mountPoint(), extensions: headerExtensions(), content: hfToContent({ lines: [line("Report")] }) });
  mini.commands.focus("end");
  mini.commands.keyboardShortcut("Tab");
  mini.commands.insertContent("{page}");
  mini.commands.selectAll();
  mini.commands.toggleBold();
  mini.commands.keyboardShortcut("Mod-e");
  const typed = contentToHf(mini.getJSON());
  check("Tab is a tab, a field is its name, bold and centered are kept", JSON.stringify(typed) === JSON.stringify({ lines: [{ a: "center", runs: [{ t: "Report\t{page}", b: true }] }] }), JSON.stringify(typed));
  mini.commands.setContent("<h1>Big</h1><ul><li>One</li></ul><p>Plain <code>code</code> <a href='https://example.com'>link</a></p>");
  check("a header holds lines of text and nothing else", contentToHf(mini.getJSON()).lines.every((l) => l.runs.every((r) => Object.keys(r).every((k) => k === "t"))) && mini.getHTML().indexOf("<h1") < 0 && mini.getHTML().indexOf("<a ") < 0, mini.getHTML());
  mini.destroy();

  // Written to the document, as a step of the text's Undo.
  const ydoc = new Y.Doc();
  updateDocSettings(ydoc, { hL: "Old left", hR: "{page}" });
  const editor = new Editor({ element: mountPoint(), extensions: [...docContentExtensions({ history: false }), Collaboration.configure({ document: ydoc })], content: doc(p("Text.")) });
  const before = readDocSettings(ydoc);
  check("a document with the old one line opens as that line", hfShown(before, "0", "h").lines[0].runs[0].t === "Old left\t\t{page}");
  writeHeader(editor, ydoc, "0", "h", { lines: [line("New left\t\t{page}"), line("A second line", { a: "center" })] });
  const after = readDocSettings(ydoc);
  check("writing a header keeps its lines, and its first line for older apps", hfOf(after, "0", "h")?.lines.length === 2 && after.hL === "New left" && after.hR === "{page}" && after.hC === "");
  editor.commands.undo();
  const undone = readDocSettings(ydoc);
  check("Undo puts the header back", hfOf(undone, "0", "h") === null && undone.hL === "Old left" && Object.keys(undone.hf).length === 0, JSON.stringify([undone.hL, undone.hf]));
  editor.commands.redo();
  check("…and Redo writes it again", hfOf(readDocSettings(ydoc), "0", "h")?.lines.length === 2);
  writeHeader(editor, ydoc, "0", "h", { lines: [] });
  check("an emptied header is gone, slots and all", Object.keys(readDocSettings(ydoc).hf).length === 0 && readDocSettings(ydoc).hL === "");
  editor.destroy();
}

// ------------------------------------------------------------ shown on the page

{
  const stored = {
    hfFirst: true,
    ...hfPatch("0", "h", { lines: [line("Odd header\t\tPage {page}")] }),
    ...hfPatch("0", "h1", { lines: [line("First"), line("page"), line("header"), { a: "center", runs: [{ t: "of four lines", b: true }] }] }),
    fC: "{page} of {pages}",
  };
  const sheet = mountPoint();
  sheet.className = "wf-page";
  let held: PageMapFor | null = null;
  let on = true;
  const editor = new Editor({
    element: sheet,
    extensions: [...docContentExtensions(), Paginate.configure({ getSpec: () => pageSpecFor("none", settingsOf(stored)), getMap: () => held, showBands: () => on, onLayout: () => {} })],
    content: BODY,
  });
  const model = buildDocModel(editor.getJSON(), { title: "A Document", author: "A. Writer", settings: settingsOf(stored), date: "October 10, 2026", styles: {} });
  const map = await session.pageMap({ kind: "document", doc: model, families: model.families, images: [] });
  check("the page map says what each page's header and footer are", map.bands?.length === map.pages && map.bands[0].hl?.length === 4 && map.bands[1].hl?.[0].runs[0].t === "Odd header\t\tPage 2" && map.bands[1].fl?.[0].runs[0].t === `\t2 of ${map.pages}\t2` && map.bands[0].top > 0 && !!map.hf);
  held = { ...map, doc: editor.state.doc };
  reflowPagination(editor);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const parts = [...sheet.querySelectorAll<HTMLElement>(".wf-rh")];
  const of = (band: string, page: number) => parts.find((el) => el.dataset.band === band && el.dataset.page === String(page));
  check("page view draws a header and a footer for every page", parts.length === map.pages * 2 && !!of("h", 1) && !!of("f", map.pages), `${parts.length} for ${map.pages} pages`);
  check("…each with the part it is, to open it by", of("h", 1)?.dataset.part === "h1" && of("h", 2)?.dataset.part === "h" && of("f", 1)?.dataset.set === "0" && of("f", 1)?.dataset.part === "f1");
  check("its lines are the page's own: fields filled, the middle and the right in their places", of("h", 1)?.querySelectorAll(".wf-rh-line").length === 4 && of("h", 2)?.querySelector(".wf-rh-l")?.textContent === "Odd header" && of("h", 2)?.querySelector(".wf-rh-r")?.textContent === "Page 2" && of("f", 2)?.querySelector(".wf-rh-c")?.textContent === `2 of ${map.pages}`, of("h", 2)?.innerHTML);
  check("…bold where it is bold", (of("h", 1)?.querySelector(".wf-rh-line:last-child span") as HTMLElement | null)?.style.fontWeight === "700" && (of("h", 1)?.querySelector(".wf-rh-line:last-child") as HTMLElement | null)?.style.textAlign === "center");
  check("the first page's tall header makes room at the top of the sheet", Math.abs(parseFloat(sheet.style.getPropertyValue("--wfd-head")) - (map.bands![0].top / 72) * 96) < 0.02, sheet.style.getPropertyValue("--wfd-head"));
  check("the last footer hangs from the foot of the sheet, the others from their page's", of("f", map.pages)!.classList.contains("wf-rh-last") && !of("f", 1)!.classList.contains("wf-rh-last") && of("f", 1)!.style.top !== "");
  on = false;
  reflowPagination(editor);
  await new Promise((resolve) => setTimeout(resolve, 150));
  check("a format that shows none has none drawn", sheet.querySelectorAll(".wf-rh").length === 0);
  editor.destroy();
}

// ------------------------------------------------------------ to Word and back

{
  const header: HfDoc = { lines: [{ runs: [{ t: "Northwind Trading", b: true }, { t: "\t\tPage {page} of {pages}" }] }, { a: "center", runs: [{ t: "Quarterly report", i: true }] }, { a: "right", runs: [{ t: "Prepared by {author}", u: true }] }] };
  const first: HfDoc = { lines: [line("Cover"), line("Not for release", { a: "center" })] };
  const stored = { hfFirst: true, ...hfPatch("0", "h", header), ...hfPatch("0", "h1", first), fL: "", fC: "{page}", fR: "" };
  const written = await writeDocx(doc(p("Text.")), { title: "A Document", author: "A. Writer", format: "none", settings: settingsOf(stored) });
  const zip = await JSZip.loadAsync(written.bytes);
  const names = Object.keys(zip.files).filter((n) => /^word\/(header|footer)\d+\.xml$/.test(n));
  const xmls = await Promise.all(names.map((n) => zip.file(n)!.async("string")));
  const head = xmls.find((x) => x.includes("Northwind"))!;
  check("Word gets a paragraph for each line of a header", !!head && (head.match(/<w:p>/g) ?? []).length === 3 && head.includes('<w:jc w:val="center"/>') && head.includes('<w:jc w:val="right"/>'), head);
  check("…its tabs, its live fields and what is bold, italic or underlined", head.includes('<w:tab w:val="center"') && (head.match(/<w:tab\/>/g) ?? []).length === 2 && head.includes(' PAGE ') && head.includes(' NUMPAGES ') && head.includes(' AUTHOR ') && head.includes("<w:b/>") && head.includes("<w:i/>") && head.includes('<w:u w:val="single"/>'));
  check("…and a one-line footer as it always was", xmls.some((x) => x.includes("<w:ftr") && (x.match(/<w:p>/g) ?? []).length === 1 && x.includes(" PAGE ")));
  const read = await readDocx(written.bytes);
  const back = settingsOf(read.settings);
  check("read back, the header is the one written", JSON.stringify(hfOf(back, "0", "h")?.lines) === JSON.stringify(cleanHf(header).lines), JSON.stringify(hfOf(back, "0", "h")));
  check("…with its first line where an older app looks", back.hL === "Northwind Trading" && back.hR === "Page {page} of {pages}" && back.hfFirst);
  check("…and the first page's own", JSON.stringify(hfOf(back, "0", "h1")?.lines) === JSON.stringify(cleanHf(first).lines));
  check("a footer of one plain line is the old slots, and no more", back.fC === "{page}" && back.hf["0.f"] === undefined);
  const plain = await readDocx((await writeDocx(doc(p("Text.")), { title: "x", format: "none", settings: settingsOf({ hL: "Only a line", fC: "{page}" }) })).bytes);
  check("a file with one-line headers reads as it did", !Object.keys(plain.settings).some((k) => k.startsWith("hf.")) && plain.settings.hL === "Only a line");
}

finish();
