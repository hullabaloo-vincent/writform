import { create } from "zustand";

/**
 * The app theme: the client's own dress. The stock theme is Dark; a
 * theme is keyed by `data-theme` on the root element, and every rule a
 * theme adds is scoped to that attribute, so Dark — the attribute's
 * absence — renders exactly as shipped.
 *
 * The choice is this device's, kept the way the app keeps its other
 * per-device choices (the writing-paper store is the model): a zustand
 * store backed by localStorage. Nothing is written until the user picks.
 */
export type AppTheme = "dark";

const KEY = "wf-app-theme";

function storedTheme(): AppTheme {
  // Dark is the only theme the client ships with today; a stored choice
  // is read so a theme added later finds the seam ready.
  try {
    void localStorage.getItem(KEY);
  } catch {
    // A convenience only.
  }
  return "dark";
}

function applyTheme(theme: AppTheme) {
  const el = document.documentElement;
  if (theme === "dark") {
    delete el.dataset.theme;
  }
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
