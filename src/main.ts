import './style.css';
import type * as THREE from 'three';
import { UI } from './ui';
import { Input, XBOX } from './input';
import { AudioEngine } from './audio';
import { GeoOrigin, WINDSOR } from './geo';
import { ElevationField } from './elevation';
import { Battlefield, TerrainRenderer } from './terrain';
import { Game } from './game';
import type { MenuChoice } from './ui';
import { enterFlightOrientation, leaveFlightOrientation } from './orientation';
import { detectInAppBrowser, probeWebGL, showBootFailure, tryOpenInSafari } from './browser';
import { buildBattlefieldSpec, type BattlefieldSpec } from './battlefield-spec';
import { loadSettings } from './settings';
import { configureTileBudget } from './tile-budget';
import { TILE_MANIFEST } from './tile-manifest';

// Windsor, Missouri — the native game's battlefield / safe default.

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: T) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    window.setTimeout(() => done(fallback), ms);
    promise.then(done, () => done(fallback));
  });
}

interface World {
  origin: GeoOrigin;
  elevation: ElevationField;
  battlefield: Battlefield;
  terrain: TerrainRenderer;
}

/** Stand down the inline boot guard (index.html) once the scene is up. */
function markBooted(): void {
  (window as unknown as { __rbsReady?: () => void }).__rbsReady?.();
}

/** Optional PWA shell SW — same-origin shell/assets only; never USGS tiles. */
function registerShellServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  // Avoid SW during Vite HMR; still register under preview / production builds.
  if (import.meta.env.DEV) return;
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
    console.warn('[rbs] shell SW registration skipped', err);
  });
}

async function boot(): Promise<void> {
  const ui = new UI();
  const canvas = document.querySelector('canvas') as HTMLCanvasElement | null;
  if (!canvas) {
    ui.showFatal('Renderer unavailable', 'No canvas element — reload in Safari.');
    return;
  }

  registerShellServiceWorker();

  const inApp = detectInAppBrowser();
  if (inApp.inApp) {
    const label = inApp.name ?? 'This';
    ui.showSafariBanner(label, () => tryOpenInSafari());
    ui.toast('Open in Safari', `${label} often blocks WebGL & motion`);
  }

  const webgl = probeWebGL();
  if (!webgl.ok) {
    console.error('[rbs] WebGL probe failed', webgl.detail);
    ui.showFatal(
      'WebGL unavailable',
      `${webgl.detail}. ${inApp.inApp && inApp.ios
        ? 'Google / in-app browsers on iPhone often block 3D. Open this page in Safari.'
        : 'Try Safari or another browser with WebGL enabled.'}`,
      {
        showOpenSafari: inApp.ios || inApp.inApp,
        onOpenSafari: () => tryOpenInSafari(),
      },
    );
    return;
  }

  const input = new Input();
  input.attach(canvas);
  const audio = new AudioEngine();
  const bootSettings = loadSettings();
  configureTileBudget({ dataSaver: bootSettings.dataSaver });
  input.applySettings({ invertY: bootSettings.invertY, sensitivity: bootSettings.sensitivity });
  audio.setMasterVolume(bootSettings.volume);
  audio.setVibration(bootSettings.vibration);

  let game: Game | null = null;
  let launching = false;
  let lockedSpec: BattlefieldSpec | null = null;
  const mobile = window.matchMedia('(hover: none), (pointer: coarse)').matches;
  let world = await buildWorld(WINDSOR.lat, WINDSOR.lon);
  wireElevation(world);

  ui.onSettings((settings) => {
    configureTileBudget({ dataSaver: settings.dataSaver });
    input.applySettings({ invertY: settings.invertY, sensitivity: settings.sensitivity });
    audio.setMasterVolume(settings.volume);
    audio.setVibration(settings.vibration);
    game?.applySettings(settings);
  });

  const enableMotion = (): void => {
    // iPhone requires this call inside the tap. The sortie can load while the
    // permission dialog is open, regardless of how long the pilot takes.
    void input.enableTilt().then((allowed) => {
      input.calibrateTilt();
      if (game && !allowed) ui.toast('Drag to steer', 'Open in Safari over HTTPS for tilt');
    });
  };
  ui.onArmMobileControls(() => {
    enableMotion();
    void enterFlightOrientation();
  });
  ui.bindTouchControls({
    setTouchFire: (active) => input.setTouchFire(active),
    setTouchThrottle: (dir) => input.setTouchThrottle(dir),
    calibrateTilt: () => {
      if (!input.tiltActive) {
        enableMotion();
        return;
      }
      input.calibrateTilt();
      ui.toast('Tilt calibrated');
    },
    cycleTarget: () => game?.cycleTarget(),
    view: () => game?.toggleView(),
    pause: () => game?.togglePause(),
    exit: () => game?.leave(),
  });
  ui.bindPauseControls(
    () => game?.togglePause(),
    () => game?.restart(),
    () => game?.leave(),
  );
  let showingTilt = false;
  ui.setTouchStickMode('drag');
  if (mobile) window.setInterval(() => {
    if (showingTilt === input.tiltActive) return;
    showingTilt = input.tiltActive;
    ui.setTouchStickMode(showingTilt ? 'tilt' : 'drag');
  }, 200);

  const restoreMenu = (): void => {
    launching = false;
    lockedSpec = null;
    ui.hideLoading();
    ui.hideHud();
    ui.hideBriefing();
    void leaveFlightOrientation();
    audio.startMusic();
    input.resetHeldControls();
    ui.showMenu((next) => {
      void beginLaunch(next);
    });
  };

  const beginLaunch = async (choice: MenuChoice): Promise<void> => {
    if (launching) {
      ui.toast('Already starting', 'Hang on…');
      return;
    }
    const source = choice.mode === 'shared' && choice.source === 'windsor' && choice.lat === WINDSOR.lat
      ? choice.source
      : choice.source;
    const spec = buildBattlefieldSpec({
      lat: choice.lat,
      lon: choice.lon,
      mode: choice.mode,
      source,
      gpsAccuracy: choice.gpsAccuracy,
    });
    // Lock strip pose from the current (or upcoming) world after rebuild.
    lockedSpec = spec;

    const pilotsLabel = choice.mode === 'shared' || choice.mode === 'sortie'
      ? '1–4 pilots · nearby GPS cell auto-match'
      : '1 pilot · practice';

    ui.showBriefing(
      { spec, difficulty: choice.difficulty, pilotsLabel },
      () => {
        void launch(choice, spec);
      },
      () => {
        lockedSpec = null;
        void leaveFlightOrientation();
        ui.showMenu((next) => {
          startLaunch(next);
        });
      },
    );
  };

  // A rejected beginLaunch (bad spec, missing DOM) used to vanish as an
  // unhandled rejection: the menu just sat there. Always restore + explain.
  const startLaunch = (choice: MenuChoice): void => {
    void beginLaunch(choice).catch((error) => {
      console.error('[rbs] launch setup failed', error);
      lockedSpec = null;
      restoreMenu();
      ui.toast('Could not start', error instanceof Error ? error.message : String(error));
    });
  };

  const launch = async (choice: MenuChoice, spec: BattlefieldSpec): Promise<void> => {
    if (launching) {
      ui.toast('Already starting', 'Hang on…');
      return;
    }
    launching = true;
    lockedSpec = spec;

    // Never leave a blank canvas: loading covers the gap until the first frame.
    ui.showLoading();
    ui.setLoading('Preparing sortie…', 0.1);
    ui.hideDebrief();
    ui.hideMenu();
    ui.hideBriefing();
    audio.stopMusic();
    audio.resume();
    input.applySettings({
      invertY: choice.settings.invertY,
      sensitivity: choice.settings.sensitivity,
    });
    audio.setMasterVolume(choice.settings.volume);
    audio.setVibration(choice.settings.vibration);

    try {
      const cell = spec.origin;
      // Sortie also joins the GPS cell, so disable per-device height bias like Shared.
      const sharedCell = choice.mode === 'shared' || choice.mode === 'sortie';
      // Shared cells: no per-device GPS height bias — peers share absolute 3DEP.
      const gpsAlt = !sharedCell && choice.source === 'gps' ? choice.gpsAltitude : null;
      const gpsAltAcc = !sharedCell && choice.source === 'gps' ? choice.gpsAltitudeAccuracy : null;
      const moved = Math.abs(cell.lat - world.origin.lat) > 1e-6
        || Math.abs(cell.lon - world.origin.lon) > 1e-6;
      if (moved) {
        ui.setLoading('Building battlefield…', 0.5);
        // Build the replacement first so a failed rebuild never leaves a disposed world.
        const next = await buildWorld(cell.lat, cell.lon, gpsAlt, gpsAltAcc, spec);
        const previous = world;
        world = next;
        wireElevation(world);
        previous.elevation.onUpdate = null;
        previous.terrain.dispose();
      } else {
        // Same origin: still honor shared-strip pose + bias policy from the locked spec.
        if (sharedCell) world.elevation.setGpsBiasEnabled(false);
        else if (gpsAlt != null) world.elevation.setGpsAltitude(gpsAlt, gpsAltAcc);
      }

      // LOD0 required for GPS/pin cells — block sortie if overview DEM missing.
      if (!world.origin.isWindsor) {
        ui.setLoading('Loading terrain overview…', 0.55);
        const strip = {
          x: spec.stripPose.x,
          z: spec.stripPose.z,
        };
        const ok = await world.elevation.waitLod0(
          strip.x,
          strip.z,
          TILE_MANIFEST.lod0TimeoutMs,
          strip,
        );
        if (!ok) {
          ui.toast(
            'Terrain unavailable',
            'Overview height (LOD0) did not load — check network / USGS and try again.',
          );
          restoreMenu();
          return;
        }
        world.battlefield.syncRunwayElevation();
        const spawn = world.battlefield.startPosition();
        world.elevation.ensureAround(spawn.x, spawn.z, strip);
        world.terrain.update(spawn);
        world.terrain.refresh();
      } else {
        const spawn = world.battlefield.startPosition();
        world.terrain.update(spawn);
      }

      // Strip pose already seed-locked in BattlefieldSpec (shared strip rule).
      lockedSpec = { ...spec };

      ui.setLoading('Spooling the engine…', 0.7);

      game = new Game({
        canvas,
        battlefield: world.battlefield,
        terrain: world.terrain,
        ui,
        audio,
        input,
        difficulty: choice.difficulty,
        mode: choice.mode === 'shared' ? 'shared' : choice.mode,
        settings: choice.settings,
        spec: lockedSpec,
        onExit: () => {
          game = null;
          restoreMenu();
        },
        onRestart: () => {
          game = null;
          input.resetHeldControls();
          if (lockedSpec) void launch({ ...choice, settings: ui.getSettings() }, lockedSpec);
        },
        onRenderError: (error) => {
          console.error('[rbs] render failed', error);
          game = null;
          restoreMenu();
          ui.toast('Flight interrupted', 'Start a new flight to try again');
        },
      });

      ui.setLoading('Loading the Fokker Dr.I.', 0.9);
      await game.start();
      ui.hideLoading();
      launching = false;
    } catch (error) {
      console.error('[rbs] launch failed', error);
      try {
        game?.stop();
      } catch {
        // Ignore double-dispose.
      }
      game = null;
      ui.toast('Could not start the sortie', error instanceof Error ? error.message : String(error));
      restoreMenu();
    }
  };

  // Wire Take off BEFORE slow work so a visible menu can never have a null handler.
  ui.showMenu((choice) => {
    startLaunch(choice);
  });
  ui.setStartEnabled(true);
  ui.showLoading();
  ui.setLoading('Surveying the airfield…', 0.08);

  try {
    const spawn = world.battlefield.startPosition();
    world.elevation.ensureAround(spawn.x, spawn.z, {
      x: world.battlefield.runway.cx,
      z: world.battlefield.runway.cz,
    });
    world.terrain.update(spawn);
  } catch (error) {
    console.error('[rbs] boot terrain failed', error);
    ui.toast('Boot warning', String(error));
  }

  // Don't block Take off on audio decode — warm in the background.
  ui.setLoading('Ready', 1);
  ui.hideLoading();
  ui.setStartEnabled(true);
  markBooted();
  void withTimeout(audio.init(), 8000, undefined)
    .then(() => audio.startMusic())
    .catch((error) => {
    console.warn('[rbs] audio init', error);
  });

  let xboxConnected = false;
  const pollXbox = (): void => {
    requestAnimationFrame(pollXbox);
    const edges = input.pollGamepad();
    if (xboxConnected !== input.xboxConnected) {
      xboxConnected = input.xboxConnected;
      ui.setXboxConnected(xboxConnected);
    }
    if (!edges.length || launching) return;
    const pressed = (index: number) => edges.includes(index);
    if (ui.settingsOpen) {
      if (pressed(XBOX.b)) ui.closeSettings();
      return;
    }
    if (!game || game.debriefVisible) {
      ui.navigateXbox(
        Number(pressed(XBOX.right)) - Number(pressed(XBOX.left)),
        Number(pressed(XBOX.down)) - Number(pressed(XBOX.up)),
        pressed(XBOX.a), pressed(XBOX.b),
      );
      return;
    }
    if (pressed(XBOX.view) || (game.isPaused && pressed(XBOX.b))) {
      game.leave();
    } else if (game.isPaused && pressed(XBOX.x)) {
      game.restart();
    } else if (pressed(XBOX.menu) || (game.isPaused && pressed(XBOX.a))) {
      game.togglePause();
    } else if (pressed(XBOX.rightStick)) {
      game.toggleView();
    } else if (pressed(XBOX.leftStick)) {
      game.cycleTarget();
    }
  };
  requestAnimationFrame(pollXbox);

  window.addEventListener('beforeunload', () => {
    game?.stop();
  });

  (window as unknown as { skies?: unknown }).skies = {
    get terrain() {
      return world.terrain as unknown as THREE.Object3D;
    },
    get game() {
      return game;
    },
    get spec() {
      return lockedSpec;
    },
    /** Console helper: skies.start() */
    start: () => {
      void beginLaunch({
        difficulty: 'pilot',
        mode: 'sortie',
        lat: WINDSOR.lat,
        lon: WINDSOR.lon,
        enableTilt: false,
        source: 'windsor',
        gpsAccuracy: null,
        gpsAltitude: null,
        gpsAltitudeAccuracy: null,
        settings: ui.getSettings(),
      });
    },
  };
}

async function buildWorld(
  lat: number,
  lon: number,
  gpsAltitude: number | null = null,
  gpsAltitudeAccuracy: number | null = null,
  spec: BattlefieldSpec | null = null,
): Promise<World> {
  const origin = new GeoOrigin(lat, lon);
  const elevation = new ElevationField(origin);
  if (spec?.mode === 'shared') {
    elevation.setGpsBiasEnabled(false);
  } else if (!origin.isWindsor && gpsAltitude != null) {
    elevation.setGpsAltitude(gpsAltitude, gpsAltitudeAccuracy);
  }
  await elevation.loadWindsor();
  const battlefield = new Battlefield(
    origin,
    elevation,
    spec?.stripPose ?? null,
    spec?.seed ?? 0,
  );
  const terrain = new TerrainRenderer(battlefield);
  return { origin, elevation, battlefield, terrain };
}

function wireElevation(world: World): void {
  let refreshing = false;
  world.elevation.onUpdate = () => {
    if (refreshing) return;
    refreshing = true;
    requestAnimationFrame(() => {
      refreshing = false;
      if (!world.elevation.onUpdate) return;
      world.battlefield.syncRunwayElevation();
      world.terrain.refresh();
    });
  };
}

void boot().catch((error) => {
  console.error('[rbs] fatal boot', error);
  // Never leave the default “Warming…” overlay up with no way out.
  showBootFailure(error instanceof Error ? error.message : String(error));
});
