/**
 * Helpers the backend selector and the browser backend both need, kept
 * out of backend.ts on purpose: backend.ts selects its implementation
 * with a top-level await import of webBackend.ts, and webBackend.ts
 * needs these — importing them from backend.ts made the two modules
 * wait on each other forever in a browser, and the client never booted.
 * This module imports nothing from either, so the cycle cannot form.
 */

/** Set by the session store: called when any API response proves the token
 *  is dead (401 expired_token/invalid_token) so one place handles the drop
 *  back to the connect screen. Lives here to avoid a store↔backend cycle. */
let onUnauthorized: (() => void) | null = null;
export function setOnUnauthorized(fn: () => void): void {
  onUnauthorized = fn;
}
export function noteAuthFailure(status: number, body: unknown): void {
  if (status !== 401) return;
  const code = (body as { code?: string } | null)?.code;
  if (code === "expired_token" || code === "invalid_token") onUnauthorized?.();
}

/** What an export is; fixes the file's extension and the Save panel filter. */
export type SaveKind = "pdf" | "epub" | "docx" | "zip" | "wfboard" | "wfstyle";

export type SaveResult =
  | {
      status: "saved";
      /** Absolute path when the platform wrote a real file (desktop/iOS). */
      path: string | null;
      /** Where it went, in the user's words ("Downloads", "Files › …"). */
      location: string;
      /** The desktop file manager can show it (Show in Finder). */
      revealable: boolean;
    }
  | { status: "cancelled" };

export const SAVE_MIME: Record<SaveKind, string> = {
  pdf: "application/pdf",
  epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  zip: "application/zip",
  wfboard: "application/zip",
  wfstyle: "application/json",
};

/** Browser save: a download. The URL outlives the click — revoking it
 *  synchronously can cancel the download in some engines. */
export function browserDownload(fileName: string, kind: SaveKind, bytes: Uint8Array): SaveResult {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: SAVE_MIME[kind] }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { status: "saved", path: null, location: "your Downloads", revealable: false };
}
