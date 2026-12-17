import type { Editor } from "@tiptap/core";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useIsPhone } from "./Flyout";

/** Anything less is browser chrome coming and going, not a keyboard. */
const KEYBOARD_MIN = 120;

/**
 * Whether the on-screen keyboard is up, read from the visual viewport:
 * where the keyboard covers the page rather than resizing it (Safari),
 * the visible part stops that far short of the window. Where the window
 * itself shrinks (a resizes-content webview), the visible part fills it,
 * this stays false — and nothing needs to move, because the page's own
 * bottom already rides the keyboard.
 *
 * Only the shortfall decides; the visible part's offset is deliberately
 * not subtracted. iOS pans the visible part over the page while the
 * keyboard is up, and a formula that nets the pan out reads "no
 * keyboard" exactly when the page has been panned the furthest — which
 * is when the strip is needed most.
 */
function useKeyboardUp(enabled: boolean): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!enabled || !vv) {
      setUp(false);
      return;
    }
    const read = () => {
      // Zoomed in, the visible part is small for another reason.
      const zoomed = Math.abs((vv.scale || 1) - 1) > 0.01;
      const shortfall = zoomed ? 0 : Math.round(window.innerHeight - vv.height);
      setUp(shortfall >= KEYBOARD_MIN);
    };
    read();
    vv.addEventListener("resize", read);
    vv.addEventListener("scroll", read);
    return () => {
      vv.removeEventListener("resize", read);
      vv.removeEventListener("scroll", read);
    };
  }, [enabled]);
  return up;
}

/** The element the document's text is typed in (none before it's mounted). */
function textOf(editor: Editor): HTMLElement | null {
  try {
    return editor.isDestroyed ? null : editor.view.dom;
  } catch {
    return null;
  }
}

/**
 * On a phone, a document's toolbar belongs where the thumbs are: while the
 * keyboard is up for the text, this holds its children in a strip pinned
 * to the visible viewport's bottom edge — directly on top of the keyboard,
 * wherever iOS has panned the visible part to — and the room's other
 * chrome folds away behind the `wf-kb-docked` mark on the root. Otherwise
 * the children stay where they are in the page. Nothing is unmounted
 * either way (a menu opened from the strip stays open), and the editor is
 * told how tall the strip is so its text ends above it.
 */
export function KeyboardDock({ editor, children }: { editor: Editor; children: ReactNode }) {
  const phone = useIsPhone();
  const keyboard = useKeyboardUp(phone);
  const ref = useRef<HTMLDivElement>(null);
  // Whether the keyboard is up for the document's text (not for a title, a
  // comment, a search field — the strip would sit on what's being typed).
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    if (!phone) {
      setTyping(false);
      return;
    }
    const sync = () => {
      const active = document.activeElement;
      // Nothing focused: the keyboard is on its way out and takes the strip.
      if (!active || active === document.body) return;
      if (textOf(editor)?.contains(active)) setTyping(true);
      // A field in one of the strip's own menus (a font search) isn't leaving.
      else if (!active.closest(".wf-flyout, .wf-kbdock")) setTyping(false);
    };
    sync();
    document.addEventListener("focusin", sync);
    return () => document.removeEventListener("focusin", sync);
  }, [editor, phone]);

  const docked = phone && keyboard && typing;

  // Pin the strip to the visible part's bottom edge, and keep it pinned:
  // the visible part resizes and pans under it while the keyboard settles
  // and while iOS scrolls the caret into view, so the pin is re-struck on
  // every visual-viewport event, driven imperatively — a state round-trip
  // per pan event would trail the keyboard by a frame each time. The
  // keyboard's height is published for sheets opened from the strip, the
  // strip's own height for the text behind it, and the root carries the
  // docked mark so the room's chrome can fold (see styles.css).
  useLayoutEffect(() => {
    const el = ref.current;
    const vv = window.visualViewport;
    if (!docked || !el || !vv) return;
    const root = document.documentElement;
    const pin = () => {
      const h = el.offsetHeight;
      const y = Math.max(0, Math.round(vv.offsetTop + vv.height - h));
      el.style.transform = `translateY(${y}px) translateZ(0)`;
      root.style.setProperty("--wf-kb", `${Math.max(0, Math.round(window.innerHeight - vv.height))}px`);
      root.style.setProperty("--wf-kbdock-h", `${h}px`);
    };
    pin();
    root.classList.add("wf-kb-docked");
    vv.addEventListener("resize", pin);
    vv.addEventListener("scroll", pin);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(pin) : null;
    ro?.observe(el);
    return () => {
      vv.removeEventListener("resize", pin);
      vv.removeEventListener("scroll", pin);
      ro?.disconnect();
      el.style.transform = "";
      root.classList.remove("wf-kb-docked");
      root.style.removeProperty("--wf-kb");
      root.style.removeProperty("--wf-kbdock-h");
    };
  }, [docked]);

  return (
    <div ref={ref} className={`wf-kbdock${docked ? " docked" : ""}`}>
      {children}
    </div>
  );
}
