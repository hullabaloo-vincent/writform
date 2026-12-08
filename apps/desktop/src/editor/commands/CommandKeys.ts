import { Extension } from "@tiptap/core";

import { EDITOR_COMMANDS, isMacLike, keysOf, offered, sameKey, wordKeys, type EditorCommand } from "./catalog";
import { runCommand, type CommandCtx } from "./run";

/**
 * The keys the command list binds itself, pressed in the text.
 *
 * In the Document kind those are Word's (a row's `word`): each does what
 * its row's runner does, and is the end of that key press whether or not
 * the command could be done just now. That is what lets Ctrl+E center a
 * paragraph there though an older extension has it as inline code, and
 * keeps Ctrl+K from opening the command palette over a Document's text.
 * (So this goes ahead of every other key map.)
 *
 * In every kind, the rows marked `bind`: the row's own key does what its
 * runner does (in a Document too, unless Word has that key for something
 * else). Keys an older extension already binds are left to it.
 */
export const CommandKeys = Extension.create<{ ctx: () => CommandCtx | null }>({
  name: "commandKeys",
  priority: 1000,

  addOptions() {
    return { ctx: () => null };
  },

  addKeyboardShortcuts() {
    const keys: Record<string, () => boolean> = {};
    const mac = isMacLike();
    /** Several rows may be bound to one key (one of them in Documents,
     *  another elsewhere): the first that takes the press has it. */
    const add = (written: string, run: () => boolean) => {
      const key = sameKey(written, mac);
      const earlier = keys[key];
      keys[key] = earlier ? () => earlier() || run() : run;
    };
    const level = (ctx: CommandCtx) => ctx.rich?.level ?? 1;
    const inDocument = (row: EditorCommand) => () => {
      const ctx = this.options.ctx();
      if (!ctx || ctx.format !== "none") return false;
      if (offered(row, ctx.format, level(ctx))) runCommand(row.id, this.editor, ctx);
      return true;
    };
    const everywhere = (row: EditorCommand) => () => {
      const ctx = this.options.ctx();
      if (!ctx || !offered(row, ctx.format, level(ctx))) return false;
      return runCommand(row.id, this.editor, ctx);
    };
    for (const row of EDITOR_COMMANDS) {
      for (const key of wordKeys(row, mac)) add(key, inDocument(row));
    }
    for (const row of EDITOR_COMMANDS) {
      // (Its own key, whatever a Document has in its place.)
      const key = row.bind ? keysOf({ keys: row.keys }, mac) : null;
      if (key) add(key, everywhere(row));
    }
    return keys;
  },
});
