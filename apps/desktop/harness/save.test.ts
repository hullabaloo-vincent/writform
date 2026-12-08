// The Save key (⌘S). The words are saved as they are written, so the key
// has nothing to wait for: it sends or stores what is still waiting, keeps
// a version if the text changed, and the indicator says "Saved". Held
// here: the key is always taken (a browser would offer to save the page),
// a version is cut only when there is something new, and "Saved" is said
// each time it is asked for.

import { check, finish } from "./env";
import { mountPoint } from "./dom";

import { Editor } from "@tiptap/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { useAutoRevisions } from "../src/apps/documents/history";
import { useSaveShortcut } from "../src/apps/documents/shell/hooks";
import { SyncStatus, type SaveIndicator } from "../src/apps/documents/shell/SyncStatus";
import { EDITOR_COMMANDS, keysOf } from "../src/editor/commands/catalog";
import { canRun, runCommand, type CommandCtx } from "../src/editor/commands/run";
import { docContentExtensions } from "../src/editor/schema/content";

const g = globalThis as unknown as Record<string, unknown>;
g.IS_REACT_ACT_ENVIRONMENT = true;

const editor = new Editor({
  element: mountPoint(),
  extensions: docContentExtensions(),
  content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "One two three." }] }] },
});

// ------------------------------------------------------------ the key

{
  let saves = 0;
  let keep: (() => boolean) | null = null;
  const versions: string[] = [];
  const Room = ({ reader }: { reader: boolean }) => {
    keep = useAutoRevisions(editor, async (json) => void versions.push(json), !reader);
    useSaveShortcut(reader ? null : () => (saves += 1));
    return null;
  };
  const root = createRoot(mountPoint());
  await act(async () => root.render(createElement(Room, { reader: false })));
  const key = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  check("Ctrl+S saves, and the browser is not asked to save the page", key({ ctrlKey: true }) && saves === 1);
  check("so does ⌘S", key({ metaKey: true }) && saves === 2);
  check("a key held down saves once", key({ ctrlKey: true, repeat: true }) && saves === 2);
  check("S alone is a letter", !key({}) && saves === 2);
  check("with Shift or Alt it is another key", !key({ ctrlKey: true, shiftKey: true }) && !key({ ctrlKey: true, altKey: true }) && saves === 2);

  // A version only when the text has changed since the last.
  check("with nothing written there is no version to keep", keep!() === false && versions.length === 0);
  editor.commands.insertContentAt(1, "Zero ");
  check("after writing, one is kept at once", keep!() === true && versions.length === 1 && versions[0].includes("Zero one two three.".slice(0, 4)), String(versions.length));
  check("and not a second of the same text", keep!() === false && versions.length === 1);
  editor.commands.insertContentAt(1, "And ");
  check("more writing, another", keep!() === true && versions.length === 2 && versions[1].includes("And Zero"));

  await act(async () => root.render(createElement(Room, { reader: true })));
  check("for a reader the key is taken and does nothing", key({ ctrlKey: true }) && saves === 2 && keep!() === false);
  await act(async () => root.unmount());
  check("with no document open the key is the browser's again", !key({ ctrlKey: true }));
}

// ------------------------------------------------------------ the command

{
  let saved = 0;
  const ctx = (shell: CommandCtx["shell"], editable = true): CommandCtx => ({ format: "manuscript", rich: null, editable, shell });
  const row = EDITOR_COMMANDS.find((r) => r.id === "doc.save")!;
  check("the list has it, with its key in every kind of document", keysOf(row, false, "none") === "Mod-s" && keysOf(row, false, "manuscript") === "Mod-s" && keysOf(row, true, "screenplay") === "Mod-s" && !row.formats);
  check("the command saves", runCommand("doc.save", editor, ctx({ save: () => (saved += 1) })) && saved === 1);
  check("a room that cannot save does not offer it", !canRun("doc.save", editor, ctx({})));
}

// ------------------------------------------------------------ the indicator

{
  const host = mountPoint();
  const root = createRoot(host);
  const draw = (state: SaveIndicator, pulse: number, floating = false) => act(async () => root.render(createElement(SyncStatus, { state, where: "server", pulse, floating })));
  const says = () => host.textContent ?? "";
  await draw({ kind: "synced" }, 0);
  check("a calm document says nothing", says() === "" && !!host.querySelector(".wf-sync-status"));
  await draw({ kind: "synced" }, 1);
  check("asked to save, it says Saved", says() === "Saved");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 2100)));
  check("for a moment", says() === "");
  await draw({ kind: "pending" }, 2);
  check("with changes still on their way it says so at once", says() === "Saving…");
  await draw({ kind: "synced" }, 2);
  check("and Saved when they have arrived", says() === "Saved");
  await draw({ kind: "offline", detail: "No connection" }, 3);
  check("offline it does not pretend", says() === "Offline");
  await act(async () => root.unmount());

  // Focus mode: only trouble shows, and a save that was asked for.
  const quiet = mountPoint();
  const quietRoot = createRoot(quiet);
  const drawQuiet = (state: SaveIndicator, pulse: number) => act(async () => quietRoot.render(createElement(SyncStatus, { state, where: "device", pulse, floating: true })));
  await drawQuiet({ kind: "synced" }, 0);
  check("in focus mode a calm document shows nothing at all", quiet.innerHTML === "");
  await drawQuiet({ kind: "synced" }, 1);
  check("but a save that was asked for is answered", quiet.textContent === "Saved on this device");
  await act(async () => quietRoot.unmount());
}

editor.destroy();
finish();
