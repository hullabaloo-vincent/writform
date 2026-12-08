import { useEffect, useMemo, useRef, useState } from "react";

import type { PaletteItem } from "./types";
import { useSession } from "../stores/session";
import { executeCommand, usePlatform } from "./registry";

interface JumpEntry {
  item: PaletteItem;
  appId: string;
}

/** Cmd/Ctrl+K palette: jump to a channel, document, board, or note by name,
 *  or run any registered command — one box for "take me to" and "do". */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [jumps, setJumps] = useState<JumpEntry[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  // What had the focus when it opened (the text being written, say): given
  // back when it closes without doing anything.
  const cameFrom = useRef<HTMLElement | null>(null);
  const seq = useRef(0);
  const commands = usePlatform((s) => s.commands);
  const connected = useSession((s) => s.link === "connected");
  const sources = usePlatform((s) => s.paletteSources);
  const apps = usePlatform((s) => s.apps);

  // Ask every registered source, debounced; a stale query's answers are
  // dropped rather than raced into the list.
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) {
      setJumps([]);
      return;
    }
    const mySeq = ++seq.current;
    const t = setTimeout(() => {
      void Promise.all(
        Object.values(sources).map((src) =>
          src.search(q).then(
            (items) => items.slice(0, 8).map((item) => ({ item, appId: src.appId })),
            () => [] as JumpEntry[],
          ),
        ),
      ).then((groups) => {
        if (seq.current !== mySeq) return;
        setJumps(groups.flat());
        setSelected(0);
      });
    }, 120);
    return () => clearTimeout(t);
  }, [open, query, sources]);

  const entries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const places = jumps.map(({ item, appId }) => ({
      key: `jump:${appId}:${item.id}`,
      title: item.title,
      hint: item.subtitle ?? apps[appId]?.name ?? appId,
      run: item.run,
    }));
    const cmds = Object.values(commands)
      // What needs a server isn't offered without one.
      // (Every word typed must be somewhere in its name or its other words.)
      .filter((c) => (q ? words.every((w) => c.title.toLowerCase().includes(w) || (c.keywords ?? "").includes(w) || c.id.includes(w)) : !c.typed))
      .filter((c) => (connected || apps[c.appId]?.offline) && (c.available?.() ?? true))
      .map((c) => ({
        key: `cmd:${c.id}`,
        title: c.title,
        hint: c.keybinding ?? apps[c.appId]?.name ?? c.appId,
        run: () => executeCommand(c.id),
      }));
    const shortcuts = {
      key: "builtin:shortcuts",
      title: "Keyboard shortcuts",
      hint: "Help",
      run: () => usePlatform.getState().setShortcutsOpen(true),
    };
    const builtin = !q || shortcuts.title.toLowerCase().includes(q) ? [shortcuts] : [];
    return [...places, ...cmds, ...builtin];
  }, [commands, apps, query, jumps, connected]);

  useEffect(() => {
    const giveBack = () => {
      const el = cameFrom.current;
      cameFrom.current = null;
      // (After this render: the palette's own field is still on the page.)
      if (el && el.isConnected) setTimeout(() => el.focus(), 0);
    };
    const onKey = (e: KeyboardEvent) => {
      // ⌘K, unless what has the focus took the key for itself (in a
      // Document's text it is Word's: a link). ⌘⇧P opens it from anywhere.
      const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
      const p = e.shiftKey && (e.code === "KeyP" || e.key.toLowerCase() === "p");
      if (mod && (p || (e.key === "k" && !e.defaultPrevented))) {
        e.preventDefault();
        setOpen((o) => {
          if (!o) cameFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          else giveBack();
          return !o;
        });
        setQuery("");
        setJumps([]);
        setSelected(0);
      } else if (e.key === "Escape") {
        setOpen((o) => {
          if (o) giveBack();
          return false;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const run = (entry: (typeof entries)[number]) => {
    setOpen(false);
    void entry.run();
  };

  return (
    <div className="wf-palette-backdrop" onClick={() => setOpen(false)}>
      <div className="wf-palette" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          value={query}
          placeholder="Jump to a place, or run a command…"
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setSelected((i) => Math.min(i + 1, entries.length - 1));
            else if (e.key === "ArrowUp") setSelected((i) => Math.max(i - 1, 0));
            else if (e.key === "Enter" && entries[selected]) run(entries[selected]);
          }}
        />
        <ul>
          {entries.map((entry, i) => (
            <li
              key={entry.key}
              className={i === selected ? "selected" : ""}
              onMouseEnter={() => setSelected(i)}
              onClick={() => run(entry)}
            >
              <span>{entry.title}</span>
              <span className="wf-palette-app">{entry.hint}</span>
            </li>
          ))}
          {entries.length === 0 && <li className="wf-palette-empty">No matches</li>}
        </ul>
      </div>
    </div>
  );
}
