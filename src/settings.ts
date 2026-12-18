/** Shell options mirrored from Bevy `Options` + control invert/sensitivity. */

import type { QualityMode } from './quality';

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
  /** Render / LOD preset. Auto steps with FPS. */
  quality: QualityMode;
  /** Cut NAIP/DEM tile bandwidth (finer LODs skipped, smaller requests). */
  dataSaver: boolean;
  assists: Assists;
}

const STORAGE_KEY = 'rbs.settings.v1';

export const DEFAULT_SETTINGS: GameSettings = {
  invertY: false,
  sensitivity: 1,
  volume: 0.8,
  vibration: true,
  quality: 'auto',
  dataSaver: false,
  assists: {
    stabilize: true,
    flare: true,
    aim: true,
    autoUnjam: true,
  },
};

function parseQuality(raw: unknown): QualityMode {
  if (raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'auto') return raw;
  return DEFAULT_SETTINGS.quality;
}

/** Volume 0 (muted) is a valid saved value — do not fall back to the default. */
function parseVolume(raw: unknown): number {
  const v = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(v) ? clamp(v, 0, 1) : DEFAULT_SETTINGS.volume;
}

export function loadSettings(): GameSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return cloneSettings(DEFAULT_SETTINGS);
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    return {
      invertY: !!parsed.invertY,
      sensitivity: clamp(Number(parsed.sensitivity) || 1, 0.5, 1.5),
      volume: parseVolume(parsed.volume),
      vibration: parsed.vibration !== false,
      quality: parseQuality(parsed.quality),
      dataSaver: !!parsed.dataSaver,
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
    quality: s.quality,
    dataSaver: s.dataSaver,
    assists: { ...s.assists },
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
