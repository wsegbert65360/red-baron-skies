/**
 * Adaptive render / terrain / imagery budgets for Freebuff + mobile.
 * Exotic GPU profiling deferred — FPS EMA + simple tier steps only.
 */

export type QualityMode = 'auto' | 'low' | 'medium' | 'high';

export interface GraphicsBudget {
  /** Cap applied to devicePixelRatio. */
  pixelRatio: number;
  antialias: boolean;
  shadows: boolean;
  shadowMapSize: number;
  anisotropy: number;
  /** Multiplier on NAIP request edge length (0.35…1). */
  imageryScale: number;
  /** Highest imagery layer index allowed (inclusive). */
  maxImageryLevel: number;
  /** Highest DEM LOD level allowed (inclusive; 3 = ~2 m near-field). */
  maxElevLevel: number;
  elevConcurrent: number;
  /** Keep finest terrain / stream-detail mesh active. */
  detailTerrain: boolean;
}

const HIGH: GraphicsBudget = {
  pixelRatio: 2,
  antialias: true,
  shadows: true,
  shadowMapSize: 2048,
  anisotropy: 8,
  imageryScale: 1,
  maxImageryLevel: 2,
  // Near-field ~2 m 3DEP LOD (toward Bevy lidar); still streamed, not Freebuff.
  maxElevLevel: 3,
  elevConcurrent: 2,
  detailTerrain: true,
};

const MEDIUM: GraphicsBudget = {
  pixelRatio: 1.5,
  antialias: true,
  shadows: true,
  shadowMapSize: 1024,
  anisotropy: 4,
  imageryScale: 0.75,
  maxImageryLevel: 2,
  maxElevLevel: 2,
  elevConcurrent: 2,
  detailTerrain: true,
};

const LOW: GraphicsBudget = {
  pixelRatio: 1,
  antialias: false,
  shadows: false,
  shadowMapSize: 512,
  anisotropy: 2,
  imageryScale: 0.5,
  maxImageryLevel: 1,
  maxElevLevel: 1,
  elevConcurrent: 1,
  detailTerrain: false,
};

const TIER_ORDER: Array<'low' | 'medium' | 'high'> = ['low', 'medium', 'high'];

export function isMobilePointer(): boolean {
  return typeof window !== 'undefined'
    && window.matchMedia('(hover: none), (pointer: coarse)').matches;
}

export function presetBudget(mode: Exclude<QualityMode, 'auto'>): GraphicsBudget {
  if (mode === 'high') return { ...HIGH };
  if (mode === 'low') return { ...LOW };
  return { ...MEDIUM };
}

/** Auto starts medium on phone, high on desktop. */
export function autoStartTier(): 'low' | 'medium' | 'high' {
  return isMobilePointer() ? 'medium' : 'high';
}

export function applyDataSaver(budget: GraphicsBudget, dataSaver: boolean): GraphicsBudget {
  if (!dataSaver) return budget;
  return {
    ...budget,
    imageryScale: Math.max(0.35, budget.imageryScale * 0.5),
    maxImageryLevel: Math.min(budget.maxImageryLevel, 1),
    maxElevLevel: Math.min(budget.maxElevLevel, 1),
    elevConcurrent: 1,
    detailTerrain: false,
    anisotropy: Math.min(budget.anisotropy, 2),
  };
}

export function resolveBudget(
  quality: QualityMode,
  dataSaver: boolean,
  adaptiveTier: 'low' | 'medium' | 'high' = autoStartTier(),
): GraphicsBudget {
  const base = quality === 'auto' ? presetBudget(adaptiveTier) : presetBudget(quality);
  return applyDataSaver(base, dataSaver);
}

/**
 * Rolling FPS sampler that steps an Auto tier up/down with hysteresis.
 * Manual quality modes ignore the tier and never step.
 */
export class AdaptiveQuality {
  private emaFps = 60;
  private tier: 'low' | 'medium' | 'high';
  private belowAcc = 0;
  private aboveAcc = 0;
  private cooldown = 0;
  private readonly mobile: boolean;
  private dirty = true;

  constructor() {
    this.mobile = isMobilePointer();
    this.tier = autoStartTier();
    this.emaFps = this.mobile ? 40 : 60;
  }

  get currentTier(): 'low' | 'medium' | 'high' {
    return this.tier;
  }

  get fps(): number {
    return this.emaFps;
  }

  /** True once after a tier change until consumed. */
  consumeDirty(): boolean {
    if (!this.dirty) return false;
    this.dirty = false;
    return true;
  }

  markDirty(): void {
    this.dirty = true;
  }

  resetTier(tier: 'low' | 'medium' | 'high' = autoStartTier()): void {
    if (this.tier !== tier) {
      this.tier = tier;
      this.dirty = true;
    }
    this.belowAcc = 0;
    this.aboveAcc = 0;
    this.cooldown = 0.6;
  }

  /**
   * Feed frame dt. When `adaptive` is true, may step the Auto tier.
   * Returns true when the active budget should be reapplied.
   */
  sample(dt: number, adaptive: boolean): boolean {
    if (dt <= 0 || dt > 0.5) return false;
    const instant = 1 / dt;
    this.emaFps = this.emaFps * 0.9 + instant * 0.1;
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (!adaptive || this.cooldown > 0) return false;

    const floor = this.mobile ? 28 : 48;
    const recover = this.mobile ? 38 : 58;
    const idx = TIER_ORDER.indexOf(this.tier);

    if (this.emaFps < floor) {
      this.belowAcc += dt;
      this.aboveAcc = 0;
      if (this.belowAcc >= 1.6 && idx > 0) {
        this.tier = TIER_ORDER[idx - 1];
        this.belowAcc = 0;
        this.cooldown = 3.5;
        this.dirty = true;
        return true;
      }
    } else if (this.emaFps > recover) {
      this.aboveAcc += dt;
      this.belowAcc = 0;
      if (this.aboveAcc >= 2.8 && idx < TIER_ORDER.length - 1) {
        this.tier = TIER_ORDER[idx + 1];
        this.aboveAcc = 0;
        this.cooldown = 4.5;
        this.dirty = true;
        return true;
      }
    } else {
      this.belowAcc = Math.max(0, this.belowAcc - dt * 0.5);
      this.aboveAcc = Math.max(0, this.aboveAcc - dt * 0.5);
    }
    return false;
  }
}
