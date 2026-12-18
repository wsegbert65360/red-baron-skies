import * as THREE from 'three';
import { SKY, sunDirection, type Battlefield, type TerrainRenderer } from './terrain';
import { Aircraft, LIVERIES, loadAircraftModel } from './aircraft';
import {
  AIM_ASSIST_RANGE,
  BULLET_LIFE,
  CombatSystem,
  applyDamage,
  gunIntercept,
  type CombatTarget,
  type HitEvent,
  type Part,
} from './combat';
import { Pilot } from './pilot';
import { attitude, forward, measure } from './flight';
import {
  ACE_SKILL,
  DAMAGE,
  DEFEAT_SETTLE,
  DIFFICULTY,
  GUNS,
  REARM_SECONDS,
  WAVES,
  WAVE_AHEAD,
  WAVE_CLEARANCE,
  WAVE_DELAY,
  WAVE_SPACING,
  WAVE_SPEED,
  WAVE_UP,
  approachCallout,
  pilotForDifficulty,
  type Difficulty,
} from './config';
import type { Input, InputState } from './input';
import type { AudioEngine } from './audio';
import type { HudData, HudPoint, Mode, PlaneScoreRow as HudPlaneScore, UI } from './ui';
import {
  assistFlare,
  CONTACT_MARGIN,
  landingAdvice,
  plantTouchdown,
  rolloutAdvice,
  stepGroundRoll as rollOnWheels,
  takeoffSpeed,
  WHEEL_CLEARANCE,
  groundPitch,
  forwardOnGround,
} from './landing';
import { cloneSettings, type GameSettings } from './settings';
import {
  AdaptiveQuality,
  isMobilePointer,
  resolveBudget,
  type GraphicsBudget,
} from './quality';
import { configureTileBudget, resetSessionBudget } from './tile-budget';
import type { BattlefieldSpec } from './battlefield-spec';
import {
  CellSession,
  NET_TICK_HZ,
  PEER_LIVERIES,
  RemotePilotRoster,
  planeScore,
  type RemoteSnapshot,
} from './net';
import { WreckField } from './wreck';

export interface GameOptions {
  canvas: HTMLCanvasElement;
  battlefield: Battlefield;
  terrain: TerrainRenderer;
  ui: UI;
  audio: AudioEngine;
  input: Input;
  difficulty: Difficulty;
  mode: Mode;
  settings: GameSettings;
  spec?: BattlefieldSpec;
  onExit: () => void;
  onRestart: () => void;
  onRenderError: (error: unknown) => void;
}

const FIXED_DT = 1 / 120;
const MAX_STEPS = 12;
/** Bevy `hud.rs` BOX_RANGE — hide the target box when this close. */
const TARGET_BOX_RANGE = 280;
const COCKPIT_EYE = new THREE.Vector3(0, 1.91, 0.99);
const COCKPIT_LOOK = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.30);
const RUNWAY_GUIDE_HEIGHT = 44;

interface Enemy {
  aircraft: Aircraft;
  pilot: Pilot;
  dead: boolean;
  wheelsDown: boolean;
  wreck: number;
  smoke: number;
  settled: boolean;
}

/**
 * The sortie. Owns the renderer and the fixed-step simulation, spawns waves
 * from the shared tuning table, and runs the same swept-bullet combat the
 * native game uses.
 */
export class Game {
  private renderer: THREE.WebGLRenderer;
  private canvas: HTMLCanvasElement;
  private sizeObserver: ResizeObserver;
  private onRenderError: (error: unknown) => void;
  private runwayGuide: THREE.Group;
  private chaseTarget: THREE.Vector3 | null = null;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private battlefield: Battlefield;
  private terrain: TerrainRenderer;
  private ui: UI;
  private audio: AudioEngine;
  private input: Input;
  private difficulty: Difficulty;
  private mode: Mode;
  private settings: GameSettings;
  private spec: BattlefieldSpec | null;
  private net: CellSession | null = null;
  private netPeers: RemoteSnapshot[] = [];
  /** Edge-detect roster size; onPeers also fires on every pose tick. */
  private lastPeerCount = 0;
  /** Shared alone again → resume AI fill after this sim-time (0 = idle). */
  private aiFillResumeAt = 0;
  private netAcc = 0;
  private remotes: RemotePilotRoster | null = null;
  private remoteGunCooldown = 0;
  private static readonly AI_FILL_RESUME_DELAY = 2.5;
  private onExit: () => void;
  private onRestart: () => void;

  private combat = new CombatSystem();
  private wrecks = new WreckField();
  private player: Aircraft | null = null;
  private enemies: Enemy[] = [];
  private model: THREE.Group | null = null;
  private sun: THREE.DirectionalLight | null = null;

  private running = false;
  private stopped = false;
  private raf = 0;
  private last = 0;
  private accumulator = 0;
  private time = 0;
  private kills = 0;
  private hits = 0;
  private shots = 0;
  private waveIndex = 0;
  private waveTimer = 0;
  private phase: 'fight' | 'rtb' | 'practice' | 'over' = 'fight';
  private paused = false;
  private cameraMode: 'chase' | 'cockpit' = 'chase';
  /** Right-stick orbit around the plane (chase view). */
  private orbitYaw = 0;
  private orbitPitch = 0;
  private shake = 0;
  private beatRemaining = 0;
  private beatStrength = 0;
  private lastInput: InputState = {
    pitch: 0, roll: 0, yaw: 0, throttle: 0.75, fire: false, unjam: false, lookX: 0, lookY: 0,
  };
  private stalled = false;
  private wheelsDown = false;
  /** Seconds since last rollout advice toast (avoid spam). */
  private rolloutAdviceCooldown = 0;
  private playerSmoke = 0;
  private guidanceCooldown = 0;
  private playerGunReport = 0;
  private enemyGunReport = 0;
  private playerWreck = 0;
  private playerWreckGrounded = false;
  private pendingDefeat: { headline: string; reason: string } | null = null;
  private lastLandingAdvice: string | null = null;
  /** Stable SelectedTarget — nearest until cycled (T / LS click). */
  private selectedTarget: Aircraft | null = null;
  /** Bevy Confirmation: HIT / ENEMY DOWN linger on the combat strip. */
  private confirmHits = 0;
  private confirmKills = 0;
  private confirmRemaining = 0;
  private confirmDestroyed = false;
  private adaptive = new AdaptiveQuality();
  private graphics: GraphicsBudget | null = null;

  private heightAt = (x: number, z: number): number => this.battlefield.heightAt(x, z);
  private lastElevation = new THREE.Vector2(1e9, 1e9);

  constructor(opts: GameOptions) {
    this.battlefield = opts.battlefield;
    this.terrain = opts.terrain;
    this.ui = opts.ui;
    this.audio = opts.audio;
    this.input = opts.input;
    this.difficulty = opts.difficulty;
    this.mode = opts.mode;
    this.settings = cloneSettings(opts.settings);
    this.spec = opts.spec ?? null;
    this.onExit = opts.onExit;
    this.onRestart = opts.onRestart;
    this.onRenderError = opts.onRenderError;
    this.canvas = opts.canvas;
    this.applyInputAudio(this.settings);

    const boot = resolveBudget(
      this.settings.quality,
      this.settings.dataSaver,
      this.adaptive.currentTier,
    );
    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: opts.canvas,
        antialias: boot.antialias && !isMobilePointer(),
        powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: false,
      });
    } catch (err) {
      throw new Error(`WebGL renderer failed: ${String(err)}`);
    }
    const gl = this.renderer.getContext();
    if (!gl) {
      throw new Error('WebGL renderer created but context is null');
    }
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Bevy's PBR output is tonemapped. Without a curve the bright fill light
    // clips the aerial greens to the same pale tone the sky has.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;

    // Bevy golden_hour haze: melt far terrain into the warm horizon.
    this.scene.background = SKY.fog.clone();
    this.scene.fog = new THREE.Fog(SKY.fog.getHex(), SKY.fogStart, SKY.fogEnd);

    this.camera = new THREE.PerspectiveCamera(62, 1, 0.5, 42000);
    this.onResize();
    this.sizeObserver = new ResizeObserver(this.onResize);
    this.sizeObserver.observe(this.canvas);
    this.camera.position.set(0, 400, 0);

    // At a 9-degree sun the ground is lit by the sun first and the sky second.
    // A strong blue hemisphere (1.05) drowned that: every hill, treeline shadow
    // and field boundary came out the same grey-blue, which is what made the
    // web ground read as a flat photograph next to the Bevy build.
    const hemi = new THREE.HemisphereLight(SKY.hemiSky, SKY.hemiGround, 0.55);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(SKY.sunColor, 3.2);
    const dir = sunDirection();
    sun.position.copy(dir).multiplyScalar(1400);
    sun.castShadow = boot.shadows;
    sun.shadow.mapSize.set(boot.shadowMapSize, boot.shadowMapSize);
    sun.shadow.camera.near = 40;
    sun.shadow.camera.far = 3200;
    sun.shadow.camera.left = -320;
    sun.shadow.camera.right = 320;
    sun.shadow.camera.top = 320;
    sun.shadow.camera.bottom = -320;
    sun.shadow.bias = -0.00018;
    this.sun = sun;
    this.scene.add(sun, sun.target);
    this.applyGraphics(boot);

    this.scene.add(this.terrain.group);
    this.scene.add(this.combat.group);
    this.scene.add(this.wrecks.group);

    this.runwayGuide = buildRunwayGuide(this.battlefield);
    this.scene.add(this.runwayGuide);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    window.addEventListener('keydown', this.onKey);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private onResize = (): void => {
    const width = Math.max(1, this.canvas.clientWidth);
    const height = Math.max(1, this.canvas.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  };

  private onContextLost = (event: Event): void => {
    event.preventDefault();
    this.stop();
    this.onRenderError(new Error('WebGL context lost'));
  };

  get debriefVisible(): boolean { return this.phase === 'over'; }

  get isPaused(): boolean { return this.paused; }

  /** Live settings from pause / menu shell. */
  applySettings(settings: GameSettings): void {
    const prev = this.settings;
    this.settings = cloneSettings(settings);
    this.applyInputAudio(this.settings);
    const qualityChanged = prev.quality !== this.settings.quality;
    const saverChanged = prev.dataSaver !== this.settings.dataSaver;
    if (qualityChanged) {
      this.adaptive.resetTier(
        this.settings.quality === 'auto' ? this.adaptive.currentTier : this.settings.quality,
      );
    }
    // Only quality and data saver change the render budget. Volume, sensitivity
    // and assists must not rebuild the shadow map while a slider is dragged.
    if (qualityChanged || saverChanged) {
      this.applyGraphics(resolveBudget(
        this.settings.quality,
        this.settings.dataSaver,
        this.adaptive.currentTier,
      ));
    }
  }

  private applyInputAudio(settings: GameSettings): void {
    this.input.applySettings({
      invertY: settings.invertY,
      sensitivity: settings.sensitivity,
    });
    this.audio.setMasterVolume(settings.volume);
    this.audio.setVibration(settings.vibration);
  }

  /** Pixel ratio, shadows, LOD/imagery budgets — sky / liveries untouched. */
  private applyGraphics(budget: GraphicsBudget): void {
    this.graphics = budget;
    configureTileBudget({ dataSaver: this.settings.dataSaver });
    const cap = isMobilePointer()
      ? Math.min(budget.pixelRatio, 1.25)
      : budget.pixelRatio;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, cap));
    this.renderer.shadowMap.enabled = budget.shadows;
    if (this.sun) {
      this.sun.castShadow = budget.shadows;
      this.sun.shadow.mapSize.set(budget.shadowMapSize, budget.shadowMapSize);
      // Force shadow map rebuild when size changes mid-sortie.
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    this.terrain.applyQuality(budget);
    this.onResize();
  }

  private isCombatMode(): boolean {
    return this.mode === 'sortie' || this.mode === 'shared';
  }

  /**
   * Geographic cell presence: Sortie and Shared both join the GPS cell so a
   * nearby pilot coming online auto-matches without a Shared toggle.
   */
  private cellMatchEnabled(): boolean {
    return this.isCombatMode() && !!this.spec;
  }

  toggleView(): void {
    this.cameraMode = this.cameraMode === 'chase' ? 'cockpit' : 'chase';
    this.chaseTarget = null;
    this.orbitYaw = 0;
    this.orbitPitch = 0;
    this.player?.setCockpitView(this.cameraMode === 'cockpit');
    this.ui.toast(this.cameraMode === 'cockpit' ? 'Cockpit view' : 'Chase view');
  }

  togglePause(): void {
    if (this.phase === 'over' || !this.running || this.ui.settingsOpen) return;
    this.paused = !this.paused;
    this.accumulator = 0;
    this.ui.setPaused(this.paused);
    if (this.paused) {
      this.input.resetHeldControls();
      this.audio.stopEngine();
    } else {
      this.input.beginFlight();
      this.audio.resume();
      this.audio.startEngine();
    }
  }

  restart(): void {
    if (!this.running || !this.paused) return;
    this.stop();
    this.onRestart();
  }

  private onVisibility = (): void => {
    if (document.hidden && !this.paused) this.togglePause();
  };

  private onKey = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    // Hotkeys (C/T/L/P/R/Esc) must not fire while typing or adjusting a field.
    if (event.target instanceof HTMLElement
      && event.target.closest('input, select, textarea, [contenteditable]')) return;
    // Settings is a modal: Escape closes it, and flight hotkeys stay out of it.
    if (this.ui.settingsOpen) {
      if (event.code === 'Escape') {
        event.preventDefault();
        this.ui.closeSettings();
      }
      return;
    }
    if (event.code === 'KeyC') this.toggleView();
    // Bevy: T cycles SelectedTarget. Tilt calibrate stays on L / LEVEL.
    if (event.code === 'KeyT') this.cycleTarget();
    if (event.code === 'KeyL') {
      this.input.calibrateTilt();
      this.ui.toast('Tilt calibrated');
    }
    if (event.code === 'KeyP') this.togglePause();
    if (event.code === 'KeyR') this.restart();
    if (event.code === 'Escape') this.leave();
  };

  /** Cycle selected bandit — Bevy KeyT / LeftThumb. */
  cycleTarget(): void {
    if (!this.running || this.paused || this.phase === 'over') return;
    if (!this.isCombatMode() || this.phase === 'rtb') return;
    const player = this.player;
    if (!player || player.health.dead) return;
    const next = this.resolveSelected(player.state.pos, true);
    if (next) {
      const range = Math.round(Math.sqrt(next.distanceSquared));
      this.ui.toast('Target selected', `${range} m · T / LS click to cycle`);
    } else {
      this.ui.toast('SKY CLEAR');
    }
  }

  async start(): Promise<void> {
    resetSessionBudget();
    configureTileBudget({ dataSaver: this.settings.dataSaver });
    this.model = await loadAircraftModel();
    if (this.stopped) return;
    this.input.beginFlight();
    this.spawnPlayer();
    this.input.calibrateTilt();
    this.ui.setPaused(false);
    this.updateCamera(0);
    this.camera.updateMatrixWorld();
    this.renderer.render(this.scene, this.camera);
    this.ui.showHud();
    this.running = true;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
    this.audio.startEngine();
    this.beginNet();

    if (this.isCombatMode()) {
      this.phase = 'fight';
      if (this.cellMatchEnabled()) {
        // AI fill only while alone; peers already in the cell → live PvP now.
        const already = this.net?.listPeers() ?? this.netPeers;
        if (already.length > 0) {
          this.handlePeerRoster(already);
        } else {
          this.spawnWave(0);
          this.ui.toast(
            this.mode === 'shared' ? 'Shared cell' : 'Wave 1 inbound',
            this.mode === 'shared'
              ? `${this.spec?.cellId ?? 'cell'} · waiting for nearby pilots`
              : `${approachCallout(WAVES[0].approach)} · nearby pilots auto-match`,
          );
        }
        const via = this.net?.transport === 'relay' ? 'relay' : 'LocalLoop (multi-tab)';
        if (this.mode === 'shared' && already.length === 0) {
          this.ui.toast('Cell open', `${this.spec?.cellId ?? 'cell'} · ${via}`);
        }
        // LocalLoop hello is async — catch a peer that answered during spawnWave.
        queueMicrotask(() => this.reconcileSharedPeers());
      } else {
        this.spawnWave(0);
        this.ui.toast('Wave 1 inbound', approachCallout(WAVES[0].approach));
      }
      this.pulseCamera(0.55, 0.7);
    } else if (this.mode === 'takeoff') {
      this.phase = 'practice';
      this.ui.toast('Takeoff practice', 'Open throttle · climb clean');
    } else {
      this.phase = 'practice';
      this.ui.toast('Landing practice', 'Hold the centerline · stop on the strip');
    }
  }

  private beginNet(): void {
    if (!this.cellMatchEnabled() || !this.spec || !this.model) return;
    this.remotes = new RemotePilotRoster(this.model, this.scene);
    const peerPaint = PEER_LIVERIES[Math.floor(Math.random() * PEER_LIVERIES.length)];
    this.lastPeerCount = 0;
    this.aiFillResumeAt = 0;
    // Peers render here until their first live pose lands — this client's spawn
    // on the strip, not a fixed altitude below the terrain (a backgrounded tab
    // is auto-paused and never sends a pose).
    const spawn = this.player?.state;
    const spawnAtt = spawn ? attitude(spawn) : null;
    this.net = new CellSession({
      cellId: this.spec.cellId,
      name: 'Pilot',
      // Local mesh stays crimson; advertised livery is what peers render for us.
      livery: peerPaint,
      spawnPose: spawn && spawnAtt ? {
        x: spawn.pos.x,
        y: spawn.pos.y,
        z: spawn.pos.z,
        yaw: spawnAtt.heading,
        pitch: spawnAtt.pitch,
        roll: spawnAtt.bank,
        vx: 0,
        vy: 0,
        vz: 0,
      } : undefined,
      onPeers: (peers) => {
        this.handlePeerRoster(peers);
      },
      onStatus: (status, detail) => {
        // LocalLoop re-emits joined on every pose — do not toast that path.
        if (status === 'connecting') {
          this.ui.toast('Connecting relay', detail ?? '…');
        } else if (status === 'alone' || status === 'closed' || status === 'error') {
          // Relay drop / disconnect: empty roster so AI fill can resume.
          if (this.netPeers.length > 0) this.handlePeerRoster([]);
        } else if (status !== 'joined' && detail) {
          this.ui.toast('Cell', detail);
        }
      },
      onHit: (attackerId, targetId, part, amount, killed) => {
        this.handleNetHit(attackerId, targetId, part, amount, killed);
      },
      onKill: (attackerId, targetId, cause) => {
        this.handleNetKill(attackerId, targetId, cause);
      },
    });
    this.net.start();
  }

  /**
   * Cell roster: 2+ humans → end solo/AI immediately and fight live;
   * back to alone → resume AI fill after a short delay. Works for LocalLoop
   * and WebSocket relay (both funnel through CellSession.onPeers). Sortie and
   * Shared both use this path for auto geographic matchmaking.
   */
  private handlePeerRoster(peers: RemoteSnapshot[]): void {
    this.netPeers = peers;
    this.remotes?.sync(peers);
    if (!this.cellMatchEnabled() || this.phase === 'over') {
      this.lastPeerCount = peers.length;
      return;
    }

    const count = peers.length;
    const prev = this.lastPeerCount;
    this.lastPeerCount = count;

    if (count > 0 && prev === 0) {
      this.aiFillResumeAt = 0;
      this.enterLivePvp(peers);
      return;
    }

    if (count === 0 && prev > 0) {
      this.scheduleAiFillResume();
      return;
    }

    // Still live with peers — keep AI suppressed even if pose ticks keep firing.
    if (count > 0) {
      this.aiFillResumeAt = 0;
      this.waveTimer = Math.max(this.waveTimer, 999);
      // Belt: if a race spawned AI after the first edge, clear it now.
      if (this.enemies.length > 0) this.clearAiOpposition();
    }
  }

  /** Pull CellSession roster if onPeers edge was missed (async LocalLoop hello). */
  private reconcileSharedPeers(): void {
    if (!this.cellMatchEnabled() || this.phase === 'over' || !this.net) return;
    const live = this.net.listPeers();
    if (live.length === 0) return;
    if (this.lastPeerCount === 0 || this.enemies.length > 0 || this.netPeers.length !== live.length) {
      this.handlePeerRoster(live);
    }
  }

  /** Clear AI waves / RTB and announce live PvP. */
  private enterLivePvp(peers: RemoteSnapshot[]): void {
    this.clearAiOpposition();
    this.phase = 'fight';
    this.guidanceCooldown = 0;
    this.waveTimer = 999;
    const label = peers.length === 1
      ? `${peers[0]?.name ?? 'Opponent'} joined`
      : `${peers.length} opponents in cell`;
    this.ui.toast('FIGHT ON', `${label} · live PvP`);
    this.pulseCamera(0.6, 0.75);
    this.audio.play('hit_confirm', 0.85, 0.9);
  }

  private clearAiOpposition(): void {
    for (const enemy of this.enemies) {
      this.scene.remove(enemy.aircraft.view);
      enemy.aircraft.dispose();
    }
    this.enemies = [];
    this.combat.clear();
    this.wrecks.clear();
  }

  private scheduleAiFillResume(): void {
    if (this.phase === 'over') return;
    this.aiFillResumeAt = this.time + Game.AI_FILL_RESUME_DELAY;
    this.ui.toast('Alone again', 'AI fill resumes shortly');
  }

  private tickAiFillResume(): void {
    if (this.aiFillResumeAt <= 0) return;
    if (this.netPeers.length > 0) {
      this.aiFillResumeAt = 0;
      return;
    }
    if (this.time < this.aiFillResumeAt) return;
    this.aiFillResumeAt = 0;
    this.resumeAiFill();
  }

  /** Prefer AI fill after peers drop back to a solo cell. */
  private resumeAiFill(): void {
    if (!this.cellMatchEnabled() || this.phase === 'over' || this.netPeers.length > 0) return;
    this.phase = 'fight';
    this.guidanceCooldown = 0;
    this.clearAiOpposition();
    this.spawnWave(0);
    this.ui.toast('Wave 1 inbound', `${approachCallout(WAVES[0].approach)} · AI fill`);
    this.pulseCamera(0.5, 0.65);
    this.audio.play('hit_confirm', 0.55, 0.85);
  }

  /**
   * Shooter-authoritative hit: apply damage on the victim, keep local shooter
   * feedback on the attacker's copy of the remote mesh.
   */
  private handleNetHit(
    attackerId: string,
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ): void {
    const selfId = this.net?.peerId;
    if (!selfId) return;

    if (targetId === selfId && this.player && !this.player.health.dead) {
      const dealt = Math.max(1, amount ?? GUNS.damage);
      const hitPart = (part && ['engine', 'pilot', 'leftWing', 'rightWing', 'tail', 'fuel'].includes(part)
        ? part
        : 'tail') as Part;
      const outcome = applyDamage(this.player.health, hitPart, dealt, DAMAGE, Math.random());
      this.audio.play('airframe_damage', 0.9);
      this.ui.flashDamage();
      this.shake = Math.max(this.shake, 0.45);
      this.combat.burst(this.player.state.pos, outcome.broke !== null);
      if (outcome.broke) {
        this.ui.toast(`${outcome.broke.toUpperCase()} HIT`, 'Break and evade');
      } else if (outcome.ignited) {
        this.ui.toast('FIRE', 'Fuel tank burning');
      } else {
        this.ui.toast('Taking fire', 'A peer hit you');
      }
      if (killed || outcome.killed || this.player.health.dead) {
        this.beginDefeat('YOU WERE SHOT DOWN', 'A peer shot you down.');
      }
      return;
    }

    // Spectator / third party: mirror damage onto the remote mesh we render.
    if (attackerId !== selfId && targetId !== selfId) {
      const remote = this.remotes?.get(targetId);
      if (remote && !remote.dead) {
        const dealt = Math.max(1, amount ?? GUNS.damage);
        const hitPart = (part && ['engine', 'pilot', 'leftWing', 'rightWing', 'tail', 'fuel'].includes(part)
          ? part
          : 'tail') as Part;
        applyDamage(remote.aircraft.health, hitPart, dealt, DAMAGE, Math.random());
        this.combat.burst(remote.aircraft.state.pos, false);
        if (killed || remote.aircraft.health.dead) {
          this.remotes?.markDead(targetId);
        }
      }
    }
  }

  private handleNetKill(attackerId: string, targetId: string, cause?: string): void {
    const selfId = this.net?.peerId;
    if (selfId && targetId === selfId && this.player && !this.player.health.dead) {
      this.beginDefeat('YOU WERE SHOT DOWN', cause === 'guns'
        ? 'A peer shot you down.'
        : 'You were shot down in the cell.');
      return;
    }
    // Local shooter already credited the kill in onHit — only ensure mesh state.
    if (attackerId === selfId) {
      this.remotes?.markDead(targetId);
      return;
    }
    const remote = this.remotes?.markDead(targetId);
    if (remote) {
      this.combat.burst(remote.aircraft.state.pos, true);
      this.audio.playAt('crash', remote.aircraft.state.pos, this.camera.position, 1);
      this.ui.toast('Peer down', remote.name);
    }
  }

  private spawnPlayer(): void {
    if (!this.model) return;
    const strip = this.battlefield.runway;
    const heading = strip.heading;
    const dir = new THREE.Vector3(Math.sin(heading), 0, -Math.cos(heading));
    const orientation = this.battlefield.startOrientation();

    if (this.mode === 'landing') {
      const approach = this.battlefield.startPosition().clone();
      approach.addScaledVector(dir, -170);
      const ground = this.heightAt(approach.x, approach.z);
      approach.y = Math.max(ground + 20, strip.elevation + 28);
      const approachAttitude = orientation.clone().multiply(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(4 * Math.PI / 180, 0, 0)),
      );
      this.player = new Aircraft(this.model, {
        faction: 'player',
        livery: LIVERIES.player,
        pos: approach,
        velocity: dir.clone().multiplyScalar(38).setY(-2.5),
        orientation: approachAttitude,
      });
      this.wheelsDown = false;
      this.input.setThrottle(0);
      this.lastInput.throttle = 0;
    } else if (this.mode === 'takeoff') {
      const start = this.battlefield.startPosition();
      start.y = this.heightAt(start.x, start.z) + WHEEL_CLEARANCE;
      this.player = new Aircraft(this.model, {
        faction: 'player',
        livery: LIVERIES.player,
        pos: start,
        velocity: new THREE.Vector3(0, 0, 0),
        orientation,
      });
      this.wheelsDown = true;
      this.input.setThrottle(0.2);
      this.lastInput.throttle = 0.2;
    } else {
      const start = this.battlefield.startPosition();
      start.y += 320;
      this.input.setThrottle(0.75);
      this.player = new Aircraft(this.model, {
        faction: 'player',
        livery: LIVERIES.player,
        pos: start,
        velocity: dir.clone().multiplyScalar(46),
        orientation,
      });
      this.wheelsDown = false;
    }

    this.scene.add(this.player.view);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.sizeObserver.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    window.removeEventListener('keydown', this.onKey);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.ui.setPaused(false);
    this.net?.stop();
    this.net = null;
    this.netPeers = [];
    this.lastPeerCount = 0;
    this.aiFillResumeAt = 0;
    this.remotes?.clear();
    this.remotes = null;
    this.audio.stopEngine();
    this.combat.clear();
    this.wrecks.clear();
    for (const enemy of this.enemies) enemy.aircraft.dispose();
    this.enemies = [];
    this.player?.dispose();
    this.player = null;
    this.scene.remove(this.terrain.group);
    this.scene.remove(this.combat.group);
    this.scene.remove(this.wrecks.group);
    this.runwayGuide.traverse((object) => {
      if (object instanceof THREE.Mesh || object instanceof THREE.Line) {
        object.geometry.dispose();
        const material = object.material as THREE.Material;
        material.dispose();
      }
    });
    this.renderer.dispose();
  }

  leave(): void {
    if (!this.running) return;
    this.stop();
    this.onExit();
  }

  private frame = (now: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;

    try {
      if (!this.paused && this.phase !== 'over') {
        this.accumulator += dt;
        let steps = 0;
        while (this.accumulator >= FIXED_DT && steps < MAX_STEPS) {
          this.simulate(FIXED_DT);
          this.accumulator -= FIXED_DT;
          steps += 1;
          if (this.debriefVisible) break;
        }
        if (steps === MAX_STEPS) this.accumulator = 0;
      }
      this.adaptive.sample(dt, this.settings.quality === 'auto');
      if (this.adaptive.consumeDirty()) {
        this.applyGraphics(resolveBudget(
          this.settings.quality,
          this.settings.dataSaver,
          this.adaptive.currentTier,
        ));
      }
      this.updateCamera(this.paused ? 0 : dt);
      this.camera.updateMatrixWorld();
      this.updateHud();
      this.renderer.render(this.scene, this.camera);
    } catch (error) {
      this.stop();
      this.onRenderError(error);
    }
  };

  // ------------------------------------------------------------------ sim

  private simulate(dt: number): void {
    const player = this.player;
    if (!player) return;
    this.time += dt;
    this.confirmRemaining = Math.max(0, this.confirmRemaining - dt);

    const input = this.input.sample(dt);
    this.lastInput = input;

    const instruments = measure(player.state, player.params);
    this.audio.setGamepad(this.input.gamepad);
    this.audio.tickStall(
      dt,
      instruments.stallWarning,
      instruments.stalled,
      !this.wheelsDown && !player.health.dead,
    );
    this.audio.updateRumble(dt);
    this.stalled = instruments.stalled;

    if (this.pendingDefeat) {
      this.fallPlayerWreck(dt);
      return;
    }

    const onStrip = this.battlefield.isOnRunway(player.state.pos.x, player.state.pos.z, 8);
    const agl = player.state.pos.y - this.heightAt(player.state.pos.x, player.state.pos.z);
    // Damage torque is applied on angVel inside Aircraft.step (Bevy parity),
    // not as a stick bias into roll.
    const control = {
      pitch: input.pitch,
      roll: input.roll,
      yaw: input.yaw,
      throttle: input.throttle,
    };
    if (this.settings.assists.stabilize && !this.wheelsDown) {
      const rate = player.state.angVel;
      if (input.pitch === 0) {
        control.pitch = THREE.MathUtils.clamp(-rate.x * 0.45, -0.25, 0.25);
      }
      if (input.roll === 0) {
        const bank = attitude(player.state).bank;
        control.roll = THREE.MathUtils.clamp(-bank * 0.65 + rate.z * 0.45, -0.35, 0.35);
      }
    }
    if (
      this.settings.assists.flare
      && !this.wheelsDown
      && (this.phase === 'rtb' || this.mode === 'landing')
    ) {
      assistFlare(player.state, control, input.pitch, onStrip, agl);
    }

    if (this.wheelsDown) {
      this.stepGroundRoll(player, control, dt);
    } else {
      player.step(control, dt);
    }

    this.playerGunReport = Math.max(0, this.playerGunReport - dt);
    if (!player.health.dead && this.isCombatMode()) {
      const startRound = player.guns.rounds;
      const rounds = player.guns.update(dt, input.fire, {
        requestUnjam: input.unjam,
        autoUnjam: this.settings.assists.autoUnjam,
      });
      if (rounds > 0) {
        const aimAt = this.settings.assists.aim
          ? this.combat.findAssistTarget(player.state,
            this.liveCandidates(player.state.pos).map(({ aircraft }) => aircraft.state))
          : undefined;
        this.combat.fireFrom(player.state, 'player', rounds, aimAt, {
          startRound,
          aimAssist: this.settings.assists.aim,
        });
        this.shots += rounds;
        if (this.playerGunReport <= 0) {
          this.playerGunReport = GUNS.reportInterval;
          this.audio.play('guns', 0.5, 0.95 + Math.random() * 0.1);
        }
      } else if (!input.fire) {
        this.playerGunReport = 0;
      }
    } else {
      player.guns.update(dt, false, {
        requestUnjam: input.unjam,
        autoUnjam: this.settings.assists.autoUnjam,
      });
    }

    this.tickNet(dt, player, input.fire);

    // Strip rearm while stopped at idle on the grass.
    const rearmed = player.guns.tickRearm(
      dt,
      this.wheelsDown
        && onStrip
        && player.state.vel.length() < 2
        && input.throttle <= 0.12
        && !input.fire
        && !player.health.dead,
    );
    if (rearmed) this.ui.toast('REARMED', `${player.guns.ammo} rounds`);

    const damageScale = DIFFICULTY[this.difficulty]?.damageScale ?? 1;
    this.enemyGunReport = Math.max(0, this.enemyGunReport - dt);
    for (const enemy of this.enemies) {
      if (enemy.dead) {
        this.fallWreck(enemy, dt);
        continue;
      }
      if (enemy.wheelsDown) {
        const plane = enemy.aircraft;
        if (plane.state.vel.lengthSq() > 0) {
          rollOnWheels(plane.state, { pitch: 0, roll: 0, yaw: 0, throttle: 0 },
            plane.params, dt, this.heightAt);
          plane.sync(dt);
        }
        continue;
      }
      const eh = enemy.aircraft.health;
      const healthFrac = Math.min(
        eh.engineFraction(),
        eh.structuralIntegrity(),
      );
      const outcome = enemy.pilot.update(
        dt,
        enemy.aircraft.state,
        player.state,
        this.heightAt,
        healthFrac,
        eh.engineFailed(),
      );
      enemy.aircraft.step(outcome.control, dt);
      const startRound = enemy.aircraft.guns.rounds;
      const rounds = enemy.aircraft.guns.update(dt, outcome.firing, { enemy: true });
      if (rounds > 0) {
        this.combat.fireFrom(enemy.aircraft.state, 'enemy', rounds, undefined, {
          damageScale,
          startRound,
        });
        if (this.enemyGunReport <= 0 && this.player) {
          this.enemyGunReport = GUNS.reportInterval;
          this.audio.playAt(
            'guns',
            enemy.aircraft.state.pos,
            this.player.state.pos,
            0.55,
            0.95 + Math.random() * 0.1,
          );
        }
      }
      if (eh.burning !== null) {
        enemy.smoke -= dt;
        if (enemy.smoke <= 0) {
          enemy.smoke = 0.06;
          this.combat.smoke(enemy.aircraft.state.pos, enemy.aircraft.state.vel, true);
        }
      }
      const einstr = measure(enemy.aircraft.state, enemy.aircraft.params);
      const breakup = eh.tickBreakup(dt, enemy.aircraft.state.vel.length(), einstr.gLoad, false);
      if (breakup) {
        this.killEnemy(enemy, breakup === 'fuel' ? 'fuel' : 'structure');
      }
    }

    if (player.health.burning !== null) {
      this.playerSmoke -= dt;
      if (this.playerSmoke <= 0) {
        this.playerSmoke = 0.05;
        this.combat.smoke(player.state.pos, player.state.vel, true);
      }
    }

    const pinstr = measure(player.state, player.params);
    const playerBreak = player.health.tickBreakup(
      dt,
      player.state.vel.length(),
      pinstr.gLoad,
      this.wheelsDown,
    );
    if (playerBreak) {
      this.beginDefeat(
        'YOU WERE SHOT DOWN',
        playerBreak === 'fuel'
          ? 'Fuel tank ruptured — the airframe came apart.'
          : 'The airframe broke up under G and speed.',
        playerBreak,
      );
      return;
    }

    const targets: CombatTarget[] = [
      {
        pos: player.state.pos,
        orientation: player.state.orientation,
        health: player.health,
        faction: 'player',
      },
    ];
    for (const enemy of this.enemies) {
      if (enemy.dead || enemy.wheelsDown) continue;
      targets.push({
        pos: enemy.aircraft.state.pos,
        orientation: enemy.aircraft.state.orientation,
        health: enemy.aircraft.health,
        faction: 'enemy',
      });
    }
    for (const remote of this.remotes?.list() ?? []) {
      if (remote.dead || remote.aircraft.health.dead) continue;
      if (remote.spawnGuard > 0) continue;
      targets.push({
        pos: remote.aircraft.state.pos,
        orientation: remote.aircraft.state.orientation,
        health: remote.aircraft.health,
        faction: 'enemy',
      });
    }
    this.combat.step(dt, targets, this.heightAt, this.onHit);
    this.wrecks.update(dt, this.heightAt);

    this.checkGround();
    if (this.isCombatMode()) {
      this.tickAiFillResume();
      this.updateWaves(dt);
    }
    this.checkPracticeSuccess();
    if (this.phase === 'rtb') {
      this.guidanceCooldown -= dt;
      if (this.guidanceCooldown <= 0) {
        this.guidanceCooldown = 8;
        this.ui.toast('LAND AT BASE', 'Follow the cyan marker · stop on the strip');
      }
    }

    this.audio.setEngine(
      this.lastInput.throttle,
      player.state.vel.length(),
      player.health.engineFraction(),
    );
  }

  /** Bevy ground::roll — thrust/drag, rolling friction, bounce settle, damage steer. */
  private stepGroundRoll(
    player: Aircraft,
    control: { pitch: number; roll: number; yaw: number; throttle: number },
    dt: number,
  ): void {
    const onRunway = this.battlefield.isOnRunway(player.state.pos.x, player.state.pos.z, 24);
    const result = rollOnWheels(
      player.state,
      control,
      player.params,
      dt,
      this.heightAt,
      player.health.rollBias(),
    );
    player.sync(dt);

    this.rolloutAdviceCooldown = Math.max(0, this.rolloutAdviceCooldown - dt);
    if (this.rolloutAdviceCooldown <= 0 && (this.phase === 'rtb' || this.mode === 'landing')) {
      const tip = rolloutAdvice(player.state, onRunway, control.throttle);
      if (tip) {
        this.ui.toast(tip);
        this.rolloutAdviceCooldown = 5.5;
      }
    }

    if (result.lifted) {
      this.wheelsDown = false;
      this.audio.play('touchdown', 0.35, 1.2);
      this.ui.toast('Airborne', 'Climb away from the strip');
      this.pulseCamera(0.35, 0.45);
    }
  }

  private onHit = (hit: HitEvent): void => {
    if (!this.player) return;
    const playerWasHit = hit.target.faction === 'player';

    const ear = this.camera.position;
    if (playerWasHit) {
      this.audio.play('airframe_damage', 0.9);
      this.audio.pulseRumble(
        hit.outcome.broke || hit.outcome.ignited ? 6 : 5,
        hit.outcome.broke || hit.outcome.ignited ? 0.76 : 0.44,
        hit.outcome.broke || hit.outcome.ignited ? 0.55 : 0.25,
        hit.outcome.broke || hit.outcome.ignited ? 0.31 : 0.13,
      );
      this.ui.flashDamage();
      this.shake = Math.max(this.shake, 0.55);
      this.combat.burst(hit.point, hit.outcome.broke !== null);
      if (hit.outcome.broke) {
        this.ui.toast(`${hit.outcome.broke.toUpperCase()} HIT`, 'Break and evade');
        this.pulseCamera(0.45, 0.4);
      } else if (hit.outcome.ignited) {
        this.ui.toast('FIRE', 'Fuel tank burning');
        this.pulseCamera(0.5, 0.5);
      } else {
        this.ui.toast('Taking fire', 'Break and evade');
      }
      if (hit.outcome.killed) {
        this.beginDefeat('YOU WERE SHOT DOWN', 'You were shot down.');
      }
      return;
    }

    this.hits += 1;
    this.noteHitConfirm(false);
    this.ui.flashHit();
    this.audio.playAt('hit_confirm', hit.point, ear, 0.7);
    this.audio.pulseRumble(1, 0.08, 0.26, 0.065);
    this.combat.burst(hit.point, hit.outcome.broke !== null || hit.outcome.ignited);
    if (hit.outcome.broke) this.pulseCamera(0.3, 0.35);
    const enemy = this.enemies.find((e) => e.aircraft.health === hit.target.health);
    if (enemy && !enemy.dead && (hit.outcome.killed || hit.target.health.dead)) {
      this.killEnemy(enemy);
      return;
    }
    const remote = this.remotes?.list().find((r) => r.aircraft.health === hit.target.health);
    if (remote && !remote.dead) {
      const killed = hit.outcome.killed || hit.target.health.dead;
      // Shooter-authoritative: tell the peer (and relays) so their airframe takes it.
      this.net?.sendHit(remote.id, hit.part, GUNS.damage, killed);
      if (killed) {
        remote.dead = true;
        remote.aircraft.health.dead = true;
        this.kills += 1;
        this.noteHitConfirm(true);
        if (this.selectedTarget === remote.aircraft) this.selectedTarget = null;
        this.audio.playAt('crash', remote.aircraft.state.pos, ear, 1);
        this.audio.pulseRumble(2, 0.18, 0.38, 0.11);
        this.combat.burst(remote.aircraft.state.pos, true);
        this.wrecks.spawn(remote.aircraft, 'structure');
        this.pulseCamera(0.95, 1.1);
        this.shake = Math.max(this.shake, 0.55);
        this.ui.toast('Peer down', `${remote.name} · score ${planeScore(this.kills, this.hits)}`);
        this.net?.sendKill(remote.id, 'guns');
      }
    }
  };

  /** Bevy Confirmation linger for the combat strip. */
  private noteHitConfirm(killed: boolean): void {
    // The kill gets the sting; a plain hit keeps the short ping.
    if (killed) this.audio.play('kill_sting', 0.62);
    if (killed || !this.confirmDestroyed || this.confirmRemaining <= 0) {
      this.confirmDestroyed = killed;
      this.confirmRemaining = killed ? 2 : 0.45;
    }
    this.confirmHits = this.hits;
    this.confirmKills = this.kills;
  }

  private killEnemy(enemy: Enemy, cause: 'structure' | 'fuel' | 'crash' = 'crash'): void {
    if (enemy.dead) return;
    enemy.dead = true;
    enemy.wreck = 0;
    enemy.settled = false;
    enemy.aircraft.health.dead = true;
    this.kills += 1;
    this.noteHitConfirm(true);
    if (this.selectedTarget === enemy.aircraft) this.selectedTarget = null;
    this.audio.playAt('crash', enemy.aircraft.state.pos, this.camera.position, cause === 'fuel' ? 1.2 : 1);
    this.audio.pulseRumble(2, 0.22, 0.45, 0.14);
    this.combat.burst(enemy.aircraft.state.pos, true);
    if (cause === 'fuel') {
      for (let i = 0; i < 4; i++) this.combat.burst(enemy.aircraft.state.pos, true);
    }
    const breakup = cause === 'crash' ? null : cause;
    this.wrecks.spawn(enemy.aircraft, breakup);
    this.pulseCamera(cause === 'fuel' ? 1.05 : 0.95, 1.15);
    this.shake = Math.max(this.shake, cause === 'fuel' ? 0.85 : 0.6);
    this.ui.toast('Enemy down', `${this.kills} ${this.kills === 1 ? 'kill' : 'kills'}`);
  }

  private tickNet(dt: number, player: Aircraft, fire: boolean): void {
    if (!this.net) return;
    // LocalLoop hello/pose can land between frames — force FIGHT ON.
    if (this.cellMatchEnabled()) this.reconcileSharedPeers();
    this.netAcc += dt;
    const interval = 1 / NET_TICK_HZ;
    if (this.netAcc >= interval) {
      this.netAcc %= interval;
      const att = attitude(player.state);
      this.net.sendPoseFromWorld(
        {
          x: player.state.pos.x,
          y: player.state.pos.y,
          z: player.state.pos.z,
          yaw: att.heading,
          pitch: att.pitch,
          roll: att.bank,
          vx: player.state.vel.x,
          vy: player.state.vel.y,
          vz: player.state.vel.z,
        },
        fire && !player.health.dead,
        player.health.dead ? 0 : player.health.structuralIntegrity(),
        {
          score: planeScore(this.kills, this.hits),
          kills: this.kills,
          hits: this.hits,
        },
      );
    }

    // Drive remote Dr.I meshes + held-fire gun cadence from peers.
    const firing = this.remotes?.tick(this.netPeers, dt, GUNS.roundsPerSecond) ?? [];
    this.remoteGunCooldown = Math.max(0, this.remoteGunCooldown - dt);
    for (const remote of firing) {
      if (remote.dead || remote.spawnGuard > 0) continue;
      // Visual tracers only — damage is shooter-authoritative over hit messages.
      this.combat.fireFrom(remote.aircraft.state, 'enemy', 1, undefined, {
        aimAssist: false,
        damageScale: 1,
        harmless: true,
      });
      if (this.remoteGunCooldown <= 0) {
        this.remoteGunCooldown = GUNS.reportInterval;
        this.audio.playAt('guns', remote.aircraft.state.pos, this.camera.position, 0.45);
      }
    }
  }

  private fallWreck(enemy: Enemy, dt: number): void {
    if (enemy.settled) return;
    enemy.wreck += dt;
    const state = enemy.aircraft.state;
    state.vel.y -= 9.81 * dt;
    state.vel.multiplyScalar(1 - 0.18 * dt);
    state.angVel.x += dt * 0.75;
    state.angVel.z += dt * 1.35;
    state.pos.addScaledVector(state.vel, dt);
    const spin = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(state.angVel.x * dt, state.angVel.y * dt, state.angVel.z * dt),
    );
    state.orientation.multiply(spin).normalize();
    enemy.aircraft.sync(dt);
    enemy.smoke -= dt;
    if (enemy.smoke <= 0) {
      enemy.smoke = 0.035;
      this.combat.smoke(state.pos, state.vel, true);
    }
    const ground = this.heightAt(state.pos.x, state.pos.z);
    if (state.pos.y <= ground + 1.2) {
      // Bounce once then settle — Bevy wreck quiet timer spirit.
      if (state.vel.y < -2) {
        state.pos.y = ground + 1.2;
        state.vel.y *= -0.28;
        state.vel.x *= 0.55;
        state.vel.z *= 0.55;
        state.angVel.multiplyScalar(0.4);
        this.combat.burst(state.pos, true);
        this.audio.play('crash', 0.6);
      } else if (state.vel.length() < 3 || enemy.wreck > 10) {
        state.pos.y = ground + 0.4;
        state.vel.set(0, 0, 0);
        state.angVel.set(0, 0, 0);
        this.combat.burst(state.pos, true);
        enemy.settled = true;
        // Keep husk + debris readable longer than the old 2.5 s pop.
        window.setTimeout(() => {
          if (enemy.aircraft.view) enemy.aircraft.view.visible = false;
        }, 6500);
      }
    } else if (enemy.wreck > 18) {
      enemy.aircraft.view.visible = false;
      enemy.settled = true;
    }
  }

  private beginDefeat(
    headline: string,
    reason: string,
    breakup: 'structure' | 'fuel' | null = 'structure',
  ): void {
    if (this.pendingDefeat || this.phase === 'over') return;
    const player = this.player;
    if (player) {
      player.health.dead = true;
      this.playerWreck = 0;
      this.playerWreckGrounded = this.wheelsDown;
      this.playerSmoke = 0;
      this.wrecks.spawn(player, breakup);
      this.combat.burst(player.state.pos, true);
    }
    this.pendingDefeat = { headline, reason };
    this.audio.play('crash', 1);
    this.pulseCamera(1.15, 1.8);
    this.shake = Math.max(this.shake, 1.05);
  }

  private fallPlayerWreck(dt: number): void {
    const player = this.player;
    const pending = this.pendingDefeat;
    if (!player || !pending) return;
    this.playerWreck += dt;
    const state = player.state;
    this.wrecks.update(dt, this.heightAt);
    this.combat.step(dt, [], this.heightAt, this.onHit);
    if (!this.playerWreckGrounded) {
      state.vel.y -= 9.81 * dt;
      state.vel.multiplyScalar(1 - 0.2 * dt);
      state.pos.addScaledVector(state.vel, dt);
      state.orientation.multiply(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(dt * 0.85, dt * 0.3, dt * 1.25)),
      );
      this.playerSmoke -= dt;
      if (this.playerSmoke <= 0) {
        this.playerSmoke = 0.05;
        this.combat.smoke(state.pos, state.vel, true);
      }
      const ground = this.heightAt(state.pos.x, state.pos.z);
      if (state.pos.y <= ground + 1.5) {
        this.playerWreckGrounded = true;
        state.pos.y = ground + 0.5;
        state.vel.multiplyScalar(0.46).setY(0);
        this.combat.impactDust(state.pos, state.vel);
        this.shake = Math.max(this.shake, 0.55);
      }
      player.sync(dt);
    } else if (state.vel.lengthSq() > 0.25) {
      state.vel.multiplyScalar(Math.exp(-2.8 * dt)).setY(0);
      state.pos.addScaledVector(state.vel, dt);
      state.pos.y = this.heightAt(state.pos.x, state.pos.z) + 0.5;
      state.angVel.set(0, 0, 0);
      player.sync(dt);
    } else {
      state.vel.set(0, 0, 0);
    }
    if (this.playerWreck >= DEFEAT_SETTLE) {
      this.finish(false, pending.headline, pending.reason);
    }
  }

  private checkGround(): void {
    const player = this.player;
    if (!player || this.phase === 'over' || this.pendingDefeat) return;

    for (const enemy of this.enemies) {
      if (enemy.dead || enemy.wheelsDown) continue;
      const { state, health } = enemy.aircraft;
      const ground = this.heightAt(state.pos.x, state.pos.z);
      const canLand = health.engineFailed() && !health.leftWingLost && !health.rightWingLost;
      if (state.pos.y > ground + (canLand ? CONTACT_MARGIN : 1.5)) continue;
      const onRunway = this.battlefield.isOnRunway(state.pos.x, state.pos.z, 24);
      const slope = groundPitch(state.pos, forwardOnGround(attitude(state).heading), this.heightAt);
      if (canLand && !landingAdvice(state, onRunway, slope)) {
        const touch = plantTouchdown(state, ground, onRunway, this.heightAt);
        enemy.wheelsDown = true;
        this.audio.playAt('touchdown', state.pos, player.state.pos, 0.45 + touch.firmness * 0.5);
      } else {
        this.killEnemy(enemy, 'crash');
      }
    }

    if (this.wheelsDown) return;

    const pos = player.state.pos;
    const ground = this.heightAt(pos.x, pos.z);
    const agl = pos.y - ground;
    if (agl > CONTACT_MARGIN) return;

    const onRunway = this.battlefield.isOnRunway(pos.x, pos.z, 24);
    const fwd = forwardOnGround(attitude(player.state).heading);
    const slope = groundPitch(pos, fwd, this.heightAt);
    const advice = landingAdvice(player.state, onRunway, slope);
    const health = player.health;
    const canLand = !health.dead && !health.leftWingLost && !health.rightWingLost;

    if (canLand && !advice) {
      this.wheelsDown = true;
      const plant = plantTouchdown(player.state, ground, onRunway, this.heightAt);
      const volume = 0.45 + plant.firmness * 0.5;
      this.audio.play('touchdown', volume, 1.05 - plant.firmness * 0.15);
      this.ui.toast(
        plant.firmness > 0.55 ? 'Firm touchdown' : 'Touchdown',
        onRunway ? 'Roll out and stop on the strip' : 'Keep straight during the rollout',
      );
      this.pulseCamera(0.28 + plant.firmness * 0.35, 0.35 + plant.firmness * 0.35);
      this.rolloutAdviceCooldown = 2.5;
      return;
    }

    this.lastLandingAdvice = advice;
    this.beginDefeat(
      this.mode === 'landing' || this.phase === 'rtb' ? 'LANDING MISSED' : 'CRASH LANDING',
      advice ?? 'The damaged aircraft could not land safely.',
      null,
    );
  }

  private checkPracticeSuccess(): void {
    const player = this.player;
    if (!player || this.phase === 'over') return;

    if (this.mode === 'takeoff') {
      const agl = player.state.pos.y - this.heightAt(player.state.pos.x, player.state.pos.z);
      const speed = player.state.vel.length();
      if (!this.wheelsDown && agl > 15 && speed >= takeoffSpeed(player.params)) {
        this.finish(true, 'AIRBORNE', 'Clean takeoff — wheels up and climbing.');
      }
      return;
    }

    if (!this.wheelsDown || player.state.vel.lengthSq() >= 0.75 ** 2) return;
    const onRunway = this.battlefield.isOnRunway(player.state.pos.x, player.state.pos.z, 20);
    if (onRunway && this.mode === 'landing') {
      this.finish(true, 'TOUCHDOWN', 'Rolled to a stop on the strip.');
    } else if (onRunway && this.phase === 'rtb') {
      this.finish(true, 'HOME SAFE', 'You cleared the skies and brought her home.');
    } else if (this.mode === 'landing') {
      this.finish(false, 'OFF THE STRIP', 'You landed safely. Aim for the marked runway on the next approach.');
    } else if (player.health.engineFailed()) {
      this.finish(false, 'FORCED LANDING', 'You brought the aircraft to a stop after losing power.');
    }
  }

  // ---------------------------------------------------------------- waves

  private spawnWave(index: number): void {
    const player = this.player;
    const model = this.model;
    if (!player || !model) return;
    // Auto-match peers already in the cell — do not stack AI on top.
    if (this.cellMatchEnabled() && this.netPeers.length > 0) return;
    const def = WAVES[index % WAVES.length] ?? WAVES[0];
    const fwd = forward(player.state).clone();
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
    fwd.normalize();
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();

    // Bevy: flank ~abeam right, bounce close and below, ahead far out.
    const bearingYaw = def.approach === 'flank' ? -95 * Math.PI / 180
      : def.approach === 'bounce' ? 18 * Math.PI / 180
        : 0;
    const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), bearingYaw);
    const inbound = fwd.clone().applyQuaternion(rot);
    const acrossAxis = right.clone().applyQuaternion(rot);
    const ahead = def.approach === 'flank' ? Math.max(320, WAVE_AHEAD * 0.42)
      : def.approach === 'bounce' ? Math.max(280, WAVE_AHEAD * 0.38)
        : WAVE_AHEAD;
    const height = def.approach === 'bounce' ? -220
      : def.approach === 'flank' ? WAVE_UP * 0.25
        : WAVE_UP;
    const climb = def.approach === 'bounce' ? WAVE_SPEED * 0.55 : 0;

    for (let slot = 0; slot < def.count; slot += 1) {
      const across = slot - (def.count - 1) / 2;
      const pos = player.state.pos.clone()
        .addScaledVector(inbound, ahead + Math.abs(across) * WAVE_SPACING * 0.5)
        .addScaledVector(acrossAxis, across * WAVE_SPACING)
        .add(new THREE.Vector3(0, height, 0));
      const floor = this.heightAt(pos.x, pos.z) + WAVE_CLEARANCE;
      pos.y = Math.max(pos.y, floor);
      if (def.approach === 'bounce') {
        pos.y = Math.min(pos.y, player.state.pos.y - 120);
        pos.y = Math.max(pos.y, floor);
      }

      const isAce = def.ace && slot === def.count - 1;
      const toward = player.state.pos.clone().sub(pos);
      toward.y = 0;
      if (toward.lengthSq() < 1) toward.copy(inbound);
      toward.normalize();
      const orientation = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(0, -Math.atan2(toward.x, -toward.z), 0),
      );
      const velocity = toward.clone().multiplyScalar(WAVE_SPEED).add(new THREE.Vector3(0, climb, 0));

      const aircraft = new Aircraft(model, {
        faction: 'enemy',
        livery: isAce ? LIVERIES.ace : (LIVERIES[def.livery] ?? LIVERIES.tan),
        pos,
        velocity,
        orientation,
      });
      this.scene.add(aircraft.view);
      const waveSkill = isAce ? def.skill * ACE_SKILL : def.skill;
      this.enemies.push({
        aircraft,
        pilot: new Pilot(pilotForDifficulty(this.difficulty, waveSkill)),
        dead: false,
        wheelsDown: false,
        wreck: 0,
        smoke: 0,
        settled: false,
      });
    }

    this.waveIndex = index;
    this.waveTimer = WAVE_DELAY;
  }

  private updateWaves(dt: number): void {
    if (this.phase === 'over' || this.phase === 'practice') return;
    // Cell with peers (or waiting to refill): humans are the opposition / hold AI.
    if (this.cellMatchEnabled() && (this.netPeers.length > 0 || this.aiFillResumeAt > 0)) return;
    if (this.enemies.some((e) => !e.dead && !e.wheelsDown)) return;
    if (this.remotes?.list().some((r) => !r.dead)) return;

    if (this.waveIndex < WAVES.length - 1) {
      this.waveTimer -= dt;
      if (this.waveTimer <= 0) {
        this.spawnWave(this.waveIndex + 1);
        const def = WAVES[this.waveIndex];
        this.ui.toast(`Wave ${this.waveIndex + 1}`, approachCallout(def.approach));
        this.pulseCamera(0.65, 0.75);
        this.audio.play('hit_confirm', 0.55, 0.85);
      }
      return;
    }

    if (this.phase === 'fight') {
      // Solo-fill clear sky still sends you home; with peers, stay fighting.
      if (this.cellMatchEnabled() && this.netPeers.length > 0) return;
      this.phase = 'rtb';
      this.guidanceCooldown = 0.5;
      this.audio.play('hit_confirm', 0.9);
      this.pulseCamera(0.4, 0.55);
      this.ui.toast('SKY CLEAR', 'LAND AT BASE TO FINISH');
    }
  }

  // --------------------------------------------------------------- camera

  private pulseCamera(strength: number, seconds: number): void {
    this.beatStrength = Math.max(this.beatStrength, THREE.MathUtils.clamp(strength, 0, 1));
    this.beatRemaining = Math.max(this.beatRemaining, Math.max(0.05, seconds));
  }

  private tickBeat(dt: number): number {
    if (this.beatRemaining <= 0) {
      this.beatStrength = 0;
      return 0;
    }
    const amount = this.beatStrength * (this.beatRemaining / (this.beatRemaining + dt));
    this.beatRemaining = Math.max(0, this.beatRemaining - dt);
    if (this.beatRemaining === 0) this.beatStrength = 0;
    return amount;
  }

  private updateCamera(dt: number): void {
    const player = this.player;
    if (!player) return;
    const speed = player.state.vel.length();
    const fwd = forward(player.state);
    const beat = this.tickBeat(dt);

    // Right stick (and [,]/ keyboard) orbits chase camera around the plane.
    const lookX = this.lastInput.lookX;
    const lookY = this.lastInput.lookY;
    if (Math.hypot(lookX, lookY) > 0.02 && this.cameraMode === 'chase') {
      this.orbitYaw += lookX * 2.6 * dt;
      this.orbitPitch = THREE.MathUtils.clamp(
        this.orbitPitch + lookY * 1.9 * dt,
        -0.55,
        0.78,
      );
    } else if (this.cameraMode === 'chase') {
      const decay = 1 - Math.exp(-0.7 * dt);
      this.orbitYaw = THREE.MathUtils.lerp(this.orbitYaw, 0, decay);
      this.orbitPitch = THREE.MathUtils.lerp(this.orbitPitch, 0, decay);
    }

    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(player.state.orientation);
    const fast = THREE.MathUtils.clamp((speed - 40) / 40, 0, 1);
    if (this.cameraMode === 'cockpit') {
      this.camera.position.copy(COCKPIT_EYE)
        .applyQuaternion(player.state.orientation).add(player.state.pos);
      this.camera.quaternion.copy(player.state.orientation).multiply(COCKPIT_LOOK);
      this.camera.fov = 62;
      this.camera.near = 0.07;
    } else {
      const worldUp = new THREE.Vector3(0, 1, 0);
      const back = fwd.clone().negate().applyAxisAngle(worldUp, this.orbitYaw);
      const right = new THREE.Vector3().crossVectors(worldUp, back).normalize();
      if (right.lengthSq() > 0) back.applyAxisAngle(right, this.orbitPitch);
      const lead = player.state.vel.clone().multiplyScalar(0.22);
      const desired = player.state.pos.clone()
        .addScaledVector(back, 9.5 + 4.5 * fast + 3.5 * beat)
        .addScaledVector(up, 2.6 + 1.2 * beat);
      const target = player.state.pos.clone().add(lead).addScaledVector(fwd, 12).addScaledVector(up, 0.5);
      const cameraOffset = this.camera.position.clone().sub(player.state.pos);
      if (!this.chaseTarget || cameraOffset.dot(back) < 3
        || this.camera.position.distanceToSquared(desired) > 22500) {
        this.camera.position.copy(desired);
        this.chaseTarget = target;
      } else {
        this.camera.position.lerp(desired, 1 - Math.exp(-dt / 0.22));
        this.chaseTarget.lerp(target, 1 - Math.exp(-dt / 0.12));
      }
      const ground = this.heightAt(this.camera.position.x, this.camera.position.z);
      this.camera.position.y = Math.max(this.camera.position.y, ground + 1.2);
      this.camera.up.copy(worldUp.lerp(up, 0.4).normalize());
      this.camera.lookAt(this.chaseTarget);
      this.camera.fov = 62 + 10 * fast + 8 * beat;
      this.camera.near = 0.5;
    }

    if (this.shake > 0 && dt > 0) {
      this.shake = Math.max(0, this.shake - dt * 2.4);
      this.camera.position.x += (Math.random() - 0.5) * this.shake * 3;
      this.camera.position.y += (Math.random() - 0.5) * this.shake * 3;
    }

    this.camera.updateProjectionMatrix();

    const flightFwd = forward(player.state);
    this.terrain.update(player.state.pos, new THREE.Vector3(flightFwd.x, 0, flightFwd.z));

    if (this.sun) {
      const dir = sunDirection();
      this.sun.position.set(
        player.state.pos.x + dir.x * 1400,
        player.state.pos.y + dir.y * 1400,
        player.state.pos.z + dir.z * 1400,
      );
      this.sun.target.position.copy(player.state.pos);
      this.sun.target.updateMatrixWorld();
    }

    // Refresh DEM more often so ~2 m near-field / strip corridor keep up.
    const moved = Math.hypot(player.state.pos.x - this.lastElevation.x, player.state.pos.z - this.lastElevation.y);
    if (moved > 160) {
      this.lastElevation.set(player.state.pos.x, player.state.pos.z);
      if (!this.battlefield.windsor) {
        const focus = this.battlefield.lodFocus(player.state.pos, flightFwd);
        this.battlefield.elevation.ensureAround(focus.x, focus.z, {
          x: this.battlefield.runway.cx,
          z: this.battlefield.runway.cz,
        });
      }
    }
  }

  // ------------------------------------------------------------------ hud

  private screenPoint(x: number, y: number): HudPoint {
    return {
      x: (x * 0.5 + 0.5) * this.canvas.clientWidth,
      y: (-y * 0.5 + 0.5) * this.canvas.clientHeight,
    };
  }

  private targetCue(position: THREE.Vector3, distance: number): HudData['target'] {
    const projected = position.clone().project(this.camera);
    const onScreen = projected.z > -1 && projected.z < 1
      && Math.abs(projected.x) < 0.88 && Math.abs(projected.y) < 0.80;
    if (onScreen) {
      const mark = distance < TARGET_BOX_RANGE ? 'close' : 'box';
      return {
        ...this.screenPoint(projected.x, projected.y),
        distance,
        bearing: null,
        mark,
      };
    }

    // Screen direction comes from camera space so targets behind us stay
    // on their actual side, even though perspective projection flips them.
    const view = position.clone().applyMatrix4(this.camera.matrixWorldInverse);
    const x = view.x / this.camera.aspect;
    const y = Math.abs(x) + Math.abs(view.y) < 0.01 ? -1 : view.y;
    const wide = this.canvas.clientWidth >= 700;
    const edge = Math.max(Math.abs(x) / (wide ? 0.84 : 0.73), Math.abs(y) / 0.66);
    // Up-pointing arrow: rotate by atan2(+x, +y) in camera-up screen space.
    return {
      ...this.screenPoint(x / edge, y / edge),
      distance,
      bearing: Math.atan2(x * this.camera.aspect, y),
      mark: 'arrow',
    };
  }

  /** Live bandits sorted by range (then spawn order) — Bevy select_target. */
  private liveCandidates(from: THREE.Vector3): { aircraft: Aircraft; distanceSquared: number }[] {
    const candidates: { aircraft: Aircraft; distanceSquared: number }[] = [];
    for (const enemy of this.enemies) {
      if (enemy.dead || enemy.wheelsDown || enemy.aircraft.health.dead) continue;
      candidates.push({
        aircraft: enemy.aircraft,
        distanceSquared: enemy.aircraft.state.pos.distanceToSquared(from),
      });
    }
    for (const remote of this.remotes?.list() ?? []) {
      if (remote.dead || remote.aircraft.health.dead) continue;
      candidates.push({
        aircraft: remote.aircraft,
        distanceSquared: remote.aircraft.state.pos.distanceToSquared(from),
      });
    }
    candidates.sort((a, b) => a.distanceSquared - b.distanceSquared);
    return candidates;
  }

  /**
   * Keep SelectedTarget until down; cycling wraps by range order.
   * Mirrors Bevy `feedback::choose_target`.
   */
  private resolveSelected(
    from: THREE.Vector3,
    cycle: boolean,
  ): { aircraft: Aircraft; distanceSquared: number; count: number } | null {
    const candidates = this.liveCandidates(from);
    const count = candidates.length;
    if (count === 0) {
      this.selectedTarget = null;
      return null;
    }
    let index = this.selectedTarget
      ? candidates.findIndex((c) => c.aircraft === this.selectedTarget)
      : -1;
    if (index < 0) index = 0;
    else if (cycle) index = (index + 1) % count;
    const chosen = candidates[index]!;
    this.selectedTarget = chosen.aircraft;
    return { ...chosen, count };
  }

  private combatPhaseLine(liveEnemies: number): string {
    if (this.phase === 'rtb') return this.battlefield.windsor ? 'RETURN TO WINDSOR' : 'RETURN TO BASE';
    if (this.cellMatchEnabled() && this.netPeers.length > 0) return 'FIGHT ON';
    if (this.cellMatchEnabled() && this.mode === 'shared') return 'SHARED · AI FILL';
    if (liveEnemies === 0 && this.waveIndex < WAVES.length - 1 && this.waveTimer > 0) {
      return `NEXT WAVE IN ${Math.ceil(this.waveTimer)}s`;
    }
    const wave = Math.min(this.waveIndex + 1, WAVES.length);
    const approach = WAVES[this.waveIndex] ? approachCallout(WAVES[this.waveIndex].approach) : '';
    return approach ? `WAVE ${wave} / ${WAVES.length} · ${approach}` : `WAVE ${wave} / ${WAVES.length}`;
  }

  /** Scoreboard for HUD / debrief — you + every live peer plane. */
  private planeScores(): HudPlaneScore[] {
    const rows: HudPlaneScore[] = [{
      id: this.net?.peerId ?? 'you',
      name: 'You',
      kills: this.kills,
      hits: this.hits,
      score: planeScore(this.kills, this.hits),
      you: true,
    }];
    for (const remote of this.remotes?.list() ?? []) {
      rows.push({
        id: remote.id,
        name: remote.name || 'Pilot',
        kills: remote.kills,
        hits: remote.hits,
        score: remote.score || planeScore(remote.kills, remote.hits),
      });
    }
    rows.sort((a, b) => b.score - a.score || b.kills - a.kills);
    return rows;
  }

  private updateHud(): void {
    const player = this.player;
    if (!player) return;
    const att = attitude(player.state);
    const instruments = measure(player.state, player.params);
    if (this.cameraMode === 'cockpit') {
      const rpm = player.health.engineFraction() > 0.1
        ? 600 + 800 * this.lastInput.throttle
        : instruments.speed * 5;
      player.updateInstruments(instruments.speed, player.state.pos.y, rpm);
    }

    if (this.hits < this.confirmHits || this.kills < this.confirmKills) {
      this.confirmHits = this.hits;
      this.confirmKills = this.kills;
      this.confirmRemaining = 0;
      this.confirmDestroyed = false;
    }

    const inCombat = this.phase === 'fight' && this.isCombatMode();
    const selected = inCombat ? this.resolveSelected(player.state.pos, false) : null;
    const liveEnemies = selected?.count
      ?? this.liveCandidates(player.state.pos).length;
    const distance = selected ? Math.sqrt(selected.distanceSquared) : 0;
    const target = selected
      ? this.targetCue(selected.aircraft.state.pos, distance)
      : null;
    const shot = target && target.mark !== 'arrow' && selected
      ? gunIntercept(player.state, selected.aircraft.state)
      : null;
    // Pipper is Assist-gated like Bevy `options.assists`.
    const lead = this.settings.assists.aim
      && shot && shot.time < BULLET_LIFE && target && target.distance <= AIM_ASSIST_RANGE
      ? shot.impact.clone().project(this.camera)
      : null;
    const leadCue = lead && lead.z > -1 && lead.z < 1 && Math.abs(lead.x) < 0.94 && Math.abs(lead.y) < 0.90
      ? this.screenPoint(lead.x, lead.y)
      : null;
    const sight = inCombat ? this.combat.sightPoint(player.state, leadCue ? shot?.distance : undefined)
      .project(this.camera) : null;
    const aim = sight && sight.z > -1 && sight.z < 1 && Math.abs(sight.x) < 1 && Math.abs(sight.y) < 1
      ? this.screenPoint(sight.x, sight.y)
      : null;
    this.runwayGuide.visible = !this.wheelsDown && (this.phase === 'rtb' || this.mode === 'landing');
    let runwayCue: HudData['runway'] = null;
    if (this.runwayGuide.visible) {
      const anchor = this.runwayGuide.position;
      anchor.y = this.heightAt(anchor.x, anchor.z) + 0.5;
      const runwayDistance = player.state.pos.distanceTo(anchor);
      const scale = THREE.MathUtils.clamp(runwayDistance / 320, 0.23, 1.2);
      this.runwayGuide.getObjectByName('runway-symbol')?.scale.setScalar(scale);
      const marker = anchor.clone().add(new THREE.Vector3(0, RUNWAY_GUIDE_HEIGHT, 0));
      const projected = marker.clone().project(this.camera);
      const onScreen = projected.z > -1 && projected.z < 1
        && Math.abs(projected.x) < 0.88 && Math.abs(projected.y) < 0.80;
      if (!onScreen) {
        const view = marker.applyMatrix4(this.camera.matrixWorldInverse);
        const x = view.x / this.camera.aspect;
        const y = Math.abs(x) + Math.abs(view.y) < 0.01 ? -1 : view.y;
        const wide = this.canvas.clientWidth >= 700;
        const edge = Math.max(Math.abs(x) / (wide ? 0.84 : 0.73), Math.abs(y) / 0.66);
        runwayCue = {
          ...this.screenPoint(x / edge, y / edge),
          distance: runwayDistance,
          bearing: Math.atan2(x * this.camera.aspect, y),
        };
      }
    }

    let guidance: string | null = null;
    if (this.phase === 'rtb') {
      const near = this.battlefield.isOnRunway(player.state.pos.x, player.state.pos.z, 120);
      guidance = near
        ? 'LAND AT BASE — STOP ON THE STRIP'
        : 'RETURN TO BASE — FOLLOW THE RUNWAY MARKER';
    } else if (this.mode === 'landing') {
      guidance = 'LAND AT BASE — STOP ON THE STRIP TO END';
    } else if (this.mode === 'takeoff' && this.wheelsDown) {
      guidance = 'OPEN THROTTLE · PULL UP PAST TAKEOFF SPEED';
    } else if (inCombat && this.settings.assists.aim) {
      guidance = null; // keep windshield clear; help lives in the combat strip
    }

    let gunsStatus: string | null = null;
    let gunsWarn = false;
    if (this.isCombatMode()) {
      const guns = player.guns;
      if (player.health.burning !== null) {
        gunsStatus = 'FIRE!';
        gunsWarn = true;
      } else if (instruments.stalled && !this.wheelsDown) {
        gunsStatus = instruments.aoa < 0 ? 'STALL - RAISE NOSE' : 'STALL - LOWER NOSE';
        gunsWarn = true;
      } else if (guns.unjam > 0) {
        gunsStatus = 'CLEARING GUNS...';
        gunsWarn = true;
      } else if (guns.jammed) {
        gunsStatus = this.settings.assists.autoUnjam
          ? 'GUNS JAMMED - RELEASE RT'
          : 'GUNS JAMMED - B TO CLEAR';
        gunsWarn = true;
      } else if (this.confirmRemaining > 0) {
        gunsStatus = this.confirmDestroyed ? 'ENEMY DOWN' : 'HIT';
      } else if (guns.rearmElapsed > 0) {
        gunsStatus = `REARMING  |  ${Math.ceil(REARM_SECONDS - guns.rearmElapsed)}s`;
      } else if (guns.ammo === 0) {
        gunsStatus = 'OUT OF AMMO';
        gunsWarn = true;
      } else if (guns.ammo <= GUNS.ammo / 2 && guns.needsRearm()) {
        gunsStatus = 'LOW AMMO';
      } else if (this.phase === 'rtb') {
        gunsStatus = 'LAND AT BASE TO FINISH';
      }
    }

    let combatRange: string | null = null;
    if (this.phase === 'rtb') {
      combatRange = 'LAND AND STOP AT THE STRIP';
    } else if (selected) {
      combatRange = `TARGET  ${Math.round(distance)} m`;
    } else if (this.isCombatMode()) {
      combatRange = 'SKY CLEAR';
    }

    const scores = this.cellMatchEnabled() && this.netPeers.length > 0
      ? this.planeScores()
      : null;

    this.ui.updateHud({
      speed: instruments.speed,
      altitude: player.state.pos.y - this.heightAt(player.state.pos.x, player.state.pos.z),
      heading: (att.heading * 180) / Math.PI,
      throttle: this.lastInput.throttle,
      ammo: player.guns.ammo,
      health: player.health.structuralIntegrity(),
      enemies: liveEnemies,
      kills: this.kills,
      score: planeScore(this.kills, this.hits),
      scores,
      accuracy: this.isCombatMode()
        ? (this.shots > 0 ? this.hits / this.shots : 0)
        : null,
      phase: this.phase,
      combatPhase: this.isCombatMode() || this.phase === 'rtb'
        ? this.combatPhaseLine(liveEnemies)
        : null,
      combatRange,
      guidance,
      gunsStatus,
      gunsWarn,
      target,
      runway: runwayCue,
      aim,
      leadCue,
    });
  }

  private finish(won: boolean, headline: string, reason: string): void {
    if (this.phase === 'over') return;
    this.phase = 'over';
    this.pendingDefeat = null;
    this.audio.stopEngine();
    if (won) this.pulseCamera(0.35, 0.4);
    const accuracy = this.shots > 0 ? this.hits / this.shots : 0;
    const combatWaves = this.mode === 'sortie' || this.mode === 'shared';
    const player = this.player;
    this.ui.showDebrief(
      {
        won,
        headline,
        reason,
        kills: this.kills,
        deaths: player?.health.dead ? 1 : 0,
        hits: this.hits,
        shots: this.shots,
        accuracy,
        time: this.time,
        hitsTaken: player?.health.hitsTaken ?? 0,
        damageTaken: player?.health.damageTaken ?? 0,
        wave: combatWaves ? Math.min(this.waveIndex + 1, WAVES.length) : 0,
        waves: combatWaves ? WAVES.length : 0,
        landingAdvice: this.lastLandingAdvice,
        score: planeScore(this.kills, this.hits),
        scores: this.cellMatchEnabled() ? this.planeScores() : null,
      },
      () => {
        this.stop();
        this.onRestart();
      },
      () => {
        this.stop();
        this.onExit();
      },
    );
  }
}

function buildRunwayGuide(battlefield: Battlefield): THREE.Group {
  const { cx, cz, heading, length } = battlefield.runway;
  const x = cx - Math.sin(heading) * length / 2;
  const z = cz + Math.cos(heading) * length / 2;
  const group = new THREE.Group();
  group.position.set(x, battlefield.heightAt(x, z) + 0.5, z);
  group.rotation.y = -heading;
  group.visible = false;
  const cyan = 0x78f0dc;
  const mast = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, RUNWAY_GUIDE_HEIGHT, 0)]),
    new THREE.LineBasicMaterial({ color: cyan, transparent: true, opacity: 0.85, depthWrite: false, depthTest: false }),
  );
  mast.renderOrder = 5;
  const arrow = new THREE.Shape();
  arrow.moveTo(-10, 5);
  arrow.lineTo(-10, 0);
  arrow.lineTo(0, -8);
  arrow.lineTo(10, 0);
  arrow.lineTo(10, 5);
  arrow.lineTo(0, -3);
  arrow.closePath();
  const chevron = new THREE.Mesh(
    new THREE.ShapeGeometry(arrow),
    new THREE.MeshBasicMaterial({ color: cyan, side: THREE.DoubleSide }),
  );
  const fin = new THREE.Mesh(
    new THREE.ConeGeometry(6, 13, 3),
    new THREE.MeshBasicMaterial({ color: cyan }),
  );
  fin.rotation.x = -Math.PI / 2;
  fin.position.y = 9;
  const symbol = new THREE.Group();
  symbol.name = 'runway-symbol';
  symbol.position.y = RUNWAY_GUIDE_HEIGHT;
  symbol.add(chevron, fin);
  group.add(mast, symbol);
  return group;
}

