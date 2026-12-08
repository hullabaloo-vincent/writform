// A header or footer while it is being written on the page: the small
// editor's schema, and its text to and from what the settings keep
// (apps/documents/headers.ts).

import { Extension, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

import { cleanHf, type HfDoc, type HfLine, type HfRun } from "../../apps/documents/headers";

/** Lines to the left, the center or the right, and a tab that is a tab. */
const HeaderLines = Extension.create({
  name: "headerLines",

  addGlobalAttributes() {
    return [
      {
        types: ["paragraph"],
        attributes: {
          align: {
            default: null,
            parseHTML: (el: HTMLElement) => {
              const a = el.getAttribute("data-align");
              return a === "center" || a === "right" ? a : null;
            },
            renderHTML: (attrs: Record<string, unknown>) => (attrs.align === "center" || attrs.align === "right" ? { "data-align": attrs.align } : {}),
          },
        },
      },
    ];
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => this.editor.commands.insertContent("\t"),
      "Mod-l": () => this.editor.commands.updateAttributes("paragraph", { align: null }),
      "Mod-e": () => this.editor.commands.updateAttributes("paragraph", { align: "center" }),
      "Mod-r": () => this.editor.commands.updateAttributes("paragraph", { align: "right" }),
    };
  },
});

export function headerExtensions(): Extensions {
  return [
    StarterKit.configure({
      heading: false,
      blockquote: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
      codeBlock: false,
      code: false,
      strike: false,
      horizontalRule: false,
      hardBreak: false,
      link: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
    }),
    HeaderLines,
  ];
}

/** What the settings keep, as the small editor's document. */
export function hfToContent(doc: HfDoc): JSONContent {
  const lines = doc.lines.length ? doc.lines : [{ runs: [] } as HfLine];
  return {
    type: "doc",
    content: lines.map((line): JSONContent => {
      const content = line.runs
        .filter((run) => run.t)
        .map((run): JSONContent => {
          const marks = [...(run.b ? [{ type: "bold" }] : []), ...(run.i ? [{ type: "italic" }] : []), ...(run.u ? [{ type: "underline" }] : [])];
          return { type: "text", text: run.t, ...(marks.length ? { marks } : {}) };
        });
      return { type: "paragraph", attrs: { align: line.a ?? null }, ...(content.length ? { content } : {}) };
    }),
  };
}

/** The small editor's document, as the settings keep it. */
export function contentToHf(json: JSONContent): HfDoc {
  const lines: HfLine[] = [];
  for (const block of json.content ?? []) {
    if (block.type !== "paragraph") continue;
    const runs: HfRun[] = [];
    for (const node of block.content ?? []) {
      if (node.type !== "text" || !node.text) continue;
      const has = (name: string) => (node.marks ?? []).some((mark) => mark.type === name);
      runs.push({ t: node.text, ...(has("bold") ? { b: true as const } : {}), ...(has("italic") ? { i: true as const } : {}), ...(has("underline") ? { u: true as const } : {}) });
    }
    const a = block.attrs?.align;
    lines.push({ ...(a === "center" || a === "right" ? { a } : {}), runs });
  }
  return cleanHf({ lines });
}
