/**
 * The writer's own starting point for a new Document: the paper, the
 * margins and the body text (font, size, line spacing) of a document they
 * chose to start from. Kept on this device only, and written into each new
 * Document as it is made (newDocument.ts), where it is the document's own
 * from then on.
 *
 * (Kept apart from docSettings.ts, which the typesetting thread reads: that
 * thread has no storage to look in.)
 */

import { CUSTOM_PAGE, DEFAULT_SETTINGS, settingsFrom, type DocSettings } from "./docSettings";

const KEY = "wf-new-doc-defaults";

/** What is kept (and nothing else of a document's settings). */
export const NEW_DOC_KEYS = ["pageSize", "pw", "ph", "landscape", "mt", "mr", "mb", "ml", "bodyFont", "bodySize", "bodyLine"] as const;
type Kept = (typeof NEW_DOC_KEYS)[number];

export interface NewDocDefaults {
  settings: Partial<Pick<DocSettings, Kept>>;
  /** The record of the body font, where it is not one of the app's own
   *  (the document's `fonts` map: its name, to fetch it by). */
  fonts?: Record<string, string>;
}

const storage = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

/** What a document's settings would keep: the paper always (so it does not
 *  change with the region), the rest only where it is not the usual. */
export function newDocDefaultsOf(settings: DocSettings, fontRecord?: unknown): NewDocDefaults {
  const kept: Record<string, unknown> = { pageSize: settings.pageSize };
  for (const key of NEW_DOC_KEYS) {
    if (key === "pageSize") continue;
    if ((key === "pw" || key === "ph") && settings.pageSize !== CUSTOM_PAGE) continue;
    const value = settings[key];
    if (value !== null && value !== DEFAULT_SETTINGS[key]) kept[key] = value;
  }
  const font = settings.bodyFont;
  return {
    settings: kept as NewDocDefaults["settings"],
    ...(font && typeof fontRecord === "string" && fontRecord.length <= 400 ? { fonts: { [font]: fontRecord } } : {}),
  };
}

/** Read back with full validation: what is stored is only ever a hint. */
export function readNewDocDefaults(): NewDocDefaults | null {
  const raw = storage()?.getItem(KEY);
  if (!raw) return null;
  try {
    const stored = JSON.parse(raw) as { settings?: unknown; fonts?: unknown };
    if (!stored || typeof stored.settings !== "object" || stored.settings === null) return null;
    const given = stored.settings as Record<string, unknown>;
    const valid = settingsFrom((key) => given[key]);
    const settings: Record<string, unknown> = {};
    for (const key of NEW_DOC_KEYS) {
      // (A value that did not survive the check is left to the usual.)
      if (key in given && valid[key] === given[key]) settings[key] = valid[key];
    }
    if (typeof settings.pageSize !== "string") return null;
    const font = typeof settings.bodyFont === "string" ? settings.bodyFont : null;
    const record = font && stored.fonts && typeof stored.fonts === "object" ? (stored.fonts as Record<string, unknown>)[font] : undefined;
    return { settings: settings as NewDocDefaults["settings"], ...(font && typeof record === "string" && record.length <= 400 ? { fonts: { [font]: record } } : {}) };
  } catch {
    return null;
  }
}

/** Keep this document's paper, margins and body text for new Documents.
 *  False when this device will not store it. */
export function keepNewDocDefaults(settings: DocSettings, fontRecord?: unknown): boolean {
  try {
    const store = storage();
    if (!store) return false;
    store.setItem(KEY, JSON.stringify(newDocDefaultsOf(settings, fontRecord)));
    return true;
  } catch {
    return false;
  }
}

/** Back to the usual start: the region's paper, the built-in look. */
export function forgetNewDocDefaults(): void {
  try {
    storage()?.removeItem(KEY);
  } catch {
    // nothing was kept, then
  }
}

/** Is this what new Documents already start with? */
export function isNewDocDefault(settings: DocSettings): boolean {
  const kept = readNewDocDefaults();
  if (!kept) return false;
  return JSON.stringify(kept.settings) === JSON.stringify(newDocDefaultsOf(settings).settings);
}
