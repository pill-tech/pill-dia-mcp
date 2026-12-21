// dia_tab_focus and dia_profile_focus bring Dia to the front on purpose. The
// window-create focus guard (keepFocus) gives focus back to the app that was in
// front when Dia takes it; without this marker its after-check, 250 ms after a
// native create, would read Dia in front and undo a focus that ran alongside.
// The marker covers a focus call while it runs and for a short while after it
// returns, and only for guards that started before it returned: a guard that
// starts later read the front app after the focus and restores as usual.
export const FOCUS_INTENT_TTL_MS = 2_000;

export function createFocusIntent({ now = () => performance.now(), ttlMs = FOCUS_INTENT_TTL_MS } = {}) {
  let inFlight = 0, lastAt = null;
  return {
    now,
    // Runs an intentional focus. A focus that throws never brought Dia forward on
    // purpose, so only a returned call leaves the marker behind.
    async run(fn) {
      inFlight++;
      try {
        const result = await fn();
        lastAt = now();
        return result;
      } finally { inFlight--; }
    },
    // Whether Dia being in front now may be an intentional focus that overlapped a
    // guard started at guardStartedAt.
    covers(guardStartedAt) {
      if (inFlight > 0) return true;
      if (lastAt === null || lastAt < guardStartedAt) return false;
      return now() - lastAt <= ttlMs;
    }
  };
}
