const FILES = [
  'engine_loop',
  'wind',
  'guns',
  'hit',
  'hit_confirm',
  'airframe_damage',
  'crash',
  'stall_buffet',
  'touchdown',
  'menu_theme',
  'kill_sting',
] as const;

type SoundName = (typeof FILES)[number];

/** Seconds the menu theme takes to fade in, and to let go when the shell hides. */
const MUSIC_FADE = 1.4;

/** Bevy StallFeedback — pulse on warning / full stall with cooldowns. */
class StallFeedback {
  private cooldown = 0;
  private severe = false;

  tick(dt: number, warning: boolean, stalled: boolean): boolean {
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (!warning && !stalled) {
      if (this.cooldown === 0) this.severe = false;
      return false;
    }
    if (this.cooldown > 0 && (!stalled || this.severe)) return false;
    this.severe = stalled;
    this.cooldown = stalled ? 0.9 : 1.3;
    return true;
  }

  reset(): void {
    this.cooldown = 0;
    this.severe = false;
  }
}

interface RumblePulse {
  strong: number;
  weak: number;
  remaining: number;
}

/** Wraps the native WAV assets in a small WebAudio mixer. */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private buffers = new Map<string, AudioBuffer>();
  private engine: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private wind: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private music: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private startedAt = 0;
  private volume = 0.8;
  private vibration = true;
  private stall = new StallFeedback();
  private rumble: RumblePulse | null = null;
  private pad: Gamepad | null = null;
  private suspendedForHidden = false;

  async init(): Promise<void> {
    if (this.ctx) return;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    this.ctx = new Ctor();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.65 * this.volume;
    this.master.connect(this.ctx.destination);
    document.addEventListener('visibilitychange', this.onVisibility);

    const base = import.meta.env.BASE_URL;
    await Promise.all(
      FILES.map(async (name) => {
        try {
          const response = await fetch(`${base}audio/${name}.wav`);
          if (!response.ok) return;
          const data = await response.arrayBuffer();
          const buffer = await this.ctx!.decodeAudioData(data.slice(0));
          this.buffers.set(name, buffer);
        } catch {
          // A missing cue should never stop the game.
        }
      }),
    );
  }

  resume(): void {
    void this.ctx?.resume().catch(() => {
      // Autoplay policy can reject resume until the next tap.
    });
  }

  /** Keep background tabs silent (menu theme included) and save battery. */
  private onVisibility = (): void => {
    if (!this.ctx) return;
    if (document.hidden) {
      if (this.ctx.state === 'running') {
        this.suspendedForHidden = true;
        void this.ctx.suspend().catch(() => {
          this.suspendedForHidden = false;
        });
      }
      return;
    }
    if (!this.suspendedForHidden) return;
    this.suspendedForHidden = false;
    void this.ctx.resume().catch(() => {
      // The pilot's next tap calls resume() again.
    });
  };

  setMasterVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.master) this.master.gain.value = 0.65 * this.volume;
  }

  setVibration(enabled: boolean): void {
    this.vibration = enabled;
    if (!enabled) this.stopRumble();
  }

  /**
   * The menu theme: the game's only music. Silent in the air by design, so the
   * engine and the wind stay the score.
   */
  startMusic(): void {
    if (!this.ctx || !this.master || this.music) return;
    const buffer = this.buffers.get('menu_theme');
    if (!buffer) return;
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(this.master);
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
    };
    source.start();
    // Ramped, not switched: the shell arrives under the engine note.
    gain.gain.linearRampToValueAtTime(0.5 * this.volume, this.ctx.currentTime + MUSIC_FADE);
    this.music = { source, gain };
  }

  /** Fade the theme out as the wheels leave the ground. */
  stopMusic(fade = MUSIC_FADE): void {
    const music = this.music;
    if (!this.ctx || !music) return;
    this.music = null;
    const now = this.ctx.currentTime;
    music.gain.gain.cancelScheduledValues(now);
    music.gain.gain.setValueAtTime(music.gain.gain.value, now);
    music.gain.gain.linearRampToValueAtTime(0, now + fade);
    music.source.stop(now + fade + 0.05);
  }

  /** Bind the active standard gamepad for rumble pulses. */
  setGamepad(pad: Gamepad | null): void {
    this.pad = pad;
  }

  play(name: SoundName, gain = 1, rate = 1): void {
    if (!this.ctx || !this.master) return;
    const buffer = this.buffers.get(name);
    if (!buffer) return;
    const scaled = gain * this.volume;
    if (scaled <= 0.01) return;
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const node = this.ctx.createGain();
    node.gain.value = scaled;
    source.connect(node).connect(this.master);
    source.onended = () => {
      source.disconnect();
      node.disconnect();
    };
    source.start();
  }

  /**
   * World cue with Bevy-style distance falloff: 1 / (1 + d/90), clamped.
   * `ear` is usually the camera / player position.
   */
  playAt(
    name: SoundName,
    at: { x: number; y: number; z: number },
    ear: { x: number; y: number; z: number },
    gain = 1,
    rate = 1,
  ): void {
    const dx = at.x - ear.x;
    const dy = at.y - ear.y;
    const dz = at.z - ear.z;
    const dist = Math.hypot(dx, dy, dz);
    const falloff = Math.max(0.06, Math.min(1, 1 / (1 + dist / 90)));
    this.play(name, gain * falloff, rate);
  }

  /**
   * Stall warning / buffet with Bevy cooldown discipline.
   * Returns true when a cue fired (for optional rumble).
   */
  tickStall(
    dt: number,
    warning: boolean,
    stalled: boolean,
    airborne: boolean,
  ): boolean {
    if (!airborne) {
      this.stall.reset();
      return false;
    }
    if (!this.stall.tick(dt, warning, stalled)) return false;
    this.play('stall_buffet', stalled ? 0.66 : 0.47, stalled ? 0.86 : 1);
    this.pulseRumble(stalled ? 3 : 2, stalled ? 0.18 : 0.05, stalled ? 0.59 : 0.41, stalled ? 0.32 : 0.24);
    return true;
  }

  /** Priority rumble (higher priority replaces lower). */
  pulseRumble(priority: number, strong: number, weak: number, seconds: number): void {
    if (!this.vibration) return;
    if (this.rumble && (this.rumble as RumblePulse & { priority?: number }).priority! > priority) {
      return;
    }
    this.rumble = { strong, weak, remaining: seconds };
    (this.rumble as RumblePulse & { priority?: number }).priority = priority;
    this.applyRumble();
  }

  /** Advance rumble timers; call once per frame. */
  updateRumble(dt: number): void {
    if (!this.rumble) return;
    this.rumble.remaining -= dt;
    if (this.rumble.remaining <= 0) {
      this.stopRumble();
      return;
    }
    this.applyRumble();
  }

  private applyRumble(): void {
    if (!this.rumble || !this.vibration) return;
    const pad = this.pad ?? Array.from(navigator.getGamepads?.() ?? []).find((g) => g?.mapping === 'standard') ?? null;
    const actuator = (pad as Gamepad & {
      vibrationActuator?: { playEffect: (type: string, opts: object) => Promise<unknown> };
    } | null)?.vibrationActuator;
    if (!actuator?.playEffect) return;
    void actuator.playEffect('dual-rumble', {
      startDelay: 0,
      duration: Math.max(30, Math.min(800, this.rumble.remaining * 1000)),
      weakMagnitude: Math.max(0, Math.min(1, this.rumble.weak)),
      strongMagnitude: Math.max(0, Math.min(1, this.rumble.strong)),
    }).catch(() => {
      // Unsupported effect — ignore.
    });
  }

  private stopRumble(): void {
    this.rumble = null;
  }

  startEngine(): void {
    if (!this.ctx || !this.master || this.engine) return;
    this.startedAt = this.ctx.currentTime;
    const engineBuffer = this.buffers.get('engine_loop');
    if (engineBuffer) {
      const source = this.ctx.createBufferSource();
      source.buffer = engineBuffer;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.18 * this.volume;
      source.connect(gain).connect(this.master);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
      source.start();
      this.engine = { source, gain };
    }
    const windBuffer = this.buffers.get('wind');
    if (windBuffer) {
      const source = this.ctx.createBufferSource();
      source.buffer = windBuffer;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.05 * this.volume;
      source.connect(gain).connect(this.master);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
      source.start();
      this.wind = { source, gain };
    }
  }

  /**
   * Engine + wind follow throttle and airspeed. A damaged engine misses and
   * coughs the way the Bevy mixer does — volume and pitch dip with the sputter.
   */
  setEngine(throttle: number, speed: number, engineHealth = 1): void {
    const t = this.ctx ? this.ctx.currentTime - this.startedAt : 0;
    const rpm = THREE_CLAMP(throttle, 0, 1);
    const damage = THREE_CLAMP(1 - engineHealth, 0, 1);
    let sputter = 0;
    if (damage > 0.08 && rpm > 0.02) {
      const miss = Math.pow(Math.sin(t * (11 + 9 * damage)) * 0.5 + 0.5, 2);
      const cough = Math.pow(Math.abs(Math.sin(t * (23 + 14 * damage))), 3);
      sputter = (miss * 0.55 + cough * 0.45) * damage;
    }

    if (this.engine) {
      const rate = (0.7 + 0.55 * rpm) * (1 - 0.22 * sputter);
      const vol = (0.1 + 0.42 * rpm) * (1 - 0.55 * sputter) * this.volume;
      this.engine.source.playbackRate.value = rate;
      this.engine.gain.gain.value = vol;
    }
    if (this.wind) {
      const sn = THREE_CLAMP(speed / 60, 0, 1);
      this.wind.gain.gain.value = (0.04 + 0.38 * sn * sn) * this.volume;
      this.wind.source.playbackRate.value = 0.8 + 0.6 * sn;
    }
  }

  stopEngine(): void {
    try {
      this.engine?.source.stop();
      this.wind?.source.stop();
    } catch {
      // Already stopped.
    }
    this.engine = null;
    this.wind = null;
    this.stall.reset();
    this.stopRumble();
  }
}

function THREE_CLAMP(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
