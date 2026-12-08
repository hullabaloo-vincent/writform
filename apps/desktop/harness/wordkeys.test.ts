// In the Document kind the keys are Microsoft Word's (a row's `word` in the
// command list), bound ahead of every older binding there. Held here: each
// of them does what its command does, the other kinds of document keep
// their own keys, no key is claimed twice, Ctrl+K in a Document's text asks
// for a link with the command palette shut, and what the app shows for a
// key is the key that works.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor, type JSONContent } from "@tiptap/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { bodyLook, DEFAULT_SETTINGS } from "../src/apps/documents/docSettings";
import { formatKeymap } from "../src/apps/documents/formats/FormatKeymap";
import { EDITOR_COMMANDS, keyFor, keysFor, keysOf, offered, sameKey, setOpenFormat, titleFor, wordKeys, type EditorCommand } from "../src/editor/commands/catalog";
import { CommandKeys } from "../src/editor/commands/CommandKeys";
import { runCommand, RUNNABLE, type CommandCtx } from "../src/editor/commands/run";
import { EditPlaces } from "../src/editor/EditPlaces";
import { usePainter } from "../src/editor/format/painter";
import { RunShortcuts } from "../src/editor/format/run";
import { docContentExtensions } from "../src/editor/schema/content";
import { resolveStyles } from "../src/editor/styles/sheet";
import { useLinkAsk } from "../src/editor/ui/LinkFlyout";
import { CommandPalette } from "../src/platform/CommandPalette";
import { documentSections, shortcutSections } from "../src/platform/shortcuts";

const g = globalThis as unknown as Record<string, unknown>;
g.IS_REACT_ACT_ENVIRONMENT = true;
// (As the desktop app: in a browser tab a few of the keys are the browser's.)
(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

const row = (id: string): EditorCommand => EDITOR_COMMANDS.find((r) => r.id === id)!;
const t = (text: string, ...marks: string[]): JSONContent => ({ type: "text", text, ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}) });
const p = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const rich = { styles: resolveStyles(bodyLook(DEFAULT_SETTINGS), {}), level: 5 };
const calls: string[] = [];
const ctxOf = (format: string, more: Partial<CommandCtx> = {}): CommandCtx => ({
  format,
  rich: format === "none" ? rich : null,
  editable: true,
  settings: DEFAULT_SETTINGS,
  patchSettings: () => {},
  review: { mode: "edit", setMode: (m) => calls.push(`mode:${m}`), canSuggest: true, canResolve: true },
  shell: {
    find: (replace) => calls.push(replace ? "replace" : "find"),
    comments: () => calls.push("comments"),
    pageSetup: (section) => calls.push(`setup:${section ?? ""}`),
    toggleMarks: () => calls.push("marks"),
    goTo: () => calls.push("goto"),
  },
  ...more,
});
let ctx = ctxOf("none");
/** An editor as the app makes one for a kind of document. */
const editorOf = (format: string, content: JSONContent[]): Editor =>
  new Editor({
    element: mountPoint(),
    extensions: [
      ...docContentExtensions({ textFormat: { shortcuts: format === "none", alignShortcuts: format === "manuscript" } }),
      formatKeymap(format as never),
      RunShortcuts.configure({ shortcuts: format === "none", context: () => rich }),
      EditPlaces,
      CommandKeys.configure({ ctx: () => ctx }),
    ],
    content: { type: "doc", content },
  });

/** A key press, from the way ProseMirror writes the key (not on a Mac here: Mod is Ctrl). */
const CODES: Record<string, number> = { "=": 187, "-": 189, ".": 190, ",": 188, "[": 219, "]": 221, "`": 192, Enter: 13, Tab: 9, " ": 32, ArrowLeft: 37, ArrowRight: 39, F3: 114, F5: 116 };
const SHIFTED: Record<string, string> = { "8": "*" };
const eventOf = (pmKey: string): KeyboardEvent => {
  const parts = pmKey.split(/-(?!$)/);
  const named = parts.pop() ?? "";
  const key = named === "Space" ? " " : named;
  const mods = new Set(parts);
  const shift = mods.has("Shift");
  return new KeyboardEvent("keydown", {
    key: shift && key.length === 1 ? (SHIFTED[key] ?? key.toUpperCase()) : key,
    keyCode: CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
    ctrlKey: mods.has("Mod") || mods.has("Ctrl"),
    shiftKey: shift,
    altKey: mods.has("Alt"),
    bubbles: true,
    cancelable: true,
  } as KeyboardEventInit);
};
const press = (e: Editor, pmKey: string): boolean => {
  const event = eventOf(pmKey);
  return e.view.someProp("handleKeyDown", (f) => f(e.view, event)) ?? false;
};

// ------------------------------------------------------------ the table

const WORDS = [p(t("One "), t("two", "bold"), t(" three.")), p(t("Four five six."))];
/** What has to be so for a command to have something to do. */
const ready = (e: Editor, id: string) => {
  e.commands.setTextSelection({ from: 5, to: 8 });
  if (id === "doc.normal" || id === "doc.heading.down") e.commands.toggleHeading({ level: 2 });
  else if (id === "doc.heading.up") e.commands.toggleHeading({ level: 3 });
  else if (id === "doc.align.left" || id === "doc.clear.paragraph") runCommand("doc.align.center", e, ctx);
  else if (id === "doc.indent.less") runCommand("doc.indent.more", e, ctx);
  else if (id === "doc.hang.less") runCommand("doc.hang.more", e, ctx);
  else if (id === "doc.line.1") runCommand("doc.line.2", e, ctx);
  else if (id === "doc.format.paste") {
    // (Something has to have been copied: the bold word's formatting.)
    runCommand("doc.format.copy", e, ctx);
    e.commands.setTextSelection({ from: 10, to: 14 });
  } else if (id === "doc.format.copy") usePainter.setState({ held: null });
  else if (id === "doc.redo") {
    e.commands.insertContent("x");
    e.commands.undo();
  }
};
/** Everything a command can be seen to have done. */
const seen = (e: Editor) => JSON.stringify([e.getJSON(), calls, useLinkAsk.getState().n, usePainter.getState().held?.marks.map((m) => m.type.name) ?? null]);

{
  const keyed = RUNNABLE.filter((r) => wordKeys(r, false).length > 0);
  check("the Document kind has Word's keys for its commands", keyed.length >= 30, String(keyed.length));
  const unheard: string[] = [];
  const differs: string[] = [];
  const inert: string[] = [];
  let pressed = 0;
  for (const r of keyed) {
    for (const key of wordKeys(r, false)) {
      pressed += 1;
      const a = editorOf("none", WORDS);
      const b = editorOf("none", WORDS);
      ready(a, r.id);
      ready(b, r.id);
      calls.length = 0;
      const n = useLinkAsk.getState().n;
      const before = seen(a);
      if (!press(a, key)) unheard.push(`${r.id} (${key})`);
      const byKey = seen(a);
      // (The same again from the command, starting from where the key did.)
      calls.length = 0;
      useLinkAsk.setState({ n });
      runCommand(r.id, b, ctx);
      if (byKey !== seen(b)) differs.push(`${r.id} (${key})`);
      if (byKey === before) inert.push(`${r.id} (${key})`);
      a.destroy();
      b.destroy();
    }
  }
  check(`every one of them is heard in a Document's text (${pressed})`, unheard.length === 0, unheard.join(", "));
  check("and does what its command does by name", differs.length === 0, differs.join(", "));
  check("which is something", inert.length === 0, inert.join(", "));
}

{
  const e = editorOf("none", WORDS);
  e.commands.setTextSelection({ from: 5, to: 8 });
  press(e, "Mod-e");
  const first = e.getJSON().content?.[0];
  check("Ctrl+E centers the paragraph and leaves no code in it", first?.attrs?.align === "center" && !JSON.stringify(first).includes('"code"'), JSON.stringify(first));
  press(e, "Mod-Shift-l");
  check("Ctrl+Shift+L makes bullets (it was align left)", e.getJSON().content?.[0]?.type === "bulletList" && JSON.stringify(e.getJSON()).includes('"center"'), JSON.stringify(e.getJSON().content?.[0]));
  press(e, "Mod-Shift-l");
  press(e, "Mod-l");
  check("Ctrl+L aligns left", e.getJSON().content?.[0]?.type === "paragraph" && !e.getJSON().content?.[0]?.attrs?.align, JSON.stringify(e.getJSON().content?.[0]?.attrs));
  press(e, "Ctrl-`");
  check("inline code has moved to Ctrl+`", JSON.stringify(e.getJSON().content?.[0]).includes('"code"'));
  press(e, "Ctrl-`");
  calls.length = 0;
  check("Ctrl+Shift+E turns Suggesting on, and does not center", press(e, "Mod-Shift-e") && calls.join(" ") === "mode:suggest" && !e.getJSON().content?.[0]?.attrs?.align, calls.join(" "));
  ctx = ctxOf("none", { review: { mode: "suggest", setMode: (m) => calls.push(`mode:${m}`), canSuggest: true, canResolve: true } });
  calls.length = 0;
  check("and off again", press(e, "Mod-Shift-e") && calls.join(" ") === "mode:edit", calls.join(" "));
  ctx = ctxOf("none");
  press(e, "Mod-2");
  check("Ctrl+2 is double spacing, Ctrl+5 one and a half, Ctrl+1 single", e.getJSON().content?.[0]?.attrs?.line === 2 && press(e, "Mod-5") && e.getJSON().content?.[0]?.attrs?.line === 1.5 && press(e, "Mod-1") && e.getJSON().content?.[0]?.attrs?.line === 1, JSON.stringify(e.getJSON().content?.[0]?.attrs));
  press(e, "Mod-t");
  const hung = e.getJSON().content?.[0]?.attrs ?? {};
  check("Ctrl+T hangs the paragraph: its first line stays where it was", hung.indL > 0 && hung.indF === -hung.indL, JSON.stringify(hung));
  press(e, "Mod-Shift-t");
  check("Ctrl+Shift+T takes that back", !e.getJSON().content?.[0]?.attrs?.indL && !e.getJSON().content?.[0]?.attrs?.indF, JSON.stringify(e.getJSON().content?.[0]?.attrs));
  check("Ctrl+Space takes formatting off the words, not the words", press(e, "Ctrl-Space") && !JSON.stringify(e.getJSON()).includes('"bold"') && e.state.doc.textContent.startsWith("One two three."));
  e.commands.setTextSelection({ from: 5, to: 8 });
  press(e, "Shift-F3");
  const once = e.state.doc.textContent.slice(4, 7);
  press(e, "Shift-F3");
  const twice = e.state.doc.textContent.slice(4, 7);
  press(e, "Shift-F3");
  check("Shift+F3 changes the case in turn and comes round again", once !== "two" && twice !== once && new Set([once, twice, e.state.doc.textContent.slice(4, 7)]).size >= 2 && [once, twice, e.state.doc.textContent.slice(4, 7)].includes("TWO"), `${once} ${twice} ${e.state.doc.textContent.slice(4, 7)}`);
  check("and the words stay selected for the next press", e.state.selection.from === 5 && e.state.selection.to === 8, `${e.state.selection.from} ${e.state.selection.to}`);
  e.destroy();
}

{
  // What cannot be done just now is still the end of the key press.
  const e = editorOf("none", WORDS);
  e.commands.setTextSelection({ from: 5, to: 8 });
  const before = JSON.stringify(e.getJSON());
  ctx = ctxOf("none", { editable: false });
  check("a reader's Ctrl+E changes nothing, and is not inline code either", press(e, "Mod-e") && JSON.stringify(e.getJSON()) === before);
  const n = useLinkAsk.getState().n;
  check("nor does Ctrl+K ask a reader for a link, or pass to the palette", press(e, "Mod-k") && useLinkAsk.getState().n === n);
  ctx = ctxOf("none", { rich: { ...rich, level: 3 } });
  check("a document that cannot hold small capitals gets none", press(e, "Mod-Shift-k") && JSON.stringify(e.getJSON()) === before);
  ctx = ctxOf("none");
  e.destroy();
}

// ------------------------------------------------------------ the other kinds keep theirs

{
  ctx = ctxOf("manuscript");
  const e = editorOf("manuscript", [p(t("One two three.")), p(t("Four five six."))]);
  e.commands.setTextSelection({ from: 5, to: 8 });
  const n = useLinkAsk.getState().n;
  check("in a manuscript Ctrl+K is not taken by the text", !press(e, "Mod-k") && useLinkAsk.getState().n === n);
  press(e, "Mod-e");
  check("Ctrl+E does not center there", !e.getJSON().content?.[0]?.attrs?.align, JSON.stringify(e.getJSON().content?.[0]?.attrs));
  check("Ctrl+Shift+E does, as it always did", press(e, "Mod-Shift-e") && e.getJSON().content?.[0]?.attrs?.align === "center", JSON.stringify(e.getJSON().content?.[0]?.attrs));
  check("and Ctrl+Shift+L aligns left", press(e, "Mod-Shift-l") && !e.getJSON().content?.[0]?.attrs?.align && e.getJSON().content?.[0]?.type === "paragraph");
  calls.length = 0;
  check("Ctrl+G, F5 and Ctrl+D are nothing there", !press(e, "Mod-g") && !press(e, "F5") && !press(e, "Mod-d") && calls.length === 0, calls.join(" "));
  check("the list gives a manuscript its own keys", keysOf(row("doc.align.center"), false, "manuscript") === "Mod-Shift-e" && keysOf(row("doc.goto"), false, "manuscript") === "Alt-Mod-g" && keysOf(row("doc.replace"), true, "manuscript") === "Alt-Mod-f" && keysFor(row("doc.comments"), "manuscript", false).length === 0);
  check("and a Document Word's", keysOf(row("doc.align.center"), false, "none") === "Mod-e" && keysOf(row("doc.goto"), false, "none") === "Mod-g" && keysOf(row("doc.replace"), true, "none") === "Ctrl-h" && keysOf(row("doc.indent.more"), true, "none") === "Ctrl-Shift-m" && keysOf(row("doc.clear.paragraph"), true, "none") === null);
  e.destroy();
  ctx = ctxOf("none");
}

// ------------------------------------------------------------ no key twice

{
  const twice: string[] = [];
  for (const format of ["none", "manuscript", "screenplay", "stageplay", "poetry"]) {
    for (const mac of [false, true]) {
      const by = new Map<string, string>();
      for (const r of EDITOR_COMMANDS) {
        if (r.sheet || !offered(r, format, Infinity)) continue;
        for (const key of keysFor(r, format, mac, false)) {
          const same = sameKey(key, mac);
          const other = by.get(same);
          if (other) twice.push(`${format} ${mac ? "Mac" : "other"}: ${key} is ${other} and ${r.id}`);
          by.set(same, r.id);
        }
      }
    }
  }
  check("no key is given to two commands, in any kind of document, on either kind of computer", twice.length === 0, `\n  ${twice.join("\n  ")}`);
  check("two spellings of one key are one key", sameKey("Shift-Mod-z", false) === sameKey("Ctrl-Shift-Z", false) && sameKey("Mod-k", true) !== sameKey("Ctrl-k", true) && sameKey("Ctrl- ", false) === sameKey("Ctrl-Space", false));
  // An older key of a Document's command that Word has for something else
  // is that something else now: the list must not still give it.
  const own = (r: EditorCommand, mac: boolean) => (r.keys ? sameKey(typeof r.keys === "string" ? r.keys : mac ? r.keys.mac : r.keys.other, mac) : "");
  const taken = new Set(EDITOR_COMMANDS.flatMap((r) => wordKeys(r, false).map((k) => sameKey(k, false))));
  const shadowed = EDITOR_COMMANDS.filter((r) => !r.sheet && r.word === undefined && offered(r, "none", Infinity) && taken.has(own(r, false))).map((r) => r.id);
  check("no command of a Document is listed with a key Word's took", shadowed.length === 0, shadowed.join(" "));
}

// ------------------------------------------------------------ Ctrl+K and the palette

{
  (window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const host = mountPoint();
  const root = createRoot(host);
  await act(async () => root.render(createElement(CommandPalette)));
  const open = () => !!host.querySelector("input");
  /** A real key press, on what has the focus: the text hears it, then the window. */
  const key = (el: EventTarget, pmKey: string) => act(async () => void el.dispatchEvent(eventOf(pmKey)));

  const e = editorOf("none", WORDS);
  e.commands.setTextSelection({ from: 5, to: 8 });
  e.view.focus();
  const n = useLinkAsk.getState().n;
  await key(e.view.dom, "Mod-k");
  check("Ctrl+K in a Document's text asks for a link", useLinkAsk.getState().n === n + 1);
  check("with the command palette shut", !open());
  await key(e.view.dom, "Mod-Shift-p");
  check("Ctrl+Shift+P opens the palette there", open());
  await key(window, "Mod-Shift-p");
  check("and shuts it", !open());
  await key(document.body, "Mod-k");
  check("away from the text Ctrl+K is the palette, as everywhere", open());
  await key(window, "Mod-k");
  e.destroy();

  ctx = ctxOf("manuscript");
  const m = editorOf("manuscript", [p(t("One two three."))]);
  m.view.focus();
  await key(m.view.dom, "Mod-k");
  check("in a manuscript's text Ctrl+K is the palette still", open() && useLinkAsk.getState().n === n + 1);
  await key(window, "Mod-k");
  check("(shut again)", !open());
  m.destroy();
  ctx = ctxOf("none");
  await act(async () => root.unmount());
}

// ------------------------------------------------------------ what the app shows

{
  check("a command whose old key Word has for something else has none in a Document", keysFor(row("doc.codeblock"), "none", false, false).length === 0 && keysOf(row("doc.codeblock"), true, "none", false) === null && titleFor("doc.codeblock", "none") === row("doc.codeblock").label);
  check("a button names the key of the kind that is open", titleFor("doc.align.center", "none") === "Center (Ctrl+E)" && titleFor("doc.align.center", "manuscript") === "Center (Ctrl+Shift+E)", `${titleFor("doc.align.center", "none")} / ${titleFor("doc.align.center", "manuscript")}`);
  check("under the name it is given", titleFor("doc.redo", "none", "Redo") === "Redo (Ctrl+Y)" && titleFor("doc.link", "none") === `${row("doc.link").label} (Ctrl+K)`);
  check("with any other key that does it first", titleFor("doc.indent.less", "none", "Decrease indent", "Shift-Tab") === "Decrease indent (Shift+Tab, Ctrl+Shift+M)");
  check("every key of a command that has two", titleFor("doc.goto", "none", "Go to") === "Go to (Ctrl+G, F5)");
  check("and just the name where there is none", titleFor("doc.comments", "manuscript", "Comments") === "Comments" && keyFor("doc.comments", "manuscript") === "" && keyFor("doc.comments", "none") === "Ctrl+Alt+M");

  // In a browser tab the browser keeps a few keys: what is left is shown.
  check("in a browser tab a key the browser keeps is not shown", keysFor(row("doc.hang.more"), "none", false, true).length === 0 && keysOf(row("doc.normal"), false, "none", true) === "Mod-Alt-0" && keysOf(row("doc.normal"), false, "none", false) === "Mod-Shift-n");

  const sheet = (format: string) => documentSections(format, false).flatMap((s) => s.rows.map((r) => `${r.what}: ${r.keys.join("+")}`));
  check("the sheet shows a Document Word's keys", sheet("none").includes("Center: Ctrl+E") && sheet("none").includes(`${row("doc.goto").label}: F5`) && sheet("none").includes(`${row("doc.goto").label}: Ctrl+G`) && !sheet("none").includes("Center: Ctrl+Shift+E"), sheet("none").filter((r) => r.startsWith("Center")).join(" | "));
  check("and a manuscript its own", sheet("manuscript").includes("Center: Ctrl+Shift+E") && !sheet("manuscript").some((r) => r.startsWith(row("doc.caps.small").label)));
  setOpenFormat("manuscript");
  check("by itself it shows the kind that is open", documentSections().flatMap((s) => s.rows).some((r) => r.what === "Center" && r.keys.join("+") === "Ctrl+Shift+E") && !documentSections().flatMap((s) => s.rows).some((r) => r.what === row("doc.table").label));
  setOpenFormat(null);
  check("and a Document's when none is", documentSections().flatMap((s) => s.rows).some((r) => r.what === "Center" && r.keys.join("+") === "Ctrl+E"));
  check("the palette's second key is in the sheet", shortcutSections()[0].rows.some((r) => r.keys.join("+") === "Ctrl+Shift+P"));
}

finish();
