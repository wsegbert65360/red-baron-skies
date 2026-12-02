/** Shell options mirrored from Bevy `Options` + control invert/sensitivity. */

export interface Assists {
  stabilize: boolean;
  flare: boolean;
  aim: boolean;
  autoUnjam: boolean;
}

export interface GameSettings {
  invertY: boolean;
  /** Stick/tilt gain, 0.5 … 1.5. */
  sensitivity: number;
  /** Master volume 0…1. */
  volume: number;
  vibration: boolean;
  assists: Assists;
}

const STORAGE_KEY = 'rbs.settings.v1';

export const DEFAULT_SETTINGS: GameSettings = {
  invertY: false,
  sensitivity: 1,
  volume: 0.8,
  vibration: true,
  assists: {
    stabilize: true,
    flare: true,
    aim: true,
    autoUnjam: true,
  },
};

export function loadSettings(): GameSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return cloneSettings(DEFAULT_SETTINGS);
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    return {
      invertY: !!parsed.invertY,
      sensitivity: clamp(Number(parsed.sensitivity) || 1, 0.5, 1.5),
      volume: clamp(Number(parsed.volume) || 0.8, 0, 1),
      vibration: parsed.vibration !== false,
      assists: {
        stabilize: parsed.assists?.stabilize !== false,
        flare: parsed.assists?.flare !== false,
        aim: parsed.assists?.aim !== false,
        autoUnjam: parsed.assists?.autoUnjam !== false,
      },
    };
  } catch {
    return cloneSettings(DEFAULT_SETTINGS);
  }
}

export function saveSettings(settings: GameSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Private mode / quota — ignore.
  }
}

export function cloneSettings(s: GameSettings): GameSettings {
  return {
    invertY: s.invertY,
    sensitivity: s.sensitivity,
    volume: s.volume,
    vibration: s.vibration,
    assists: { ...s.assists },
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
