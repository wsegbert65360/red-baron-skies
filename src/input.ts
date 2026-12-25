import * as THREE from 'three';

export interface InputState {
  pitch: number;
  roll: number;
  yaw: number;
  throttle: number;
  fire: boolean;
  /** B / pad B — clear a gun jam (edge-triggered). */
  unjam: boolean;
  /** Right-stick / look: +x orbit right, +y orbit up (around the plane). */
  lookX: number;
  lookY: number;
}

const THROTTLE_RATE = 0.7;
const TILT_DEADZONE = 0.08;
const TILT_FULL = 28 * Math.PI / 180;
const GRAVITY_FILTER = 0.22;
const PAD_DEADZONE = 0.14;
const PAD_EXPONENT = 1.6;
const PAD_SENSITIVITY = 0.72;
const PAD_SMOOTH = 0.12;
const PAD_THROTTLE_RATE = 0.6;
const PAD_THROTTLE_STEP = 0.1;

// Standard Gamepad API indices for the Xbox layout.
export const XBOX = {
  a: 0, b: 1, x: 2,
  leftBumper: 4, rightBumper: 5, lt: 6, rt: 7,
  view: 8, menu: 9, leftStick: 10, rightStick: 11,
  up: 12, down: 13, left: 14, right: 15,
} as const;

/** Keyboard, pointer-drag, touch pads, Xbox pad, and phone tilt. */
export class Input {
  private keys = new Set<string>();
  private throttle = 0.75;
  private firing = false;
  private touchFire = false;
  private touchThrottle = 0;
  private dragActive = false;
  private dragPointerId: number | null = null;
  private dragStart = new THREE.Vector2();
  private dragNow = new THREE.Vector2();
  private dragPitch = 0;
  private dragRoll = 0;
  private attached = false;
  private pad: Gamepad | null = null;
  private padButtons: boolean[] = [];
  private padStick = new THREE.Vector2();
  private padYaw = 0;
  private padThrottleButtons = { a: false, up: false, down: false };
  private waitForPadARelease = false;
  private unjamPending = false;
  private padBWasDown = false;
  private invertY = false;
  private sensitivity = 1;

  private motionPermission: Promise<boolean> | null = null;
  private motionEnabled = false;
  private gravity = new THREE.Vector3();
  private hasGravity = false;
  private gravitySign = 0;
  private tiltZero: { angle: number; pitch: number; roll: number } | null = null;

  attach(target: HTMLElement): void {
    if (this.attached) return;
    this.attached = true;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    target.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    window.addEventListener('devicemotion', this.onMotion);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.resetHeldControls();
    });
  }

  /** Poll once per display frame, including menus and paused flight. */
  pollGamepad(): number[] {
    let next: Gamepad | null = null;
    if (!document.hidden) {
      try {
        next = Array.from(navigator.getGamepads?.() ?? []).find((pad) => pad?.connected && pad.mapping === 'standard') ?? null;
      } catch {
        // An embedded browser may disable the Gamepad API.
      }
    }
    if (!next || next.index !== this.pad?.index) this.padButtons = [];
    this.pad = next;
    if (!next) return [];

    const pressed = next.buttons.map((button) => triggerValue(button) > 0.5);
    const edges: number[] = [];
    for (let i = 0; i < pressed.length; i++) {
      if (pressed[i] && !this.padButtons[i]) edges.push(i);
    }
    this.padButtons = pressed;
    return edges;
  }

  get xboxConnected(): boolean {
    return this.pad !== null;
  }

  get gamepad(): Gamepad | null {
    return this.pad;
  }

  /** Live shell options — invert pitch and stick/tilt gain. */
  applySettings(opts: { invertY: boolean; sensitivity: number }): void {
    this.invertY = opts.invertY;
    this.sensitivity = THREE.MathUtils.clamp(opts.sensitivity, 0.5, 1.5);
  }

  /** Suppress throttle until the pilot releases A after a menu confirmation. */
  beginFlight(): void {
    this.resetHeldControls();
    this.waitForPadARelease = this.padButtons[XBOX.a] ?? false;
    this.padThrottleButtons = { a: false, up: false, down: false };
  }

  /** Held fire from on-screen button. */
  setTouchFire(active: boolean): void {
    this.touchFire = active;
  }

  /** -1 cut / 0 hold / +1 open from on-screen throttle pads. */
  setTouchThrottle(dir: number): void {
    this.touchThrottle = THREE.MathUtils.clamp(dir, -1, 1);
  }

  /** Snap throttle for practice spawns (takeoff idle / approach power). */
  setThrottle(value: number): void {
    this.throttle = THREE.MathUtils.clamp(value, 0, 1);
  }

  get tiltActive(): boolean {
    return this.motionEnabled && this.hasGravity;
  }

  /** Call directly from a tap, before other asynchronous work. */
  enableTilt(): Promise<boolean> {
    if (!window.isSecureContext || typeof DeviceMotionEvent === 'undefined') {
      return Promise.resolve(false);
    }
    if (this.motionEnabled) return Promise.resolve(true);
    if (this.motionPermission) return this.motionPermission;

    const motion = DeviceMotionEvent as typeof DeviceMotionEvent & {
      requestPermission?: () => Promise<string>;
    };
    try {
      this.motionPermission = (motion.requestPermission?.() ?? Promise.resolve('granted'))
        .then((permission) => {
          this.motionEnabled = permission === 'granted';
          if (this.motionEnabled) this.calibrateTilt();
          return this.motionEnabled;
        }, () => false)
        .finally(() => { this.motionPermission = null; });
      return this.motionPermission;
    } catch {
      return Promise.resolve(false);
    }
  }

  calibrateTilt(): void {
    this.tiltZero = this.hasGravity ? this.readTilt() : null;
  }

  private onMotion = (event: DeviceMotionEvent): void => {
    const g = event.accelerationIncludingGravity;
    if (!g || g.x === null || g.y === null || g.z === null) return;
    const magnitude = Math.hypot(g.x, g.y, g.z);
    if (magnitude < 4 || magnitude > 18 || !Number.isFinite(magnitude)) return;

    // Browser sensor implementations disagree on gravity sign. A tilted phone
    // held screen-up has positive screen-normal support acceleration.
    if (!this.hasGravity) this.gravitySign = g.z < -magnitude * 0.15 ? -1 : 1;
    const sign = this.gravitySign || 1;
    // Low-pass the gravity vector to reject quick hand movements.
    const blend = this.hasGravity ? GRAVITY_FILTER : 1;
    this.gravity.x += (sign * g.x / magnitude - this.gravity.x) * blend;
    this.gravity.y += (sign * g.y / magnitude - this.gravity.y) * blend;
    this.gravity.z += (sign * g.z / magnitude - this.gravity.z) * blend;
    this.hasGravity = true;
  };

  private readTilt(): { angle: number; pitch: number; roll: number } {
    const angle = screenAngle();
    const rotation = angle * Math.PI / 180;
    // Rotate device axes into screen axes for either landscape orientation.
    const { x, y, z } = this.gravity;
    const right = x * Math.cos(rotation) - y * Math.sin(rotation);
    const top = x * Math.sin(rotation) + y * Math.cos(rotation);
    return {
      angle,
      pitch: Math.atan2(top, z),
      roll: -Math.atan2(right, Math.hypot(top, z)),
    };
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target;
    // Typing in a field (coordinates, settings) is never flight input.
    if (target instanceof HTMLElement
      && target.closest('input, select, textarea, [contenteditable]')) return;
    // Space / Enter keep their normal activation for menu, pause and debrief
    // buttons. Flight keys still register, so a focused button cannot lock out
    // WASD / arrows / Shift / Ctrl once the HUD is up.
    if ((event.code === 'Space' || event.code === 'Enter')
      && target instanceof HTMLElement
      && target.closest('button')
      && !target.closest('#hud')) return;
    this.keys.add(event.code);
    if (event.code === 'Space') {
      this.firing = true;
      event.preventDefault();
    }
    if (event.code === 'KeyB') {
      this.unjamPending = true;
      event.preventDefault();
    }
    if (
      event.code === 'KeyW' || event.code === 'KeyS' ||
      event.code === 'KeyA' || event.code === 'KeyD' ||
      event.code.startsWith('Arrow')
    ) {
      event.preventDefault();
    }
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
    if (event.code === 'Space') this.firing = false;
  };

  private onBlur = (): void => this.resetHeldControls();

  resetHeldControls(): void {
    this.keys.clear();
    this.firing = false;
    this.touchFire = false;
    this.touchThrottle = 0;
    this.dragActive = false;
    this.dragPointerId = null;
    this.dragPitch = 0;
    this.dragRoll = 0;
    // A queued B press must not clear a jam after focus loss or pause.
    this.unjamPending = false;
    this.padStick.set(0, 0);
    this.padYaw = 0;
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.dragActive) return;
    // Stick lives on the left half so right-side fire/throttle pads stay free.
    if (event.clientX > window.innerWidth * 0.58) return;
    this.dragActive = true;
    this.dragPointerId = event.pointerId;
    this.dragStart.set(event.clientX, event.clientY);
    this.dragNow.set(event.clientX, event.clientY);
    try {
      (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
    } catch {
      // Optional; some browsers reject capture on the canvas.
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.dragActive) return;
    if (this.dragPointerId !== null && event.pointerId !== this.dragPointerId) return;
    this.dragNow.set(event.clientX, event.clientY);
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (this.dragPointerId !== null && event.pointerId !== this.dragPointerId) return;
    this.dragActive = false;
    this.dragPointerId = null;
    this.dragPitch = 0;
    this.dragRoll = 0;
  };

  sample(dt: number): InputState {
    const k = this.keys;
    // Semantic stick: +noseUp = pull back = climb. Flight model uses the same
    // sign (Bevy: pitch +1 = nose up). Convert once at the end.
    let noseUp = 0;
    let roll = 0;
    let yaw = 0;
    let lookX = 0;
    let lookY = 0;

    // Keyboard fallback: S / ↓ = pull back = climb; W / ↑ = push forward = dive.
    if (k.has('KeyS') || k.has('ArrowDown')) noseUp += 1;
    if (k.has('KeyW') || k.has('ArrowUp')) noseUp -= 1;
    if (k.has('KeyA') || k.has('ArrowLeft')) roll -= 1;
    if (k.has('KeyD') || k.has('ArrowRight')) roll += 1;
    if (k.has('KeyQ')) yaw -= 1;
    if (k.has('KeyE')) yaw += 1;
    // Keyboard orbit assist (optional): [ ] or , .
    if (k.has('BracketLeft') || k.has('Comma')) lookX -= 1;
    if (k.has('BracketRight') || k.has('Period')) lookX += 1;
    if (k.has('PageDown')) lookY -= 1;
    if (k.has('PageUp')) lookY += 1;

    if (k.has('ShiftLeft') || k.has('ShiftRight') || this.touchThrottle > 0) {
      this.throttle = Math.min(1, this.throttle + THROTTLE_RATE * dt);
    }
    if (k.has('ControlLeft') || k.has('ControlRight') || this.touchThrottle < 0) {
      this.throttle = Math.max(0, this.throttle - THROTTLE_RATE * dt);
    }

    if (this.dragActive) {
      const dx = this.dragNow.x - this.dragStart.x;
      const dy = this.dragNow.y - this.dragStart.y;
      const max = Math.min(90, Math.min(window.innerWidth, window.innerHeight) * 0.22);
      this.dragRoll = THREE.MathUtils.clamp(dx / max, -1, 1);
      // Finger/stick up on screen = pull back = nose up.
      this.dragPitch = THREE.MathUtils.clamp(-dy / max, -1, 1);
      roll += this.dragRoll;
      noseUp += this.dragPitch;
    }

    if (this.tiltActive) {
      const tilt = this.readTilt();
      if (!this.tiltZero || this.tiltZero.angle !== tilt.angle) this.tiltZero = tilt;
      if (!this.dragActive) {
        const pitch = tilt.pitch - this.tiltZero.pitch;
        const wrappedPitch = Math.atan2(Math.sin(pitch), Math.cos(pitch));
        noseUp += softAxis(wrappedPitch / TILT_FULL, TILT_DEADZONE);
        roll += softAxis((tilt.roll - this.tiltZero.roll) / TILT_FULL, TILT_DEADZONE);
      }
    }

    let fire = this.firing || this.touchFire;
    let unjam = this.unjamPending;
    this.unjamPending = false;
    const pad = this.pad;
    if (pad) {
      const buttons = this.padButtons;
      const stick = shapeStick(pad.axes[0] ?? 0, pad.axes[1] ?? 0);
      const look = shapeStick(pad.axes[2] ?? 0, pad.axes[3] ?? 0);
      const blend = 1 - Math.exp(-dt / PAD_SMOOTH);
      this.padStick.lerp(stick, blend);
      this.padYaw = THREE.MathUtils.lerp(this.padYaw,
        Number(!!buttons[XBOX.rightBumper]) - Number(!!buttons[XBOX.leftBumper]),
        1 - Math.exp(-dt / 0.22));
      if (!this.dragActive && !this.tiltActive) {
        if (roll === 0) roll = this.padStick.x;
        if (noseUp === 0) noseUp = this.padStick.y;
      }
      if (yaw === 0) yaw = this.padYaw;
      lookX += look.x;
      lookY -= look.y;

      this.waitForPadARelease &&= !!buttons[XBOX.a];
      const a = !this.waitForPadARelease && !!buttons[XBOX.a];
      const up = !!buttons[XBOX.up];
      const down = !!buttons[XBOX.down];
      const lt = triggerValue(pad.buttons[XBOX.lt]);
      const power = up || down ? Number(up) - Number(down) : Number(a) - (lt > 0.12 ? lt : 0);
      let step = 0;
      if (power > 0 && ((a && !this.padThrottleButtons.a) || (up && !this.padThrottleButtons.up))) step = 1;
      if (power < 0 && down && !this.padThrottleButtons.down) step = -1;
      this.throttle = THREE.MathUtils.clamp(
        this.throttle + power * PAD_THROTTLE_RATE * dt + step * PAD_THROTTLE_STEP, 0, 1,
      );
      this.padThrottleButtons = { a, up, down };
      fire ||= triggerValue(pad.buttons[XBOX.rt]) > 0.3;
      const bDown = !!buttons[XBOX.b];
      if (bDown && !this.padBWasDown) unjam = true;
      this.padBWasDown = bDown;
    } else {
      this.padStick.set(0, 0);
      this.padYaw = 0;
      this.padThrottleButtons = { a: false, up: false, down: false };
      this.waitForPadARelease = false;
      this.padBWasDown = false;
    }

    const gain = this.sensitivity;
    let pitch = THREE.MathUtils.clamp(noseUp * gain, -1, 1);
    if (this.invertY) pitch = -pitch;
    return {
      pitch,
      roll: THREE.MathUtils.clamp(roll * gain, -1, 1),
      yaw: THREE.MathUtils.clamp(yaw * gain, -1, 1),
      throttle: this.throttle,
      fire,
      unjam,
      lookX: THREE.MathUtils.clamp(lookX, -1, 1),
      lookY: THREE.MathUtils.clamp(lookY, -1, 1),
    };
  }
}

/** Screen rotation in degrees: 0 / 90 / -90 / 180 / 270. */
function screenAngle(): number {
  const angle = window.orientation ?? screen.orientation?.angle
    ?? (window.innerWidth > window.innerHeight ? 90 : 0);
  return (angle + 360) % 360;
}

function shapeStick(x: number, y: number): THREE.Vector2 {
  const length = Math.hypot(x, y);
  if (length <= PAD_DEADZONE) return new THREE.Vector2();
  const scaled = (Math.min(length, 1) - PAD_DEADZONE) / (1 - PAD_DEADZONE);
  const response = Math.pow(scaled, PAD_EXPONENT) * PAD_SENSITIVITY / length;
  return new THREE.Vector2(x * response, y * response);
}

function triggerValue(button: GamepadButton | undefined): number {
  if (!button) return 0;
  if (typeof button.value === 'number' && button.value > 0) return button.value;
  return button.pressed ? 1 : 0;
}

function softAxis(value: number, deadzone: number): number {
  const v = THREE.MathUtils.clamp(value, -1, 1);
  const mag = Math.abs(v);
  if (mag <= deadzone) return 0;
  const scaled = (mag - deadzone) / (1 - deadzone);
  return Math.sign(v) * THREE.MathUtils.clamp(scaled, 0, 1);
}
