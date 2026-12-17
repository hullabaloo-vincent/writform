// The book's paper editions: Light as
// books have always been, and Midnight. An edition colours
// the sheet and the ink — in the preview, in the export dialog, and in
// the PDF — and never the typesetting: the display list is the same
// for every edition, and a Light file is the file it always was (its
// bytes are book.test.ts's goldens' business; here, that it carries
// no edition ground).

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import * as Y from "yjs";

import { TypesetSession, type LayoutRequest } from "../src/book/engine/run";
import { makePicture, sniff, type PictureTools } from "../src/book/engine/pictures";
import { loadFontFiles } from "../src/book/fonts/files";
import { choosePreset, readBook, updateBook } from "../src/book/model/bookMap";
import { buildModel } from "../src/book/model/buildModel";
import { darkEdition, editionPalette, useBookPaper } from "../src/book/preview/midnight";
import { ExportBookDialog } from "../src/book/ui/ExportBookDialog";
import { PageSvg } from "../src/book/preview/PageSvg";
import { manuscriptVars } from "../src/apps/documents/shell/hooks";
import type { DLImage } from "../src/book/engine/types";
import { backend } from "../src/lib/backend";
import { manuscript, type N } from "./manuscript";
import { png } from "./pix";

const g = globalThis as unknown as Record<string, unknown>;
g.IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- the store

{
  // Nothing stored on this device: Light, as books have always been —
  // and nothing written until a choice is made.
  check("an unset book paper is Light", useBookPaper.getState().paper === "light" && localStorage.getItem("wf-book-paper") === null);
  act(() => useBookPaper.getState().set("midnight"));
  check("a choice is kept exactly as chosen", useBookPaper.getState().paper === "midnight" && localStorage.getItem("wf-book-paper") === "midnight");
  act(() => useBookPaper.getState().set("light"));
  check("…and Light likewise", useBookPaper.getState().paper === "light" && localStorage.getItem("wf-book-paper") === "light");
  check("Light names no dark edition; the dark editions name themselves", darkEdition("light") === null && darkEdition("midnight") === "midnight" && darkEdition("rows-own") === "rows-own");
  check(
    "the editions' palettes are the papers of record",
    editionPalette("midnight").ground === "#1d1d22" && editionPalette("midnight").ink === "#dcdce2" && editionPalette("rows-own").ground === "#0b1216" && editionPalette("rows-own").ink === "#e6fffa",
  );
  act(() => useBookPaper.getState().set("midnight"));
}

// ------------------------------------------------- the typesetting is one

const doc = manuscript({ chapters: 3 }) as N;
const ydoc = new Y.Doc();
choosePreset(ydoc, "classic");
updateBook(ydoc, { "meta.title": "The Harbour & the Garden", "meta.author": "A. N. Author" });
const book = readBook(ydoc);
const model = buildModel(doc as never, "manuscript", book);
const { familiesFor } = await import("../src/book/engine/client");
const families = familiesFor("paperback", model);
const session = new TypesetSession();
session.addFonts(await loadFontFiles(session.missingFamilies(families)));
const request = (press?: LayoutRequest["press"]): LayoutRequest => ({ kind: "paperback", model, families, images: [], now: Date.UTC(2026, 9, 13), ...(press ? { press } : {}) });

const lightDl = (await session.layout(request())).dl;
const midnightDl = (await session.layout(request({ paper: "midnight" }))).dl;
const rowsOwnDl = (await session.layout(request({ paper: "rows-own" }))).dl;
check(
  "the display list is the same on every paper — an edition never reaches the layout",
  JSON.stringify(lightDl) === JSON.stringify(midnightDl) && JSON.stringify(lightDl) === JSON.stringify(rowsOwnDl),
  `${lightDl.pages.length} pages`,
);

// ------------------------------------------------------------ the files

/** Each page's fill colours, in the order the writer set them. */
const fillsOf = async (bytes: Uint8Array): Promise<string[][]> => {
  const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  const pages: string[][] = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    const ops = await (await pdf.getPage(i)).getOperatorList();
    pages.push(ops.fnArray.map((fn, k) => (fn === OPS.setFillRGBColor ? String(ops.argsArray[k]) : null)).filter((v): v is string => v !== null));
  }
  return pages;
};

const light = (await session.pdf(request(), () => {})).bytes;
const midnight = (await session.pdf(request({ paper: "midnight" }), () => {})).bytes;
const rowsOwn = (await session.pdf(request({ paper: "rows-own" }), () => {})).bytes;

{
  const lf = await fillsOf(light);
  const mf = await fillsOf(midnight);
  const rf = await fillsOf(rowsOwn);
  check("every edition has the same number of pages", lf.length === mf.length && lf.length === rf.length, `${lf.length} pages`);
  check(
    "a Row's Own page's first fill is its ground, and its text is set in its ink",
    rf.every((fills) => fills[0]?.toLowerCase() === "#0b1216") && rf[0].some((f) => f.toLowerCase() === "#e6fffa"),
    rf[0]?.join(" | "),
  );
  check("a Light page is painted no ground — the file it always was", lf.every((fills) => fills[0]?.toLowerCase() !== "#1d1d22" && fills[0]?.toLowerCase() !== "#0b1216"), lf[0]?.join(" | "));
  check(
    "a Midnight page's first fill is its ground, and its text is set in its ink",
    mf.every((fills) => fills[0]?.toLowerCase() === "#1d1d22") && mf[0].some((f) => f.toLowerCase() === "#dcdce2"),
    mf[0]?.join(" | "),
  );
}

{
  // A booklet's imposed sheets are painted once each, in the edition.
  const folded = await session.pdf({ ...request({ paper: "midnight" }), kind: "booklet" }, () => {});
  const ff = await fillsOf(folded.bytes);
  check("a booklet in an edition: its sheets are the edition's ground first", ff.length === Math.ceil(lightDl.pages.length / 4) * 2 && ff.every((fills) => fills[0]?.toLowerCase() === "#1d1d22"), `${ff.length} sheets`);
  // PDF/X-1a and a dark edition refuse one another: asked for both, the
  // file is the press's, in black — never a dark sheet claiming X-1a.
  const both = (await session.pdf(request({ paper: "midnight", x1a: true }), () => {})).bytes;
  const bf = await fillsOf(both);
  check("an edition asked for with PDF/X-1a is not painted dark", bf.every((fills) => fills[0]?.toLowerCase() !== "#1d1d22"), bf[0]?.join(" | "));
}

// ------------------------------- a run's own colour, on an edition's paper

{
  // A hand-built page, as render.test.ts builds them: a run and a rule
  // with colours of their own. On a dark edition each is shown as it
  // reads on that paper (darkPaper.ts's own remapping); the writer told
  // nothing of editions leaves a colour as it was set.
  const { FaceSet } = await import("../src/book/engine/faces");
  const { renderPdf } = await import("../src/book/render/pdf");
  const { onDarkPaper, onRowsOwnPaper } = await import("../src/editor/ui/darkPaper");
  const faces = new FaceSet(await loadFontFiles(["garamond"]));
  const face = faces.face("garamond", "regular");
  const dl = {
    trim: { w: 396, h: 612 },
    faces: faces.faces,
    meta: { title: "Colours", author: "A. N. Author", subject: "", lang: "en-US" },
    warnings: [],
    insideMargin: 0.75,
    sections: [],
    pages: [
      {
        n: 1,
        folio: "1",
        side: "recto" as const,
        role: "body",
        section: 0,
        items: [
          { t: "text" as const, x: 54, y: 100, face, size: 12, text: "Crimson words", color: "#c00000" },
          { t: "rule" as const, x1: 54, y1: 120, x2: 200, y2: 120, w: 0.6, color: "#c00000" },
          { t: "text" as const, x: 54, y: 150, face, size: 12, text: "Plain words" },
        ],
      },
    ],
  };
  const fonts = dl.faces.map((_, i) => faces.font(i));
  const strokeOf = async (bytes: Uint8Array): Promise<string[]> => {
    const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const ops = await (await pdf.getPage(1)).getOperatorList();
    return ops.fnArray.map((fn, k) => (fn === OPS.setStrokeRGBColor ? String(ops.argsArray[k]) : null)).filter((v): v is string => v !== null);
  };
  const mBytes = await renderPdf(dl as never, fonts as never, new Map(), undefined, { color: "rgb", paper: "midnight" });
  const mFills = (await fillsOf(mBytes))[0].map((f) => f.toLowerCase());
  check(
    "a coloured run is remapped for Midnight, and plain words take its ink",
    mFills[0] === "#1d1d22" && mFills.includes(onDarkPaper("#c00000")) && mFills.includes("#dcdce2") && !mFills.includes("#c00000"),
    mFills.join(" | "),
  );
  check("…and its rule is stroked in the remapped colour", (await strokeOf(mBytes)).some((s) => s.toLowerCase() === onDarkPaper("#c00000")), (await strokeOf(mBytes)).join(" | "));
  const rBytes = await renderPdf(dl as never, fonts as never, new Map(), undefined, { color: "rgb", paper: "rows-own" });
  const rFills = (await fillsOf(rBytes))[0].map((f) => f.toLowerCase());
  check("…and for Row's Own, against its own ground", rFills[0] === "#0b1216" && rFills.includes(onRowsOwnPaper("#c00000")) && rFills.includes("#e6fffa"), rFills.join(" | "));
}

// ------------------------------------------- pictures on the edition's ground

{
  const seen: (boolean | string)[] = [];
  const tools: PictureTools = {
    async draw(_bytes, _type, w, h, _orientation, white) {
      seen.push(white);
      return { pixels: () => new Uint8ClampedArray(w * h * 4).map((_, i) => (i % 4 === 3 ? 128 : 200)), jpeg: async () => new Uint8Array(5), free() {} };
    },
  };
  const drawing = png(12, 10, (x) => (x < 6 ? [200, 40, 40, 128] : [250, 250, 240, 128]));
  await makePicture(drawing, sniff(drawing)!, { w: 72, h: 60 }, "print", { flatten: true, flattenGround: "#1d1d22" }, tools);
  await makePicture(drawing, sniff(drawing)!, { w: 72, h: 60 }, "print", { flatten: true }, tools);
  check("a picture is flattened on the edition's ground in an edition, on white without one", seen[0] === "#1d1d22" && seen[1] === true, JSON.stringify(seen));
}

// ---------------------------------------------------------- the dialog

await (async () => {
  (window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const saved: string[] = [];
  Object.assign(backend, { saveFile: async (name: string) => (saved.push(name), { status: "saved" }) });
  const host = mountPoint();
  const root = createRoot(host);
  const editor = { getJSON: () => doc } as never;
  await act(async () => root.render(createElement(ExportBookDialog, { kind: "paperback", editor, ydoc, book, format: "manuscript", readonly: false, onShowSource() {}, onClose() {} })));
  const box = () => document.body.querySelector(".wf-export-book-modal") as HTMLElement;
  const button = (label: string) => [...box().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);
  const paperSel = () => box().querySelector<HTMLSelectElement>(".wf-export-paper")!;
  const x1aBox = () => [...box().querySelectorAll<HTMLInputElement>('.wf-export-press input[type="checkbox"]')].find((el) => el.parentElement?.textContent?.startsWith("PDF/X-1a"))!;
  const choose = async (value: string) => {
    const sel = paperSel();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(sel, value);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };

  // The store said Midnight (set above): the dialog opens on it, and
  // PDF/X-1a gives way — the two are mutually exclusive.
  check("the dialog opens on the paper the store holds", paperSel().value === "midnight" && x1aBox().disabled, paperSel().value);
  await choose("light");
  check("choosing Light in the dialog is the store's choice, kept", useBookPaper.getState().paper === "light" && localStorage.getItem("wf-book-paper") === "light");
  await choose("midnight");
  check("…and Midnight likewise", useBookPaper.getState().paper === "midnight" && localStorage.getItem("wf-book-paper") === "midnight");
  await act(async () => button("Create PDF")!.click());
  for (let i = 0; i < 600 && !box().querySelector(".wf-export-ready") && !box().querySelector(".wf-connect-error"); i += 1) await act(async () => wait(25));
  const ready = box().querySelector(".wf-export-ready")?.textContent ?? box().querySelector(".wf-connect-error")?.textContent ?? "";
  check("the book is made as a midnight edition, and says so", ready.includes("midnight edition"), ready);
  await act(async () => button("Save…")!.click());
  check("…under a midnight name", saved.some((n) => n.includes("(midnight)")), saved.join(" | "));
  await act(async () => root.unmount());

  const host2 = mountPoint();
  const root2 = createRoot(host2);
  await act(async () => root2.render(createElement(ExportBookDialog, { kind: "booklet", editor, ydoc, book, format: "manuscript", readonly: false, onShowSource() {}, onClose() {} })));
  check("a booklet's dialog offers the paper too", !!document.body.querySelector(".wf-export-paper"));
  await act(async () => root2.unmount());
})();

// ------------------------- the scene break's picture, on a dark ground

{
  // The break's picture is marked as what it is in the display list, so
  // the surfaces that draw it on a dark ground can invert it; in the
  // preview it is shown inverted on an edition and as it is on Light;
  // made for a PDF on a dark ground, its colours are turned over itself.
  const ART = "writform-att://attachment/7";
  const ydoc2 = new Y.Doc();
  choosePreset(ydoc2, "classic");
  updateBook(ydoc2, { "meta.title": "The Harbour & the Garden", "meta.author": "A. N. Author", "design.sceneBreak": "picture", "design.headingMark": "scene", "art.ornament": `600x200 ${ART}` });
  const picBook = readBook(ydoc2);
  const picModel = buildModel(manuscript() as never, "manuscript", picBook);
  const picFamilies = familiesFor("paperback", picModel);
  const picSession = new TypesetSession();
  picSession.addFonts(await loadFontFiles(picSession.missingFamilies(picFamilies)));
  const picReq: LayoutRequest = { kind: "paperback", model: picModel, families: picFamilies, images: [{ url: ART, w: 600, h: 200 }], now: Date.UTC(2026, 9, 13) };
  const picDl = (await picSession.layout(picReq)).dl;
  const drawn = picDl.pages.flatMap((pg) => pg.items.filter((it): it is DLImage => it.t === "image"));
  const scenes = picModel.sections.reduce((n, sec) => n + sec.blocks.filter((b) => b.kind === "scene").length, 0);
  check("a picture scene break is laid out, under titles as much as between scenes", scenes > 0 && drawn.length >= scenes, `${drawn.length} drawn, ${scenes} scenes`);
  check("every one is marked as the break's own picture", drawn.every((it) => it.ornament === true));

  const pageIdx = picDl.pages.findIndex((pg) => pg.items.some((it) => it.t === "image"));
  const renderSvg = async () => {
    const host = mountPoint();
    const root = createRoot(host);
    await act(async () => root.render(createElement(PageSvg, { page: picDl.pages[pageIdx], dl: picDl, width: 600, paper: "cream" })));
    const svg = host.querySelector("svg");
    const img = host.querySelector("image");
    const seen = { edition: svg?.getAttribute("class") ?? "", mark: img?.getAttribute("class") ?? "" };
    await act(async () => root.unmount());
    return seen;
  };
  // (The inversion itself is the stylesheet's, scoped to the edition
  // classes; what the component owes is the mark, on the edition's page.)
  act(() => useBookPaper.getState().set("rows-own"));
  const darkSeen = await renderSvg();
  check("on a dark edition the preview marks the break's picture for inversion", darkSeen.edition.includes("wf-bp-edition-rows-own") && darkSeen.mark.includes("wf-bp-ornament"), JSON.stringify(darkSeen));
  act(() => useBookPaper.getState().set("light"));
  const lightSeen = await renderSvg();
  check("on Light the page carries no edition for the rule to key on", !lightSeen.edition.includes("wf-bp-edition") && lightSeen.mark.includes("wf-bp-ornament"), JSON.stringify(lightSeen));

  const { makePicture } = await import("../src/book/engine/pictures");
  const tools: PictureTools = {
    async draw(_bytes, _type, w, h) {
      const px = new Uint8ClampedArray(w * h * 4);
      for (let pxl = 0; pxl < w * h; pxl += 1) {
        px[pxl * 4] = pxl % 256;
        px[pxl * 4 + 1] = (pxl * 7) % 256;
        px[pxl * 4 + 2] = (pxl * 13) % 256;
        px[pxl * 4 + 3] = 255;
      }
      return { pixels: () => px, jpeg: async (_q?: unknown, given?: Uint8ClampedArray) => new Uint8Array(given ?? px), free() {} };
    },
  };
  const srcPng = png(12, 10, () => [200, 40, 40, 255]);
  const info = sniff(srcPng)!;
  const asIs = await makePicture(srcPng, info, { w: 72, h: 60 }, "print", { flattenGround: "#0b1216" }, tools);
  const turned = await makePicture(srcPng, info, { w: 72, h: 60 }, "print", { flattenGround: "#0b1216", invert: true }, tools);
  const head = (pic: Awaited<typeof asIs>) => (pic instanceof Uint8Array ? pic : pic.bytes);
  const ah = head(asIs);
  check("a picture made for a dark ground keeps its colours", (ah[0] === 137 && ah[1] === 80 && ah[2] === 78) || (ah[0] === 0 && ah[1] === 0 && ah[2] === 0), `${ah[0]},${ah[1]},${ah[2]}`);
  check("…and inverted, its colours are turned over", head(turned)[0] === 255 && head(turned)[1] === 255 && head(turned)[2] === 255, `${head(turned)[0]},${head(turned)[1]},${head(turned)[2]}`);

  // The manuscript view's word on the matter: the inversion var names
  // the picture alone; a typed ornament is governed by the page's ink.
  check("the editor is told to invert the break's picture, and only it", manuscriptVars(picBook)["--wfb-ornament-inv"] === "1" && manuscriptVars(book)["--wfb-ornament-inv"] === "0");
}

finish();
