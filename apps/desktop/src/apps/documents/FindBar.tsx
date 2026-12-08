import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Editor } from "@tiptap/react";
import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, Quote, Regex, WholeWord, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { chapterFocus } from "../../editor/ChapterFocus";
import { showRange } from "../../editor/ui/reveal";
import { toast } from "../../platform/toast";
import { findInDoc as findInWhole, replaceOne, replacementFor, type FindOptions, type Match } from "./find/findInDoc";
import type { FindRequest } from "./shell/hooks";
import { openFormatNow, titleFor, withKeys } from "../../editor/commands/catalog";

/** Find in what can be seen: while one chapter is shown, only in it. */
function findHere(state: EditorState, query: string, opts: FindOptions, limit?: number): ReturnType<typeof findInWhole> {
  const found = findInWhole(state.doc, query, opts, limit);
  const focus = chapterFocus(state);
  if (!focus) return found;
  return { ...found, matches: found.matches.filter((m) => m.from >= focus.from && m.to <= focus.to) };
}

/**
 * Find and replace (⌘F, ⌥⌘F / Ctrl+H). Highlights every match; Enter /
 * Shift+Enter, ⌘G / ⇧⌘G and F3 step through them. Phrases are found across
 * italics and bold, curly and straight quotes match unless "Exact" is on,
 * and options persist on this device. Replace keeps the formatting;
 * Replace All is one undo. Editing never moves the selection to a match —
 * only the writer's own stepping does.
 */

const findKey = new PluginKey("wf-find");
const OPTS_KEY = "wf-find-opts";

function loadOpts(): FindOptions {
  try {
    const raw = JSON.parse(localStorage.getItem(OPTS_KEY) ?? "{}") as FindOptions;
    return { caseSensitive: !!raw.caseSensitive, wholeWord: !!raw.wholeWord, exact: !!raw.exact, pattern: !!raw.pattern };
  } catch {
    return {};
  }
}

function saveOpts(opts: FindOptions) {
  try {
    localStorage.setItem(OPTS_KEY, JSON.stringify(opts));
  } catch {
    // A convenience only.
  }
}

export function FindBar({
  editor,
  readonly,
  request,
  onClose,
}: {
  editor: Editor;
  readonly: boolean;
  /** Each new request (⌘F again, the search button) refocuses the field,
   *  fills in the selected words, or shows Replace. */
  request: FindRequest;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(request.prefill);
  const [replacement, setReplacement] = useState("");
  const [showReplace, setShowReplace] = useState(request.replace && !readonly);
  const [opts, setOptsState] = useState<FindOptions>(loadOpts);
  const [matches, setMatches] = useState<Match[]>([]);
  const [capped, setCapped] = useState(false);
  /** The query is a pattern this browser cannot read. */
  const [bad, setBad] = useState(false);
  const [current, setCurrent] = useState(0);
  const findRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const paint = useRef<{ matches: Match[]; current: number }>({ matches: [], current: 0 });
  const live = useRef({ matches, current });
  live.current = { matches, current };

  const setOpts = (next: FindOptions) => {
    setOptsState(next);
    saveOpts(next);
  };

  // One decoration plugin for the bar's lifetime. Highlights live in plugin
  // state: rebuilt on a "refresh", otherwise mapped through each edit.
  useEffect(() => {
    const build = (doc: Parameters<typeof DecorationSet.create>[0]) => {
      const { matches: ms, current: cur } = paint.current;
      if (ms.length === 0) return DecorationSet.empty;
      const marks: Decoration[] = [];
      // A note's words are not on the page (they open from its number): a
      // note with a match in it has its number marked, once.
      const notes = new Map<number, boolean>();
      ms.forEach((m, i) => {
        if (m.to > doc.content.size) return;
        if (m.note === undefined) marks.push(Decoration.inline(m.from, m.to, { class: `wf-find-hit${i === cur ? " current" : ""}` }));
        else notes.set(m.note, (notes.get(m.note) ?? false) || i === cur);
      });
      notes.forEach((isCurrent, pos) => {
        const node = doc.nodeAt(pos);
        if (node && !node.isText) marks.push(Decoration.node(pos, pos + node.nodeSize, { class: `wf-find-note${isCurrent ? " current" : ""}` }));
      });
      return DecorationSet.create(doc, marks);
    };
    const plugin = new Plugin<DecorationSet>({
      key: findKey,
      state: {
        init: (_, state) => build(state.doc),
        apply: (tr, set) => {
          if (tr.getMeta(findKey) === "refresh") return build(tr.doc);
          return tr.docChanged ? set.map(tr.mapping, tr.doc) : set;
        },
      },
      props: {
        decorations: (state) => findKey.getState(state) as DecorationSet | undefined,
      },
    });
    editor.registerPlugin(plugin);
    return () => {
      editor.unregisterPlugin(findKey);
    };
  }, [editor]);

  // A new request: focus (and fill in, and maybe open Replace).
  useEffect(() => {
    if (request.prefill) setQuery(request.prefill);
    if (request.replace && !readonly) setShowReplace(true);
    requestAnimationFrame(() => {
      findRef.current?.focus();
      findRef.current?.select();
    });
  }, [request.n, request.prefill, request.replace, readonly]);

  /** Select a match and scroll to it — only ever on the writer's say-so.
   *  (The focus stays in the field being typed in, where the editor's own
   *  scrolling does nothing: see editor/ui/reveal.ts.) */
  const goTo = useCallback(
    (m: Match | undefined) => {
      if (!m || m.to > editor.state.doc.content.size) return;
      // A match in a note: the caret goes beside the note's number. (The
      // note itself is not selected: that opens it for writing and takes
      // the focus from the field being typed in.)
      if (m.note !== undefined) showRange(editor.view, m.note, m.note);
      else showRange(editor.view, m.from, m.to);
    },
    [editor],
  );

  // A new query or new options jump to the first match at or after the cursor.
  useEffect(() => {
    const r = findHere(editor.state, query, opts);
    setMatches(r.matches);
    setCapped(r.capped);
    setBad(r.bad === true);
    const from = editor.state.selection.from;
    const at = Math.max(0, r.matches.findIndex((m) => m.from >= from));
    setCurrent(at);
    goTo(r.matches[at]);
  }, [editor, query, opts, goTo]);

  // Edits (yours or a collaborator's) refresh the highlights but NEVER move
  // the selection: re-selecting the match after each change used to put the
  // next keystroke on top of it and overwrite the text.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const recompute = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const r = findHere(editor.state, query, opts);
        setMatches(r.matches);
        setCapped(r.capped);
        setCurrent((c) => Math.min(c, Math.max(0, r.matches.length - 1)));
      }, 150);
    };
    editor.on("update", recompute);
    return () => {
      if (timer) clearTimeout(timer);
      editor.off("update", recompute);
    };
  }, [editor, query, opts]);

  // Repaint the highlights (a no-op transaction the plugin reads).
  useEffect(() => {
    paint.current = { matches, current };
    editor.view.dispatch(editor.state.tr.setMeta(findKey, "refresh"));
  }, [editor, matches, current]);

  const step = useCallback(
    (dir: 1 | -1) => {
      const { matches: ms, current: cur } = live.current;
      if (ms.length === 0) return;
      const next = (cur + dir + ms.length) % ms.length;
      setCurrent(next);
      goTo(ms[next]);
    },
    [goTo],
  );

  // ⌘G / ⇧⌘G (and F3 / Shift+F3) step through matches while the bar is up.
  // (Heard before the text hears them: there, with the bar away, ⌘G is
  // Go to in a Document and Shift+F3 changes the case.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "g") || e.key === "F3") {
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [step]);

  const close = () => {
    onClose();
    // Back to the text, at the match the writer was looking at.
    editor.commands.focus();
  };

  /** Replace the current match (if it's still there), then go to the next. */
  const replaceCurrent = () => {
    if (readonly) return;
    const m = live.current.matches[live.current.current];
    const fresh = findHere(editor.state, query, opts).matches.find((f) => m && f.from === m.from && f.to === m.to);
    const written = fresh ? replacementFor(fresh, replacement, query, opts) : "";
    if (fresh) editor.view.dispatch(replaceOne(editor.state.tr, fresh, written));
    const after = findHere(editor.state, query, opts);
    setMatches(after.matches);
    setCapped(after.capped);
    const pos = fresh ? fresh.from + written.length : (m?.from ?? 0);
    const next = Math.max(0, after.matches.findIndex((f) => f.from >= pos));
    setCurrent(next);
    goTo(after.matches[next]);
  };

  const replaceEvery = () => {
    if (readonly) return;
    const all = findHere(editor.state, query, opts, Infinity).matches;
    if (!all.length) return;
    // (Last first, so earlier positions hold. One transaction, one undo.)
    const tr = editor.state.tr;
    for (let k = all.length - 1; k >= 0; k -= 1) replaceOne(tr, all[k], replacementFor(all[k], replacement, query, opts));
    editor.view.dispatch(tr);
    toast(`Replaced ${all.length.toLocaleString()} match${all.length === 1 ? "" : "es"}.`, "success");
    setMatches([]);
    setCurrent(0);
  };

  const count =
    bad
      ? "Not a pattern this app can read"
      : matches.length === 0
      ? query
        ? chapterFocus(editor.state)
          ? "No matches in this chapter"
          : "No matches"
        : ""
      : `${current + 1} of ${capped ? "10,000+" : matches.length.toLocaleString()}${chapterFocus(editor.state) ? " in this chapter" : ""}${matches[current]?.note !== undefined ? " (in a note)" : ""}`;

  const toggle = (key: keyof FindOptions, title: string, icon: React.ReactNode) => (
    <button
      className={`wf-icon wf-find-opt${opts[key] ? " active" : ""}`}
      title={title}
      aria-pressed={!!opts[key]}
      onClick={() => setOpts({ ...opts, [key]: !opts[key] })}
    >
      {icon}
    </button>
  );

  return (
    <div className={`wf-find-bar wf-doc-find${showReplace ? " with-replace" : ""}`} role="search">
      <div className="wf-find-row">
        {!readonly && (
          <button
            className="wf-icon"
            title={showReplace ? "Hide replace" : titleFor("doc.replace", openFormatNow() ?? "none", "Replace")}
            aria-expanded={showReplace}
            onClick={() => {
              setShowReplace(!showReplace);
              if (!showReplace) requestAnimationFrame(() => replaceRef.current?.focus());
            }}
          >
            {showReplace ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        )}
        <input
          ref={findRef}
          placeholder="Find in document…"
          aria-label="Find"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            } else if (e.key === "Escape") {
              close();
            }
          }}
        />
        <span className="wf-find-count" aria-live="polite">
          {count}
        </span>
        {toggle("caseSensitive", "Match case", <CaseSensitive size={15} />)}
        {toggle("wholeWord", "Whole words", <WholeWord size={15} />)}
        {toggle("exact", "Exact quotes and spaces (otherwise ’ matches ', “ matches \")", <Quote size={13} />)}
        {toggle("pattern", "Pattern: the words to find are a regular expression, and $1 in the replacement is what its first brackets found", <Regex size={14} />)}
        <button className="wf-icon" title={withKeys("Previous", "Shift-Enter", "Mod-Shift-g")} onClick={() => step(-1)}>
          <ChevronUp size={13} />
        </button>
        <button className="wf-icon" title={withKeys("Next", "Enter", "Mod-g")} onClick={() => step(1)}>
          <ChevronDown size={13} />
        </button>
        <button className="wf-icon" title="Close (Esc)" onClick={close}>
          <X size={13} />
        </button>
      </div>
      {showReplace && !readonly && (
        <div className="wf-find-row">
          <input
            ref={replaceRef}
            placeholder="Replace with…"
            aria-label="Replace with"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.metaKey || e.ctrlKey) replaceEvery();
                else replaceCurrent();
              } else if (e.key === "Escape") {
                close();
              }
            }}
          />
          <button disabled={!matches.length} onClick={replaceCurrent} title="Replace this match (↵)">
            Replace
          </button>
          <button disabled={!matches.length} onClick={replaceEvery} title={withKeys("Replace every match in one undo step", "Mod-Enter")}>
            Replace all
          </button>
        </div>
      )}
    </div>
  );
}
