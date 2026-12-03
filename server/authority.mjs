/**
 * Cell hit authority shared by both relays (Cloudflare Durable Object and the
 * LAN Node relay). Pure JS with no Node/Worker APIs so it can be imported by
 * either runtime and unit-tested with `node --test`.
 *
 * What the relay owns (and therefore cannot be spoofed by a client):
 *   - per-part hit points, so damage per claim is clamped to one gun round
 *   - the kill decision for pilot hits, plus kill credit
 *   - spawn protection, hit range and claim rate limits
 *   - the health fraction peers render for each other
 *
 * What it deliberately leaves to the victim's own airframe model:
 *   - wing/tail structural breakup and fuel fire, which depend on flight state
 *     the relay does not simulate. A victim whose pose reports zero integrity
 *     is marked dead and credited to its last valid attacker.
 *
 * Positions on the wire are quantized centimetres (POS_SCALE), so range checks
 * convert to metres before comparing against AUTHORITY.maxHitRange.
 */

export const POS_SCALE = 100;

/** Mirrors src/config.ts GUNS/DIFFICULTY and src/combat.ts DAMAGE values. */
export const AUTHORITY = {
  protocol: 2,
  capacity: 4,
  spawnGuardSeconds: 8,
  maxHitRange: 950,
  maxClaimAmount: 7,
  minClaimAmount: 0.5,
  hitPerSecond: 30,
  hitBurst: 45,
  posePerSecond: 45,
  poseBurst: 90,
  /** Advertised counters are local (AI kills) — grant them at a physical rate. */
  killsPerSecond: 1 / 3,
  killsBurst: 2,
  hitsPerSecond: 20,
  hitsBurst: 40,
  reviveFraction: 0.25,
  killCreditSeconds: 12,
  parts: ['engine', 'pilot', 'leftWing', 'rightWing', 'tail', 'fuel'],
  partHp: { engine: 95, pilot: 45, leftWing: 60, rightWing: 60, tail: 65, fuel: 55 },
};

const PART_SET = new Set(AUTHORITY.parts);

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function makeBucket(now, burst = AUTHORITY.poseBurst) {
  return { tokens: burst, at: now };
}

/** Refill, then hand out up to `want` whole tokens. */
function drain(bucket, now, rate, burst, want) {
  const elapsed = Math.max(0, now - bucket.at) / 1000;
  bucket.at = now;
  bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rate);
  const granted = Math.max(0, Math.min(Math.floor(want), Math.floor(bucket.tokens)));
  bucket.tokens -= granted;
  return granted;
}

/** Token bucket: returns false when the caller is over its budget. */
function take(bucket, now, rate, burst) {
  const elapsed = Math.max(0, now - bucket.at) / 1000;
  bucket.at = now;
  bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rate);
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function sanitizePose(pose) {
  const q = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
  return {
    x: q(pose?.x),
    y: q(pose?.y),
    z: q(pose?.z),
    yaw: q(pose?.yaw),
    pitch: q(pose?.pitch),
    roll: q(pose?.roll),
    vx: q(pose?.vx),
    vy: q(pose?.vy),
    vz: q(pose?.vz),
  };
}

function freshParts() {
  return { ...AUTHORITY.partHp };
}

export function createAuthority() {
  /** @type {Map<string, object>} */
  const peers = new Map();
  return { peers };
}

export function addPeer(authority, { id, name = 'Pilot', livery, now = Date.now() }) {
  const peer = {
    id,
    name: String(name || 'Pilot').slice(0, 24),
    livery,
    pose: { x: 0, y: 8000, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 },
    fire: false,
    partHp: freshParts(),
    dead: false,
    reportedHealth: 1,
    lastHitBy: null,
    lastHitAt: 0,
    score: 0,
    kills: 0,
    hits: 0,
    spawnGuardUntil: now + AUTHORITY.spawnGuardSeconds * 1000,
    hitBucket: makeBucket(now),
    poseBucket: makeBucket(now),
    killScoreBucket: makeBucket(now, AUTHORITY.killsBurst),
    hitScoreBucket: makeBucket(now, AUTHORITY.hitsBurst),
  };
  authority.peers.set(id, peer);
  return peer;
}

export function removePeer(authority, id) {
  authority.peers.delete(id);
}

function markDead(peer, attackerId, now) {
  peer.dead = true;
  peer.partHp = freshParts();
  if (attackerId) {
    peer.lastHitBy = attackerId;
    peer.lastHitAt = now;
  }
}

function revive(peer, now) {
  peer.dead = false;
  peer.partHp = freshParts();
  peer.lastHitBy = null;
  peer.lastHitAt = 0;
  peer.spawnGuardUntil = now + Math.min(AUTHORITY.spawnGuardSeconds, 3) * 1000;
}

/** Share of the airframe still holding together (matches client structuralIntegrity). */
export function healthFraction(peer) {
  if (!peer || peer.dead) return 0;
  const wingL = peer.partHp.leftWing / AUTHORITY.partHp.leftWing;
  const wingR = peer.partHp.rightWing / AUTHORITY.partHp.rightWing;
  const tail = 0.18 + 0.82 * (peer.partHp.tail / AUTHORITY.partHp.tail);
  return clamp(Math.min(wingL, wingR, tail), 0, 1);
}

export function snapshot(peer, now = Date.now()) {
  return {
    id: peer.id,
    name: peer.name,
    pose: peer.pose,
    fire: peer.fire,
    health: healthFraction(peer),
    spawnGuard: Math.max(0, (peer.spawnGuardUntil - now) / 1000),
    livery: peer.livery,
    score: peer.score,
    kills: peer.kills,
    hits: peer.hits,
  };
}

/**
 * Scoreboard counters stay client-advertised because AI kills are simulated
 * locally, but an increase is only granted at a plausible rate and the score
 * itself is always derived server-side (kills × 100 + hits × 10).
 */
function applyScoreboard(peer, msg, now) {
  const wantedKills = Number.isFinite(msg.kills) ? Math.round(msg.kills) : 0;
  const wantedHits = Number.isFinite(msg.hits) ? Math.round(msg.hits) : 0;

  if (wantedKills > peer.kills) {
    peer.kills += drain(
      peer.killScoreBucket,
      now,
      AUTHORITY.killsPerSecond,
      AUTHORITY.killsBurst,
      wantedKills - peer.kills,
    );
  }
  if (wantedHits > peer.hits) {
    peer.hits += drain(
      peer.hitScoreBucket,
      now,
      AUTHORITY.hitsPerSecond,
      AUTHORITY.hitsBurst,
      wantedHits - peer.hits,
    );
  }
  peer.score = peer.kills * 100 + peer.hits * 10;
}

/**
 * Apply a pose frame.
 * @returns {{ ok: boolean, reason?: string, peer?: object, death?: object }}
 */
export function applyPose(authority, id, msg, now = Date.now()) {
  const peer = authority.peers.get(id);
  if (!peer) return { ok: false, reason: 'unknown-peer' };
  if (!take(peer.poseBucket, now, AUTHORITY.posePerSecond, AUTHORITY.poseBurst)) {
    return { ok: false, reason: 'pose-rate' };
  }

  peer.pose = sanitizePose(msg.pose);
  peer.fire = !!msg.fire;
  applyScoreboard(peer, msg, now);

  const reported = Number(msg.health);
  if (Number.isFinite(reported)) peer.reportedHealth = clamp(reported, 0, 1);

  if (!peer.dead && peer.reportedHealth <= 0) {
    const credited = peer.lastHitBy && now - peer.lastHitAt <= AUTHORITY.killCreditSeconds * 1000
      ? peer.lastHitBy
      : null;
    markDead(peer, credited, now);
    return {
      ok: true,
      peer,
      death: { attackerId: credited ?? peer.id, targetId: peer.id, cause: credited ? 'guns' : 'structure' },
    };
  }

  if (peer.dead && peer.reportedHealth >= AUTHORITY.reviveFraction) revive(peer, now);
  return { ok: true, peer };
}

/**
 * Validate a hit claim from a shooter.
 * @returns {{ ok: boolean, reason?: string, hit?: object, peer?: object }}
 */
export function applyHit(authority, attackerId, msg, now = Date.now()) {
  const attacker = authority.peers.get(attackerId);
  if (!attacker) return { ok: false, reason: 'unknown-attacker' };

  const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
  const target = authority.peers.get(targetId);
  if (!target) return { ok: false, reason: 'unknown-target' };
  if (target.id === attacker.id) return { ok: false, reason: 'self-hit' };
  if (target.dead) return { ok: false, reason: 'target-dead' };
  if (now < target.spawnGuardUntil) return { ok: false, reason: 'spawn-guard' };

  if (!take(attacker.hitBucket, now, AUTHORITY.hitPerSecond, AUTHORITY.hitBurst)) {
    return { ok: false, reason: 'hit-rate' };
  }

  const dx = (attacker.pose.x - target.pose.x) / POS_SCALE;
  const dy = (attacker.pose.y - target.pose.y) / POS_SCALE;
  const dz = (attacker.pose.z - target.pose.z) / POS_SCALE;
  if (Math.hypot(dx, dy, dz) > AUTHORITY.maxHitRange) {
    return { ok: false, reason: 'range' };
  }

  const part = PART_SET.has(msg.part) ? msg.part : 'tail';
  const claimed = Number(msg.amount);
  const amount = clamp(
    Number.isFinite(claimed) ? claimed : AUTHORITY.maxClaimAmount,
    AUTHORITY.minClaimAmount,
    AUTHORITY.maxClaimAmount,
  );

  target.partHp[part] = Math.max(0, target.partHp[part] - amount);
  target.lastHitBy = attacker.id;
  target.lastHitAt = now;

  const killed = part === 'pilot' && target.partHp.pilot <= 0;
  attacker.hits += 1;
  if (killed) {
    attacker.kills += 1;
    markDead(target, attacker.id, now);
  }

  return {
    ok: true,
    peer: attacker,
    hit: {
      attackerId: attacker.id,
      targetId: target.id,
      part,
      amount,
      killed,
      hp: healthFraction(target),
    },
  };
}

/**
 * Client-declared kill (crash, ground, fuel). Only the victim may report its
 * own airframe; cross-kills are rejected because applyHit already decides them.
 */
export function applyKillClaim(authority, peerId, msg, now = Date.now()) {
  const peer = authority.peers.get(peerId);
  if (!peer) return { ok: false, reason: 'unknown-peer' };

  const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
  if (targetId && targetId !== peerId) return { ok: false, reason: 'cross-kill' };
  if (peer.dead) return { ok: false, reason: 'already-dead' };

  const cause = typeof msg.cause === 'string' ? msg.cause.slice(0, 24) : 'crash';
  const credited = peer.lastHitBy && now - peer.lastHitAt <= AUTHORITY.killCreditSeconds * 1000
    ? peer.lastHitBy
    : peerId;
  markDead(peer, credited, now);
  return { ok: true, kill: { attackerId: credited, targetId: peerId, cause } };
}

/** Health fraction a peer should render for a given id. */
export function peerHealth(authority, id) {
  const peer = authority.peers.get(id);
  return peer ? healthFraction(peer) : 0;
}
