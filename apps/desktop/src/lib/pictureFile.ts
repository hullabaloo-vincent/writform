/**
 * A picture file made ready to keep in a document: one of the three kinds
 * every export can carry (PNG, JPEG, GIF) and no heavier than where it is
 * kept allows. What a file is, is told by its bytes and never by its name.
 */

import type { CmdError } from "./backend";
import { sniffImageType } from "./imageSize";
import type { ImageUploader } from "./upload";

const MB = 1024 * 1024;
/** The most pixels a canvas is sure to hold on a phone. */
export const CANVAS_PIXELS = 16_000_000;

const trouble = (code: string, message: string): CmdError => ({ code, message });

export type PictureKind = "image/png" | "image/jpeg";
/** A picture drawn again as another kind. Null when it can't be read. */
export type Redraw = (file: Blob, as: PictureKind, quality?: number) => Promise<Blob | null>;

/** Drawn by the webview itself, so whatever it can show can be kept. A JPEG
 *  gets white behind anything see-through. */
export const redraw: Redraw = async (file, as, quality) => {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight) return null;
    const scale = Math.min(1, Math.sqrt(CANVAS_PIXELS / Math.max(1, img.naturalWidth * img.naturalHeight)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (as === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, as, quality));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
};

/**
 * A picture no heavier than where it is kept allows. A picture past that is
 * saved again as a JPEG, as lightly pressed as will fit. `changed` says so.
 * `where` finishes the sentence told when even that is too heavy.
 */
export async function fitUnder(file: Blob, limit: number, where = "in a document", draw: Redraw = redraw): Promise<{ blob: Blob; changed: boolean }> {
  if (file.size <= limit) return { blob: file, changed: false };
  for (const quality of [0.92, 0.85, 0.75]) {
    const blob = await draw(file, "image/jpeg", quality);
    if (blob && blob.size <= limit) return { blob, changed: true };
  }
  throw trouble("too_large", `That picture is over ${Math.round(limit / MB)} MB even as a JPEG, which is the most that can be kept ${where}. Save a smaller copy and try again.`);
}

const PICTURE_NAME = /\.(png|jpe?g|gif|webp|avif|heic|heif|bmp|tiff?|svg)$/i;

/** Whether a file is offered as a picture (its bytes have the last word). */
export const looksLikePicture = (name: string, type = ""): boolean => /^image\//i.test(type) || PICTURE_NAME.test(name);

function isSvg(head: Uint8Array, type: string, name: string): boolean {
  if (/svg/i.test(type) || /\.svg$/i.test(name)) return true;
  let text = "";
  for (let i = 0; i < Math.min(head.length, 512); i += 1) text += String.fromCharCode(head[i]);
  return /<svg[\s>]/i.test(text);
}

const BAD_KIND = "That kind of picture can’t be added. Use a PNG, JPEG or GIF.";

/**
 * The file to keep for a picture someone chose, pasted or dropped. A PNG,
 * a JPEG and a GIF are kept as they are. Any other kind the webview can
 * show (WebP, HEIC, AVIF and so on) is drawn again as one of those. An SVG
 * is refused, since it is a program as much as a picture.
 */
export async function preparePicture(file: Blob, name: string, limit: number, draw: Redraw = redraw): Promise<File> {
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  let type: "image/png" | "image/jpeg" | "image/gif" | null = sniffImageType(head);
  let blob: Blob = file;
  if (!type) {
    if (isSvg(head, file.type, name)) throw trouble("bad_image", "An SVG can’t be added. Save it as a PNG and try again.");
    // A phone's photographs are photographs: nothing shows through them.
    const as: PictureKind = /hei[cf]$/i.test(file.type) || /\.hei[cf]$/i.test(name) ? "image/jpeg" : "image/png";
    const drawn = await draw(file, as, as === "image/jpeg" ? 0.92 : undefined);
    if (!drawn || drawn.size === 0) throw trouble("bad_image", BAD_KIND);
    blob = drawn;
    type = as;
  }
  if (blob.size > limit) {
    const fit = await fitUnder(blob, limit, "in a document", draw);
    blob = fit.blob;
    if (fit.changed) type = "image/jpeg";
  }
  const ext = type === "image/png" ? "png" : type === "image/gif" ? "gif" : "jpg";
  const base =
    name
      .replace(/^.*[\\/]/, "")
      .replace(/\.[A-Za-z0-9]{1,5}$/, "")
      .trim() || "picture";
  return new File([blob], `${base}.${ext}`, { type });
}

/** An uploader that makes each picture ready first. */
export function preparedUploader(upload: ImageUploader, limit: number): ImageUploader {
  return async (file) => upload(await preparePicture(file, file.name, limit));
}
