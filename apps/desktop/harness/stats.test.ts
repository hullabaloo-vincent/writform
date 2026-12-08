// The word and page count in the toolbar: a manuscript counts the pages of
// its paperback (the layout engine's count, an estimate until then), other
// formats their sheets, and the counts sit on one line.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor, type JSONContent } from "@tiptap/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import * as Y from "yjs";

import { DocumentStats } from "../src/apps/documents/DocumentEditor";
import { readBook } from "../src/book/model/bookMap";
import { countDocChars, countDocWords, countRangeChars } from "../src/apps/documents/stats";
import { estimatePages } from "../src/book/model/trims";
import { docContentExtensions } from "../src/editor/schema/content";

const g = globalThis as unknown as Record<string, unknown>;
g.IS_REACT_ACT_ENVIRONMENT = true;
(window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const para = (text: string, element: string | null = null): JSONContent => ({ type: "paragraph", ...(element ? { attrs: { element } } : {}), content: [{ type: "text", text }] });
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const content: JSONContent[] = [];
for (let c = 1; c <= 3; c += 1) content.push(para(`Chapter ${c}`, "chapter_heading"), para(words(400)), para(words(400)));

const editor = new Editor({ element: mountPoint(), extensions: docContentExtensions(), content: { type: "doc", content } });
const book = readBook(new Y.Doc());

const host = mountPoint();
const root = createRoot(host);
let asked = 0;
const countPages = async () => {
  asked += 1;
  return 84;
};
await act(async () => root.render(createElement(DocumentStats, { editor, format: "manuscript", goalKey: "stats-test", book, countPages, onGoTo: () => {} })));
const pagesText = () => host.querySelector(".wf-doc-pages-btn")?.textContent ?? "";
const estimate = estimatePages(countDocWords(editor.state.doc), 3, book.print, book.design);
check("a manuscript first shows the paperback's estimated pages", pagesText() === `~${estimate} pages`, pagesText());
await act(async () => {
  await wait(480);
});
check("then the pages the layout engine set, the same count as the preview", pagesText() === "84 pages" && asked === 1, `${pagesText()} ${asked}`);
check("and says what it counts", (host.querySelector(".wf-doc-pages-btn")?.getAttribute("title") ?? "").startsWith("Pages in the typeset paperback"));

const goal = host.querySelector("button.wf-doc-stats-btn:not(.wf-doc-pages-btn)") as HTMLElement;
const loose = [...goal.childNodes].filter((n) => n.nodeType === 3 && (n.textContent ?? "").trim());
check("the words and reading time are one line in the goal button", goal.firstElementChild?.classList.contains("wf-doc-stats-line") === true && loose.length === 0 && (goal.firstElementChild?.textContent ?? "").includes("min read"), goal.innerHTML);

await act(async () => root.render(createElement(DocumentStats, { editor, format: "none", goalKey: "stats-test", onGoTo: () => {} })));
await act(async () => {
  await wait(480);
});
check("a Document still counts its sheets, and asks the engine nothing", pagesText() === "~1 page" && asked === 1, `${pagesText()} ${asked}`);
await act(async () => root.render(createElement(DocumentStats, { editor, format: "none", pagesExact: 7, onGoTo: () => {} })));
check("and page view's count is exact", pagesText() === "7 pages");

// ------------------------------------------------------------ characters

{
  const small = new Editor({
    element: mountPoint(),
    extensions: docContentExtensions(),
    content: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "One two" }, { type: "hardBreak" }, { type: "text", text: "three." }] },
        { type: "paragraph", content: [{ type: "text", text: "Caf" }, { type: "text", text: "e\u0301 \ud83d\udd8a\ufe0f" }, { type: "footnote", content: [{ type: "text", text: "a note" }] }] },
        { type: "paragraph", content: [{ type: "text", text: "kept " }, { type: "text", text: "gone", marks: [{ type: "deletion", attrs: { id: "d1", author: "a", at: 1 } }] }] },
      ],
    },
  });
  const all = countDocChars(small.state.doc);
  // "One two" 7 + "three." 6 + "Café 🖊" 6 + "kept " 5: the break, the note and the struck word are not counted.
  check("characters are counted as a reader counts them", all.all === 24 && all.bare === 21, JSON.stringify(all));
  check("a count is kept for the next time", countDocChars(small.state.doc) === all);
  check("a caret has no characters", countRangeChars(small.state.doc, 3, 3) === null);
  check("a selection has its own", JSON.stringify(countRangeChars(small.state.doc, 1, 8)) === JSON.stringify({ all: 7, bare: 6 }), JSON.stringify(countRangeChars(small.state.doc, 1, 8)));
  check("across paragraphs their ends are not characters", JSON.stringify(countRangeChars(small.state.doc, 1, small.state.doc.content.size)) === JSON.stringify(all), JSON.stringify(countRangeChars(small.state.doc, 1, small.state.doc.content.size)));
  small.commands.insertContentAt(1, "Zero ");
  check("writing changes it", countDocChars(small.state.doc).all === 29 && countDocChars(small.state.doc).bare === 25, JSON.stringify(countDocChars(small.state.doc)));

  // In the popover the word count opens.
  const statsHost = mountPoint();
  const statsRoot = createRoot(statsHost);
  await act(async () => statsRoot.render(createElement(DocumentStats, { editor: small, format: "none", goalKey: "stats-chars" })));
  const button = statsHost.querySelector("button.wf-doc-stats-btn") as HTMLElement;
  check("the word count says it has the characters too", (button.getAttribute("title") ?? "").includes("haracter"), button.getAttribute("title") ?? "");
  await act(async () => void button.click());
  const pop = () => statsHost.querySelector(".wf-goal-pop")?.textContent ?? "";
  check("opened, it gives them with spaces and without", pop().includes("29 with spaces") && pop().includes("25 without spaces") && !pop().includes("In the selection"), pop());
  await act(async () => void button.click());
  await act(async () => void small.commands.setTextSelection({ from: 1, to: 9 }));
  await act(async () => void button.click());
  check("and those of the selection", pop().includes("In the selection") && pop().includes("8 with spaces") && pop().includes("7 without spaces"), pop());
  check("the goal is still there to set", !!statsHost.querySelector(".wf-goal-pop input") && pop().includes("Word goal"));
  await act(async () => statsRoot.unmount());
  small.destroy();
}

await act(async () => root.unmount());
editor.destroy();
finish();
