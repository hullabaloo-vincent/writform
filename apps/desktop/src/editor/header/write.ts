// Writing a header or footer back to the document's settings, so that it
// is a step of the main text's Undo (as the ruler's margins are).

import type { Editor } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";

import { docSettingsMap, updateDocSettings, type DocSettings } from "../../apps/documents/docSettings";
import { hfPatch, type HfDoc, type HfPart } from "../../apps/documents/headers";

const HEADER = Symbol("wf-header");

export function writeHeaderSettings(editor: Editor, ydoc: Y.Doc, patch: Record<string, unknown>): void {
  const manager = (yUndoPluginKey.getState(editor.state) as { undoManager?: Y.UndoManager } | undefined)?.undoManager;
  if (manager) {
    manager.addToScope(docSettingsMap(ydoc));
    manager.addTrackedOrigin(HEADER);
    manager.stopCapturing();
  }
  updateDocSettings(ydoc, patch as Partial<DocSettings>, HEADER);
  manager?.stopCapturing();
}

/** One part of one set: its lines (and, for the document's own, the one
 *  line an older app prints in its place). */
export function writeHeader(editor: Editor, ydoc: Y.Doc, set: string, part: HfPart, doc: HfDoc): void {
  writeHeaderSettings(editor, ydoc, hfPatch(set, part, doc));
}
