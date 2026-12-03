/**
 * Relay hit authority tests — `npm run test:relay`.
 * Run from web/: node --test server/authority.test.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTHORITY,
  addPeer,
  applyHit,
  applyKillClaim,
  applyPose,
  createAuthority,
  healthFraction,
  snapshot,
} from './authority.mjs';

const NOW = 1_800_000_000_000;

function room() {
  const authority = createAuthority();
  const a = addPeer(authority, { id: 'a', name: 'Ace', livery: 'tan', now: NOW });
  const b = addPeer(authority, { id: 'b', name: 'Baron', livery: 'olive', now: NOW });
  // Both spawn on top of each other so range checks pass by default.
  applyPose(authority, 'a', { pose: { x: 0, y: 100000, z: 0 }, health: 1 }, NOW);
  applyPose(authority, 'b', { pose: { x: 0, y: 100000, z: 0 }, health: 1 }, NOW);
  return { authority, a, b };
}

/** Spawn protection has to expire before anyone can land a hit. */
function afterGuard(ms = (AUTHORITY.spawnGuardSeconds + 1) * 1000) {
  return NOW + ms;
}

test('hit claims are rejected while the target is spawn protected', () => {
  const { authority } = room();
  const result = applyHit(authority, 'a', { targetId: 'b', part: 'pilot', amount: 7 }, NOW + 500);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'spawn-guard');
});

test('a hit lands after spawn protection and is clamped to one round', () => {
  const { authority, b } = room();
  const result = applyHit(authority, 'a', { targetId: 'b', part: 'tail', amount: 500 }, afterGuard());
  assert.equal(result.ok, true);
  assert.equal(result.hit.amount, AUTHORITY.maxClaimAmount);
  assert.equal(b.partHp.tail, AUTHORITY.partHp.tail - AUTHORITY.maxClaimAmount);
  assert.equal(result.hit.killed, false);
});

test('out-of-range claims are rejected from the relay pose, not the claim', () => {
  const { authority } = room();
  applyPose(authority, 'b', { pose: { x: 400000, y: 100000, z: 0 }, health: 1 }, afterGuard() - 1000);
  const result = applyHit(authority, 'a', { targetId: 'b', part: 'tail', amount: 7 }, afterGuard());
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'range');
});

test('self hits and unknown targets are rejected', () => {
  const { authority } = room();
  assert.equal(applyHit(authority, 'a', { targetId: 'a', part: 'pilot' }, afterGuard()).reason, 'self-hit');
  assert.equal(applyHit(authority, 'a', { targetId: 'ghost' }, afterGuard()).reason, 'unknown-target');
  assert.equal(applyHit(authority, 'nobody', { targetId: 'b' }, afterGuard()).reason, 'unknown-attacker');
});

test('claim spam hits the rate limit instead of shredding a target', () => {
  const { authority } = room();
  const at = afterGuard();
  let accepted = 0;
  for (let i = 0; i < AUTHORITY.hitBurst + 40; i += 1) {
    // Same millisecond: no token refill, so only the burst can pass.
    if (applyHit(authority, 'a', { targetId: 'b', part: 'tail', amount: 7 }, at).ok) accepted += 1;
  }
  assert.equal(accepted, AUTHORITY.hitBurst);
});

test('pilot hits decide the kill and credit the shooter once', () => {
  const { authority, a } = room();
  const at = afterGuard();
  // Pilot has 45 hp; one round is 7 hp.
  const rounds = Math.ceil(AUTHORITY.partHp.pilot / AUTHORITY.maxClaimAmount);
  let killed = false;
  for (let i = 0; i < rounds; i += 1) {
    const result = applyHit(authority, 'a', { targetId: 'b', part: 'pilot', amount: 7 }, at + i * 60);
    assert.equal(result.ok, true, `round ${i} accepted`);
    killed = killed || result.hit.killed;
  }
  assert.equal(killed, true);
  assert.equal(a.kills, 1);
  assert.equal(a.hits, rounds);
  assert.equal(authority.peers.get('b').dead, true);

  // Dead targets cannot be farmed for extra credit.
  const after = applyHit(authority, 'a', { targetId: 'b', part: 'pilot', amount: 7 }, at + 5000);
  assert.equal(after.ok, false);
  assert.equal(after.reason, 'target-dead');
  assert.equal(a.kills, 1);
});

test('damage cannot be driven past a part floor, and health stays a fraction', () => {
  const { authority, b } = room();
  for (let i = 0; i < 20; i += 1) {
    applyHit(authority, 'a', { targetId: 'b', part: 'leftWing', amount: 7 }, afterGuard() + i * 60);
  }
  assert.equal(b.partHp.leftWing, 0);
  const health = healthFraction(b);
  assert.ok(health >= 0 && health <= 1, 'health is normalized');
  assert.equal(health, 0, 'lost wing floors structural integrity');
});

test('victim-declared crash kills are honoured, cross-kills are not', () => {
  const { authority } = room();
  const at = afterGuard();
  assert.equal(applyKillClaim(authority, 'a', { targetId: 'b', cause: 'guns' }, at).reason, 'cross-kill');
  const own = applyKillClaim(authority, 'b', { targetId: 'b', cause: 'crash' }, at);
  assert.equal(own.ok, true);
  assert.equal(own.kill.targetId, 'b');
  assert.equal(authority.peers.get('b').dead, true);
});

test('a victim whose pose reports zero integrity is dead and credited to its attacker', () => {
  const { authority, b } = room();
  const at = afterGuard();
  applyHit(authority, 'a', { targetId: 'b', part: 'tail', amount: 7 }, at);
  const pose = applyPose(authority, 'b', { pose: { x: 0, y: 100000, z: 0 }, health: 0 }, at + 500);
  assert.equal(pose.ok, true);
  assert.equal(b.dead, true);
  assert.deepEqual(pose.death, { attackerId: 'a', targetId: 'b', cause: 'guns' });
});

test('a dead peer revives on a fresh full-health pose', () => {
  const { authority, b } = room();
  const at = afterGuard();
  applyKillClaim(authority, 'b', { targetId: 'b', cause: 'crash' }, at);
  assert.equal(b.dead, true);
  applyPose(authority, 'b', { pose: { x: 0, y: 100000, z: 0 }, health: 1 }, at + 2000);
  assert.equal(b.dead, false);
  assert.equal(b.partHp.pilot, AUTHORITY.partHp.pilot);
});

test('spoofed scoreboard jumps are granted at a physical rate, never wholesale', () => {
  const { authority, a } = room();
  const at = afterGuard();
  applyPose(authority, 'a', { pose: { x: 0, y: 100000, z: 0 }, health: 1, kills: 9999, hits: 9999, score: 999999 }, at);
  assert.ok(a.kills <= AUTHORITY.killsBurst, `kills granted ${a.kills} ≤ burst ${AUTHORITY.killsBurst}`);
  assert.ok(a.hits <= AUTHORITY.hitsBurst, 'hits capped by the burst budget');
  assert.equal(a.score, a.kills * 100 + a.hits * 10, 'score is derived server-side');

  const before = { kills: a.kills, hits: a.hits };
  // Same instant: budget is spent, so a second forged jump grants nothing.
  applyPose(authority, 'a', { pose: { x: 0, y: 100000, z: 0 }, health: 1, kills: 9999, hits: 9999 }, at);
  assert.deepEqual({ kills: a.kills, hits: a.hits }, before, 'no free counters in the same instant');

  // Counters never go backwards.
  applyPose(authority, 'a', { pose: { x: 0, y: 100000, z: 0 }, health: 1, kills: 0, hits: 0 }, at + 50);
  assert.deepEqual({ kills: a.kills, hits: a.hits }, before, 'monotonic under a forged reset');
});

test('snapshot exposes the authoritative health and decaying spawn guard', () => {
  const { authority, b } = room();
  const mid = snapshot(b, NOW + 1000);
  assert.ok(mid.spawnGuard > 6 && mid.spawnGuard < 8, 'guard counts down with the clock');
  applyHit(authority, 'a', { targetId: 'b', part: 'tail', amount: 7 }, afterGuard());
  const hurt = snapshot(b, afterGuard() + 100);
  assert.ok(hurt.health < 1 && hurt.health > 0.9, 'tail damage shows in the snapshot');
});
