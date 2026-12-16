import { memo } from "react";

import { normalizeAttachmentSrc } from "../../lib/backend";
import { viewMatrix } from "../../editor/schema/sanitize";
import { onDarkPaper, onRowsOwnPaper } from "../../editor/ui/darkPaper";
import type { DisplayList, DLItem, DLPage, DLText, FaceRef } from "../engine/types";
import { useBookPaper } from "./midnight";

/**
 * One page of the display list as SVG: the very runs the PDF writer draws,
 * in the same font files (fonts.css), so the preview is what prints. Each
 * word sits at the position the typesetter gave it; text stays selectable,
 * and every line knows its manuscript paragraph (`data-src`).
 */
export const PageSvg = memo(function PageSvg({
  page,
  dl,
  width,
  paper,
}: {
  page: DLPage;
  dl: DisplayList;
  /** CSS pixels. */
  width: number;
  paper: "cream" | "white";
}) {
  const { w, h } = page.size ?? dl.trim;
  // The paper edition (midnight.ts): a dark edition dresses the sheet in
  // its ground and ink, and colours the layout gave a colour of their own
  // are shown as they read on that paper. The print stock (cream/white)
  // is Light's alone; an edition never reaches the layout.
  const edition = useBookPaper((s) => s.paper);
  const remap = edition === "midnight" ? onDarkPaper : edition === "rows-own" ? onRowsOwnPaper : undefined;
  return (
    <svg
      className={`wf-bp-page wf-bp-paper-${paper}${edition === "light" ? "" : ` wf-bp-edition-${edition}`}`}
      viewBox={`0 0 ${w} ${h}`}
      width={width}
      height={(width * h) / w}
      aria-label={page.folio ? `Page ${page.folio}` : `Page ${page.n}`}
    >
      <rect className="wf-bp-sheet" width={w} height={h} />
      {page.items.map((it, i) => item(it, i, dl.faces, page.n, remap))}
    </svg>
  );
});

function item(it: DLItem, key: number, faces: FaceRef[], page: number, remap?: (color: string) => string) {
  if (it.t === "text") return <TextRun key={key} it={it} face={faces[it.face]} {...(remap ? { remap } : {})} />;
  if (it.t === "rule") {
    if (it.wave) {
      // A wave along the line, as the PDF draws it.
      const a = it.wave;
      const half = a * 2;
      let d = `M${it.x1} ${it.y1}`;
      let up = true;
      for (let x = it.x1; x < it.x2 - 1e-6; x += half) {
        const end = Math.min(it.x2, x + half);
        d += ` Q${(x + end) / 2} ${it.y1 + (up ? -a : a) * 2} ${end} ${it.y1}`;
        up = !up;
      }
      return <path key={key} d={d} fill="none" stroke={it.color ? (remap ? remap(it.color) : it.color) : "currentColor"} strokeWidth={it.w} />;
    }
    return <line key={key} x1={it.x1} y1={it.y1} x2={it.x2} y2={it.y2} stroke={it.color ? (remap ? remap(it.color) : it.color) : "currentColor"} strokeWidth={it.w} {...(it.dash ? { strokeDasharray: it.dash.join(" ") } : {})} />;
  }
  if (it.t === "rect") return <rect key={key} x={it.x} y={it.y} width={it.w} height={it.h} fill={it.color} />;
  // Links and anchors are for the PDF; the preview only shows the page.
  if (it.t === "link" || it.t === "anchor") return null;
  // The scene break's picture is marked with a class: on a dark
  // edition the stylesheet inverts it — dark lines made light — as its
  // typed counterpart takes the edition's ink. (In the PDF the same
  // picture is made inverted itself.)
  const ornClass = it.ornament ? { className: "wf-bp-ornament" } : {};
  const picture = (clip?: string) => {
    if (it.crop || it.rot) {
      // Its kept part, turned, as the PDF has it: the whole picture placed
      // and turned inside a box that shows only that part.
      const v = viewMatrix({ ...(it.crop ? { crop: it.crop } : {}), ...(it.rot ? { rot: it.rot } : {}) }, it.w, it.h);
      return (
        <g key={key} {...(clip ? { clipPath: `url(#${clip})` } : {})}>
          <svg x={it.x} y={it.y} width={it.w} height={it.h} viewBox={`0 0 ${it.w} ${it.h}`} overflow="hidden" {...ornClass}>
            <g transform={`matrix(${v.m.join(" ")})`}>
              <image href={normalizeAttachmentSrc(it.ref)} x={v.x} y={v.y} width={v.fw} height={v.fh} preserveAspectRatio="none" />
            </g>
          </svg>
        </g>
      );
    }
    return (
      <image
        key={key}
        href={normalizeAttachmentSrc(it.ref)}
        x={it.x}
        y={it.y}
        width={it.w}
        height={it.h}
        preserveAspectRatio="xMidYMid meet"
        {...(clip ? { clipPath: `url(#${clip})` } : {})}
        {...ornClass}
      />
    );
  };
  if (!it.round && !it.border) return picture();
  // A picture with rounded corners or a line round it (documents): cut to
  // its shape, the line drawn inside its edge, as the PDF has it.
  const round = it.round ?? 0;
  const shape = (by: number, props: React.SVGProps<SVGRectElement & SVGEllipseElement>) =>
    round >= 50 ? (
      <ellipse cx={it.x + it.w / 2} cy={it.y + it.h / 2} rx={Math.max(0, it.w / 2 - by)} ry={Math.max(0, it.h / 2 - by)} {...props} />
    ) : (
      <rect x={it.x + by} y={it.y + by} width={Math.max(0, it.w - by * 2)} height={Math.max(0, it.h - by * 2)} rx={Math.max(0, (Math.min(it.w, it.h) * round) / 100 - by)} {...props} />
    );
  const id = `wf-pic-${page}-${key}`;
  return (
    <g key={key}>
      {round > 0 && <clipPath id={id}>{shape(0, {})}</clipPath>}
      {picture(round > 0 ? id : undefined)}
      {it.border && shape(it.border.w / 2, { fill: "none", stroke: it.border.color, strokeWidth: it.border.w })}
    </g>
  );
}

/** One run of set text, each word where the typesetter put it. (A book's
 *  cover draws its words with this too.) */
export function TextRun({ it, face, remap }: { it: DLText; face: FaceRef | undefined; /** A colour of the run's own, as it reads on a dark paper edition. */ remap?: (color: string) => string }) {
  const words = it.text.split(" ");
  // Faces without a bold are drawn bold by stroking — exactly as in the PDF.
  const fakeBold = !!face?.fakeBold;
  const style: React.CSSProperties = {
    fontFamily: face?.cssFamily,
    fontStyle: face?.cssStyle,
    fontWeight: fakeBold ? 400 : face?.cssWeight,
    fontSize: it.size,
    fontKerning: "normal",
    ...(it.feat?.length ? { fontFeatureSettings: it.feat.map((f) => `"${f}" 1`).join(", ") } : {}),
    ...(it.cs ? { letterSpacing: it.cs } : {}),
  };
  const shown = it.color ? (remap ? remap(it.color) : it.color) : undefined;
  const color = shown ?? "currentColor";
  return (
    <text
      x={it.x}
      y={it.y}
      style={style}
      data-src={it.src}
      {...(shown ? { fill: shown } : {})}
      {...(fakeBold ? { stroke: color, strokeWidth: it.size * 0.035 } : {})}
      // A family without an italic is slanted about its baseline, as in the PDF.
      {...(face?.fakeItalic ? { transform: `translate(${0.21 * it.y} 0) skewX(-11.86)` } : {})}
    >
      {words.length === 1 || !it.xs
        ? it.text
        : words.map((word, i) => (
            // A trailing space keeps copied text readable; each word is
            // placed absolutely, so it doesn't move anything.
            <tspan key={i} x={it.xs![i]}>
              {i < words.length - 1 ? `${word} ` : word}
            </tspan>
          ))}
    </text>
  );
}
