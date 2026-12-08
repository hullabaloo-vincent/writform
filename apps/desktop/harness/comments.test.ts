// Comments between this app and Word: read from a file with the words each
// is on, anchored on the document an import seeds, and written back out.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Node as PmNode } from "@tiptap/pm/model";
import { relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";
import JSZip from "jszip";
import * as Y from "yjs";

import { documentsApi } from "../src/apps/documents/api";
import { b64decode } from "../src/apps/documents/collab";
import { buildImportSeedUpdates, convertFile } from "../src/apps/documents/import/importFile";
import { commentsForWord, commentsNote, countNotes, seedAnchors, storeLocalComments, storeServerComments, storedContent, type SeededThread } from "../src/apps/documents/wordComments";
import { attribution, clipBytes, COMMENT_KEY, liftComments, locate, readAttribution, spanAt, streamOf, tagSpans, whenOf, withAttribution, type WordThread } from "../src/docx/comments";
import { readDocx } from "../src/docx/read";
import { writeDocx, type DocxComment } from "../src/docx/write";
import { docContentExtensions } from "../src/editor/schema/content";
import { backend } from "../src/lib/backend";

const schema = getSchema(docContentExtensions());
const t = (text: string, ...marks: (string | { type: string; attrs: Record<string, unknown> })[]): JSONContent => ({
  type: "text",
  text,
  ...(marks.length ? { marks: marks.map((m) => (typeof m === "string" ? { type: m } : m)) } : {}),
});
const p = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", ...(content.length ? { content } : {}) });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const xmlOf = async (bytes: Uint8Array, part: string) => (await (await JSZip.loadAsync(bytes)).file(part)?.async("string")) ?? "";
const count = (hay: string, needle: string) => hay.split(needle).length - 1;
/** Where a phrase is in the text. */
const at = (content: JSONContent, phrase: string, nth = 0) => {
  const stream = streamOf(content);
  let start = -1;
  for (let i = 0; i <= nth; i += 1) start = stream.indexOf(phrase, start + 1);
  return { start, end: start + phrase.length };
};
/** The words a thread is on. */
const wordsOf = (content: JSONContent, thread: WordThread) => (thread.span ? streamOf(content).slice(thread.span.start, thread.span.end) : null);

// ------------------------------------------------------------ marks on the text

{
  const content = doc(p(t("One two "), t("three", "bold"), t(" four.")), p(t("Five six seven.")));
  const tagged = tagSpans(content, [
    { id: "0", ...at(content, "two three") },
    { id: "1", ...at(content, "four.Five") },
    { id: "2", ...at(content, "three") },
  ]);
  check("marking the text changes none of its words", streamOf(tagged) === streamOf(content));
  check("a piece of text is cut where a comment starts or ends", JSON.stringify(tagged.content?.[0].content?.map((n) => [n.text, n[COMMENT_KEY] ?? ""])) === JSON.stringify([["One ", ""], ["two ", "0"], ["three", "0 2"], [" ", ""], ["four.", "1"]]));
  check("…and keeps its formatting", tagged.content?.[0].content?.[2].marks?.[0].type === "bold");
  const lifted = liftComments(tagged);
  check("taking the marks off gives the places back", ["0", "1", "2"].every((id, k) => lifted.spans.get(id)?.start === [4, 14, 8][k] && lifted.spans.get(id)?.end === [13, 23, 13][k]), JSON.stringify([...lifted.spans]));
  check("…and no mark is left", !JSON.stringify(lifted.content).includes(COMMENT_KEY) && streamOf(lifted.content) === streamOf(content));
  check("the content with no marks is handed back as it was", liftComments(content).content === content && tagSpans(content, []) === content);
  check("what is left parses as a document", !!PmNode.fromJSON(schema, lifted.content));
  check("a mark that slipped through is dropped where the content is parsed", !JSON.stringify(PmNode.fromJSON(schema, tagged).toJSON()).includes(COMMENT_KEY));
}

// ------------------------------------------------------------ finding the words again

{
  const stream = "It was the best of times, it was the worst of times, it was the age of wisdom.";
  const span = spanAt(stream, stream.indexOf("worst"), stream.indexOf("worst") + 5);
  check("words that didn't move are where they were", locate(stream, span)?.start === span.start);
  const shifted = `A new opening line. ${stream}`;
  check("words that moved are found again", shifted.slice(locate(shifted, span)!.start, locate(shifted, span)!.end) === "worst");
  const second = spanAt(stream, stream.indexOf("times", 30), stream.indexOf("times", 30) + 5);
  const found = locate(shifted, second);
  check("of the same words twice, the ones with the same words before them", found !== null && found.start === shifted.indexOf("times", 50), JSON.stringify(found));
  const was = spanAt(stream, stream.indexOf("was", 30), stream.indexOf("was", 30) + 3);
  check("a short word whose surroundings are gone has no place", locate("He was here and she was there and it was late.", was) === null);
  check("words that are gone have no place", locate("Something else entirely.", span) === null);
  const passage = `${stream} Then a middle that will be changed came along. ${stream.toUpperCase()} And an end.`;
  const long = spanAt(passage, 3, passage.length - 5);
  const cut = passage.replace("a middle that will be changed", "something else");
  const again = locate(`Before. ${cut}`, long);
  check("a long passage is found by its first and last words", again !== null && `Before. ${cut}`.slice(again.start, again.end) === cut.slice(3, cut.length - 5), JSON.stringify(again));
}

// ------------------------------------------------------------ who said it

{
  const note = { author: "Dana Reyes", when: "2026-03-04T15:05", text: "Is this the right year?\nCheck it." };
  check("a comment from Word starts with who wrote it there and when", withAttribution(note) === "Dana Reyes in Word on Mar 4, 2026 at 3:05 PM\nIs this the right year?\nCheck it.");
  check("…which can be read back", JSON.stringify(readAttribution(withAttribution(note))) === JSON.stringify(note));
  for (const when of ["2026-01-01T00:00", "2026-12-31T12:00", "2026-07-09T23:59", "2026-02-10T11:30"]) {
    const back = readAttribution(withAttribution({ author: "A", when, text: "x" }));
    if (back?.when !== when) check(`the time ${when} comes back`, false, String(back?.when));
  }
  check("midnight and noon come back as they were", true);
  check("with no date", attribution({ author: "Dana", when: "" }) === "Dana in Word" && readAttribution("Dana in Word\nYes.")?.text === "Yes.");
  check("with no name", attribution({ author: "", when: "2026-03-04T09:00" }) === "Word comment from Mar 4, 2026 at 9:00 AM" && readAttribution("Word comment from Mar 4, 2026 at 9:00 AM\nYes.")?.when === "2026-03-04T09:00");
  check("with neither there is no line", withAttribution({ author: "", when: "", text: "Bare." }) === "Bare.");
  check("a comment written here is not taken for one", readAttribution("I think this works.\nIn Word it looked off.") === null);
  check("Word's date is read as the clock time it names", whenOf("2026-03-04T15:05:33Z") === "2026-03-04T15:05" && whenOf("2026-03-04T15:05:33.123+02:00") === "2026-03-04T15:05" && whenOf("yesterday") === "" && whenOf("2026-13-01T00:00") === "");
  check("text is cut to bytes between characters", clipBytes("aé😀文", 3) === "aé" && clipBytes("aé😀文", 7) === "aé😀" && clipBytes("plain", 99) === "plain");
  const big = storedContent({ author: "A", when: "", text: "é".repeat(3000) });
  check("a comment longer than a server takes is cut, and says so", new TextEncoder().encode(big).length <= 4000 && big.endsWith("…") && big.startsWith("A in Word\n"));
}

// ------------------------------------------------------------ files as others write them

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function pack(body: string, parts: { comments?: string; extended?: string; footnotes?: string } = {}): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      (parts.comments ? `<Relationship Id="rIdC" Type="${REL}/comments" Target="comments.xml"/>` : "") +
      (parts.extended ? `<Relationship Id="rIdE" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>` : "") +
      (parts.footnotes ? `<Relationship Id="rIdF" Type="${REL}/footnotes" Target="footnotes.xml"/>` : "") +
      `</Relationships>`,
  );
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`);
  if (parts.comments) zip.file("word/comments.xml", `<?xml version="1.0"?><w:comments ${W}>${parts.comments}</w:comments>`);
  if (parts.extended) zip.file("word/commentsExtended.xml", `<?xml version="1.0"?><w15:commentsEx ${W}>${parts.extended}</w15:commentsEx>`);
  if (parts.footnotes) zip.file("word/footnotes.xml", `<?xml version="1.0"?><w:footnotes ${W}>${parts.footnotes}</w:footnotes>`);
  return zip.generateAsync({ type: "uint8array" });
}
const r = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const wp = (inner: string) => `<w:p>${inner}</w:p>`;
const cs = (id: number) => `<w:commentRangeStart w:id="${id}"/>`;
const ce = (id: number) => `<w:commentRangeEnd w:id="${id}"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`;
const comment = (id: number, author: string, date: string, paras: [string, string][]) =>
  `<w:comment w:id="${id}" w:author="${author}"${date ? ` w:date="${date}"` : ""} w:initials="X">${paras.map(([para, text]) => `<w:p${para ? ` w14:paraId="${para}"` : ""}><w:r><w:annotationRef/></w:r>${r(text)}</w:p>`).join("")}</w:comment>`;

// Word: ranges, a reply and "done" in the extended part.
{
  const bytes = await pack(
    wp(`${r("The ship left ")}${cs(0)}${cs(1)}${r("at dawn")}${ce(0)}${ce(1)}${r(" on the tide.")}`) +
      wp(`${r("Nobody ")}${cs(2)}${r("waved")}`) +
      wp(`${r("from the quay")}${ce(2)}${r(".")}`) +
      `<w:tbl><w:tr><w:tc><w:p>${r("Cell ")}${cs(3)}${r("words")}${ce(3)}</w:p></w:tc></w:tr></w:tbl>` +
      wp(`${r("Kept ")}<w:del w:id="90" w:author="Ed" w:date="2026-01-02T03:04:00Z">${cs(4)}<w:r><w:delText xml:space="preserve">struck out</w:delText></w:r>${ce(4)}</w:del>${r(" after.")}`) +
      wp(`${r("A note here")}<w:r><w:footnoteReference w:id="2"/></w:r>${r(".")}`) +
      wp(`<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:extent cx="952500" cy="952500"/><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>${wp(`${r("In a ")}${cs(6)}${r("text box")}${ce(6)}`)}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice></mc:AlternateContent></w:r>${r("Beside the box.")}`),
    {
      comments:
        comment(0, "Dana Reyes", "2026-03-04T15:05:00Z", [
          ["0000000A", "Which dawn?"],
          ["0000000B", "The first or the second?"],
        ]) +
        comment(1, "Sam Okafor", "2026-03-05T09:00:00Z", [["0000000C", "The second."]]) +
        comment(2, "Dana Reyes", "2026-03-06T10:00:00Z", [["0000000D", "Over two paragraphs."]]) +
        comment(3, "Dana Reyes", "", [["0000000E", "In a table."]]) +
        comment(4, "Sam Okafor", "2026-03-07T10:00:00Z", [["0000000F", "On deleted words."]]) +
        comment(5, "Sam Okafor", "2026-03-08T10:00:00Z", [["00000010", "In a footnote."]]) +
        comment(6, "Sam Okafor", "2026-03-09T10:00:00Z", [["00000011", "In a box."]]),
      extended:
        `<w15:commentEx w15:paraId="0000000B" w15:done="1"/><w15:commentEx w15:paraId="0000000C" w15:paraIdParent="0000000B" w15:done="1"/>` +
        `<w15:commentEx w15:paraId="0000000D" w15:done="0"/><w15:commentEx w15:paraId="0000000E" w15:done="0"/><w15:commentEx w15:paraId="0000000F" w15:done="0"/><w15:commentEx w15:paraId="00000010" w15:done="0"/><w15:commentEx w15:paraId="00000011" w15:done="0"/>`,
      footnotes: `<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r>${r(" See the ")}${cs(5)}${r("harbor log")}${ce(5)}${r(".")}</w:p></w:footnote>`,
    },
  );
  const plain = await readDocx(bytes);
  const read = await readDocx(bytes, { comments: true });
  check("read without its comments a file is as it always was", plain.comments === undefined && !JSON.stringify(plain.content).includes(COMMENT_KEY));
  check("…and with them the text is the very same", JSON.stringify(read.content) === JSON.stringify(plain.content) && JSON.stringify(read.warnings) === JSON.stringify(plain.warnings));
  const threads = read.comments ?? [];
  check("Word: a comment and its reply are one thread", threads.length === 6 && threads[0].notes.length === 2 && threads[0].notes[1].text === "The second." && threads[0].notes[1].author === "Sam Okafor", JSON.stringify(threads.map((x) => x.notes.length)));
  check("…with all it says, who said it and when", threads[0].notes[0].text === "Which dawn?\nThe first or the second?" && threads[0].notes[0].author === "Dana Reyes" && threads[0].notes[0].when === "2026-03-04T15:05");
  check("…on its words", wordsOf(read.content, threads[0]) === "at dawn", String(wordsOf(read.content, threads[0])));
  check("…and done", threads[0].resolved && !threads[1].resolved);
  check("a comment over two paragraphs covers both", wordsOf(read.content, threads[1]) === "wavedfrom the quay", String(wordsOf(read.content, threads[1])));
  check("a comment in a table", wordsOf(read.content, threads[2]) === "words" && threads[2].notes[0].when === "");
  check("a comment on words struck out as a tracked change", wordsOf(read.content, threads[3]) === "struck out");
  check("a comment in a footnote", wordsOf(read.content, threads[4]) === "harbor log", String(wordsOf(read.content, threads[4])));
  check("a comment in a text box", wordsOf(read.content, threads[5]) === "text box", String(wordsOf(read.content, threads[5])));
  const accepted = await readDocx(bytes, { comments: true, changes: "accept" });
  check("with the changes accepted, the comment on what was deleted has no place", accepted.comments?.[3].span === null && accepted.comments?.[3].notes[0].text === "On deleted words.");
}

// Google Docs: no extended part, a reply is a comment on the very same words.
{
  const bytes = await pack(wp(`${r("Read ")}${cs(0)}${cs(1)}${r("this line")}${ce(0)}${ce(1)}${r(" and ")}${cs(2)}${r("this one")}${ce(2)}${r(".")}`), {
    comments: comment(1, "Reply Writer", "2026-04-02T08:00:00Z", [["", "Agreed."]]) + comment(0, "First Writer", "2026-04-01T08:00:00Z", [["", "Tighten?"]]) + comment(2, "First Writer", "2026-04-03T08:00:00Z", [["", "And this."]]),
  });
  const read = await readDocx(bytes, { comments: true });
  const threads = read.comments ?? [];
  check("Google Docs: comments on the very same words are one thread, in the order they were made", threads.length === 2 && threads[0].notes.map((n) => n.text).join("|") === "Tighten?|Agreed." && wordsOf(read.content, threads[0]) === "this line", JSON.stringify(threads));
  check("…and a comment on other words is its own", threads[1].notes.length === 1 && wordsOf(read.content, threads[1]) === "this one" && !threads[1].resolved);
}

// LibreOffice: a comment set at a point, with no range.
{
  const point = (id: number) => `<w:r><w:commentReference w:id="${id}"/></w:r>`;
  const bytes = await pack(wp(`${r("Check the harbor")}${point(0)}${r(" before noon.")}`) + wp(`${point(1)}${r("Opening words here.")}`), {
    comments: comment(0, "Lee", "2026-05-01T08:00:00", [["0000001A", "Which harbor?"]]) + comment(1, "Lee", "2026-05-02T08:00:00", [["0000001B", "At the very start."]]) + comment(7, "Lee", "", [["0000001C", "Never set anywhere."]]),
    extended: `<w15:commentEx w15:paraId="0000001A" w15:done="1"/><w15:commentEx w15:paraId="0000001B" w15:done="0"/>`,
  });
  const read = await readDocx(bytes, { comments: true });
  const threads = read.comments ?? [];
  check("LibreOffice: a comment set at a point is on the word before it", wordsOf(read.content, threads[0]) === "harbor" && threads[0].resolved, String(wordsOf(read.content, threads[0])));
  check("…or, with no word before it, on the one after", wordsOf(read.content, threads[1]) === "Opening", String(wordsOf(read.content, threads[1])));
  check("a comment the text never points to is kept, on no words", threads[2]?.span === null && threads[2].notes[0].text === "Never set anywhere.");
  check("the words themselves are untouched", streamOf(read.content) === "Check the harbor before noon.Opening words here.");
}

// ------------------------------------------------------------ out to Word and back

const LONG = doc(
  { type: "heading", attrs: { level: 1 }, content: [t("A report")] },
  p(t("The first paragraph has "), t("bold words", "bold"), t(" and "), t("a link", { type: "link", attrs: { href: "https://example.com/" } }), t(" in it.")),
  p(t("Inserted text here", { type: "insertion", attrs: { a: "Ed", t: 1767400000 } }), t(" and plain after.")),
  { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p(t("A cell of words."))] }, { type: "tableCell", content: [p(t("Another cell."))] }] }] },
  p(t("A sentence with a note"), { type: "footnote", content: [t("The note's own words.")] }, t(" and its end.")),
  { type: "codeBlock", content: [t("code = true")] },
  p(t("The last paragraph.")),
);

{
  const threads: DocxComment[] = [
    { range: at(LONG, "bold words and a link"), resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-04T15:05", text: "Too much emphasis?\nSecond line." }, { author: "Sam Okafor", when: "2026-03-05T09:00", text: "I like it." }] },
    { range: at(LONG, "text here and plain"), resolved: true, notes: [{ author: "Sam Okafor", when: "2026-03-06T09:00", text: "Across a tracked change." }] },
    { range: at(LONG, "cell of"), resolved: false, notes: [{ author: "", when: "", text: "In a cell." }] },
    { range: at(LONG, "note's own"), resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-07T09:00", text: "Inside the note." }] },
    { range: at(LONG, "report"), resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-08T09:00", text: "On the heading." }] },
    { range: null, resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-09T09:00", text: "About the whole thing." }] },
    { range: at(LONG, "code ="), resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-10T09:00", text: "On code, which Word gets as plain lines." }] },
    { range: at(LONG, "last paragraph."), resolved: false, notes: [{ author: "Dana Reyes", when: "2026-03-11T09:00", text: "To the very end & <with> \"marks\"." }] },
    { range: at(LONG, "x"), resolved: false, notes: [] },
  ];
  const written = await writeDocx(LONG, { title: "A report", author: "The Exporter", format: "none", comments: threads });
  const xml = await xmlOf(written.bytes, "word/document.xml");
  const commentsXml = await xmlOf(written.bytes, "word/comments.xml");
  const total = countNotes(threads);
  check("every comment and reply is a Word comment", count(commentsXml, "<w:comment ") === total && total === 9);
  check("…each with a range and a reference in the text", count(xml, "<w:commentRangeStart ") + count(await xmlOf(written.bytes, "word/footnotes.xml"), "<w:commentRangeStart ") === total && count(xml, "<w:commentReference ") + count(await xmlOf(written.bytes, "word/footnotes.xml"), "<w:commentReference ") === total, `${count(xml, "<w:commentRangeStart ")} ${count(xml, "<w:commentReference ")}`);
  check("no range mark is inside a tracked change's wrapper", !/<w:ins [^>]*>(?:(?!<\/w:ins>).)*<w:commentRange/.test(xml));
  check("the file says which parts hold them", (await xmlOf(written.bytes, "[Content_Types].xml")).includes("comments+xml") && (await xmlOf(written.bytes, "word/_rels/document.xml.rels")).includes("commentsExtended") && (await xmlOf(written.bytes, "word/styles.xml")).includes("CommentReference"));
  check("a comment with no name is the exporter's", commentsXml.includes('w:author="The Exporter"'));
  check("two had no words of their own: they are at the start, and counted", written.unplacedComments === 2 && xml.indexOf("<w:commentRangeStart") < xml.indexOf("<w:t") && xml.indexOf("<w:commentReference") < xml.indexOf("<w:t"));
  const bare = await writeDocx(LONG, { title: "A report", format: "none" });
  check("a document with no comments has none of those parts", (await xmlOf(bare.bytes, "word/comments.xml")) === "" && !(await xmlOf(bare.bytes, "word/styles.xml")).includes("Comment") && bare.unplacedComments === 0);

  const read = await readDocx(written.bytes, { comments: true });
  const back = read.comments ?? [];
  check("read back: the same threads", back.length === 8, String(back.length));
  const words = (k: number) => wordsOf(read.content, back[k]);
  check("…on the same words", words(0) === "bold words and a link" && words(1) === "text here and plain" && words(2) === "cell of" && words(3) === "note's own" && words(4) === "report" && words(7) === "last paragraph.", JSON.stringify(back.map((_, k) => words(k))));
  check("…saying the same, by the same people at the same times", JSON.stringify(back[0].notes) === JSON.stringify(threads[0].notes) && back[7].notes[0].text === threads[7].notes[0].text && back[3].notes[0].when === "2026-03-07T09:00");
  check("…done where they were done", back[1].resolved && !back[0].resolved);
  check("the two with no words come back at the first word", words(5) === "A" && words(6) === "A", `${words(5)} ${words(6)}`);
  const text = await readDocx(written.bytes);
  check("the text of the file is the text of the document", streamOf(text.content) === streamOf(LONG), streamOf(text.content));

  if (process.platform === "darwin") {
    const dir = mkdtempSync(path.join(tmpdir(), "wf-comments-"));
    const file = path.join(dir, "comments.docx");
    writeFileSync(file, written.bytes);
    if (process.env.WF_DUMP) writeFileSync(path.join(process.env.WF_DUMP, "comments.docx"), written.bytes);
    let out = "";
    try {
      execFileSync("textutil", ["-convert", "txt", "-output", path.join(dir, "comments.txt"), file], { stdio: "pipe" });
      out = readFileSync(path.join(dir, "comments.txt"), "utf8");
    } catch (e) {
      out = `textutil failed: ${String(e)}`;
    }
    check("macOS reads the file with comments", ["A report", "bold words", "The last paragraph."].every((w) => out.includes(w)), out.slice(0, 200).replace(/\n/g, " ⏎ "));
  }
}

// ------------------------------------------------------------ onto the document an import seeds

/** The seeded document as an editor has it, and each thread's words there. */
function opened(updates: Uint8Array[]): { editor: Editor; wordsAt: (thread: SeededThread) => string | null } {
  const ydoc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(ydoc, u);
  const editor = new Editor({ element: mountPoint(), extensions: [...docContentExtensions({ history: false }), Collaboration.configure({ document: ydoc })] });
  const wordsAt = (thread: SeededThread) => {
    if (!thread.anchor_b64 || !thread.head_b64) return null;
    const ystate = ySyncPluginKey.getState(editor.state);
    const a = relativePositionToAbsolutePosition(ystate.doc, ystate.type, Y.decodeRelativePosition(b64decode(thread.anchor_b64)), ystate.binding.mapping);
    const h = relativePositionToAbsolutePosition(ystate.doc, ystate.type, Y.decodeRelativePosition(b64decode(thread.head_b64)), ystate.binding.mapping);
    return a === null || h === null ? null : editor.state.doc.textBetween(a, h, "");
  };
  return { editor, wordsAt };
}
const threadOn = (content: JSONContent, phrase: string, text = "A comment.", nth = 0): WordThread => {
  const place = at(content, phrase, nth);
  return { span: spanAt(streamOf(content), place.start, place.end), resolved: false, notes: [{ author: "Dana", when: "2026-03-04T15:05", text }] };
};

{
  const wanted = ["bold words and a link", "text here and plain", "cell of", "note's own", "report", "last paragraph.", "A", "in it.Inserted"];
  const threads = wanted.map((phrase) => threadOn(LONG, phrase));
  threads.push({ span: null, resolved: true, notes: [{ author: "", when: "", text: "On nothing." }] });
  let seeded: SeededThread[] = [];
  const updates = buildImportSeedUpdates(LONG, (node, fragment, mapping) => void (seeded = seedAnchors(node, fragment, mapping, threads)));
  const { editor, wordsAt } = opened(updates);
  const got = seeded.map(wordsAt);
  check("each comment is anchored on its words in the seeded document", wanted.every((phrase, k) => got[k] === phrase), JSON.stringify(got));
  check("…with those words kept beside it", seeded[0].excerpt === "bold words and a link" && seeded[7].excerpt === "in it. Inserted");
  check("a comment on no words is a note on the whole document", seeded[8].anchor_b64 === null && seeded[8].excerpt === null && seeded[8].resolved);
  // The anchors hold when the text before them changes.
  editor.commands.insertContentAt(1, "Now this is ");
  check("the anchors move with the words", wordsAt(seeded[0]) === "bold words and a link" && wordsAt(seeded[5]) === "last paragraph.");
  check("an editor's own range goes back out as a place in the text", (() => {
    const pos = (phrase: string) => {
      let found = -1;
      editor.state.doc.descendants((node, p0) => {
        if (found < 0 && node.isText && node.text!.includes(phrase)) found = p0 + node.text!.indexOf(phrase);
        return found < 0;
      });
      return found;
    };
    const from = pos("cell of");
    const out = commentsForWord(editor.state.doc, [{ range: { from, to: from + 7 }, resolved: true, messages: [{ content: "Dana in Word on Mar 4, 2026 at 3:05 PM\nFrom Word.", created_at: 0 }, { content: "Written here.", created_at: new Date(2026, 5, 7, 8, 9).getTime(), author: "Sam" }] }, { range: null, resolved: false, messages: [{ content: "Loose.", created_at: 0 }] }], "Me");
    const stream = streamOf(editor.getJSON());
    return (
      stream.slice(out[0].range!.start, out[0].range!.end) === "cell of" &&
      out[0].resolved &&
      JSON.stringify(out[0].notes[0]) === JSON.stringify({ author: "Dana", when: "2026-03-04T15:05", text: "From Word." }) &&
      JSON.stringify(out[0].notes[1]) === JSON.stringify({ author: "Sam", when: "2026-06-07T08:09", text: "Written here." }) &&
      out[1].range === null &&
      out[1].notes[0].author === "Me"
    );
  })());
  editor.destroy();
}

// A file that reads as a book: its chapters are found and its text tidied
// after the comments were read. They are found again on their words.
{
  const chapter = (n: string, body: string[]): JSONContent[] => [{ type: "heading", attrs: { level: 1 }, content: [t(`Chapter ${n}`)] }, ...body.map((line) => p(t(line)))];
  const filler = (k: number) => `Paragraph ${k} of the story goes on for a while so that the file is long enough to be taken for a book and not a note.`;
  const book = doc(
    ...chapter("One", [...Array.from({ length: 12 }, (_, k) => filler(k)), "She kept the red ledger under the stairs."]),
    ...chapter("Two", [...Array.from({ length: 12 }, (_, k) => filler(k + 20)), "Nobody asked about the red ledger again."]),
    ...chapter("Three", Array.from({ length: 12 }, (_, k) => filler(k + 40))),
  );
  const comments: DocxComment[] = [
    { range: at(book, "red ledger", 0), resolved: false, notes: [{ author: "Dana", when: "2026-03-04T15:05", text: "First mention." }] },
    { range: at(book, "red ledger", 1), resolved: false, notes: [{ author: "Dana", when: "2026-03-04T15:06", text: "Second mention." }] },
    { range: at(book, "Paragraph 45 of the story"), resolved: true, notes: [{ author: "Dana", when: "2026-03-04T15:07", text: "Late in the book." }] },
  ];
  const written = await writeDocx(book, { title: "A Book", format: "none", comments });
  const converted = await convertFile(new File([written.bytes as BlobPart], "A Book.docx"));
  check("a book with comments still comes in as a manuscript", converted.suggestedFormat === "manuscript" && converted.comments?.length === 3, `${converted.suggestedFormat} ${converted.comments?.length}`);
  let seeded: SeededThread[] = [];
  const updates = buildImportSeedUpdates(converted.content, (node, fragment, mapping) => void (seeded = seedAnchors(node, fragment, mapping, converted.comments ?? [])));
  const { editor, wordsAt } = opened(updates);
  check("its comments are on their words after the chapters were found", wordsAt(seeded[0]) === "red ledger" && wordsAt(seeded[1]) === "red ledger" && wordsAt(seeded[2]) === "Paragraph 45 of the story", JSON.stringify(seeded.map(wordsAt)));
  const first = ySyncPluginKey.getState(editor.state);
  const posOf = (thread: SeededThread) => relativePositionToAbsolutePosition(first.doc, first.type, Y.decodeRelativePosition(b64decode(thread.anchor_b64!)), first.binding.mapping)!;
  check("…each on its own mention", posOf(seeded[0]) < posOf(seeded[1]) && editor.state.doc.textBetween(posOf(seeded[1]) - 23, posOf(seeded[1]), "") === "Nobody asked about the ");
  editor.destroy();
}

// ------------------------------------------------------------ storing them

{
  const seeded: SeededThread[] = [
    { anchor_b64: "QQ==", head_b64: "Qg==", excerpt: "words", resolved: true, notes: [{ author: "Dana", when: "2026-03-04T15:05", text: "One." }, { author: "Sam", when: "2026-03-05T15:05", text: "Two." }] },
    { anchor_b64: null, head_b64: null, excerpt: null, resolved: false, notes: [{ author: "", when: "", text: "Loose." }] },
    { anchor_b64: "QQ==", head_b64: "Qg==", excerpt: "refused", resolved: false, notes: [{ author: "Dana", when: "", text: "REFUSE" }, { author: "Dana", when: "", text: "Its reply." }] },
    { anchor_b64: "QQ==", head_b64: "Qg==", excerpt: "flaky", resolved: false, notes: [{ author: "Dana", when: "", text: "FLAKY" }] },
  ];
  const calls: string[] = [];
  let flaked = false;
  let nextId = 100;
  Object.assign(documentsApi, {
    createThread: async (docId: number, req: { content: string; anchor_b64: string | null; excerpt: string | null }) => {
      if (req.content.endsWith("REFUSE")) throw new Error("no");
      if (req.content.endsWith("FLAKY") && !flaked) {
        flaked = true;
        throw new Error("once");
      }
      nextId += 1;
      calls.push(`create ${docId} ${nextId} ${JSON.stringify(req.content)} ${req.anchor_b64} ${req.excerpt}`);
      return { id: nextId };
    },
    replyThread: async (id: number, content: string) => void calls.push(`reply ${id} ${JSON.stringify(content)}`),
    setThreadResolved: async (id: number, resolved: boolean) => void calls.push(`resolve ${id} ${resolved}`),
  });
  const result = await storeServerComments(7, seeded);
  const firstId = Number(/create 7 (\d+) "Dana in Word on Mar 4, 2026 at 3:05 PM\\nOne\."/.exec(calls.join("\n"))?.[1]);
  check("on a server each thread is made, answered and marked done", calls.includes(`reply ${firstId} "Sam in Word on Mar 5, 2026 at 3:05 PM\\nTwo."`) && calls.includes(`resolve ${firstId} true`) && calls.filter((c) => c.startsWith("resolve")).length === 1, calls.join(" / "));
  check("a comment on no words is a note on the document", calls.some((c) => c.includes('"Loose." null null')));
  check("one the server refuses twice is left out and counted, with its replies", result.lost === 2 && !calls.some((c) => c.includes("Its reply")));
  check("one that fails once is tried again", result.kept === 4 && calls.some((c) => c.includes("FLAKY")), JSON.stringify(result));
  check("what the import says of them", commentsNote(4, 2, 1).join(", ") === "4 comments kept (1 without its place in the text), 2 comments couldn't be stored" && commentsNote(1, 0, 0).join("") === "1 comment kept" && commentsNote(0, 0, 0).length === 0);

  let stored = "";
  Object.assign(backend, {
    localdocFeedbackRead: async () => stored,
    localdocFeedbackWrite: async (_id: string, content: string) => void (stored = content),
  });
  await storeLocalComments("doc-1", seeded.slice(0, 2));
  const kept = JSON.parse(stored).threads as { anchor_b64: string | null; resolved: boolean; created_at: number; messages: { content: string; created_at: number }[] }[];
  check("on this device they are kept beside the document in one write", kept.length === 2 && kept[0].resolved && kept[0].messages.length === 2 && kept[0].messages[1].content === "Sam in Word on Mar 5, 2026 at 3:05 PM\nTwo." && kept[1].anchor_b64 === null);
  check("…dated when they were made in Word", kept[0].created_at === new Date(2026, 2, 4, 15, 5).getTime() && kept[0].messages[1].created_at === new Date(2026, 2, 5, 15, 5).getTime());
}

// ------------------------------------------------------------ many of them

{
  const lines = Array.from({ length: 500 }, (_, k) => `Line ${k} has a word numbered w${k}x in its middle and some more after it.`);
  const big = doc(...lines.map((line) => p(t(line))));
  const comments: DocxComment[] = lines.map((_, k) => ({ range: at(big, `w${k}x`), resolved: k % 7 === 0, notes: [{ author: "Dana", when: "2026-03-04T15:05", text: `Comment ${k}.` }] }));
  const started = performance.now();
  const written = await writeDocx(big, { title: "Big", format: "none", comments });
  const read = await readDocx(written.bytes, { comments: true });
  let seeded: SeededThread[] = [];
  const updates = buildImportSeedUpdates(read.content, (node, fragment, mapping) => void (seeded = seedAnchors(node, fragment, mapping, read.comments ?? [])));
  const took = performance.now() - started;
  const { editor, wordsAt } = opened(updates);
  check("500 comments go out, come back and are anchored, each on its word", seeded.length === 500 && seeded.every((thread, k) => wordsAt(thread) === `w${k}x`) && read.comments!.filter((c) => c.resolved).length === 72);
  check(`…in under four seconds (${Math.round(took)} ms)`, took < 4000);
  editor.destroy();
}

finish();
