// Pictures pasted into the text and dropped onto it: stored first, shown as
// a dimmed preview meanwhile (which is never part of the document), and put
// in where they were pasted or dropped, whatever happened to the text since.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor, type JSONContent } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Slice } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";

import { PasteFormat, pasteChoice } from "../src/editor/format/paste";
import { insertPictures, NOT_A_PICTURE, PictureDrop, pictureDropKey, placePicture, stashInlinePictures } from "../src/editor/format/pictureDrop";
import { changesOf } from "../src/editor/review/changes";
import { setReviewMode, Suggesting } from "../src/editor/review/Suggesting";
import { docContentExtensions } from "../src/editor/schema/content";
import { fitUnder, looksLikePicture, preparePicture, preparedUploader } from "../src/lib/pictureFile";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const bytes = (head: number[], size = 64) => new Uint8Array([...head, ...new Array<number>(size).fill(7)]);
const png = (name = "shot.png", size = 64) => new File([bytes(PNG, size)], name, { type: "image/png" });
const tick = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 0));
};

const t = (text: string): JSONContent => ({ type: "text", text });
const para = (text = ""): JSONContent => (text ? { type: "paragraph", content: [t(text)] } : { type: "paragraph" });

/** The document, block by block. */
const shape = (editor: Editor): string => {
  const out: string[] = [];
  const walk = (node: import("@tiptap/pm/model").Node): string => {
    if (node.type.name === "image") return `img(${String(node.attrs.src)})`;
    if (node.isTextblock) return `p(${node.textContent})`;
    const inner: string[] = [];
    node.forEach((child) => inner.push(walk(child)));
    return `${node.type.name}[${inner.join(" ")}]`;
  };
  editor.state.doc.forEach((node) => out.push(walk(node)));
  return out.join(" ");
};
const pendingShown = (editor: Editor) => editor.view.dom.querySelectorAll(".wf-pic-pending").length;
const waiting = (editor: Editor) => pictureDropKey.getState(editor.state)?.items.length ?? 0;
const caret = (editor: Editor, pos: number, to = pos) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos, to)));

interface Fake {
  upload: (file: File) => Promise<string>;
  files: File[];
  /** Let the uploads held back go on. */
  release: () => void;
  most: number;
}
/** An uploader that stores nothing: each picture gets the next address. */
function fake(held = false, fail: unknown = null): Fake {
  let n = 0;
  let busy = 0;
  let open: () => void = () => {};
  const gate = held ? new Promise<void>((resolve) => (open = resolve)) : Promise.resolve();
  const self: Fake = {
    files: [],
    most: 0,
    release: () => open(),
    upload: async (file) => {
      busy += 1;
      self.most = Math.max(self.most, busy);
      self.files.push(file);
      try {
        await gate;
        await new Promise((r) => setTimeout(r, 0));
        if (fail) throw fail;
        n += 1;
        return `/api/v1/attachments/${n}`;
      } finally {
        busy -= 1;
      }
    },
  };
  return self;
}

const said: string[] = [];
const make = (content: JSONContent[], up: Fake, more: { fetchPicture?: (url: string) => Promise<Blob>; extra?: unknown[]; ydoc?: Y.Doc } = {}) =>
  new Editor({
    element: mountPoint(),
    extensions: [
      ...docContentExtensions(more.ydoc ? { history: false } : {}),
      PictureDrop.configure({ upload: up.upload, notify: (m) => said.push(m), ...(more.fetchPicture ? { fetchPicture: more.fetchPicture } : {}) }),
      ...((more.extra ?? []) as never[]),
      ...(more.ydoc ? [Collaboration.configure({ document: more.ydoc })] : []),
    ],
    ...(more.ydoc ? {} : { content: { type: "doc", content } }),
  });

/** Paste as the clipboard does. */
const paste = (editor: Editor, clip: { files?: File[]; html?: string; text?: string }) => {
  const clipboardData = {
    files: clip.files ?? [],
    items: [],
    getData: (type: string) => (type === "text/html" ? (clip.html ?? "") : type === "text/plain" ? (clip.text ?? "") : ""),
  };
  const event = Object.assign(new window.Event("paste"), { clipboardData });
  if (clip.html) editor.view.pasteHTML(clip.html, event as never);
  else editor.view.pasteText(clip.text ?? "", event as never);
};

// ------------------------------------------------------------------ the file

{
  const kept = await preparePicture(png("Holiday.PNG"), "Holiday.PNG", 1000);
  check("a PNG is kept as it is", kept.type === "image/png" && kept.name === "Holiday.png" && kept.size === 72, `${kept.name} ${kept.type} ${kept.size}`);
  const misnamed = await preparePicture(new File([bytes(JPEG)], "scan.png", { type: "image/png" }), "scan.png", 1000);
  check("what a file is, is told by its bytes: a JPEG called .png is a JPEG", misnamed.type === "image/jpeg" && misnamed.name === "scan.jpg", `${misnamed.name} ${misnamed.type}`);

  const drawn: string[] = [];
  const draw = async (_file: Blob, as: string) => {
    drawn.push(as);
    return new Blob([bytes(as === "image/png" ? PNG : JPEG)], { type: as });
  };
  const webp = await preparePicture(new File([new Uint8Array(40).fill(1)], "photo.webp", { type: "image/webp" }), "photo.webp", 1000, draw);
  check("another kind the webview can show is drawn again as a PNG", webp.type === "image/png" && webp.name === "photo.png" && drawn.join() === "image/png", `${webp.name} ${drawn.join()}`);
  drawn.length = 0;
  const heic = await preparePicture(new File([new Uint8Array(40).fill(1)], "IMG_0001.HEIC", { type: "" }), "IMG_0001.HEIC", 1000, draw);
  check("a phone's photograph becomes a JPEG", heic.type === "image/jpeg" && heic.name === "IMG_0001.jpg", `${heic.name} ${heic.type}`);

  const refuse = async (file: File, name: string) => {
    try {
      await preparePicture(file, name, 1000, async () => null);
      return "kept";
    } catch (e) {
      return (e as { message: string }).message;
    }
  };
  const unread = await refuse(new File([new Uint8Array(40).fill(1)], "notes.bmp", { type: "image/bmp" }), "notes.bmp");
  check("a file that can't be read as a picture is refused, in plain words", unread === "That kind of picture can’t be added. Use a PNG, JPEG or GIF.", unread);
  const svg = await refuse(new File(['<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'], "logo.txt", { type: "" }), "logo.txt");
  check("an SVG is refused whatever it is called", svg.startsWith("An SVG can’t be added."), svg);

  let heavy = "";
  try {
    await fitUnder(png("big.png", 5000), 1000, "in a document", async () => null);
  } catch (e) {
    heavy = (e as { code: string }).code;
  }
  check("a picture too heavy even as a JPEG says so", heavy === "too_large", heavy);
  const pressed = await preparePicture(png("big.png", 5000), "big.png", 1000, async () => new Blob([bytes(JPEG, 100)], { type: "image/jpeg" }));
  check("one past the limit is saved again as a JPEG that fits", pressed.type === "image/jpeg" && pressed.name === "big.jpg" && pressed.size <= 1000, `${pressed.name} ${pressed.size}`);

  check("files are offered as pictures by kind or by name", looksLikePicture("a.JPG") && looksLikePicture("x", "image/webp") && !looksLikePicture("chapter.docx") && !looksLikePicture("notes.txt", "text/plain"));
}

// ------------------------------------------------------------------ pasting
// (The editor keeps an empty paragraph after a picture that ends the text.)

{
  const up = fake(true);
  const e = make([para("Before."), para(), para("After.")], up);
  caret(e, 10);
  const before = JSON.stringify(e.getJSON());
  paste(e, { files: [png()] });
  await tick(2);
  check("a pasted picture shows as a preview while it is stored", pendingShown(e) === 1 && waiting(e) === 1, `${pendingShown(e)} shown, ${waiting(e)} waiting`);
  check("…which is not part of the document", JSON.stringify(e.getJSON()) === before, shape(e));
  up.release();
  await tick();
  check("stored, it takes the empty paragraph it was pasted in", shape(e) === "p(Before.) img(/api/v1/attachments/1) p(After.)", shape(e));
  check("…and the preview is gone", pendingShown(e) === 0 && waiting(e) === 0);
}

{
  const up = fake();
  const e = make([para("Before."), para("After.")], up);
  caret(e, 5);
  paste(e, { files: [png("one.png"), png("two.png"), png("three.png")] });
  await tick(30);
  check("several come in the order they were given, one after another", shape(e) === "p(Befo) img(/api/v1/attachments/1) img(/api/v1/attachments/2) img(/api/v1/attachments/3) p(re.) p(After.)" && up.most === 1, `${shape(e)} (most at once ${up.most})`);
  check("…each under its own name", up.files.map((f) => f.name).join() === "one.png,two.png,three.png", up.files.map((f) => f.name).join());
}

{
  const up = fake();
  const e = make([para("Keep this. Lose this.")], up);
  caret(e, 12, 22);
  paste(e, { files: [png()] });
  await tick();
  check("what was selected gives way to the picture, as with any paste", shape(e) === "p(Keep this. ) img(/api/v1/attachments/1) p()", shape(e));
}

{
  const up = fake();
  const e = make([para("Words.")], up);
  caret(e, 7);
  // What a word processor puts on the clipboard: the words, and a picture of them.
  paste(e, { files: [png("clip.png")], html: "<p>Copied words</p>", text: "Copied words" });
  await tick();
  check("words copied with a picture of themselves are pasted as words", up.files.length === 0 && e.state.doc.textContent.includes("Copied words"), shape(e));
  // A picture copied in a browser: the page's markup for it, and the picture.
  const e2 = make([para("Words."), para()], up);
  caret(e2, 9);
  paste(e2, { files: [png("flower.png")], html: '<meta charset="utf-8"><img src="https://example.com/flower.png" alt="">' });
  await tick();
  check("a copied picture is taken from the clipboard (nothing is fetched)", shape(e2) === "p(Words.) img(/api/v1/attachments/1) p()" && up.files[0]?.name === "flower.png", shape(e2));
}

{
  said.length = 0;
  const up = fake(false, { code: "too_large", message: "That file is too big for this server." });
  const e = make([para("Before.")], up);
  caret(e, 8);
  paste(e, { files: [png()] });
  await tick();
  check("a picture that can't be stored leaves the text as it was", shape(e) === "p(Before.)" && pendingShown(e) === 0 && waiting(e) === 0, shape(e));
  check("…and says why, once", said.join("|") === "That file is too big for this server.", said.join("|"));
}

{
  const up = fake();
  const e = make([para("Before.")], up);
  e.setEditable(false);
  check("nothing is added to a text that can't be changed", insertPictures(e.view, [png()], null) === false && waiting(e) === 0);
}

{
  // The place a picture waits in is deleted meanwhile: the picture is dropped too.
  const up = fake(true);
  const e = make([para("One."), para("Two."), para("Three.")], up);
  caret(e, 8);
  paste(e, { files: [png()] });
  await tick(2);
  e.view.dispatch(e.state.tr.delete(6, 12));
  check("deleting where it waits takes the preview away", waiting(e) === 0 && pendingShown(e) === 0, `${waiting(e)} waiting`);
  up.release();
  await tick();
  check("…and it does not turn up somewhere else", shape(e) === "p(One.) p(Three.)", shape(e));
}

{
  // Typing goes on while a picture is stored.
  const up = fake(true);
  const e = make([para("One."), para(), para("Three.")], up);
  caret(e, 7);
  paste(e, { files: [png()] });
  await tick(2);
  e.view.dispatch(e.state.tr.insertText("Zero. ", 1));
  e.view.dispatch(e.state.tr.insertText(" More", e.state.doc.content.size - 1));
  up.release();
  await tick();
  check("it lands where it was pasted, though the text around it has changed", shape(e) === "p(Zero. One.) img(/api/v1/attachments/1) p(Three. More)", shape(e));
}

// ------------------------------------------------------------------ with others, and suggesting

{
  const ydoc = new Y.Doc();
  const up = fake(true);
  const e = make([], up, { ydoc });
  e.commands.setContent({ type: "doc", content: [para("One."), para("Two.")] });
  caret(e, 5);
  paste(e, { files: [png()] });
  await tick(2);
  // Someone else writes a paragraph above. (What arrives from them replaces
  // the whole text in one step.)
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ydoc));
  const added = new Y.XmlElement("paragraph");
  added.insert(0, [new Y.XmlText("Zero.")]);
  theirs.getXmlFragment("default").insert(0, [added]);
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(theirs));
  check("a co-writer's edit leaves the preview where it was", waiting(e) === 1 && shape(e) === "p(Zero.) p(One.) p(Two.)", `${waiting(e)} waiting, ${shape(e)}`);
  up.release();
  await tick();
  check("…and the picture lands there", shape(e) === "p(Zero.) p(One.) img(/api/v1/attachments/1) p(Two.)", shape(e));
  const frag = ydoc.getXmlFragment("default");
  check("…in the shared document, once", frag.toArray().filter((n) => n instanceof Y.XmlElement && n.nodeName === "image").length === 1, String(frag.length));
}

{
  const up = fake();
  const e = make([para("Before."), para()], up, { extra: [Suggesting.configure({ author: () => "Ana" })] });
  setReviewMode(e, "suggest");
  caret(e, 10);
  paste(e, { files: [png()] });
  await tick();
  check("while Suggesting, the picture is a suggestion", shape(e).includes("img(/api/v1/attachments/1)") && changesOf(e.state.doc).length >= 1, `${shape(e)} · ${changesOf(e.state.doc).length} changes`);
}

// ------------------------------------------------------------------ pictures in pasted HTML

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

{
  const stashed = stashInlinePictures(`<p>a</p><img alt="x" src="data:image/png;base64,${b64(bytes(PNG))}"><img src='https://example.com/a.png'>`);
  check("a picture written into pasted HTML is set aside, not parsed", !stashed.includes("data:image") && /src="wf-pending:\d+"/.test(stashed) && stashed.includes("https://example.com/a.png"), stashed);
}

{
  const up = fake(true);
  const sent: File[] = [];
  const upload = preparedUploader(async (file) => {
    sent.push(file);
    return up.upload(file);
  }, 10_000);
  const e = make([para("Start."), para()], { ...up, upload });
  caret(e, 9);
  paste(e, { html: `<p>Words</p><img src="data:image/png;base64,${b64(bytes(PNG))}"><p>More</p>`, text: "Words More" });
  await tick(2);
  const meanwhile = JSON.stringify(e.getJSON());
  check("pasted with words, it waits as a preview and is in the document under no address", waiting(e) === 1 && !meanwhile.includes("data:image") && !meanwhile.includes("wf-pending") && !meanwhile.includes('"image"'), shape(e));
  up.release();
  await tick();
  check("…and lands between the words it came with", shape(e) === "p(Start.) p(Words) img(/api/v1/attachments/1) p(More)", shape(e));
  check("…stored as the PNG it is", sent.length === 1 && sent[0].type === "image/png" && sent[0].name === "picture.png", sent.map((f) => `${f.name} ${f.type}`).join());
}

{
  said.length = 0;
  const up = fake();
  const asked: string[] = [];
  const fetchPicture = async (url: string) => {
    asked.push(url);
    if (url.endsWith("gone.png")) throw new Error("no");
    return new Blob([bytes(PNG)], { type: "image/png" });
  };
  const e = make([para("Start."), para()], up, { fetchPicture });
  caret(e, 9);
  paste(e, {
    html:
      '<p>From the web</p><img src="https://example.com/pics/tree.png?size=2"><p>and</p><img src="https://example.com/gone.png">' +
      '<img src="file:///C:/Users/me/AppData/clip_image001.png"><p>and one of ours</p><img src="/api/v1/attachments/77">',
    text: "From the web",
  });
  await tick(30);
  check(
    "a picture on the web is fetched and stored, and one of this app's own is left alone",
    shape(e) === "p(Start.) p(From the web) img(/api/v1/attachments/1) p(and) p(and one of ours) img(/api/v1/attachments/77) p()",
    shape(e),
  );
  check("…under its own name", up.files.length === 1 && up.files[0].name === "tree.png", up.files.map((f) => f.name).join());
  check("…only the ones on the web are asked for", asked.join() === "https://example.com/pics/tree.png?size=2,https://example.com/gone.png", asked.join());
  check("the ones that can't be brought in are left out and counted once", said.length === 1 && said[0].startsWith("2 pictures couldn’t be brought in"), said.join("|"));
}

{
  // In a Document the paste's formatting can still be chosen when the picture lands.
  const up = fake(true);
  const e = make([para("Start."), para()], up, {
    fetchPicture: async () => new Blob([bytes(PNG)], { type: "image/png" }),
    extra: [PasteFormat],
  });
  caret(e, 9);
  paste(e, { html: '<p><span style="color:#ff0000">Red</span> words</p><img src="https://example.com/a.png"><p>More</p>', text: "Red words" });
  await tick(2);
  check("a styled paste with a picture offers its choice", pasteChoice(e.view) !== null && waiting(e) === 1, `${waiting(e)} waiting`);
  up.release();
  await tick();
  check("…which is still there once the picture has landed", pasteChoice(e.view) !== null && shape(e) === "p(Start.) p(Red words) img(/api/v1/attachments/1) p(More)", shape(e));
}

// ------------------------------------------------------------------ dropping

{
  const up = fake();
  const e = make([para("One."), para("Two.")], up);
  said.length = 0;
  const drop = (files: File[]) => {
    let prevented = false;
    const event = { dataTransfer: { files }, clientX: 0, clientY: 0, preventDefault: () => (prevented = true) };
    const handled = e.view.someProp("handleDrop", (f) => f(e.view, event as never, Slice.empty, false));
    return { handled: !!handled, prevented };
  };
  caret(e, 5);
  const first = drop([png("drop.png"), new File(["words"], "chapter.docx")]);
  await tick();
  check("dropped files are taken by the text (the browser doesn't open them)", first.handled && first.prevented);
  check("a dropped picture is put in", shape(e).includes("img(/api/v1/attachments/1)") && up.files.length === 1, shape(e));
  check("a file that is not a picture gets a short message and stays out", said.includes(NOT_A_PICTURE), said.join("|"));
  const none = e.view.someProp("handleDrop", (f) => f(e.view, { dataTransfer: { files: [] }, preventDefault() {} } as never, Slice.empty, false));
  check("a drop with no files is the editor's own business", !none);
}

// ------------------------------------------------------------------ where a picture goes

{
  const up = fake();
  const lay = (content: JSONContent[], pos: number): string => {
    const e = make(content, up);
    const tr = e.state.tr;
    placePicture(tr, pos, e.schema.nodes.image.create({ src: "/api/v1/attachments/5" }));
    e.view.dispatch(tr);
    return shape(e).replace(/\/api\/v1\/attachments\//g, "");
  };
  check("an empty paragraph gives way to it", lay([para("A"), para(), para("B")], 4) === "p(A) img(5) p(B)", lay([para("A"), para(), para("B")], 4));
  check("the start of a paragraph puts it before", lay([para("A"), para("B")], 4) === "p(A) img(5) p(B)", lay([para("A"), para("B")], 4));
  check("the end of one puts it after", lay([para("A"), para("B")], 2) === "p(A) img(5) p(B)", lay([para("A"), para("B")], 2));
  check("the middle of one splits it", lay([para("AB")], 2) === "p(A) img(5) p(B)", lay([para("AB")], 2));
  const inList = lay([{ type: "bulletList", content: [{ type: "listItem", content: [para()] }] }], 3);
  check("a list item keeps its first paragraph", inList === "bulletList[listItem[p() img(5)]] p()", inList);
}

finish();
