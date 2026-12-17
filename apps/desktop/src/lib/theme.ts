import { create } from "zustand";

/**
 * The app theme: the client's own dress. The stock theme is Dark;
 * "Row's Own" is a second dress — near-black, silver and teal. A theme
 * is keyed by `data-theme` on the root element, and every rule a theme
 * adds is scoped to that attribute, so Dark — the attribute's
 * absence — renders exactly as shipped. Dark is the default: Row's
 * Own is worn only when it is chosen.
 *
 * The choice is this device's, kept the way the app keeps its other
 * per-device choices (the writing-paper store is the model): a zustand
 * store backed by localStorage. Nothing is written until the user picks.
 */
export type AppTheme = "dark" | "rows-own";

const KEY = "wf-app-theme";

function storedTheme(): AppTheme {
  try {
    return localStorage.getItem(KEY) === "rows-own" ? "rows-own" : "dark";
  } catch {
    return "dark";
  }
}

function applyTheme(theme: AppTheme) {
  const el = document.documentElement;
  if (theme === "rows-own") {
    el.dataset.theme = "rows-own";
  } else {
    delete el.dataset.theme;
  }
  // The browser's own chrome wears the theme's ground too: Row's Own's
  // near-black, else the stock dark the page ships with. The manifest's
  // colours stay stock — it is read before any theme is chosen.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "rows-own" ? "#05090b" : "#16161c");
}

export const useAppTheme = create<{ theme: AppTheme; set: (theme: AppTheme) => void }>((set) => {
  const initial = storedTheme();
  applyTheme(initial);
  return {
    theme: initial,
    set: (theme) => {
      applyTheme(theme);
      set({ theme });
      try {
        localStorage.setItem(KEY, theme);
      } catch {
        // A convenience only.
      }
    },
  };
});
