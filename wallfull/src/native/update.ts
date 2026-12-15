/**
 * In-app update: the JS half of the Android `UpdateInstaller`.
 *
 * 立即更新 downloads the release APK inside the app and then starts the system
 * package installer; nothing is handed to a browser. The native side
 * (`UpdateInstaller.kt`) owns the HTTP download, the `PK` / 1 MB validation and
 * the FileProvider URI; this module is the one place that touches
 * `NativeModules.WallpaperModule` for it.
 *
 *   const path = await downloadApk(release.url);
 *   const answer = await installApk(path);
 *   if (answer.needsPermission) { ...show 允许安装... }
 *
 * Progress arrives through `WallflowUpdateProgress` as
 * `{ percent, downloaded, total }` (throttled to ~4/s by Kotlin); subscribe with
 * {@link subscribeUpdateProgress}. `percent` is 0-100 and may be fractional;
 * the bar can interpolate it, the label should round it.
 *
 * The Android module does the permission dance (API 26+ "Install unknown
 * apps"): when `canRequestPackageInstalls()` is false, `installApk` opens the
 * per-app settings page and resolves `{ needsPermission: true }` instead of
 * installing. The sheet then offers 允许安装, which calls
 * {@link openInstallPermissionSettings}; once the user has allowed it, tapping
 * 立即更新 again installs the already downloaded file.
 *
 * Missing bridge / older APK: every download / install call rejects with a
 * readable Error, so the screen can show `downloadFailed` / `installFailed`
 * rather than getting stuck. Subscribing without an emitter is a no-op.
 */
import { DeviceEventEmitter, Linking, NativeModules, Platform } from 'react-native';

/** Device event emitted by `UpdateInstaller.emitProgress`. */
export const UPDATE_PROGRESS_EVENT = 'WallflowUpdateProgress';

/**
 * One {@link UPDATE_PROGRESS_EVENT} payload:
 * `{ percent, downloaded, total }`, with byte counts and percent in 0..100.
 */
export type UpdateProgressEvent = {
  percent: number;
  downloaded: number;
  total: number;
};

/** What {@link installApk} resolved: install started, or the grant is missing. */
export type UpdateInstallAnswer = {
  /**
   * True when the per-app "Install unknown apps" grant is missing. Kotlin has
   * already opened that settings page; the caller should explain the switch
   * and offer 允许安装 instead of claiming the install began.
   */
  needsPermission: boolean;
};

type UpdateBridge = {
  /** Native `(url, fileName)`; resolves the absolute path of the saved APK. */
  downloadApk?: (url: string, fileName: string) => Promise<unknown>;
  /** Native `(path)`; resolves `{ needsPermission: boolean }`. */
  installApk?: (path: string) => Promise<unknown>;
  /** Native `()`; opens the app's "Install unknown apps" page. */
  openInstallPermissionSettings?: () => Promise<unknown>;
};

const native = NativeModules.WallpaperModule as UpdateBridge | undefined;

/**
 * The file name Kotlin saves under `cacheDir/updates/`. A single stable name
 * means a re-download replaces the old file instead of filling the cache.
 */
const APK_FILE_NAME = 'wallflow-update.apk';

/** An Error whose message is shown/logged instead of breaking the render. */
function unavailable(): Error {
  return new Error(
    Platform.OS === 'android'
      ? 'WallpaperModule 缺少应用内更新方法（原生模块过旧）'
      : '当前平台不支持应用内更新',
  );
}

/** The message from a rejected bridge promise, without an empty `code:` prefix. */
function nativeErrorText(error: unknown): string {
  if (typeof error === 'string') return error.trim();

  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown };
    const message =
      typeof candidate.message === 'string' ? candidate.message.trim() : '';
    const code = typeof candidate.code === 'string' ? candidate.code.trim() : '';
    if (message) return message;
    if (code) return code;
  }

  return '';
}

/**
 * Downloads the APK at `url` into app cache storage and resolves its absolute
 * path. Progress is reported through {@link subscribeUpdateProgress}. Rejects
 * with the native Chinese failure text (bad URL, network, HTTP status, too
 * small / not a ZIP) — the sheet shows its localized `downloadFailed` line.
 */
export async function downloadApk(url: string): Promise<string> {
  const target = typeof url === 'string' ? url.trim() : '';
  if (!target) throw new Error('更新下载地址为空');

  const bridge = native;
  if (!bridge || typeof bridge.downloadApk !== 'function') {
    throw unavailable();
  }

  try {
    const path = await bridge.downloadApk(target, APK_FILE_NAME);
    if (typeof path !== 'string' || path.trim() === '') {
      throw new Error('原生模块没有返回安装包路径');
    }
    return path;
  } catch (error) {
    throw new Error(nativeErrorText(error) || '下载更新失败');
  }
}

/** Accept the native map and never let an unexpected shape claim a permission need. */
function normalizeInstallAnswer(answer: unknown): UpdateInstallAnswer {
  if (answer && typeof answer === 'object') {
    const record = answer as { needsPermission?: unknown };
    return { needsPermission: record.needsPermission === true };
  }
  return { needsPermission: false };
}

/**
 * Starts the system installer for the APK at `path` (the value
 * {@link downloadApk} resolved). Resolves `{ needsPermission: true }` when the
 * API 26+ one-time grant is missing — Kotlin opens the settings page and does
 * not install; call again after the user allows it. Rejects on a missing /
 * invalid file or when no installer activity exists.
 */
export async function installApk(path: string): Promise<UpdateInstallAnswer> {
  const target = typeof path === 'string' ? path.trim() : '';
  if (!target) throw new Error('安装包路径为空');

  const bridge = native;
  if (!bridge || typeof bridge.installApk !== 'function') {
    throw unavailable();
  }

  try {
    return normalizeInstallAnswer(await bridge.installApk(target));
  } catch (error) {
    throw new Error(nativeErrorText(error) || '无法启动安装程序');
  }
}

/**
 * Opens this app's "Install unknown apps" page (the 允许安装 button). Uses the
 * native intent when present, otherwise the app details page through Linking —
 * both are where the switch lives, so the user can still finish the grant.
 * Never throws; resolves whether a settings screen was opened.
 */
export async function openInstallPermissionSettings(): Promise<boolean> {
  const bridge = native;
  if (bridge && typeof bridge.openInstallPermissionSettings === 'function') {
    try {
      const opened = await bridge.openInstallPermissionSettings();
      if (opened === true) return true;
    } catch (error) {
      console.warn('[wallflow] openInstallPermissionSettings failed', error);
    }
  }

  try {
    await Linking.openSettings();
    return true;
  } catch (error) {
    console.warn('[wallflow] could not open app settings', error);
    return false;
  }
}

/** A finite number, or null so the caller can apply its own fallback. */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Validate one emitter payload instead of trusting the bridge shape. */
function normalizeProgress(payload: unknown): UpdateProgressEvent | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;

  const downloaded = Math.max(0, finiteNumber(record.downloaded) ?? 0);
  const total = Math.max(0, finiteNumber(record.total) ?? 0);
  const rawPercent = finiteNumber(record.percent);
  const percent =
    rawPercent ??
    (total > 0 ? (downloaded * 100) / total : 0);

  return {
    percent: Math.min(100, Math.max(0, percent)),
    downloaded,
    total,
  };
}

/**
 * Subscribe to {@link UPDATE_PROGRESS_EVENT}. Returns the unsubscribe
 * function; a handler error is swallowed so one listener cannot take the
 * emitter down. Events can arrive while the sheet is closing — the caller's
 * mounted guard is what drops them.
 */
export function subscribeUpdateProgress(
  handler: (event: UpdateProgressEvent) => void,
): () => void {
  let subscription: { remove: () => void } | null = null;
  try {
    subscription = DeviceEventEmitter.addListener(
      UPDATE_PROGRESS_EVENT,
      (payload: unknown) => {
        const event = normalizeProgress(payload);
        if (!event) return;
        try {
          handler(event);
        } catch {
          /* a listener must never take the emitter down */
        }
      },
    );
  } catch {
    // No emitter (a platform without device events): nothing to hear.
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
