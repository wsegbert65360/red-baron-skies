/** Prefer landscape while flying on phones. Never block Take off. */

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined'
    && window.matchMedia('(hover: none), (pointer: coarse)').matches;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    let timer = 0;
    const done = (value: T) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    timer = window.setTimeout(() => done(fallback), ms);
    promise.then(done, () => done(fallback));
  });
}

/**
 * Best-effort landscape. Fire-and-forget from the Take off gesture.
 * Skips fullscreen (hangs / breaks gesture on many phones). Hard-timeouts lock.
 */
export async function enterFlightOrientation(): Promise<void> {
  if (!isCoarsePointer()) return;

  try {
    const orient = screen.orientation as ScreenOrientation & {
      lock?: (orientation: string) => Promise<void>;
    };
    if (typeof orient?.lock === 'function') {
      await withTimeout(orient.lock('landscape'), 700, undefined);
    }
  } catch {
    // iOS Safari and many HTTP contexts ignore lock.
  }
}

export async function leaveFlightOrientation(): Promise<void> {
  try {
    screen.orientation?.unlock?.();
  } catch {
    // ignore
  }
  // Exit fullscreen only if something else put us there.
  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      await withTimeout(document.exitFullscreen(), 500, undefined);
    }
  } catch {
    // ignore
  }
}
