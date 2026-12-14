/**
 * Haptics — the native twin of the WebView's `haptic(kind)` helper.
 *
 * The WebView calls `navigator.vibrate()` with four named patterns
 * (src/utils.js HAPTICS) and every tap goes through the same helper, so the
 * native build keeps the same vocabulary — plus `swipe()` and `photo()` for
 * page commits and photo taps — instead of scattering bare
 * `Vibration.vibrate(…)` calls across screens:
 *
 *   tap()      18ms            ordinary button / row press
 *   select()   14ms            card or carousel tick as it settles
 *   swipe()    20ms            a vertical page swipe as it commits
 *   photo()    12ms            a single tap on a photo, not a button
 *   success()  [0,20,40,22]    toggle on, apply, import finished
 *   warn()     [0,30,60,30]    rejected action, limit reached
 *
 * Every entry point is throttled by `THROTTLE_MS`: a burst of presses (a fast
 * carousel scrub, a double tap, a list row and its ripple) collapses into the
 * first tick and the rest are dropped rather than queued. Queuing is what
 * makes haptics feel laggy — a delayed buzz from two gestures ago reads as a
 * random glitch, especially on Android where the pattern array is played
 * through a single timed channel.
 *
 * Fire-and-forget by design: a device without a vibrator, a permission the
 * platform revokes, or a call while the app is backgrounded must never throw
 * into a press handler.
 */
import { Vibration } from 'react-native';

/** Minimum gap between two ticks. Anything faster is dropped, not queued. */
const THROTTLE_MS = 12;

let lastAt = 0;

/**
 * Plays one pattern unless another one fired within the throttle window.
 * `Date.now` is used rather than a timer so a dropped call leaves no pending
 * timeout behind when the screen unmounts mid-gesture.
 */
function play(pattern: number | number[]): void {
  const now = Date.now();
  if (now - lastAt < THROTTLE_MS) return;
  // Set before vibrating: if Vibration throws we still do not want to hammer
  // the dead channel on every following press.
  lastAt = now;
  try {
    Vibration.vibrate(pattern);
  } catch {
    /* no vibrator / disabled by the system — never break the press handler */
  }
}

/** Ordinary button press — clearly felt, still short enough to stay crisp. */
export function tap(): void {
  play(18);
}

/** Card / carousel tick — lighter than `tap`, for motion that repeats. */
export function select(): void {
  play(14);
}

/**
 * A vertical page swipe committed — a touch heavier than a button press, so
 * the page change is felt at the moment it is decided, not a frame later.
 */
export function swipe(): void {
  play(20);
}

/**
 * A single tap on a photo — the lightest tick. The photo is a surface, not a
 * button, so it answers with the smallest buzz instead of a full `tap()`.
 */
export function photo(): void {
  play(12);
}

/** Something completed: toggle on, wallpaper applied, import finished. */
export function success(): void {
  play([0, 20, 40, 22]);
}

/** Something was refused: a limit, a blocked action, a failed write. */
export function warn(): void {
  play([0, 30, 60, 30]);
}
