import { useEffect, type RefObject } from 'react';

/**
 * Rule 19 (Rubber band past bounds) + Rule 14 (Don't tween while held):
 * Adds gentle, damped elastic overscroll resistance when the user scrolls past the top or
 * bottom edge of a scroll container, snapping cleanly back on ease-out once scrolling pauses.
 * Automatically disabled when `prefers-reduced-motion: reduce` is active.
 */
export function useRubberBand(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) return;

    let rawOverscroll = 0;
    let snapTimer: ReturnType<typeof setTimeout> | null = null;

    const damp = (delta: number): number => {
      const sign = delta < 0 ? -1 : 1;
      const abs = Math.abs(delta);
      return sign * Math.min(26, (abs * 26) / (abs + 78));
    };

    const reset = () => {
      rawOverscroll = 0;
      el.style.transition = 'transform 240ms cubic-bezier(0.23, 1, 0.32, 1)';
      el.style.transform = 'translate3d(0, 0, 0)';
    };

    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) < 1) return;
      const atTop = el.scrollTop <= 0 && e.deltaY < 0;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1 && e.deltaY > 0;

      if (!atTop && !atBottom) {
        if (rawOverscroll !== 0) {
          if (snapTimer) clearTimeout(snapTimer);
          reset();
        }
        return;
      }

      rawOverscroll = Math.max(-160, Math.min(160, rawOverscroll - e.deltaY * 0.45));
      const offset = damp(rawOverscroll);
      // Rule 14: No tween while actively scrolling/held
      el.style.transition = 'none';
      el.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0)`;

      if (snapTimer) clearTimeout(snapTimer);
      snapTimer = setTimeout(reset, 95);
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (snapTimer) clearTimeout(snapTimer);
      el.style.transition = '';
      el.style.transform = '';
    };
  }, [ref]);
}
