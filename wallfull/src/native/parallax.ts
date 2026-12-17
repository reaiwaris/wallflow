import {
  DeviceEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';

import type { Rule, Wallpaper } from '../store/state';
import { PARALLAX_MAX_LAYERS } from './wallpaper';

/**
 * The 光栅 stack a rule shows: its lock-screen list when that has images,
 * otherwise its home-screen list, resolved to live uris in the user's order.
 *
 * The native `ParallaxWallpaperService` reads at most six layers front-to-back
 * (`PARALLAX_MAX_LAYERS`), so anything past the sixth image is dropped here —
 * the same cap the native `setParallaxWallpaper` validates. Missing wallpapers
 * and duplicate uris are skipped, exactly like the still-image rule builder.
 *
 * The rule detail preview and the "启用光栅壁纸" action both use this so the
 * pictures they show are the pictures that get stored for the live wallpaper.
 */
export function resolveParallaxUris(
  rule: Pick<Rule, 'screens'>,
  wallpapers: readonly Wallpaper[],
): string[] {
  const ids =
    rule.screens.lock.length > 0 ? rule.screens.lock : rule.screens.home;
  const byId = new Map(wallpapers.map(wallpaper => [wallpaper.id, wallpaper] as const));
  const seen = new Set<string>();
  const uris: string[] = [];

  for (const id of ids) {
    const wallpaper = byId.get(id);
    if (!wallpaper) continue;
    const uri = wallpaper.uri.trim();
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    uris.push(uri);
    if (uris.length >= PARALLAX_MAX_LAYERS) break;
  }

  return uris;
}

/**
 * The wallpaper ids behind [resolveParallaxUris], in the same order. The native
 * service uses them to look up each photo's saved framing, so the gyroscope
 * wallpaper shows the composition the user adjusted in the preview.
 */
export function resolveParallaxIds(rule: Pick<Rule, 'screens'>): string[] {
  const ids =
    rule.screens.lock.length > 0 ? rule.screens.lock : rule.screens.home;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= PARALLAX_MAX_LAYERS) break;
  }
  return result;
}

/* --------------------------------------------------- live tilt preview */

/**
 * Device event emitted by the native `ParallaxTiltModule` while the preview
 * screen is mounted. The name is a contract with
 * `ParallaxTiltModule.EVENT_PARALLAX_TILT` in ParallaxWallpaperService.kt.
 */
export const PARALLAX_TILT_EVENT = 'WallflowParallaxTilt';

/**
 * One tilt sample: `progress` is the normalised pager position (`0..count`)
 * the live wallpaper's `ParallaxWallpaperService` keeps. It uses the service's
 * mapping — the same 1.5° dead zone, loop wrap and smoothstep cross-fade — with
 * the preview's 16.5°-per-photo step instead of the wallpaper's 15°, so the
 * preview is 10 % less sensitive than the applied wallpaper. The fractional
 * part is the cross-fade of the current photo into the next one.
 */
export type ParallaxTiltEvent = { progress: number };

type ParallaxTiltModuleType = {
  start?: (count: number) => Promise<unknown> | unknown;
  stop?: () => Promise<unknown> | unknown;
};

const tiltModule = NativeModules.ParallaxTiltModule as
  | ParallaxTiltModuleType
  | undefined;

function settleQuietly(result: unknown): void {
  if (
    result &&
    typeof result === 'object' &&
    typeof (result as { catch?: unknown }).catch === 'function'
  ) {
    try {
      (result as Promise<unknown>).catch(() => {});
    } catch {
      /* an old bridge without a promise: nothing to settle */
    }
  }
}

/**
 * Register the accelerometer for the preview and start the
 * `WallflowParallaxTilt` stream. No-op on iOS / a module that predates the
 * helper, so the screen simply stays on its first photo.
 */
export function startParallaxTiltPreview(count: number): void {
  if (Platform.OS !== 'android') return;
  const bridge = tiltModule;
  if (!bridge || typeof bridge.start !== 'function') return;
  const layers = Math.max(
    1,
    Math.min(PARALLAX_MAX_LAYERS, Math.trunc(count) || 1)
  );
  try {
    settleQuietly(bridge.start(layers));
  } catch {
    /* the preview must still render without the sensor */
  }
}

/** Unregister the preview accelerometer. Safe to call more than once. */
export function stopParallaxTiltPreview(): void {
  if (Platform.OS !== 'android') return;
  const bridge = tiltModule;
  if (!bridge || typeof bridge.stop !== 'function') return;
  try {
    settleQuietly(bridge.stop());
  } catch {
    /* a missing / broken sensor module is never fatal */
  }
}

/**
 * Subscribe to the preview tilt stream. Returns the unsubscribe function; a
 * malformed payload is ignored instead of reaching the screen's renderer.
 */
export function subscribeParallaxTilt(
  handler: (event: ParallaxTiltEvent) => void
): () => void {
  let subscription: { remove: () => void } | null = null;
  try {
    subscription = DeviceEventEmitter.addListener(
      PARALLAX_TILT_EVENT,
      (payload: unknown) => {
        if (typeof payload !== 'object' || payload === null) return;
        const progress = (payload as { progress?: unknown }).progress;
        if (typeof progress !== 'number' || !Number.isFinite(progress)) return;
        try {
          handler({ progress });
        } catch {
          /* one broken listener must not stop the emitter */
        }
      }
    );
  } catch {
    // No emitter (a platform / runtime without device events): nothing to hear.
    return () => {};
  }

  return () => {
    try {
      subscription?.remove();
    } catch {
      /* already removed */
    }
    subscription = null;
  };
}
