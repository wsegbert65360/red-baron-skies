// Tuning for the browser sortie. These numbers mirror the native game's
// assets/config/*.ron so the web aircraft flies and fights with the same feel.

export const GRAVITY = 9.81;

const DEG = Math.PI / 180;

export interface FlightParams {
  mass: number;
  wingArea: number;
  wingSpan: number;
  airDensity: number;
  maxThrust: number;
  propPitchSpeed: number;
  clSlope: number;
  wingIncidence: number;
  stallAngle: number;
  clPostStall: number;
  stallDrop: number;
  cd0: number;
  oswald: number;
  sideForce: number;
  controlReferenceSpeed: number;
  pitchAuthority: number;
  pitchStability: number;
  pitchDamping: number;
  elevatorTrim: number;
  stallPitchAuthority: number;
  rollAuthority: number;
  rollDamping: number;
  yawAuthority: number;
  yawDamping: number;
  yawStability: number;
  autoCoordination: number;
  engineTorqueYaw: number;
  engineTorqueRoll: number;
  maxPitchRate: number;
  maxYawRate: number;
  maxRollRate: number;
  stallWarning: number;
  stallDrag: number;
}

export const FLIGHT: FlightParams = {
  mass: 570,
  wingArea: 18.7,
  wingSpan: 8.6,
  airDensity: 1.225,
  maxThrust: 2600,
  propPitchSpeed: 100,
  clSlope: 4.0,
  wingIncidence: 2.5 * DEG,
  stallAngle: 15 * DEG,
  clPostStall: 0.55,
  stallDrop: 6 * DEG,
  cd0: 0.03,
  oswald: 0.9,
  sideForce: 0.6,
  controlReferenceSpeed: 45,
  pitchAuthority: 3.7,
  pitchStability: 12,
  pitchDamping: 5,
  elevatorTrim: 0.03,
  stallPitchAuthority: 0.7,
  rollAuthority: 18,
  rollDamping: 5.5,
  yawAuthority: 2.5,
  yawDamping: 3.0,
  yawStability: 8.0,
  autoCoordination: 0.5,
  engineTorqueYaw: 0.25,
  engineTorqueRoll: 0.03,
  maxPitchRate: 2.5,
  maxYawRate: 1.5,
  maxRollRate: 4.0,
  stallWarning: 12 * DEG,
  stallDrag: 0.06,
};

/** Speed (m/s) that counts as a clean takeoff in practice. */
export const TAKEOFF_SPEED = 28;

export interface GunParams {
  roundsPerSecond: number;
  muzzleSpeed: number;
  convergence: number;
  ammo: number;
  damage: number;
  spread: number;
  bulletDrag: number;
  jamAfter: number;
  jamChancePerSecond: number;
  unjamSeconds: number;
  tracerEvery: number;
  reportInterval: number;
}

// Bevy: 600 rpm per barrel × 2 guns ≈ 20 rounds/s total; convergence 150 m.
export const GUNS: GunParams = {
  roundsPerSecond: 20,
  muzzleSpeed: 800,
  convergence: 150,
  ammo: 1000,
  damage: 7,
  spread: (0.3 * Math.PI) / 180,
  bulletDrag: 0.00035,
  jamAfter: 4.0,
  jamChancePerSecond: 0.35,
  unjamSeconds: 1.5,
  tracerEvery: 5,
  reportInterval: 0.11,
};

/** Seconds of idle stop-on-strip before ammo and jam clear. */
export const REARM_SECONDS = 3.0;

/**
 * Defeat camera hang after player airframe breakup / crash.
 * Longer than Bevy Defeat settle (5s) so the wreck can read before debrief.
 */
export const DEFEAT_SETTLE = 7.5;

export interface DamageParams {
  engine: number;
  pilot: number;
  wing: number;
  tail: number;
  fuel: number;
  fireChance: number;
  fireDps: number;
}

export const DAMAGE: DamageParams = {
  engine: 95,
  pilot: 45,
  wing: 60,
  tail: 65,
  fuel: 55,
  fireChance: 0.3,
  fireDps: 9,
};

export interface PilotParams {
  reaction: number;
  decision: number;
  engageRange: number;
  gunRange: number;
  minGunRange: number;
  fireCone: number;
  attackCone: number;
  aimWander: number;
  aimWanderHz: number;
  leadFraction: number;
  burst: number;
  burstPause: number;
  tailThreatRange: number;
  tailThreatDegrees: number;
  evadeVertical: number;
  extendSeconds: number;
  damagedFraction: number;
  aggression: number;
  cruiseSpeed: number;
  chaseThrottle: number;
  maxBank: number;
  minAgl: number;
  levelThrottle: number;
}

/** Base enemy pilot — Bevy pilot.ron / PilotConfig::default. */
export const PILOT: PilotParams = {
  reaction: 0.30,
  decision: 0.25,
  engageRange: 1200,
  gunRange: 420,
  minGunRange: 90,
  fireCone: 1.6 * DEG,
  attackCone: 22 * DEG,
  aimWander: 0.15 * DEG,
  aimWanderHz: 0.30,
  leadFraction: 0.85,
  burst: 1.5,
  burstPause: 0.25,
  tailThreatRange: 700,
  tailThreatDegrees: 30 * DEG,
  evadeVertical: 0.35,
  extendSeconds: 3.5,
  damagedFraction: 0.55,
  aggression: 0.75,
  cruiseSpeed: 62,
  chaseThrottle: 0.45,
  maxBank: 62 * DEG,
  minAgl: 250,
  levelThrottle: 0.75,
};

export type Difficulty = 'recruit' | 'pilot' | 'veteran' | 'ace';

/** One rung of the Bevy difficulty ladder (multipliers on the base pilot). */
export interface DifficultyLevel {
  name: Difficulty;
  skill: number;
  aimErrorScale: number;
  fireConeScale: number;
  aggressionScale: number;
  reactionScale: number;
  gunRangeScale: number;
  burstScale: number;
  damageScale: number;
}

export const DIFFICULTY: Record<Difficulty, DifficultyLevel> = {
  recruit: {
    name: 'recruit',
    skill: 0.45,
    aimErrorScale: 4.0,
    fireConeScale: 0.5,
    aggressionScale: 0.4,
    reactionScale: 1.8,
    gunRangeScale: 0.55,
    burstScale: 0.6,
    damageScale: 0.35,
  },
  pilot: {
    name: 'pilot',
    skill: 0.75,
    aimErrorScale: 1.0,
    fireConeScale: 1.0,
    aggressionScale: 1.0,
    reactionScale: 1.0,
    gunRangeScale: 1.0,
    burstScale: 1.0,
    damageScale: 1.0,
  },
  veteran: {
    name: 'veteran',
    skill: 1.0,
    aimErrorScale: 0.55,
    fireConeScale: 1.25,
    aggressionScale: 1.1,
    reactionScale: 0.8,
    gunRangeScale: 1.15,
    burstScale: 1.15,
    damageScale: 1.3,
  },
  ace: {
    name: 'ace',
    skill: 1.35,
    aimErrorScale: 0.3,
    fireConeScale: 1.4,
    aggressionScale: 1.15,
    reactionScale: 0.65,
    gunRangeScale: 1.3,
    burstScale: 1.3,
    damageScale: 1.6,
  },
};

/** Wave skill edge on top of the difficulty-scaled base (Bevy PilotConfig::skilled). */
export function skilledPilot(base: PilotParams, skill: number): PilotParams {
  const s = Math.max(0.25, Math.min(4, skill));
  return {
    ...base,
    aimWander: base.aimWander / s,
    reaction: base.reaction / s,
    decision: Math.max(0.05, base.decision / s),
    fireCone: base.fireCone * (0.6 + 0.4 * s),
    aggression: Math.max(0, Math.min(1, base.aggression + 0.25 * (s - 1))),
  };
}

/** Apply the ladder multipliers to a base pilot (never scales twice — call on base). */
export function applyDifficulty(base: PilotParams, level: DifficultyLevel): PilotParams {
  return {
    ...base,
    fireCone: Math.max(0.2 * DEG, base.fireCone * level.fireConeScale),
    aimWander: Math.max(0, base.aimWander * level.aimErrorScale),
    reaction: Math.max(0, base.reaction * level.reactionScale),
    gunRange: base.gunRange * level.gunRangeScale,
    aggression: Math.max(0, Math.min(1, base.aggression * level.aggressionScale)),
    burst: Math.max(0.1, base.burst * level.burstScale),
  };
}

/** Effective enemy pilot for a wave slot at the chosen ladder rung. */
export function pilotForDifficulty(difficulty: Difficulty, waveSkill: number): PilotParams {
  const level = DIFFICULTY[difficulty] ?? DIFFICULTY.pilot;
  const scaled = applyDifficulty(PILOT, level);
  return skilledPilot(scaled, waveSkill * level.skill);
}

export type Approach = 'ahead' | 'flank' | 'bounce';

export interface WaveDef {
  count: number;
  approach: Approach;
  livery: 'tan' | 'olive' | 'ace';
  skill: number;
  ace: boolean;
}

/** Mirror of assets/config/waves.ron — four waves, flank then bounce, ace last. */
export const WAVES: WaveDef[] = [
  { count: 1, approach: 'ahead', livery: 'olive', skill: 1.0, ace: false },
  { count: 2, approach: 'flank', livery: 'tan', skill: 1.0, ace: false },
  { count: 3, approach: 'bounce', livery: 'olive', skill: 1.05, ace: false },
  { count: 4, approach: 'ahead', livery: 'tan', skill: 1.05, ace: true },
];

export const WAVE_DELAY = 5.0;
export const WAVE_SPACING = 55;
export const WAVE_AHEAD = 850;
export const WAVE_UP = 70;
export const WAVE_CLEARANCE = 150;
export const WAVE_SPEED = 46;
export const ACE_SKILL = 1.6;

export function approachCallout(approach: Approach): string {
  switch (approach) {
    case 'flank':
      return 'FROM YOUR RIGHT';
    case 'bounce':
      return 'CLIMBING FROM BELOW';
    default:
      return 'AHEAD';
  }
}
