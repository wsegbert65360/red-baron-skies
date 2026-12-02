/**
 * Hit authority / moderation sketch (Phase 2–4).
 * Client hooks only — server enforces when a relay exists.
 */

export interface HitClaim {
  attackerId: string;
  targetId: string;
  part: string;
  at: { x: number; y: number; z: number };
  /** Client clock ms — server rejects if too skewed. */
  clientTime: number;
}

export interface ModerationHooks {
  /** Mute a peer's voice/chat (local-only until server ack). */
  mutePeer(peerId: string): void;
  /** Report a peer; relay may kick after threshold. */
  reportPeer(peerId: string, reason: string): void;
  /** Soft-block: ignore pose/fire from peer. */
  blockPeer(peerId: string): void;
}

export interface AuthorityPolicy {
  /** Max players per GPS cell. */
  cellCapacity: number;
  /** Seconds of spawn invulnerability. */
  spawnProtection: number;
  /** Reject hit claims beyond this range (m). */
  maxHitRange: number;
  /** Reject claims older than this (ms). */
  maxClaimSkewMs: number;
}

export const DEFAULT_AUTHORITY: AuthorityPolicy = {
  cellCapacity: 4,
  spawnProtection: 8,
  maxHitRange: 900,
  maxClaimSkewMs: 400,
};

/** Local stub used until a relay validates hits. */
export class LocalModeration implements ModerationHooks {
  private muted = new Set<string>();
  private blocked = new Set<string>();
  private reports: { peerId: string; reason: string; at: number }[] = [];

  mutePeer(peerId: string): void {
    this.muted.add(peerId);
  }

  reportPeer(peerId: string, reason: string): void {
    this.reports.push({ peerId, reason, at: Date.now() });
  }

  blockPeer(peerId: string): void {
    this.blocked.add(peerId);
  }

  isMuted(peerId: string): boolean {
    return this.muted.has(peerId);
  }

  isBlocked(peerId: string): boolean {
    return this.blocked.has(peerId);
  }

  /** Client-side prefilter; server must re-check. */
  acceptHitClaim(claim: HitClaim, policy = DEFAULT_AUTHORITY): boolean {
    if (this.blocked.has(claim.attackerId) || this.blocked.has(claim.targetId)) return false;
    if (Math.abs(Date.now() - claim.clientTime) > policy.maxClaimSkewMs) return false;
    return true;
  }
}
