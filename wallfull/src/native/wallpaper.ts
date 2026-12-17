import AsyncStorage from '@react-native-async-storage/async-storage';
import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';

export type WallpaperTarget = 'lock' | 'home' | 'both';

/**
 * The device event `WallpaperModule` / `RuleRunner` emit after the **native**
 * engine wrote a wallpaper (a rule fired by an alarm, a screen broadcast or the
 * service tick). It is the same string as
 * `WallpaperModule.EVENT_WALLPAPER_APPLIED` on the Kotlin side.
 */
export const WALLPAPER_APPLIED_EVENT = 'WallflowWallpaperApplied';

/**
 * Payload of one {@link WALLPAPER_APPLIED_EVENT}:
 * `{ ruleId, imageId, target, at }`, with `at` in epoch milliseconds.
 */
export type WallpaperAppliedEvent = {
  ruleId: string;
  imageId: string;
  target: WallpaperTarget;
  at: number;
};

/**
 * The remembered framing of one wallpaper. `x` / `y` are the preview's pan
 * offsets in dp, `scale` the pinch zoom about the frame centre.
 */
export type WallpaperFraming = {
  scale: number;
  x: number;
  y: number;
};

/** What happened when the phone's wallpaper was (not) written. */
export type WallpaperApplyResult = {
  ok: boolean;
  /**
   * The native failure reason, including its error code
   * (e.g. `E_WALLPAPER_SOURCE: 无法读取壁纸（http(s)://）：...`), when `ok` is
   * false. This is the real decode/permission reason, not a generic string.
   */
  error?: string;
};

type WallpaperModuleType = {
  setWallpaper: (
    source: string,
    target: WallpaperTarget,
    scale: number,
    offsetX: number,
    offsetY: number
  ) => Promise<boolean>;
  /**
   * 光栅 live wallpaper — optional on purpose: an APK that predates the engine
   * must be reported as unavailable by {@link setParallaxWallpaper}, never throw
   * into a press handler.
   */
  setParallaxWallpaper?: (urisCsv: string) => Promise<unknown>;
  /** Opens ACTION_CHANGE_LIVE_WALLPAPER for ParallaxWallpaperService. */
  openParallaxPicker?: () => Promise<unknown>;
  /**
   * Stores the live clip AND its still, then asks the OS to bind
   * `WallflowLiveWallpaperService` directly. Two arguments, exactly matching
   * the Kotlin `(videoUri, stillUri)` signature: a one-argument call is an
   * arity crash, not a graceful fallback.
   */
  setLiveWallpaper?: (videoUri: string, stillUri: string) => Promise<unknown>;
  /** Clip-only legacy form; the still is then derived from the clip's poster. */
  setLiveWallpaperVideo?: (uri: string) => Promise<unknown>;
  /** Opens the system live-wallpaper preview / chooser as the fallback. */
  openLiveWallpaperPicker?: () => Promise<unknown>;
  /** Fresh `WallpaperManager.getWallpaperInfo()` check for this app's service. */
  isLiveWallpaperSelected?: () => Promise<unknown>;
};

const native = NativeModules.WallpaperModule as WallpaperModuleType | undefined;

/** preview.js storage/positions.js: one framing record per wallpaper. */
export const POSITION_KEY_PREFIX = 'wallflow:pos:';

/** Untouched framing — the photo exactly as its centre-cover lays it out. */
const DEFAULT_SCALE = 1;
const DEFAULT_OFFSET = 0;

/**
 * Dev builds do not bundle `require()`d images: `Image.resolveAssetSource`
 * returns a Metro asset URL instead (`http://localhost:8081/assets/...`, or
 * `10.0.2.2` for an Android emulator).
 */
const DEV_ASSET_URI =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.0\.2\.2|10\.0\.3\.2)(?::\d+)?\/assets\//i;

/**
 * True for the Metro asset URL that bundled wallpapers resolve to in a dev
 * build. `WallpaperModule.kt` now downloads these, so they must be passed
 * through to the native side untouched.
 */
export function isDevAssetUri(uri: string): boolean {
  return DEV_ASSET_URI.test(uri.trim());
}

/** Last native failure, for callers that only receive the boolean `apply`. */
let lastApplyError: string | null = null;

/** The reason behind the last failed write, or null if it succeeded. */
export function readLastApplyError(): string | null {
  return lastApplyError;
}

/** A finite number, or the untouched-framing fallback. */
function safeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * The uri handed to `WallpaperModule`.
 *
 * Bundled wallpapers are not real files: a release build resolves them to a
 * drawable resource name, other builds to `asset:/...` /
 * `file:///android_asset/...`, and a dev build to Metro's
 * `http://localhost:8081/assets/...`. The native loader handles every one of
 * those (including downloading the http asset), so the only transformation
 * here is trimming surrounding whitespace — dev asset URLs must survive.
 */
function sourceUri(uri: string): string {
  return uri.trim();
}

/** `error` from the bridge → `<code>: <message>`, never an empty string. */
function nativeErrorText(error: unknown): string {
  if (typeof error === 'string') return error.trim();

  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown };
    const reason =
      typeof candidate.message === 'string' ? candidate.message.trim() : '';
    const code =
      typeof candidate.code === 'string' ? candidate.code.trim() : '';
    if (code && reason) return `${code}: ${reason}`;
    if (reason) return reason;
    if (code) return code;
  }

  return '';
}

/** Adds a Metro hint when a dev-served asset could not be downloaded. */
function withDevHint(reason: string, uri: string): string {
  if (!isDevAssetUri(uri)) return reason;
  return `${reason}（开发模式的 Metro 资源，请确认 Metro 服务正在运行且设备可访问）`;
}

/**
 * Writes `source` with the framing the preview showed and reports the native
 * failure reason. `wallpaper.apply` remains the boolean shorthand; entry points
 * that log or toast should use this form so the user sees why a write failed.
 */
export async function applyWallpaperDetailed(
  source: string,
  target: WallpaperTarget = 'both',
  framing?: Partial<WallpaperFraming>
): Promise<WallpaperApplyResult> {
  const uri = sourceUri(source);
  if (!uri) {
    const reason = '壁纸地址为空，无法写入';
    lastApplyError = reason;
    return { ok: false, error: reason };
  }

  if (!native) {
    const reason =
      Platform.OS === 'android'
        ? 'WallpaperModule 未注册（原生模块缺失）'
        : '当前平台不支持写入系统壁纸';
    lastApplyError = reason;
    return { ok: false, error: reason };
  }

  const scale = safeNumber(framing?.scale, DEFAULT_SCALE);
  const offsetX = safeNumber(framing?.x, DEFAULT_OFFSET);
  const offsetY = safeNumber(framing?.y, DEFAULT_OFFSET);

  try {
    const applied = await native.setWallpaper(uri, target, scale, offsetX, offsetY);
    if (!applied) {
      const reason = '原生的 setWallpaper 返回 false（未写入）';
      lastApplyError = reason;
      return { ok: false, error: reason };
    }
    lastApplyError = null;
    return { ok: true };
  } catch (error) {
    // Keep the native message (scheme + decoder/permission detail) instead of
    // collapsing every failure into "写入壁纸失败".
    const reason = nativeErrorText(error) || '原生模块没有返回失败原因';
    lastApplyError = withDevHint(reason, uri);
    return { ok: false, error: lastApplyError };
  }
}

/**
 * Thin wrapper over the Android bridge. Keeping this in one place means the
 * screens never touch NativeModules directly.
 */
export const wallpaper = {
  available: Platform.OS === 'android' && Boolean(native),

  /**
   * Writes `source` with the framing the preview showed. Without a framing the
   * native module centre-covers the photo untouched (1×, no offset).
   *
   * The boolean form is kept for the existing screens; `applyDetailed` (or
   * `readLastApplyError()`) carries the native reason when it returns false.
   */
  async apply(
    source: string,
    target: WallpaperTarget = 'both',
    framing?: Partial<WallpaperFraming>
  ): Promise<boolean> {
    const result = await applyWallpaperDetailed(source, target, framing);
    return result.ok;
  },

  /** Same as `apply`, but resolves the native success/failure reason too. */
  applyDetailed: applyWallpaperDetailed,
};

/* ------------------------------------------------------- live wallpaper */

/**
 * The device event `WallpaperModule` emits when the live-wallpaper picker
 * returns. Same string as `WallpaperModule.EVENT_LIVE_WALLPAPER_SELECTED`.
 *
 * Payload: `{ selected, needsPick, status, component, at }`; `selected` is the
 * fresh `WallpaperManager.getWallpaperInfo()` verdict, so a cancelled picker
 * reports `false` instead of leaving the screen guessing.
 */
export const LIVE_WALLPAPER_SELECTED_EVENT = 'WallflowLiveWallpaperSelected';

/** One parsed {@link LIVE_WALLPAPER_SELECTED_EVENT}. */
export type LiveWallpaperSelectedEvent = {
  selected: boolean;
  needsPick: boolean;
  status: string;
  component: string;
  at: number;
};

/** Whether the installed bridge has the two-argument one-shot setter. */
export function canSetLiveWallpaper(): boolean {
  return Platform.OS === 'android' && typeof native?.setLiveWallpaper === 'function';
}

/** Whether the installed bridge has the clip-only legacy setter. */
export function canSetLiveWallpaperVideo(): boolean {
  return (
    Platform.OS === 'android' &&
    typeof native?.setLiveWallpaperVideo === 'function'
  );
}

/** Whether the installed bridge can open the system live-wallpaper panel. */
export function canOpenLiveWallpaperPicker(): boolean {
  return (
    Platform.OS === 'android' &&
    typeof native?.openLiveWallpaperPicker === 'function'
  );
}

/**
 * Stores the clip and the still, then tries the direct bind. The two arguments
 * mirror the Kotlin signature exactly — keep them in sync or React Native
 * rejects the call on arity before it ever reaches the module.
 *
 * The answer is the native map `{ ok, needsPick, status, ... }`; the caller
 * opens {@link openLiveWallpaperPicker} only when `needsPick` is true.
 */
export async function setLiveWallpaper(
  videoUri: string,
  stillUri: string
): Promise<unknown> {
  const bridge = native;
  if (!bridge || typeof bridge.setLiveWallpaper !== 'function') {
    throw new Error('WallpaperModule.setLiveWallpaper 不可用');
  }
  return bridge.setLiveWallpaper(videoUri.trim(), stillUri.trim());
}

/** Clip-only legacy form: stores the clip, deriving the still from its poster. */
export async function setLiveWallpaperVideo(uri: string): Promise<unknown> {
  const bridge = native;
  if (!bridge || typeof bridge.setLiveWallpaperVideo !== 'function') {
    throw new Error('WallpaperModule.setLiveWallpaperVideo 不可用');
  }
  return bridge.setLiveWallpaperVideo(uri.trim());
}

/**
 * Opens the system live-wallpaper preview (or the chooser) for
 * `WallflowLiveWallpaperService`. The direct bind is retried first natively, so
 * a device that allows it still skips the panel.
 */
export async function openLiveWallpaperPicker(): Promise<unknown> {
  const bridge = native;
  if (!bridge || typeof bridge.openLiveWallpaperPicker !== 'function') {
    throw new Error('WallpaperModule.openLiveWallpaperPicker 不可用');
  }
  return bridge.openLiveWallpaperPicker();
}

/**
 * Whether `WallflowLiveWallpaperService` is the wallpaper the system currently
 * shows. Never rejects: an unreadable / missing native answer is `false`.
 */
export async function isLiveWallpaperSelected(): Promise<boolean> {
  const bridge = native;
  if (!bridge || typeof bridge.isLiveWallpaperSelected !== 'function') {
    return false;
  }
  try {
    return (await bridge.isLiveWallpaperSelected()) === true;
  } catch {
    return false;
  }
}

/** Validate an emitter payload instead of trusting the bridge shape. */
function normalizeLiveWallpaperSelectedEvent(
  payload: unknown
): LiveWallpaperSelectedEvent | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.selected !== 'boolean') return null;
  return {
    selected: record.selected,
    needsPick: record.needsPick === true,
    status: typeof record.status === 'string' ? record.status : '',
    component: typeof record.component === 'string' ? record.component : '',
    at:
      typeof record.at === 'number' && Number.isFinite(record.at)
        ? record.at
        : Date.now(),
  };
}

/**
 * Subscribe to {@link LIVE_WALLPAPER_SELECTED_EVENT} — the native picker-return
 * callback. Returns the unsubscribe function; a handler error is swallowed so
 * one listener cannot take the emitter down.
 */
export function subscribeLiveWallpaperSelected(
  handler: (event: LiveWallpaperSelectedEvent) => void
): () => void {
  let subscription: { remove: () => void } | null = null;
  try {
    subscription = DeviceEventEmitter.addListener(
      LIVE_WALLPAPER_SELECTED_EVENT,
      (payload: unknown) => {
        const event = normalizeLiveWallpaperSelectedEvent(payload);
        if (!event) return;
        try {
          handler(event);
        } catch {
          /* a listener must never take the emitter down */
        }
      }
    );
  } catch {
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

/* ------------------------------------------------------------- 光栅 / parallax */

/**
 * How many images one 光栅 stack holds — `ParallaxWallpaperService.MAX_LAYERS`,
 * the count `WallpaperModule.setParallaxWallpaper` validates. The picker in
 * src/screens/ParallaxScreen.tsx refuses a seventh image for the same reason:
 * the native call would reject with `E_PARALLAX_COUNT`.
 */
export const PARALLAX_MAX_LAYERS = 6;

/** What storing the 光栅 stack achieved. */
export type ParallaxResult = {
  /**
   * The layers are stored in `files/parallax/`. The native resolve is always
   * `ok: true`; `false` here means the bridge is missing or the request was
   * rejected (bad count, unreadable source, no permission, disk failure).
   */
  ok: boolean;
  /**
   * True while the system still shows another wallpaper: the engine is stored
   * but the user has to confirm WallFlow in the live-wallpaper picker
   * ({@link openParallaxPicker}). It is the inverse of the native `selected`,
   * read from `WallpaperManager.getWallpaperInfo()`.
   */
  needsPick: boolean;
};

/** The unavailable answer every failure path resolves. */
const PARALLAX_UNAVAILABLE: ParallaxResult = { ok: false, needsPick: false };

/**
 * The bridge's answer as {@link ParallaxResult}, or null when it cannot be
 * understood. `setParallaxWallpaper` resolves
 * `{ ok, selected, needsPick, count, scope, appliesToBothSurfaces, component }`;
 * only the first three matter here, and `needsPick` is derived from `selected`
 * when an older module omits it.
 */
function normalizeParallaxAnswer(answer: unknown): ParallaxResult | null {
  if (typeof answer === 'boolean') return { ok: answer, needsPick: false };
  if (typeof answer !== 'object' || answer === null) return null;

  const record = answer as {
    ok?: unknown;
    needsPick?: unknown;
    selected?: unknown;
  };
  if (record.ok !== true) return null;

  const needsPick =
    typeof record.needsPick === 'boolean'
      ? record.needsPick
      : record.selected === false;
  return { ok: true, needsPick };
}

/**
 * Stores the 光栅 stack: 1..6 image uris, **front to back** (the first image is
 * the layer shown while the phone is still). Native re-encodes every source to
 * `files/parallax/layer-<n>.jpg`, so a `content://` grant or the dev Metro url
 * dying later does not empty the wallpaper.
 *
 * Never throws and never rejects: a missing method, an empty / oversized list
 * and a native `E_PARALLAX_*` rejection all resolve `{ ok: false }`. The caller
 * then only has to branch on `needsPick` to know whether the system picker still
 * has to be opened.
 */
/**
 * Persists the preview framing (scale + dp offsets) for one wallpaper so the
 * gyroscope wallpaper recomposes its layers with the same composition. Best
 * effort: a missing native method is simply ignored — the AsyncStorage copy is
 * still the source of truth for the preview itself.
 */
export async function saveWallpaperFraming(
  id: string,
  framing: { scale: number; x: number; y: number }
): Promise<boolean> {
  const bridge = native as (typeof native & {
    saveWallpaperFraming?: (
      id: string,
      scale: number,
      x: number,
      y: number
    ) => Promise<unknown>;
  }) | null;
  if (!bridge || typeof bridge.saveWallpaperFraming !== 'function') return false;
  try {
    if (!id) return false;
    await bridge.saveWallpaperFraming(
      id,
      safeNumber(framing.scale, 1),
      safeNumber(framing.x, 0),
      safeNumber(framing.y, 0)
    );
    return true;
  } catch (error) {
    console.warn('[wallflow] saveWallpaperFraming failed', error);
    return false;
  }
}
export async function setParallaxWallpaper(
  uris: string[],
  ids?: string[]
): Promise<ParallaxResult> {
  const sources = uris
    .map((uri) => (typeof uri === 'string' ? uri.trim() : ''))
    .filter((uri) => uri.length > 0);

  if (sources.length === 0 || sources.length > PARALLAX_MAX_LAYERS) {
    return PARALLAX_UNAVAILABLE;
  }

  const bridge = native;
  if (!bridge || typeof bridge.setParallaxWallpaper !== 'function') {
    return PARALLAX_UNAVAILABLE;
  }

  try {
    // A source must not contain a raw comma: the native argument is a CSV. A
    // uri that does is percent-encoded by its own scheme, and `file://` paths
    // from the importer never carry one.
    // Remember which wallpaper each layer came from, so the service can look up
    // its saved framing when it recomposes the layers.
    if (ids && ids.length > 0) {
      const selectionBridge = bridge as typeof bridge & {
        saveParallaxSelection?: (json: string) => Promise<unknown>;
      };
      if (typeof selectionBridge.saveParallaxSelection === 'function') {
        try {
          await selectionBridge.saveParallaxSelection(JSON.stringify(ids));
        } catch (error) {
          console.warn('[wallflow] saveParallaxSelection failed', error);
        }
      }
    }
    const answer = await bridge.setParallaxWallpaper(sources.join(','));
    return normalizeParallaxAnswer(answer) ?? PARALLAX_UNAVAILABLE;
  } catch (error) {
    // The screen shows one generic failure line, so the E_PARALLAX_* code and
    // its message only need to reach the log for a bug report.
    console.warn('[wallflow] setParallaxWallpaper failed', error);
    return PARALLAX_UNAVAILABLE;
  }
}

/**
 * Opens the system's live-wallpaper preview for `ParallaxWallpaperService` —
 * the only public way to actually show it, because Android gives an app no API
 * to bind its own `WallpaperService`.
 *
 * Resolves `true` when the picker was started and `false` when the bridge is
 * missing or the intent could not be opened. Never throws.
 */
export async function openParallaxPicker(): Promise<boolean> {
  const bridge = native;
  if (!bridge || typeof bridge.openParallaxPicker !== 'function') return false;

  try {
    const answer = await bridge.openParallaxPicker();
    if (typeof answer === 'boolean') return answer;
    if (typeof answer === 'object' && answer !== null) {
      const record = answer as { ok?: unknown };
      if (typeof record.ok === 'boolean') return record.ok;
    }
    // No usable payload: the bridge resolved, so the picker was started.
    return true;
  } catch (error) {
    console.warn('[wallflow] openParallaxPicker failed', error);
    return false;
  }
}

/** The framing saved for one wallpaper on this device, or null. */
export async function readSavedFraming(
  wallpaperId: string
): Promise<WallpaperFraming | null> {
  if (!wallpaperId) return null;
  try {
    const raw = await AsyncStorage.getItem(`${POSITION_KEY_PREFIX}${wallpaperId}`);
    if (!raw) return null;
    const decoded: unknown = JSON.parse(raw);
    if (typeof decoded !== 'object' || decoded === null) return null;
    const saved = decoded as Partial<WallpaperFraming>;
    if (
      typeof saved.scale !== 'number' ||
      typeof saved.x !== 'number' ||
      typeof saved.y !== 'number' ||
      !Number.isFinite(saved.scale) ||
      !Number.isFinite(saved.x) ||
      !Number.isFinite(saved.y)
    ) {
      return null;
    }
    return { scale: saved.scale, x: saved.x, y: saved.y };
  } catch {
    return null;
  }
}

/**
 * Applies a wallpaper honouring the framing saved on this device, so the home
 * shuffle, the favourites shuffle and scheduled rules agree with the preview.
 */
export async function applyWithSavedFraming(
  wallpaperId: string,
  uri: string,
  target: WallpaperTarget = 'both'
): Promise<boolean> {
  const framing = await readSavedFraming(wallpaperId);
  return wallpaper.apply(uri, target, framing ?? undefined);
}

/**
 * One native emitter payload → the event contract, or null when it cannot name
 * an image.
 *
 * The bridge is not typed, and a process that was reused after a reload can
 * still hand us a stale shape, so every field is checked here instead of at
 * every call site. An unknown `target` degrades to `both` — exactly what the
 * native writer falls back to — and a missing / non-finite `at` becomes "now",
 * the moment the UI learned about the write.
 */
function normalizeAppliedEvent(payload: unknown): WallpaperAppliedEvent | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const record = payload as Record<string, unknown>;

  const imageId = typeof record.imageId === 'string' ? record.imageId.trim() : '';
  if (!imageId) return null;

  const ruleId = typeof record.ruleId === 'string' ? record.ruleId.trim() : '';
  const target: WallpaperTarget =
    record.target === 'lock' || record.target === 'home' ? record.target : 'both';
  const at =
    typeof record.at === 'number' && Number.isFinite(record.at) && record.at > 0
      ? record.at
      : Date.now();

  return { ruleId, imageId, target, at };
}

/**
 * Subscribe to {@link WALLPAPER_APPLIED_EVENT} — every wallpaper the **native**
 * engine applies while no JS call asked for it. Returns the unsubscribe
 * function; calling it more than once, or after the emitter was torn down, is
 * safe.
 *
 * `handler` errors are swallowed: one broken listener must not stop the other
 * subscribers (the scheduler's store update) from seeing the event.
 */
export function subscribeApplied(
  handler: (event: WallpaperAppliedEvent) => void
): () => void {
  let subscription: { remove: () => void } | null = null;
  try {
    subscription = DeviceEventEmitter.addListener(
      WALLPAPER_APPLIED_EVENT,
      (payload: unknown) => {
        const event = normalizeAppliedEvent(payload);
        if (!event) return;
        try {
          handler(event);
        } catch {
          /* a listener must never take the emitter down */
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
