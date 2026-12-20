import { WINDSOR } from './geo';
import type { Difficulty } from './config';
import { copyPageUrl, pageUrl } from './browser';
import {
  DEFAULT_SETTINGS,
  cloneSettings,
  loadSettings,
  saveSettings,
  type GameSettings,
} from './settings';
import type { QualityMode } from './quality';
import type { BattlefieldSpec } from './battlefield-spec';
import { MAP_ATTRIBUTION } from './tile-budget';

export type Mode = 'sortie' | 'takeoff' | 'landing' | 'shared';

export interface HudPoint { x: number; y: number }

export type TargetMark = 'box' | 'arrow' | 'close';

export interface PlaneScoreRow {
  id: string;
  name: string;
  kills: number;
  hits: number;
  score: number;
  you?: boolean;
}

export interface HudData {
  speed: number;
  altitude: number;
  heading: number;
  throttle: number;
  ammo: number;
  health: number;
  enemies: number;
  kills: number;
  /** Local plane score (kills×100 + hits×10). */
  score: number;
  /** Live per-plane scores when peers are in the cell. */
  scores: PlaneScoreRow[] | null;
  /** Live hit % (hits/shots) — Bevy combat panel accuracy line. */
  accuracy: number | null;
  phase: 'fight' | 'rtb' | 'practice' | 'over';
  /** Wave / RTB / shared cell line (Bevy combat panel). */
  combatPhase: string | null;
  /** TARGET Xm / SKY CLEAR / LAND… */
  combatRange: string | null;
  guidance: string | null;
  /** Combat strip line: jam / low ammo / rearm / HIT / stall. */
  gunsStatus: string | null;
  /** Warn-tint the guns / guidance strip (jam, fire, stall). */
  gunsWarn: boolean;
  target: (HudPoint & {
    distance: number;
    bearing: number | null;
    mark: TargetMark;
  }) | null;
  /** Off-screen cyan runway pointer (RTB / landing) — Bevy RunwayGlyph::Pointer. */
  runway: (HudPoint & { distance: number; bearing: number }) | null;
  aim: HudPoint | null;
  leadCue: HudPoint | null;
}

export interface DebriefData {
  won: boolean;
  headline: string;
  reason: string;
  kills: number;
  /** Player lives lost this sortie (one-life web → 0 win / 1 defeat). */
  deaths: number;
  hits: number;
  shots: number;
  accuracy: number;
  time: number;
  /** Enemy rounds that struck the player. */
  hitsTaken: number;
  /** Cumulative bullet damage on the player. */
  damageTaken: number;
  /** Waves reached / plan size (0/0 in practice). */
  wave: number;
  waves: number;
  /** Last landing cue when the sortie ended on a bad approach. */
  landingAdvice: string | null;
  /** Local plane score. */
  score: number;
  /** Per-plane scoreboard when cell match was active. */
  scores: PlaneScoreRow[] | null;
}

export interface MenuChoice {
  difficulty: Difficulty;
  mode: Mode;
  lat: number;
  lon: number;
  enableTilt: boolean;
  source: 'windsor' | 'gps' | 'pin';
  gpsAccuracy: number | null;
  /** Device GPS altitude (metres) when available; null for pin / Windsor. */
  gpsAltitude: number | null;
  /** Vertical accuracy from GeolocationCoordinates.altitudeAccuracy. */
  gpsAltitudeAccuracy: number | null;
  settings: GameSettings;
}

export interface BriefingData {
  spec: BattlefieldSpec;
  difficulty: Difficulty;
  pilotsLabel: string;
}

function qualityLabelText(quality: QualityMode): string {
  if (quality === 'auto') return 'Auto';
  if (quality === 'high') return 'High';
  if (quality === 'low') return 'Low';
  return 'Medium';
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Cached HUD nodes — hud updates run every frame, so avoid DOM lookups. */
interface HudRefs {
  alt: HTMLElement | null;
  speed: HTMLElement | null;
  phase: HTMLElement | null;
  range: HTMLElement | null;
  scoreLabel: HTMLElement | null;
  enemies: HTMLElement | null;
  board: HTMLElement | null;
  ammo: HTMLElement | null;
  guns: HTMLElement | null;
  heading: HTMLElement | null;
  throttleBar: HTMLElement | null;
  healthBar: HTMLElement | null;
  guidance: HTMLElement | null;
}

function setText(el: HTMLElement | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

function setClass(el: HTMLElement | null, name: string, on: boolean): void {
  if (el && el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

function setBarWidth(el: HTMLElement | null, fraction: number): void {
  if (!el) return;
  const width = `${Math.round(fraction * 100)}%`;
  if (el.style.width !== width) el.style.width = width;
}

/** DOM shell: menu, HUD, toast, debrief. */
export class UI {
  private root: HTMLElement;
  private menu: HTMLElement;
  private hud: HTMLElement;
  private debrief: HTMLElement;
  private pauseScreen: HTMLElement;
  private crosshair: HTMLElement;
  private leadCue: HTMLElement;
  private hitTimer = 0;
  private toastEl: HTMLElement;
  private marker: HTMLElement;
  private markerDist: HTMLElement;
  private runwayMarker: HTMLElement;
  private runwayDist: HTMLElement;
  private flash: HTMLElement;
  private loading: HTMLElement;
  private loadingText: HTMLElement;
  private loadingBar: HTMLElement;
  private guidanceEl: HTMLElement | null = null;
  private hudRefs: HudRefs;
  private scoreboardKey = '';
  private toastTimer = 0;
  private mode: Mode = 'sortie';
  private difficulty: Difficulty = 'pilot';
  private lat = WINDSOR.lat;
  private lon = WINDSOR.lon;
  private locationLabel = 'Windsor, MO (default)';
  private locationSource: 'windsor' | 'gps' | 'pin' = 'windsor';
  private gpsAccuracy: number | null = null;
  private gpsAltitude: number | null = null;
  private gpsAltitudeAccuracy: number | null = null;
  private settings: GameSettings = loadSettings();
  private onStart: ((choice: MenuChoice) => void) | null = null;
  /** Sync hook from Take off gesture — arm tilt/orientation before any await. */
  private onArmMobile: (() => void) | null = null;
  private onSettingsChanged: ((settings: GameSettings) => void) | null = null;
  private consent: HTMLElement;
  private briefing: HTMLElement;
  private settingsScreen: HTMLElement;
  private pendingChoice: MenuChoice | null = null;
  /** True once boot has wired launch, so Take off is safe to run. */
  private startReady = false;

  constructor() {
    this.root = document.getElementById('ui') as HTMLElement;
    this.loading = document.getElementById('loading') as HTMLElement;
    this.loadingText = document.getElementById('loading-text') as HTMLElement;
    this.loadingBar = document.querySelector('#loading .bar span') as HTMLElement;
    this.menu = this.buildMenu();
    this.consent = this.buildConsent();
    this.briefing = this.buildBriefing();
    this.settingsScreen = this.buildSettingsScreen();
    this.hud = this.buildHud();
    const hudQuery = <T extends HTMLElement>(selector: string) => this.hud.querySelector<T>(selector);
    this.hudRefs = {
      alt: hudQuery('#hud-alt'),
      speed: hudQuery('#hud-speed'),
      phase: hudQuery('#hud-phase'),
      range: hudQuery('#hud-range'),
      scoreLabel: hudQuery('#hud-score-label'),
      enemies: hudQuery('#hud-enemies'),
      board: hudQuery('#hud-scoreboard'),
      ammo: hudQuery('#hud-ammo'),
      guns: hudQuery('#hud-guns'),
      heading: hudQuery('#hud-heading'),
      throttleBar: hudQuery('#hud-throttle-bar span'),
      healthBar: hudQuery('#hud-health-bar span'),
      guidance: hudQuery('#guidance'),
    };
    this.debrief = this.buildDebrief();
    this.pauseScreen = this.buildPauseScreen();
    this.crosshair = this.hud.querySelector('#crosshair')!;
    this.leadCue = this.hud.querySelector('#lead-cue')!;
    this.toastEl = this.buildToast();
    this.marker = this.buildMarker();
    this.markerDist = this.marker.querySelector('.dist') as HTMLElement;
    this.runwayMarker = this.buildRunwayMarker();
    this.runwayDist = this.runwayMarker.querySelector('.dist') as HTMLElement;
    this.flash = this.buildFlash();
  }

  getSettings(): GameSettings {
    return cloneSettings(this.settings);
  }

  /** True while the settings dialog is on screen (menu or pause). */
  get settingsOpen(): boolean {
    return !this.settingsScreen.classList.contains('hidden');
  }

  onSettings(handler: (settings: GameSettings) => void): void {
    this.onSettingsChanged = handler;
  }

  private buildMenu(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen';
    screen.innerHTML = `
      <div class="panel">
        <div class="eyebrow">Aerial combat · 1917</div>
        <h1 class="title">Red Baron <em>Skies</em></h1>
        <p class="subtitle">Windsor, Missouri</p>
        <div class="rule"></div>
        <div class="mode-grid modes-4" role="group" aria-label="Flight mode">
          <button type="button" class="mode-card selected" data-mode="sortie" aria-pressed="true">
            <h3>Sortie</h3>
            <p>Four waves — nearby pilots in the same GPS cell auto-match (FIGHT ON). No Shared toggle needed.</p>
          </button>
          <button type="button" class="mode-card" data-mode="takeoff" aria-pressed="false">
            <h3>Takeoff</h3>
            <p>Roll, climb, and get airborne cleanly.</p>
          </button>
          <button type="button" class="mode-card" data-mode="landing" aria-pressed="false">
            <h3>Landing</h3>
            <p>Fly the approach and stop on the strip.</p>
          </button>
          <button type="button" class="mode-card" data-mode="shared" aria-pressed="false">
            <h3>Shared</h3>
            <p>Same cell match as Sortie, labeled for PvP. AI fill while alone; auto FIGHT ON when a peer joins.</p>
          </button>
        </div>
        <div class="field-row" style="margin-top:16px">
          <div class="field">
            <label for="difficulty">Difficulty</label>
            <select id="difficulty">
              <option value="recruit">Recruit</option>
              <option value="pilot" selected>Pilot</option>
              <option value="veteran">Veteran</option>
              <option value="ace">Ace</option>
            </select>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <span class="field-legend" id="battlefield-label">Battlefield</span>
            <div class="location-row" role="group" aria-labelledby="battlefield-label">
              <button type="button" class="btn ghost compact" id="use-gps">Use GPS</button>
              <button type="button" class="btn ghost compact" id="use-windsor">Windsor</button>
            </div>
            <p class="location-label" id="location-label" aria-live="polite">Windsor, MO (default)</p>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="lat">Latitude</label>
            <input id="lat" min="-85" max="85" required type="number" step="any" inputmode="decimal" value="${WINDSOR.lat}" />
          </div>
          <div class="field">
            <label for="lon">Longitude</label>
            <input id="lon" min="-180" max="180" required type="number" step="any" inputmode="decimal" value="${WINDSOR.lon}" />
          </div>
        </div>
        <div class="btn-row">
          <button class="btn" id="start" type="button">Take off</button>
          <button class="btn ghost" type="button" id="menu-settings">Settings</button>
        </div>
        <p class="pad-note" id="menu-pad-status" aria-live="polite">Xbox controller: press any button to connect</p>
        <p class="note">Start at Windsor, enter coordinates, or tap Use GPS (consent first).<br/>Xbox: left stick fly · right stick look · RT fire · A/LT throttle · LB/RB rudder<br/>Keyboard: W/↑ nose down · S/↓ climb · Shift/Ctrl throttle · Space fire<br/>On iPhone, hold the phone comfortably and allow motion when prompted. Tap LEVEL to recalibrate.</p>
        <p class="map-credit menu-credit">${MAP_ATTRIBUTION}</p>
      </div>
    `;
    this.root.appendChild(screen);

    const cards = screen.querySelectorAll<HTMLButtonElement>('.mode-card');
    cards.forEach((card) => {
      card.addEventListener('click', () => {
        cards.forEach((c) => {
          c.classList.remove('selected');
          c.setAttribute('aria-pressed', 'false');
        });
        card.classList.add('selected');
        card.setAttribute('aria-pressed', 'true');
        this.mode = card.dataset.mode as Mode;
      });
    });

    const select = screen.querySelector('#difficulty') as HTMLSelectElement;
    select.addEventListener('change', () => {
      this.difficulty = select.value as Difficulty;
    });

    const latInput = screen.querySelector('#lat') as HTMLInputElement;
    const lonInput = screen.querySelector('#lon') as HTMLInputElement;
    const locationLabel = screen.querySelector('#location-label') as HTMLElement;
    const syncPin = () => {
      if (Number.isFinite(latInput.valueAsNumber)) this.lat = latInput.valueAsNumber;
      if (Number.isFinite(lonInput.valueAsNumber)) this.lon = lonInput.valueAsNumber;
      this.locationSource = 'pin';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.locationLabel = `Pinned ${this.lat.toFixed(4)}, ${this.lon.toFixed(4)}`;
      locationLabel.textContent = this.locationLabel;
    };
    latInput.addEventListener('change', syncPin);
    lonInput.addEventListener('change', syncPin);

    screen.querySelector('#use-windsor')?.addEventListener('click', () => {
      this.lat = WINDSOR.lat;
      this.lon = WINDSOR.lon;
      latInput.value = String(this.lat);
      lonInput.value = String(this.lon);
      this.locationSource = 'windsor';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.locationLabel = 'Windsor, MO (default)';
      locationLabel.textContent = this.locationLabel;
    });

    screen.querySelector('#use-gps')?.addEventListener('click', () => {
      this.openGpsConsent();
    });

    screen.querySelector('#menu-settings')?.addEventListener('click', () => {
      this.openSettings('menu');
    });

    const start = screen.querySelector('#start') as HTMLButtonElement;
    start.type = 'button';
    // Never `disabled`: a disabled button swallows the tap and looks broken.
    // `startReady` + aria-disabled keep the click alive for visible feedback.
    start.disabled = false;
    start.setAttribute('aria-disabled', 'true');
    start.classList.add('waiting');
    start.title = 'Still loading…';
    start.style.touchAction = 'manipulation';
    start.style.minHeight = '48px';
    start.style.minWidth = '140px';
    start.addEventListener('click', () => {
      if (!this.startReady || !this.onStart) {
        this.toast('Surveying the airfield', 'Take off unlocks in a moment — hang on');
        return;
      }
      const enableTilt = window.matchMedia('(hover: none), (pointer: coarse)').matches;
      if (enableTilt) this.onArmMobile?.();
      const choice: MenuChoice = {
        difficulty: this.difficulty,
        mode: this.mode,
        lat: this.coordinate(latInput, Number.isFinite(this.lat) ? this.lat : WINDSOR.lat, -85, 85),
        lon: this.coordinate(lonInput, Number.isFinite(this.lon) ? this.lon : WINDSOR.lon, -180, 180),
        enableTilt,
        source: this.locationSource,
        gpsAccuracy: this.gpsAccuracy,
        gpsAltitude: this.locationSource === 'gps' ? this.gpsAltitude : null,
        gpsAltitudeAccuracy: this.locationSource === 'gps' ? this.gpsAltitudeAccuracy : null,
        settings: cloneSettings(this.settings),
      };
      this.pendingChoice = choice;
      // Briefing is shown by the caller via showBriefing after building the spec.
      this.onStart(choice);
    });

    return screen;
  }

  private buildConsent(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen modal-screen hidden';
    screen.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="gps-consent-title">
        <div class="eyebrow">Location</div>
        <h1 class="title" id="gps-consent-title">Use your location?</h1>
        <p class="subtitle">We centre a playable GPS cell on your position. Raw coordinates stay on this device — peers only see relative ENU metres inside the cell.</p>
        <ul class="consent-list">
          <li>One-shot read when you tap Allow (not continuous tracking).</li>
          <li>Cell locks for the sortie so jitter does not rebuild the world.</li>
          <li>If GPS is denied or inaccurate, pin Windsor or enter coordinates.</li>
        </ul>
        <div class="btn-row">
          <button class="btn" type="button" data-consent="allow">Allow GPS</button>
          <button class="btn ghost" type="button" data-consent="pin">Pin instead</button>
          <button class="btn ghost" type="button" data-consent="windsor">Use Windsor</button>
        </div>
      </div>
    `;
    this.root.appendChild(screen);
    screen.querySelector('[data-consent="allow"]')?.addEventListener('click', () => {
      this.hideConsent();
      this.requestGps();
    });
    screen.querySelector('[data-consent="pin"]')?.addEventListener('click', () => {
      this.hideConsent();
      this.locationSource = 'pin';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.setLocationFields(this.lat, this.lon, `Pinned ${this.lat.toFixed(4)}, ${this.lon.toFixed(4)}`);
      this.toast('Pin a location', 'Edit lat/lon or keep the current pin');
      (this.menu.querySelector('#lat') as HTMLInputElement | null)?.focus();
    });
    screen.querySelector('[data-consent="windsor"]')?.addEventListener('click', () => {
      this.hideConsent();
      this.locationSource = 'windsor';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.setLocationFields(WINDSOR.lat, WINDSOR.lon, 'Windsor, MO (default)');
    });
    return screen;
  }

  private buildBriefing(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen modal-screen hidden';
    screen.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="briefing-title">
        <div class="eyebrow">Briefing</div>
        <h1 class="title" id="briefing-title">Sortie</h1>
        <p class="subtitle" id="briefing-place"></p>
        <div class="briefing-meta" id="briefing-meta"></div>
        <p class="note" id="briefing-note">Cell locks at takeoff. Surroundings stream while you fly.</p>
        <div class="btn-row">
          <button class="btn" type="button" data-brief="go">Begin sortie</button>
          <button class="btn ghost" type="button" data-brief="back">Back</button>
        </div>
      </div>
    `;
    this.root.appendChild(screen);
    return screen;
  }

  private buildSettingsScreen(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen modal-screen hidden';
    screen.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div class="eyebrow">Shell</div>
        <h1 class="title" id="settings-title">Settings</h1>
        <p class="subtitle">Changes apply immediately</p>
        <div class="settings-grid">
          <label class="toggle"><input type="checkbox" data-set="invertY" /> Invert pitch</label>
          <label class="toggle"><input type="checkbox" data-set="vibration" /> Vibration</label>
          <label class="toggle"><input type="checkbox" data-set="assist-stabilize" /> Stabilize assist</label>
          <label class="toggle"><input type="checkbox" data-set="assist-flare" /> Flare assist</label>
          <label class="toggle"><input type="checkbox" data-set="assist-aim" /> Aim assist</label>
          <label class="toggle"><input type="checkbox" data-set="assist-unjam" /> Auto-unjam</label>
          <label class="toggle"><input type="checkbox" data-set="dataSaver" /> Data saver</label>
        </div>
        <div class="field-row" style="margin-top:14px">
          <div class="field">
            <label for="set-sensitivity">Sensitivity <span data-set-label="sensitivity">1.00</span></label>
            <input id="set-sensitivity" type="range" min="0.5" max="1.5" step="0.05" data-set="sensitivity" />
          </div>
          <div class="field">
            <label for="set-volume">Volume <span data-set-label="volume">80%</span></label>
            <input id="set-volume" type="range" min="0" max="1" step="0.05" data-set="volume" />
          </div>
          <div class="field">
            <label for="set-quality">Quality <span data-set-label="quality">Auto</span></label>
            <select id="set-quality" data-set="quality">
              <option value="auto">Auto (FPS)</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </div>
        </div>
        <p class="note" style="margin-top:10px">Data saver shrinks NAIP/DEM tiles and skips finest LOD. Auto steps pixel ratio / shadows with FPS. Tile cache soft-caps ~96&nbsp;MiB (~40&nbsp;MiB with data saver); session bandwidth soft-caps finer LODs first.</p>
        <p class="map-credit">${MAP_ATTRIBUTION}</p>
        <div class="btn-row">
          <button class="btn" type="button" data-set-action="done">Done</button>
          <button class="btn ghost" type="button" data-set-action="reset">Reset</button>
        </div>
      </div>
    `;
    this.root.appendChild(screen);
    screen.querySelector('[data-set-action="done"]')?.addEventListener('click', () => this.closeSettings());
    screen.querySelector('[data-set-action="reset"]')?.addEventListener('click', () => {
      this.settings = cloneSettings(DEFAULT_SETTINGS);
      this.syncSettingsForm();
      this.emitSettings();
    });
    screen.querySelectorAll<HTMLInputElement>('[data-set]').forEach((input) => {
      input.addEventListener('change', () => this.readSettingsForm());
      input.addEventListener('input', () => this.readSettingsForm());
    });
    return screen;
  }

  private openGpsConsent(): void {
    this.consent.classList.remove('hidden');
    this.focusDialog(this.consent, '[data-consent="allow"]');
  }

  private hideConsent(): void {
    this.consent.classList.add('hidden');
    (this.menu.querySelector('#use-gps') as HTMLButtonElement | null)?.focus();
  }

  private requestGps(): void {
    const locationLabel = this.menu.querySelector('#location-label') as HTMLElement;
    locationLabel.textContent = 'Locating…';
    if (!window.isSecureContext) {
      locationLabel.textContent = 'GPS needs HTTPS — pin a location or open over HTTPS';
      this.toast('GPS needs HTTPS', 'Pin Windsor or enter coordinates');
      return;
    }
    if (!navigator.geolocation) {
      locationLabel.textContent = 'GPS unavailable — pin a location';
      this.toast('GPS unavailable', 'Pin a location instead');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const accuracy = pos.coords.accuracy || 0;
        this.lat = pos.coords.latitude;
        this.lon = pos.coords.longitude;
        this.locationSource = 'gps';
        this.gpsAccuracy = accuracy;
        const alt = pos.coords.altitude;
        this.gpsAltitude = alt != null && Number.isFinite(alt) ? alt : null;
        const altAcc = pos.coords.altitudeAccuracy;
        this.gpsAltitudeAccuracy = altAcc != null && Number.isFinite(altAcc) ? altAcc : null;
        const altNote = this.gpsAltitude != null ? ` · alt ${Math.round(this.gpsAltitude)} m` : '';
        const label = `GPS ±${Math.round(accuracy)} m${altNote}`;
        this.setLocationFields(this.lat, this.lon, label);
        if (accuracy > 120) {
          this.toast('GPS is coarse', `±${Math.round(accuracy)} m — confirm or pin instead`);
          this.openAccuracyConfirm(accuracy);
        }
      },
      (err) => {
        locationLabel.textContent = 'GPS denied — pin a location';
        this.toast('GPS denied', err.message || 'Pin Windsor or enter coordinates');
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30_000 },
    );
  }

  private openAccuracyConfirm(accuracy: number): void {
    const existing = document.getElementById('gps-accuracy');
    existing?.remove();
    const screen = document.createElement('div');
    screen.id = 'gps-accuracy';
    screen.className = 'screen modal-screen';
    screen.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="gps-acc-title">
        <div class="eyebrow">Accuracy</div>
        <h1 class="title" id="gps-acc-title">GPS is approximate</h1>
        <p class="subtitle">Reported accuracy ±${Math.round(accuracy)} m. The cell still locks, but the strip may sit off your real surroundings.</p>
        <div class="btn-row">
          <button class="btn" type="button" data-acc="ok">Use this fix</button>
          <button class="btn ghost" type="button" data-acc="pin">Pin instead</button>
          <button class="btn ghost" type="button" data-acc="windsor">Windsor</button>
        </div>
      </div>
    `;
    this.root.appendChild(screen);
    this.focusDialog(screen, '[data-acc="ok"]');
    screen.querySelector('[data-acc="ok"]')?.addEventListener('click', () => screen.remove());
    screen.querySelector('[data-acc="pin"]')?.addEventListener('click', () => {
      screen.remove();
      this.locationSource = 'pin';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.setLocationFields(this.lat, this.lon, `Pinned ${this.lat.toFixed(4)}, ${this.lon.toFixed(4)}`);
    });
    screen.querySelector('[data-acc="windsor"]')?.addEventListener('click', () => {
      screen.remove();
      this.locationSource = 'windsor';
      this.gpsAccuracy = null;
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      this.setLocationFields(WINDSOR.lat, WINDSOR.lon, 'Windsor, MO (default)');
    });
  }

  /** Briefing panel before world load / takeoff. */
  showBriefing(
    data: BriefingData,
    onGo: () => void,
    onBack: () => void,
  ): void {
    this.hideMenu();
    this.briefing.classList.remove('hidden');
    const title = this.briefing.querySelector('#briefing-title') as HTMLElement;
    const place = this.briefing.querySelector('#briefing-place') as HTMLElement;
    const meta = this.briefing.querySelector('#briefing-meta') as HTMLElement;
    const note = this.briefing.querySelector('#briefing-note') as HTMLElement;
    const modeLabel = data.spec.mode === 'shared'
      ? 'Shared airspace'
      : data.spec.mode === 'sortie'
        ? 'Combat sortie'
        : data.spec.mode === 'takeoff'
          ? 'Takeoff practice'
          : 'Landing practice';
    title.textContent = modeLabel;
    place.textContent = `Over ${data.spec.placeLabel}`;
    meta.innerHTML = `
      <div class="stat"><div class="k">Cell</div><div class="v mono">${data.spec.cellId}</div></div>
      <div class="stat"><div class="k">Difficulty</div><div class="v">${data.difficulty}</div></div>
      <div class="stat"><div class="k">Pilots</div><div class="v">${data.pilotsLabel}</div></div>
      <div class="stat"><div class="k">Origin</div><div class="v mono">${data.spec.origin.lat.toFixed(4)}, ${data.spec.origin.lon.toFixed(4)}</div></div>
      <div class="stat"><div class="k">Tiles</div><div class="v mono">tm${data.spec.tileManifestVersion} · ${data.spec.stripRule} strip</div></div>
    `;
    const sharedNote = data.spec.mode === 'shared' || data.spec.mode === 'sortie'
      ? 'Nearby pilots in this GPS cell auto-match (FIGHT ON). Shared strip + tile manifest so hills align. LOD0 height required before takeoff. '
      : '';
    note.textContent = data.spec.source === 'gps' && data.spec.gpsAccuracy != null
      ? `${sharedNote}GPS ±${Math.round(data.spec.gpsAccuracy)} m · denser USGS 3DEP height (~2 m near strip) · cell locks at takeoff. ${MAP_ATTRIBUTION}.`
      : `${sharedNote}Cell locks at takeoff. Surroundings stream while you fly. ${MAP_ATTRIBUTION}.`;
    const go = this.briefing.querySelector('[data-brief="go"]') as HTMLButtonElement;
    const back = this.briefing.querySelector('[data-brief="back"]') as HTMLButtonElement;
    const goClone = go.cloneNode(true) as HTMLButtonElement;
    const backClone = back.cloneNode(true) as HTMLButtonElement;
    go.replaceWith(goClone);
    back.replaceWith(backClone);
    goClone.addEventListener('click', () => {
      this.briefing.classList.add('hidden');
      onGo();
    });
    backClone.addEventListener('click', () => {
      this.briefing.classList.add('hidden');
      onBack();
    });
    this.focusDialog(this.briefing, '[data-brief="go"]');
  }

  hideBriefing(): void {
    this.briefing.classList.add('hidden');
  }

  private openSettings(from: 'menu' | 'pause'): void {
    this.settingsScreen.dataset.from = from;
    this.syncSettingsForm();
    this.settingsScreen.classList.remove('hidden');
    if (from === 'pause') this.pauseScreen.classList.add('hidden');
    this.focusDialog(this.settingsScreen, '[data-set="invertY"]');
  }

  closeSettings(): void {
    const from = this.settingsScreen.dataset.from;
    this.settingsScreen.classList.add('hidden');
    if (from === 'pause') {
      this.pauseScreen.classList.remove('hidden');
      this.focusDialog(this.pauseScreen, '[data-flight="resume"]');
      return;
    }
    (this.menu.querySelector('#menu-settings') as HTMLButtonElement | null)?.focus();
  }

  /** Move keyboard focus into a newly shown dialog without scrolling the canvas. */
  private focusDialog(root: HTMLElement, selector: string): void {
    queueMicrotask(() => {
      root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    });
  }

  private syncSettingsForm(): void {
    const s = this.settings;
    const q = (sel: string) => this.settingsScreen.querySelector<HTMLInputElement>(sel);
    const invert = q('[data-set="invertY"]');
    const vib = q('[data-set="vibration"]');
    const stab = q('[data-set="assist-stabilize"]');
    const flare = q('[data-set="assist-flare"]');
    const aim = q('[data-set="assist-aim"]');
    const unjam = q('[data-set="assist-unjam"]');
    const saver = q('[data-set="dataSaver"]');
    const sens = q('[data-set="sensitivity"]');
    const vol = q('[data-set="volume"]');
    const quality = this.settingsScreen.querySelector<HTMLSelectElement>('[data-set="quality"]');
    if (invert) invert.checked = s.invertY;
    if (vib) vib.checked = s.vibration;
    if (stab) stab.checked = s.assists.stabilize;
    if (flare) flare.checked = s.assists.flare;
    if (aim) aim.checked = s.assists.aim;
    if (unjam) unjam.checked = s.assists.autoUnjam;
    if (saver) saver.checked = s.dataSaver;
    if (sens) sens.value = String(s.sensitivity);
    if (vol) vol.value = String(s.volume);
    if (quality) quality.value = s.quality;
    const sensLabel = this.settingsScreen.querySelector('[data-set-label="sensitivity"]');
    const volLabel = this.settingsScreen.querySelector('[data-set-label="volume"]');
    const qualityLabel = this.settingsScreen.querySelector('[data-set-label="quality"]');
    if (sensLabel) sensLabel.textContent = s.sensitivity.toFixed(2);
    if (volLabel) volLabel.textContent = `${Math.round(s.volume * 100)}%`;
    if (qualityLabel) qualityLabel.textContent = qualityLabelText(s.quality);
  }

  private readSettingsForm(): void {
    const q = (sel: string) => this.settingsScreen.querySelector<HTMLInputElement>(sel);
    const qualityEl = this.settingsScreen.querySelector<HTMLSelectElement>('[data-set="quality"]');
    const qualityRaw = qualityEl?.value ?? 'auto';
    const quality = qualityRaw === 'low' || qualityRaw === 'medium' || qualityRaw === 'high' || qualityRaw === 'auto'
      ? qualityRaw
      : 'auto';
    this.settings = {
      invertY: !!q('[data-set="invertY"]')?.checked,
      vibration: !!q('[data-set="vibration"]')?.checked,
      sensitivity: Number(q('[data-set="sensitivity"]')?.value ?? 1),
      volume: Number(q('[data-set="volume"]')?.value ?? 0.8),
      quality,
      dataSaver: !!q('[data-set="dataSaver"]')?.checked,
      assists: {
        stabilize: !!q('[data-set="assist-stabilize"]')?.checked,
        flare: !!q('[data-set="assist-flare"]')?.checked,
        aim: !!q('[data-set="assist-aim"]')?.checked,
        autoUnjam: !!q('[data-set="assist-unjam"]')?.checked,
      },
    };
    const sensLabel = this.settingsScreen.querySelector('[data-set-label="sensitivity"]');
    const volLabel = this.settingsScreen.querySelector('[data-set-label="volume"]');
    const qualityLabel = this.settingsScreen.querySelector('[data-set-label="quality"]');
    if (sensLabel) sensLabel.textContent = this.settings.sensitivity.toFixed(2);
    if (volLabel) volLabel.textContent = `${Math.round(this.settings.volume * 100)}%`;
    if (qualityLabel) qualityLabel.textContent = qualityLabelText(this.settings.quality);
    this.emitSettings();
  }

  private emitSettings(): void {
    saveSettings(this.settings);
    this.onSettingsChanged?.(cloneSettings(this.settings));
  }

  /**
   * Read a coordinate field, repairing an empty / out-of-range value instead of
   * returning early — an invalid field must never make Take off do nothing.
   */
  private coordinate(input: HTMLInputElement, fallback: number, min: number, max: number): number {
    const value = input.valueAsNumber;
    if (Number.isFinite(value) && value >= min && value <= max) return value;
    input.value = fallback.toFixed(5);
    this.toast('Coordinates restored', `Using ${fallback.toFixed(4)}`);
    return fallback;
  }

  /** Enable Take off once boot has wired the launch callback. */
  setStartEnabled(enabled: boolean): void {
    const start = this.menu.querySelector('#start') as HTMLButtonElement | null;
    if (!start) return;
    this.startReady = enabled;
    start.disabled = false;
    start.setAttribute('aria-disabled', String(!enabled));
    start.classList.toggle('waiting', !enabled);
    start.title = enabled ? 'Start the sortie' : 'Still loading…';
  }

  private buildHud(): HTMLElement {
    const hud = document.createElement('div');
    hud.id = 'hud';
    hud.innerHTML = `
      <div class="hud-corner hud-tl">
        <div class="hud-label">Altitude</div>
        <div class="hud-value" id="hud-alt">0 m</div>
        <div class="hud-label" style="margin-top:8px">Speed</div>
        <div class="hud-value" id="hud-speed">0 km/h</div>
      </div>
      <div class="hud-corner hud-tr">
        <div class="hud-label" id="hud-phase-label">Sortie</div>
        <div class="hud-value hud-phase" id="hud-phase">—</div>
        <div class="hud-label" style="margin-top:8px">Target</div>
        <div class="hud-value hud-range" id="hud-range">SKY CLEAR</div>
        <div class="hud-label" style="margin-top:8px" id="hud-score-label">Victories · Accuracy</div>
        <div class="hud-value" id="hud-enemies">0 · —</div>
        <div class="hud-scoreboard hidden" id="hud-scoreboard" aria-live="polite"></div>
      </div>
      <div class="hud-corner hud-bl">
        <div class="hud-label">Throttle</div>
        <div class="hud-bar" id="hud-throttle-bar"><span></span></div>
        <div class="hud-label" style="margin-top:8px">Ammo</div>
        <div class="hud-value" id="hud-ammo">0</div>
        <div class="hud-value guns-status hidden" id="hud-guns"></div>
      </div>
      <div class="hud-corner hud-br">
        <div class="hud-label">Health</div>
        <div class="hud-bar red" id="hud-health-bar"><span></span></div>
        <div class="hud-label" style="margin-top:8px">Heading</div>
        <div class="hud-value" id="hud-heading">0°</div>
      </div>
      <div id="guidance" class="guidance hidden"></div>
      <div id="lead-cue" hidden aria-hidden="true"></div>
      <div id="crosshair"><span class="ring"></span><span class="dot"></span></div>
      <div id="map-credit" class="map-credit hud-credit" aria-label="Map attribution">${MAP_ATTRIBUTION}</div>
      <div id="hint">Xbox: stick fly · RT fire · LS click / T next target · B unjam · RS click view · Menu pause</div>
      <div id="touch-controls" role="toolbar" aria-label="Flight touch controls">
        <button type="button" class="touch-btn" data-touch="throttle-up" aria-label="Throttle up">THR+</button>
        <button type="button" class="touch-btn" data-touch="throttle-down" aria-label="Throttle down">THR−</button>
        <button type="button" class="touch-btn fire" data-touch="fire" aria-label="Fire guns">FIRE</button>
        <button type="button" class="touch-btn calibrate" data-touch="calibrate" aria-label="Calibrate tilt">LEVEL</button>
        <div class="touch-actions" role="group" aria-label="Flight actions">
          <button type="button" class="touch-btn" data-touch="target" aria-label="Cycle target">TGT</button>
          <button type="button" class="touch-btn" data-touch="view" aria-label="Switch camera">VIEW</button>
          <button type="button" class="touch-btn" data-touch="pause" aria-label="Pause or resume" aria-pressed="false">PAUSE</button>
          <button type="button" class="touch-btn" data-touch="exit" aria-label="Return to menu">EXIT</button>
        </div>
        <div class="touch-stick-pad" aria-hidden="true">
          <span class="touch-stick-knob"></span>
          <span class="touch-stick-label">DRAG</span>
        </div>
        <div class="touch-stick-hint" id="touch-stick-hint">Tilt or drag left · tip toward you = climb · LEVEL · FIRE</div>
      </div>
    `;
    this.root.appendChild(hud);
    this.guidanceEl = hud.querySelector('#guidance');
    return hud;
  }

  /** Show DRAG pad clearly when tilt is denied; soften it when tilt works. */
  setTouchStickMode(mode: 'tilt' | 'drag'): void {
    const pad = this.hud.querySelector('.touch-stick-pad');
    const hint = this.hud.querySelector('#touch-stick-hint') ?? this.hud.querySelector('.touch-stick-hint');
    if (pad) pad.classList.toggle('emphasized', mode === 'drag');
    if (hint) {
      hint.textContent = mode === 'drag'
        ? 'Drag to steer · LEVEL enables motion'
        : 'Tilt to steer · LEVEL recalibrates';
    }
  }

  bindTouchControls(input: {
    setTouchFire: (active: boolean) => void;
    setTouchThrottle: (dir: number) => void;
    calibrateTilt: () => void;
    cycleTarget: () => void;
    view: () => void;
    pause: () => void;
    exit: () => void;
  }): void {
    const root = this.hud.querySelector('#touch-controls')!;
    const hold = (action: string, update: (active: boolean) => void) => {
      const button = root.querySelector<HTMLButtonElement>(`[data-touch="${action}"]`)!;
      let pointer: number | null = null;
      button.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || pointer !== null) return;
        event.preventDefault();
        pointer = event.pointerId;
        try {
          button.setPointerCapture(pointer);
        } catch {
          // Optional; some browsers reject capture. Release still works.
        }
        update(true);
      });
      const release = (event: PointerEvent) => {
        if (event.pointerId !== pointer) return;
        pointer = null;
        update(false);
      };
      button.addEventListener('pointerup', release);
      button.addEventListener('pointercancel', release);
      button.addEventListener('lostpointercapture', release);
    };
    let up = false;
    let down = false;
    hold('fire', input.setTouchFire);
    hold('throttle-up', (active) => {
      up = active;
      input.setTouchThrottle(Number(up) - Number(down));
    });
    hold('throttle-down', (active) => {
      down = active;
      input.setTouchThrottle(Number(up) - Number(down));
    });
    // Drop focus after a tap/click: a focused HUD button would keep keyboard
    // flight keys locked out (or swallow Space) until the pilot clicked away.
    const tap = (action: string, run: () => void) => {
      const button = root.querySelector<HTMLButtonElement>(`[data-touch="${action}"]`);
      button?.addEventListener('click', () => {
        button.blur();
        run();
      });
    };
    tap('calibrate', input.calibrateTilt);
    tap('target', input.cycleTarget);
    tap('view', input.view);
    tap('pause', input.pause);
    tap('exit', input.exit);
  }

  private buildPauseScreen(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen pause-screen hidden';
    screen.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="pause-title">
        <h1 class="title" id="pause-title">Flight paused</h1>
        <div class="btn-row">
          <button class="btn" type="button" data-flight="resume">Resume</button>
          <button class="btn ghost" type="button" data-flight="settings">Settings</button>
          <button class="btn ghost" type="button" data-flight="restart">Restart flight</button>
          <button class="btn ghost" type="button" data-flight="exit">Main menu</button>
        </div>
        <p class="note">Xbox: A or Menu resume · X restart · B main menu<br>
          Keyboard: P resume · R restart · Esc main menu</p>
      </div>
    `;
    this.root.appendChild(screen);
    return screen;
  }

  bindPauseControls(resume: () => void, restart: () => void, exit: () => void): void {
    this.pauseScreen.querySelector('[data-flight="resume"]')?.addEventListener('click', resume);
    this.pauseScreen.querySelector('[data-flight="restart"]')?.addEventListener('click', restart);
    this.pauseScreen.querySelector('[data-flight="exit"]')?.addEventListener('click', exit);
    this.pauseScreen.querySelector('[data-flight="settings"]')?.addEventListener('click', () => {
      this.openSettings('pause');
    });
  }

  setPaused(paused: boolean): void {
    this.pauseScreen.classList.toggle('hidden', !paused);
    this.hud.classList.toggle('paused', paused);
    this.hud.querySelector('[data-touch="pause"]')?.setAttribute('aria-pressed', String(paused));
    if (paused) this.focusDialog(this.pauseScreen, '[data-flight="resume"]');
  }

  private buildDebrief(): HTMLElement {
    const screen = document.createElement('div');
    screen.className = 'screen hidden';
    screen.innerHTML = '<div class="panel"></div>';
    this.root.appendChild(screen);
    return screen;
  }

  private buildToast(): HTMLElement {
    const toast = document.createElement('div');
    toast.id = 'toast';
    this.root.appendChild(toast);
    return toast;
  }

  private buildMarker(): HTMLElement {
    const marker = document.createElement('div');
    marker.className = 'target-marker';
    marker.style.display = 'none';
    marker.innerHTML = [
      '<span class="box" aria-hidden="true">',
      '<i class="edge n"></i><i class="edge e"></i>',
      '<i class="edge s"></i><i class="edge w"></i>',
      '</span>',
      '<span class="bearing" aria-hidden="true"></span>',
      '<span class="dist"></span>',
    ].join('');
    this.root.appendChild(marker);
    return marker;
  }

  /** Cyan off-screen strip cue — Bevy RunwayGlyph::Pointer, no on-screen clutter. */
  private buildRunwayMarker(): HTMLElement {
    const marker = document.createElement('div');
    marker.className = 'runway-marker';
    marker.style.display = 'none';
    marker.setAttribute('aria-hidden', 'true');
    marker.innerHTML = [
      '<span class="bearing" aria-hidden="true"></span>',
      '<span class="dist"></span>',
    ].join('');
    this.root.appendChild(marker);
    return marker;
  }

  private buildFlash(): HTMLElement {
    const flash = document.createElement('div');
    flash.id = 'damage-flash';
    this.root.appendChild(flash);
    return flash;
  }

  setLoading(text: string, progress: number): void {
    this.loading.classList.remove('fatal');
    this.loading.setAttribute('aria-busy', 'true');
    this.loadingText.textContent = text;
    this.loadingBar.style.width = `${Math.round(progress * 100)}%`;
    this.loadingBar.parentElement?.classList.remove('hidden');
  }

  hideLoading(): void {
    this.loading.classList.add('hidden');
    this.loading.setAttribute('aria-busy', 'false');
  }

  showLoading(): void {
    this.loading.classList.remove('hidden', 'fatal');
    this.loading.setAttribute('aria-busy', 'true');
  }

  /**
   * Permanent failure UI — never leave the user on an infinite spinner.
   * Optional Safari CTA for Google / GSA embeds.
   */
  showFatal(
    title: string,
    detail: string,
    opts?: { showOpenSafari?: boolean; onOpenSafari?: () => void },
  ): void {
    this.loading.classList.remove('hidden');
    this.loading.classList.add('fatal');
    this.loading.setAttribute('aria-busy', 'false');
    this.loadingBar.parentElement?.classList.add('hidden');
    this.loadingText.innerHTML = '';
    const head = document.createElement('strong');
    head.textContent = title;
    const body = document.createElement('span');
    body.className = 'fatal-detail';
    body.textContent = detail;
    this.loadingText.append(head, document.createElement('br'), body);

    const inner = this.loading.querySelector('.loading-inner');
    inner?.querySelectorAll('.fatal-actions').forEach((el) => el.remove());
    if (opts?.showOpenSafari) {
      const actions = this.buildSafariActions(() => opts.onOpenSafari?.());
      const tip = document.createElement('p');
      tip.className = 'fatal-tip';
      tip.textContent = 'Or tap ··· / Share → Open in Safari, then paste the link';
      actions.appendChild(tip);
      inner?.appendChild(actions);
    }
  }

  /** Copyable link + Safari button — shared by the fatal card and the banner. */
  private buildSafariActions(onOpen: () => void): HTMLElement {
    const actions = document.createElement('div');
    actions.className = 'fatal-actions';

    const url = pageUrl();
    if (url) {
      const link = document.createElement('code');
      link.className = 'fatal-url';
      link.textContent = url;
      link.addEventListener('click', () => selectNode(link));
      actions.appendChild(link);
    }

    const row = document.createElement('div');
    row.className = 'fatal-buttons';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn compact';
    copy.textContent = 'Copy link';
    copy.addEventListener('click', () => {
      void copyPageUrl().then((ok) => {
        copy.textContent = ok ? 'Link copied' : 'Copy failed';
      });
    });

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn';
    open.textContent = 'Open in Safari';
    open.addEventListener('click', (event) => {
      event.preventDefault();
      void copyPageUrl();
      onOpen();
    });

    row.append(copy, open);
    actions.appendChild(row);
    return actions;
  }

  /** Sticky top banner when running inside Google / other in-app browsers. */
  showSafariBanner(appName: string, onOpen: () => void): void {
    if (document.getElementById('safari-banner')) return;
    const banner = document.createElement('div');
    banner.id = 'safari-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'Open in Safari');

    const copyBlock = document.createElement('div');
    copyBlock.className = 'safari-banner-copy';
    const title = document.createElement('strong');
    title.id = 'safari-banner-title';
    title.textContent = 'Open in Safari to play';
    const explain = document.createElement('span');
    explain.textContent = `${appName}’s browser often blocks 3D and tilt. Copy the link into Safari.`;
    copyBlock.append(title, explain);

    const url = pageUrl();
    if (url) {
      const link = document.createElement('code');
      link.className = 'safari-banner-url';
      link.textContent = url;
      link.addEventListener('click', () => selectNode(link));
      copyBlock.appendChild(link);
    }

    const actions = document.createElement('div');
    actions.className = 'safari-banner-actions';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn compact';
    copy.textContent = 'Copy link';
    copy.addEventListener('click', (event) => {
      event.preventDefault();
      void copyPageUrl().then((ok) => {
        copy.textContent = ok ? 'Link copied' : 'Copy failed';
      });
    });

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn compact';
    open.textContent = 'Open Safari';
    open.addEventListener('click', (event) => {
      event.preventDefault();
      void copyPageUrl();
      onOpen();
    });

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'safari-dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => {
      banner.remove();
      document.documentElement.classList.remove('has-safari-banner');
    });

    actions.append(copy, open);
    banner.append(copyBlock, actions, dismiss);
    document.getElementById('app')?.appendChild(banner);
    document.documentElement.classList.add('has-safari-banner');
  }

  /** Keep menu pin fields in sync after a GPS / fallback resolve. */
  setLocationFields(lat: number, lon: number, label: string): void {
    this.lat = lat;
    this.lon = lon;
    this.locationLabel = label;
    const latInput = this.menu.querySelector('#lat') as HTMLInputElement | null;
    const lonInput = this.menu.querySelector('#lon') as HTMLInputElement | null;
    const locationLabel = this.menu.querySelector('#location-label') as HTMLElement | null;
    if (latInput) latInput.value = lat.toFixed(5);
    if (lonInput) lonInput.value = lon.toFixed(5);
    if (locationLabel) locationLabel.textContent = label;
  }

  showMenu(onStart: (choice: MenuChoice) => void): void {
    this.onStart = onStart;
    this.setStartEnabled(true);
    this.hideBriefing();
    this.hideConsent();
    this.settingsScreen.classList.add('hidden');
    this.menu.classList.remove('hidden');
    this.hud.classList.remove('visible');
    this.debrief.classList.add('hidden');
    this.marker.style.display = 'none';
    this.guidanceEl?.classList.add('hidden');
  }

  setXboxConnected(connected: boolean): void {
    const label = this.menu.querySelector('#menu-pad-status');
    if (label) label.textContent = connected
      ? 'Xbox connected · D-pad choose mode or difficulty · A take off'
      : 'Xbox controller: press any button to connect';
  }

  navigateXbox(modeStep: number, difficultyStep: number, confirm: boolean, back: boolean): void {
    if (!this.debrief.classList.contains('hidden')) {
      if (back) this.debrief.querySelector<HTMLButtonElement>('#menu')?.click();
      else if (confirm) this.debrief.querySelector<HTMLButtonElement>('#again')?.click();
      return;
    }
    if (!this.briefing.classList.contains('hidden')) {
      if (back) this.briefing.querySelector<HTMLButtonElement>('[data-brief="back"]')?.click();
      else if (confirm) this.briefing.querySelector<HTMLButtonElement>('[data-brief="go"]')?.click();
      return;
    }
    if (this.menu.classList.contains('hidden')) return;
    const cards = Array.from(this.menu.querySelectorAll<HTMLElement>('.mode-card'));
    if (modeStep) {
      const selected = cards.findIndex((card) => card.classList.contains('selected'));
      cards[(selected + modeStep + cards.length) % cards.length]?.click();
    }
    const difficulty = this.menu.querySelector<HTMLSelectElement>('#difficulty');
    if (difficulty && difficultyStep) {
      const last = difficulty.options.length - 1;
      difficulty.selectedIndex = Math.max(0, Math.min(last, difficulty.selectedIndex + difficultyStep));
      this.difficulty = difficulty.value as Difficulty;
    }
    if (confirm) this.menu.querySelector<HTMLButtonElement>('#start')?.click();
  }

  /** Wire a sync Take off gesture hook (tilt permission / orientation). */
  onArmMobileControls(handler: () => void): void {
    this.onArmMobile = handler;
  }

  hideMenu(): void {
    this.menu.classList.add('hidden');
  }

  showHud(): void {
    // Start with no focused button so keyboard flight controls work at once.
    (document.activeElement as HTMLElement | null)?.blur?.();
    this.hud.classList.add('visible');
  }

  hideHud(): void {
    this.hud.classList.remove('visible');
    this.marker.style.display = 'none';
    this.runwayMarker.style.display = 'none';
    this.guidanceEl?.classList.add('hidden');
  }

  updateHud(data: HudData): void {
    const els = this.hudRefs;
    setText(els.alt, `${Math.round(data.altitude)} m`);
    setText(els.speed, `${Math.round(data.speed * 3.6)} km/h`);
    setText(els.phase, data.combatPhase ?? '—');
    setText(els.range, data.combatRange ?? 'SKY CLEAR');
    setClass(els.range, 'rtb', data.phase === 'rtb');

    const accuracyText = data.accuracy == null
      ? '—'
      : `${Math.round(data.accuracy * 100)}%`;
    const board = els.board;
    if (data.scores && data.scores.length > 0) {
      setText(els.scoreLabel, 'Score');
      setText(els.enemies, `${data.score}`);
      if (board) {
        setClass(board, 'hidden', false);
        const rows = data.scores.slice(0, 4);
        const key = rows
          .map((row) => `${row.you ? 'YOU' : escapeHud(row.name).slice(0, 10)}:${row.score}`)
          .join('|');
        if (key !== this.scoreboardKey) {
          this.scoreboardKey = key;
          board.innerHTML = rows.map((row) => {
            const tag = row.you ? 'YOU' : escapeHud(row.name).slice(0, 10);
            return `<div class="hud-score-row${row.you ? ' you' : ''}"><span>${tag}</span><span>${row.score}</span></div>`;
          }).join('');
        }
      }
    } else {
      setText(els.scoreLabel, 'Victories · Accuracy');
      setText(els.enemies, `${data.kills} · ${accuracyText}`);
      if (board) {
        setClass(board, 'hidden', true);
        if (this.scoreboardKey !== '') {
          this.scoreboardKey = '';
          board.innerHTML = '';
        }
      }
    }
    setText(els.ammo, `${data.ammo}`);
    setText(els.heading, `${Math.round(((data.heading % 360) + 360) % 360)}°`);

    if (data.gunsStatus) {
      setText(els.guns, data.gunsStatus);
      setClass(els.guns, 'hidden', false);
      setClass(els.guns, 'warn', data.gunsWarn);
    } else {
      setText(els.guns, '');
      setClass(els.guns, 'hidden', true);
      setClass(els.guns, 'warn', false);
    }

    setBarWidth(els.throttleBar, data.throttle);
    setBarWidth(els.healthBar, data.health);

    if (data.guidance) {
      setText(els.guidance, data.guidance);
      setClass(els.guidance, 'hidden', false);
      setClass(els.guidance, 'rtb', data.phase === 'rtb');
    } else {
      setClass(els.guidance, 'hidden', true);
    }

    this.crosshair.hidden = data.aim === null;
    if (data.aim) {
      this.crosshair.style.left = `${data.aim.x}px`;
      this.crosshair.style.top = `${data.aim.y}px`;
    }
    this.leadCue.hidden = data.leadCue === null;
    if (data.leadCue) {
      this.leadCue.style.left = `${data.leadCue.x}px`;
      this.leadCue.style.top = `${data.leadCue.y}px`;
    }
    this.setTarget(data.target);
    this.setRunway(data.runway);
  }

  setTarget(target: HudData['target']): void {
    if (!target) {
      if (this.marker.style.display !== 'none') this.marker.style.display = 'none';
      return;
    }
    if (this.marker.style.display !== 'block') this.marker.style.display = 'block';
    setClass(this.marker, 'offscreen', target.mark === 'arrow');
    setClass(this.marker, 'close', target.mark === 'close');
    setClass(this.marker, 'boxed', target.mark === 'box');
    if (target.bearing !== null) {
      const bearing = `${target.bearing}rad`;
      if (this.marker.style.getPropertyValue('--bearing') !== bearing) {
        this.marker.style.setProperty('--bearing', bearing);
      }
    }
    this.marker.style.left = `${target.x}px`;
    this.marker.style.top = `${target.y}px`;
    setText(this.markerDist, `${Math.round(target.distance)} m`);
  }

  setRunway(runway: HudData['runway']): void {
    if (!runway) {
      if (this.runwayMarker.style.display !== 'none') this.runwayMarker.style.display = 'none';
      return;
    }
    if (this.runwayMarker.style.display !== 'block') this.runwayMarker.style.display = 'block';
    const bearing = `${runway.bearing}rad`;
    if (this.runwayMarker.style.getPropertyValue('--bearing') !== bearing) {
      this.runwayMarker.style.setProperty('--bearing', bearing);
    }
    this.runwayMarker.style.left = `${runway.x}px`;
    this.runwayMarker.style.top = `${runway.y}px`;
    setText(this.runwayDist, `${Math.round(runway.distance)} m`);
  }

  flashHit(): void {
    this.crosshair.classList.add('hit');
    window.clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => this.crosshair.classList.remove('hit'), 140);
  }

  toast(text: string, sub?: string): void {
    this.toastEl.textContent = text;
    if (sub) {
      const detail = document.createElement('small');
      detail.textContent = sub;
      this.toastEl.append(detail);
    }
    this.toastEl.classList.add('show');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), 2800);
  }

  flashDamage(): void {
    this.flash.classList.add('show');
    window.setTimeout(() => this.flash.classList.remove('show'), 180);
  }

  hideDebrief(): void {
    this.debrief.classList.add('hidden');
  }

  /** Result screen, with its two buttons wired to the caller. */
  showDebrief(data: DebriefData, onAgain: () => void, onMenu: () => void): void {
    this.hideHud();
    this.debrief.classList.remove('hidden');
    const panel = this.debrief.querySelector('.panel') as HTMLElement;
    const waveLabel = data.waves > 0 ? `${data.wave}/${data.waves}` : '—';
    // Bevy: landing advice becomes the debrief subtitle when the approach failed.
    const subtitle = data.landingAdvice && !data.won ? data.landingAdvice : data.reason;
    const adviceNote = data.landingAdvice && data.won
      ? `<p class="debrief-advice"><span class="k">Landing</span> ${data.landingAdvice}</p>`
      : '';
    const scoreboard = data.scores && data.scores.length > 0
      ? `<div class="debrief-scoreboard">
          <div class="k">Scoreboard</div>
          ${data.scores.map((row) => `
            <div class="debrief-score-row${row.you ? ' you' : ''}">
              <span>${row.you ? 'You' : escapeHud(row.name)}</span>
              <span>${row.score}</span>
              <span class="muted">${row.kills}K · ${row.hits}H</span>
            </div>
          `).join('')}
        </div>`
      : `<div class="stat"><div class="k">Score</div><div class="v">${data.score}</div></div>`;
    panel.innerHTML = `
      <div class="eyebrow">${data.won ? 'Mission complete' : 'Sortie ended'}</div>
      <h1 class="title">${data.headline}</h1>
      <p class="subtitle">${subtitle}</p>
      ${adviceNote}
      <div class="rule"></div>
      <div class="debrief-stats">
        <div class="stat"><div class="k">Kills</div><div class="v">${data.kills}</div></div>
        <div class="stat"><div class="k">Deaths</div><div class="v">${data.deaths}</div></div>
        <div class="stat"><div class="k">Wave</div><div class="v">${waveLabel}</div></div>
        <div class="stat"><div class="k">Damage</div><div class="v">${Math.round(data.damageTaken)}</div></div>
        <div class="stat"><div class="k">Hits taken</div><div class="v">${data.hitsTaken}</div></div>
        <div class="stat"><div class="k">Hits</div><div class="v">${data.hits}</div></div>
        <div class="stat"><div class="k">Shots</div><div class="v">${data.shots}</div></div>
        <div class="stat"><div class="k">Accuracy</div><div class="v">${Math.round(data.accuracy * 100)}%</div></div>
        <div class="stat"><div class="k">Time</div><div class="v">${formatTime(data.time)}</div></div>
      </div>
      ${scoreboard}
      <p class="pad-note">Xbox: A fly again · B main menu</p>
      <div class="btn-row">
        <button class="btn" id="again">Fly again</button>
        <button class="btn ghost" id="menu">Back to menu</button>
      </div>
    `;
    panel.querySelector('#again')?.addEventListener('click', onAgain);
    panel.querySelector('#menu')?.addEventListener('click', onMenu);
  }
}

function escapeHud(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Tap-to-select for the copyable URL (iOS gives no text selection here). */
function selectNode(el: HTMLElement): void {
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  } catch {
    // Selection is a nicety; the Copy link button still works.
  }
}
