/**
 * Permissions — the JS half of the Android permission / special-access pages.
 *
 * Background wallpaper changes are touched by five different OS switches, and
 * each one lives on its own screen. Android exposes them as different intents,
 * not as one runtime dialog:
 *
 *   通知        POST_NOTIFICATIONS               runtime dialog (API 33+)
 *   电池优化    REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
 *                                              Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
 *   精准闹钟    SCHEDULE_EXACT_ALARM             Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM
 *   自启动      OEM-specific (MIUI / EMUI / …)   no public API → app details page
 *   定位/Wi-Fi  ACCESS_FINE_LOCATION             runtime dialog; needed to read the SSID
 *
 * The Kotlin side (`WallpaperModule`) owns those intents. This module is the
 * only place that touches `NativeModules.WallpaperModule` for permissions, so
 * the screen never has to know which method exists on the currently installed
 * APK:
 *
 *   native method present  → call it, the OS opens the exact page
 *   native method missing  → `Linking.openSettings()` (the app details page),
 *                            which never throws the user out of the app
 *   native method rejects  → same fallback; a broken intent must not crash
 *                            the screen
 *
 * The shipped module also exposes `hasExactAlarmPermission()` /
 * `canScheduleExactAlarms()` (see android/.../WallpaperModule.kt), so the
 * 精准闹钟 pill can be real today. Everything else falls back to the honest
 * answer: `unknown` — the screen renders that as a "去设置" call to action
 * rather than claiming a grant it cannot verify.
 *
 * Status probing is deliberately layered:
 *
 *   1. `getPermissionState()` / `readPermissionState()` / `checkPermissions()`
 *      if the module grows one — a record (or JSON string) of booleans keyed
 *      by permission name.
 *   2. per-permission probes: `PermissionsAndroid.check()` for the runtime
 *      notifications / location grants, `canScheduleExactAlarms()` for the
 *      alarm grant, `isIgnoringBatteryOptimizations()` for the battery
 *      exemption.
 *   3. `unknown`.
 */
import {
  Linking,
  NativeModules,
  PermissionsAndroid,
  Platform,
} from 'react-native';

/** The five switches the Permissions screen lists, in the same order. */
export type PermissionPage =
  | 'notifications'
  | 'battery'
  | 'exactAlarm'
  | 'autostart'
  | 'location';

/**
 * What the app can honestly say about one switch:
 *
 *   granted      the OS answered "yes"
 *   missing      the OS answered "no", and the page can grant it
 *   unknown      no bridge / no query — the row is a pure call to action
 *   notRequired  granted at install time (SET_WALLPAPER, the photo picker)
 */
export type PermissionStatus = 'granted' | 'missing' | 'unknown' | 'notRequired';

/** One status per switch. Never mutated — a query returns a fresh record. */
export type PermissionState = Record<PermissionPage, PermissionStatus>;

/** Before the first query resolves: nothing is known yet. */
export const INITIAL_PERMISSION_STATE: PermissionState = {
  notifications: 'unknown',
  battery: 'unknown',
  exactAlarm: 'unknown',
  autostart: 'unknown',
  location: 'unknown',
};

export type OpenPageResult = {
  /** True when some settings surface was actually put on screen. */
  ok: boolean;
  /**
   * native   — the Kotlin intent started the exact page
   * settings — fell back to `Linking.openSettings()`
   * none     — neither worked (no settings activity on this device)
   */
  via: 'native' | 'settings' | 'none';
  /** The native failure message when `via` is `settings` or `none`. */
  error?: string;
};

export type RequestAllResult = {
  /** True when the request was carried out (not that everything was granted). */
  ok: boolean;
  /** native — `requestAllPermissions()` ran; fallback — no bridge, see below. */
  via: 'native' | 'fallback';
  /** Re-read after the request, so the caller can repaint the pills. */
  state: PermissionState;
  error?: string;
};

/**
 * `WallpaperModule` as this module needs it. Every member is optional on
 * purpose: the screen must work against an APK that predates the permission
 * intents (the fallback is the whole point), and one missing method must never
 * take the others down.
 */
type NativePermissionsModule = {
  openAppSettings?: () => Promise<unknown>;
  openNotificationSettings?: () => Promise<unknown>;
  openBatteryOptimization?: () => Promise<unknown>;
  openExactAlarmSettings?: () => Promise<unknown>;
  requestAllPermissions?: () => Promise<unknown>;
  /** Optional aggregate probes — any one of the three is understood. */
  getPermissionState?: () => Promise<unknown>;
  readPermissionState?: () => Promise<unknown>;
  checkPermissions?: () => Promise<unknown>;
  canScheduleExactAlarms?: () => Promise<boolean>;
  hasExactAlarmPermission?: () => Promise<boolean>;
  isIgnoringBatteryOptimizations?: () => Promise<boolean>;
};

/** Resolved per call: the native proxy is not guaranteed at module scope. */
function nativeModule(): NativePermissionsModule | undefined {
  if (Platform.OS !== 'android') return undefined;
  return NativeModules.WallpaperModule as NativePermissionsModule | undefined;
}

/**
 * The method, but only when it is really callable. A Kotlin module that was
 * not rebuilt yet simply has no such key, and `typeof` is the one check that
 * cannot throw on the bridge proxy.
 */
function nativeMethod<K extends keyof NativePermissionsModule>(
  name: K
): NativePermissionsModule[K] | undefined {
  const module = nativeModule();
  if (!module) return undefined;
  const candidate = module[name];
  return typeof candidate === 'function' ? candidate : undefined;
}

/** `error` from the bridge → a short message, never an empty string. */
function errorText(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (error && typeof error === 'object') {
    const candidate = error as { message?: unknown };
    if (typeof candidate.message === 'string') return candidate.message.trim();
  }
  return '';
}

/* --------------------------------------------------------------- open pages */

/**
 * The app details page — the only settings surface that exists on every
 * Android build. Used as the fallback for every row, and on purpose for the
 * rows whose switch has no dedicated intent at all (自启动, 定位).
 */
async function openSystemSettings(): Promise<OpenPageResult> {
  try {
    await Linking.openSettings();
    return { ok: true, via: 'settings' };
  } catch (error) {
    return {
      ok: false,
      via: 'none',
      error: errorText(error) || '无法打开系统设置',
    };
  }
}

type OpenMethod =
  | 'openAppSettings'
  | 'openNotificationSettings'
  | 'openBatteryOptimization'
  | 'openExactAlarmSettings';

/**
 * Tries the specific native intent first and degrades to the app details page.
 *
 * A resolved `false` means the native side had nothing to start (that is how
 * `openExactAlarmSettings` reports "pre-API 31: exact alarms were never
 * user-controlled"), so it is treated like a missing page instead of a
 * success.
 */
async function openWithFallback(name: OpenMethod): Promise<OpenPageResult> {
  const open = nativeMethod(name);
  if (open) {
    try {
      const result = await open();
      if (result !== false) return { ok: true, via: 'native' };
    } catch {
      // the intent is gone / the OEM renamed it: fall through to the app page
    }
  }
  return openSystemSettings();
}

/** The app details page: 自启动 and 定位/Wi-Fi land here on purpose. */
export function openAppSettings(): Promise<OpenPageResult> {
  return openWithFallback('openAppSettings');
}

/** API 33+ notification permission — the notification settings page. */
export function openNotificationSettings(): Promise<OpenPageResult> {
  return openWithFallback('openNotificationSettings');
}

/** The battery-optimisation exemption dialog / list. */
export function openBatteryOptimization(): Promise<OpenPageResult> {
  return openWithFallback('openBatteryOptimization');
}

/** API 31+ "Alarms & reminders" grant. */
export function openExactAlarmSettings(): Promise<OpenPageResult> {
  return openWithFallback('openExactAlarmSettings');
}

/**
 * Row → page. This is the single mapping the screen relies on, so a row can
 * never silently open the generic app page when a specific one exists.
 */
const PAGE_OPENERS: Record<PermissionPage, () => Promise<OpenPageResult>> = {
  notifications: openNotificationSettings,
  battery: openBatteryOptimization,
  exactAlarm: openExactAlarmSettings,
  autostart: openAppSettings,
  location: openAppSettings,
};

export function openPermissionPage(page: PermissionPage): Promise<OpenPageResult> {
  return PAGE_OPENERS[page]();
}

/* ------------------------------------------------------------- request all */

/**
 * Requests the permissions the OS is allowed to show a dialog for. The native
 * `requestAllPermissions()` does this in one call (POST_NOTIFICATIONS today,
 * plus any runtime permission a later build adds). Without that bridge the
 * notifications dialog can still be requested straight from JS — that is the
 * only grant a dialog can give anyway; the special-access switches are
 * user-toggled pages, so the caller keeps the per-row actions for those.
 *
 * Resolves `undefined` when this platform cannot show the dialog at all.
 */
async function requestRuntimeNotifications(): Promise<boolean | undefined> {
  if (Platform.OS !== 'android') return undefined;
  try {
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
    );
    return result === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return undefined;
  }
}

/**
 * 一键授权: asks the OS for everything it can grant on its own and re-reads
 * the state afterwards, so the caller repaints the pills from one result.
 *
 * A native rejection is reported (`ok: false`) but never throws into the press
 * handler, and the returned state is always freshly queried.
 */
export async function requestAllPermissions(): Promise<RequestAllResult> {
  const request = nativeMethod('requestAllPermissions');
  let ok = true;
  let via: 'native' | 'fallback' = 'native';
  let error: string | undefined;

  if (request) {
    try {
      await request();
    } catch (failure) {
      ok = false;
      error = errorText(failure) || '原生一键授权失败';
    }
  } else {
    via = 'fallback';
    const granted = await requestRuntimeNotifications();
    if (granted === undefined) {
      // no runtime dialog either: the settings page is the only surface left
      const fallback = await openSystemSettings();
      ok = fallback.ok;
      error = fallback.error;
    } else {
      ok = granted;
    }
  }

  const state = await readPermissionState();
  return { ok, via, state, error };
}

/* ----------------------------------------------------------------- status */

/** A plain object payload, or null for anything else (arrays included). */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * The aggregate probe's payload. Accepts the record itself or its JSON form —
 * a Kotlin `WritableMap` arrives as a plain object, but a stored snapshot may
 * well come back as a string.
 */
function nativeStateFrom(payload: unknown): Record<string, unknown> | null {
  if (typeof payload === 'string') {
    try {
      return asRecord(JSON.parse(payload) as unknown);
    } catch {
      return null;
    }
  }
  return asRecord(payload);
}

/**
 * Key spellings a native aggregate probe may use. The first key that carries a
 * usable value wins, so a Kotlin implementation can name the fields the way
 * the Android API does and the screen still fills every pill.
 */
const STATE_KEYS: Record<PermissionPage, readonly string[]> = {
  notifications: ['notifications', 'postNotification', 'POST_NOTIFICATIONS'],
  battery: [
    'battery',
    'batteryOptimization',
    'ignoreBatteryOptimizations',
    'IGNORE_BATTERY_OPTIMIZATIONS',
  ],
  exactAlarm: [
    'exactAlarm',
    'exactAlarms',
    'exactAlarmPermission',
    'canScheduleExactAlarms',
    'SCHEDULE_EXACT_ALARM',
  ],
  autostart: ['autostart', 'autoStart', 'AUTOSTART'],
  location: ['location', 'LOCATION', 'wifi', 'wifiName'],
};

/** One field of the aggregate probe → a status, or undefined when unusable. */
function statusFromState(
  payload: Record<string, unknown>,
  page: PermissionPage
): PermissionStatus | undefined {
  for (const key of STATE_KEYS[page]) {
    const value = payload[key];
    if (typeof value === 'boolean') return value ? 'granted' : 'missing';
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'granted' || normalized === 'true') return 'granted';
      if (normalized === 'denied' || normalized === 'false') return 'missing';
    }
  }
  return undefined;
}

/** The first aggregate probe the module exposes, or null. */
async function readNativeState(): Promise<Record<string, unknown> | null> {
  const names = [
    'getPermissionState',
    'readPermissionState',
    'checkPermissions',
  ] as const;

  for (const name of names) {
    const probe = nativeMethod(name);
    if (!probe) continue;
    try {
      const payload = nativeStateFrom(await probe());
      if (payload) return payload;
    } catch {
      // a broken probe must not stop the next one from answering
    }
  }
  return null;
}

type RuntimePermissionKey =
  | 'POST_NOTIFICATIONS'
  | 'ACCESS_FINE_LOCATION'
  | 'ACCESS_COARSE_LOCATION';

/** `PermissionsAndroid.check()` → boolean, or undefined when unavailable. */
async function checkRuntime(
  key: RuntimePermissionKey
): Promise<boolean | undefined> {
  if (Platform.OS !== 'android') return undefined;
  try {
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS[key]);
  } catch {
    return undefined;
  }
}

/**
 * Per-switch probes for a module that has no aggregate state call. Anything
 * this build cannot read stays undefined → `unknown` → "去设置".
 */
async function probePermission(
  page: PermissionPage
): Promise<PermissionStatus | undefined> {
  switch (page) {
    case 'notifications': {
      const granted = await checkRuntime('POST_NOTIFICATIONS');
      return granted === undefined ? undefined : granted ? 'granted' : 'missing';
    }
    case 'exactAlarm': {
      const probe =
        nativeMethod('canScheduleExactAlarms') ??
        nativeMethod('hasExactAlarmPermission');
      if (!probe) return undefined;
      try {
        return (await probe()) ? 'granted' : 'missing';
      } catch {
        return undefined;
      }
    }
    case 'battery': {
      const probe = nativeMethod('isIgnoringBatteryOptimizations');
      if (!probe) return undefined;
      try {
        return (await probe()) ? 'granted' : 'missing';
      } catch {
        return undefined;
      }
    }
    case 'location': {
      const fine = await checkRuntime('ACCESS_FINE_LOCATION');
      if (fine === undefined) return undefined;
      // Fine or coarse is enough to read the SSID on API 29+.
      if (fine) return 'granted';
      const coarse = await checkRuntime('ACCESS_COARSE_LOCATION');
      if (coarse) return 'granted';
      // A denied location permission is not necessarily grantable here: the
      // manifest does not declare it, so the row stays a call to action.
      return 'unknown';
    }
    case 'autostart':
      // No public API — each OEM hides the toggle in its own settings app.
      return undefined;
  }
}

/**
 * The status of every switch. Never throws: an unreadable switch is `unknown`,
 * which the screen renders as a "去设置" row.
 */
export async function readPermissionState(): Promise<PermissionState> {
  const payload = await readNativeState();
  const state: PermissionState = { ...INITIAL_PERMISSION_STATE };

  for (const page of Object.keys(state) as PermissionPage[]) {
    const fromNative = payload ? statusFromState(payload, page) : undefined;
    if (fromNative) {
      state[page] = fromNative;
      continue;
    }
    const probed = await probePermission(page);
    if (probed) state[page] = probed;
  }

  return state;
}
