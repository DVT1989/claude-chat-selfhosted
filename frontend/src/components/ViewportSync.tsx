'use client';

import { useEffect } from 'react';

const EDITABLE = 'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=file]), textarea, [contenteditable="true"]';

/**
 * iOS does not lay the page out above the on-screen keyboard: depending on the version it shrinks
 * only the visual viewport, or innerHeight too, and shifts the page. This sizes the app to the
 * visible area (--app-h) and sets html.kb-open so the tab bar and bottom padding step aside: the
 * composer then sits right on top of the keyboard.
 *
 * Keyboard = an editable field has focus on a touch device, or the visible height dropped well
 * below the tallest height seen (per orientation). Comparing with innerHeight alone fails on iOS
 * versions that shrink innerHeight as well.
 */
export default function ViewportSync() {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    const touch = window.matchMedia('(pointer: coarse)').matches;
    if (!vv || !touch) return;

    const tallest: Record<string, number> = {};
    const orientation = () => (window.innerWidth > window.innerHeight ? 'l' : 'p');
    let frame = 0;
    let lastKb: boolean | null = null;
    let lastH = '';
    let focusAt = 0;

    const apply = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const o = orientation();
        const h = vv.height;
        if (!tallest[o] || h > tallest[o]) tallest[o] = h;
        const active = document.activeElement;
        const editing = !!active && active.matches(EDITABLE);
        const shrunk = tallest[o] - h > 120;
        // a focused field only counts while the keyboard is still animating in; after that the
        // viewport must really be smaller (iOS keeps focus when you leave and return to the PWA
        // with the keyboard gone, which otherwise left kb-open set and the tab bar hidden)
        // and the keyboard can only be open while a field has focus: without one, a smaller
        // viewport (toolbar, stale tallest) must never keep kb-open and --app-h set
        const kb = editing && (shrunk || Date.now() - focusAt < 1000);
        // only write what changed: anything set on <html> makes the browser restyle the whole page
        if (kb !== lastKb) { lastKb = kb; root.classList.toggle('kb-open', kb); }
        const nh = kb ? `${Math.round(h)}px` : '';
        if (nh !== lastH) {
          lastH = nh;
          if (nh) root.style.setProperty('--app-h', nh); else root.style.removeProperty('--app-h');
        }
        // iOS scrolls the whole page to reveal the field; undo it, the layout already fits
        if (kb && (window.scrollY !== 0 || vv.offsetTop !== 0)) window.scrollTo(0, 0);
      });
    };

    // The keyboard animates in: re-measure a few times after focus changes
    const settle = () => { apply(); setTimeout(apply, 150); setTimeout(apply, 400); setTimeout(apply, 800); setTimeout(apply, 1100); };
    const onFocusIn = () => { focusAt = Date.now(); settle(); };

    apply();
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', settle);
    // Returning to the PWA with the keyboard gone: iOS fires no resize, so re-measure (and again once it settles)
    const resync = () => {
      if (document.visibilityState === 'hidden') return;
      focusAt = 0;
      settle();
      // iOS keeps the field focused but the keyboard is gone: drop focus so kb-open and --app-h reset
      setTimeout(() => {
        const a = document.activeElement as HTMLElement | null;
        if (a && a.matches(EDITABLE) && tallest[orientation()] - vv.height <= 120) a.blur();
      }, 500);
    };
    document.addEventListener('visibilitychange', resync);
    window.addEventListener('pageshow', resync);
    window.addEventListener('focus', resync);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener('resize', apply);
      vv.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', settle);
      document.removeEventListener('visibilitychange', resync);
      window.removeEventListener('pageshow', resync);
      window.removeEventListener('focus', resync);
      root.classList.remove('kb-open');
      root.style.removeProperty('--app-h');
    };
  }, []);
  return null;
}
