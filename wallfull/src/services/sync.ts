/**
 * 云同步 — WebDAV backup upload / download.
 *
 * The whole backup is ONE archive (`wallflow-backup.zip`): `backup.json` plus
 * every referenced image and Live clip under `media/`. The URL the user types
 * may be either the archive itself (anything ending in `.zip`) or the folder
 * that should hold it. A folder URL gets `/wallflow-backup.zip` appended; a URL
 * without a scheme gets `https://` prepended and trailing slashes are dropped.
 * That makes the value users actually type on 坚果云
 * (`https://dav.jianguoyun.com/dav/`) work without editing it to a file URL.
 * Authentication is HTTP Basic with the configured user + password (for
 * 坚果云 the password is the 「应用密码」, never the login password).
 *
 *   upload    probe the destination folder with a Depth: 0 `PROPFIND`, build
 *             the archive with `buildBackupZipBase64()` and `PUT` the bytes
 *             (`application/zip`) to the archive URL. The PROPFIND separates
 *             bad credentials (401), a wrong path (404) and a forbidden
 *             destination (403); 405/501 mean the server has no PROPFIND and
 *             the upload simply continues.
 *   download  `GET` the archive, hand the bytes to `importBackupArchiveBase64()`
 *             (native extracts media into app storage, uris are rewritten),
 *             then replace the library with `restoreBackup()`
 *
 * Both directions use `fetch` exactly as requested; React Native's fetch can
 * carry a `Uint8Array` body and return an `arrayBuffer()`, which this module
 * converts to/from the base64 the native bridge uses for local file IO.
 *
 * A download replaces `settings` too (the backup carried it), so the local
 * WebDAV credentials and the auto-sync switch are re-applied after the restore:
 * syncing must not lock the user out of the server they just used. `lastSyncAt`
 * is written through `setSettings`, so the settings sheet's 上次同步 row updates.
 *
 * Automatic sync is incremental. A signature of the wallpaper id set plus the
 * pools, pool items and rules is kept in `settings.syncSignature` after every
 * successful transfer. The watcher below uploads only when that signature
 * changes (a wallpaper was added / deleted, or an album / rule changed), so
 * launching the app or re-saving an unchanged rule does not hit the server.
 * The 立即上传 button calls `uploadBackup()` directly and always uploads.
 */
import { NativeModules } from 'react-native';

import { resolveLanguage, translate } from '../i18n';
import { useStore, type Settings, type State } from '../store/state';
import {
  BackupError,
  base64ToBytes,
  buildBackupZipBase64,
  bytesToBase64,
  importBackupArchiveBase64,
  restoreBackup,
  type BackupCounts,
} from './backup';

/** The three WebDAV credentials; persisted in the settings slice (URL is typed). */
export type SyncConfig = {
  url: string;
  user: string;
  password: string;
};

/** Extra settings fields this feature owns (not declared in `Settings`). */
type SyncSettings = Settings & {
  syncUser?: string;
  syncPassword?: string;
  /**
   * Signature of the last library that was successfully uploaded / restored.
   * Auto-sync compares it with `computeSyncSignature()`; a missing value means
   * "never synced", never "upload on every launch".
   */
  syncSignature?: string;
};

/** What one upload / download reports for the sheet's status line. */
export type SyncResult = BackupCounts & {
  /** Bytes transferred (archive size). */
  bytes: number;
  /** Referenced media the archive could not carry. */
  missingMedia: string[];
  /** The epoch millis written to `settings.lastSyncAt`. */
  lastSyncAt: number;
};

export type SyncErrorCode =
  | 'E_SYNC_URL'
  | 'E_SYNC_BRIDGE'
  | 'E_SYNC_BUILD'
  | 'E_SYNC_AUTH'
  | 'E_SYNC_PATH'
  | 'E_SYNC_FORBIDDEN'
  | 'E_SYNC_HTTP'
  | 'E_SYNC_NETWORK'
  | 'E_SYNC_EMPTY'
  | 'E_SYNC_RESTORE';

/** A readable cloud-sync failure; `message` is already localized. */
export class SyncError extends Error {
  readonly code: SyncErrorCode;

  constructor(code: SyncErrorCode, message: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}

function syncText(
  key: string,
  vars?: Record<string, string | number>,
): string {
  return translate(resolveLanguage(useStore.getState().settings.language), key, vars);
}

/** Read the WebDAV credentials out of the persisted settings slice. */
export function readSyncConfig(settings: Settings): SyncConfig {
  const extra = settings as SyncSettings;
  return {
    url: normalizeSyncUrl(settings.syncUrl ?? ''),
    user: (extra.syncUser ?? '').trim(),
    password: extra.syncPassword ?? '',
  };
}

/** Persist whatever credentials the sheet committed (URL stays `syncUrl`). */
export function saveSyncConfig(config: Partial<SyncConfig>): void {
  useStore.setState((state) => {
    const next = { ...state.settings } as SyncSettings;
    if (config.url !== undefined) next.syncUrl = normalizeSyncUrl(config.url);
    if (config.user !== undefined) next.syncUser = config.user.trim();
    if (config.password !== undefined) next.syncPassword = config.password;
    return { settings: next };
  });
}

function mergeConfig(
  stored: SyncConfig,
  patch?: Partial<SyncConfig>,
): SyncConfig {
  return {
    url: normalizeSyncUrl(patch?.url ?? stored.url),
    user: (patch?.user ?? stored.user).trim(),
    password: patch?.password ?? stored.password,
  };
}

/** The name a folder URL gets the archive written under. */
const SYNC_ARCHIVE_NAME = 'wallflow-backup.zip';

/**
 * Accept the URL exactly as a user types it:
 *   `dav.jianguoyun.com/dav/` → `https://dav.jianguoyun.com/dav`
 *
 * Leading/trailing whitespace and trailing slashes are dropped; a missing
 * scheme becomes `https://` (not http, since credentials cross the wire).
 */
export function normalizeSyncUrl(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  return value.replace(/\/+$/, '');
}

/** True when the user pointed at the archive itself rather than its folder. */
function isZipUrl(value: string): boolean {
  return /\.zip(?:[?#].*)?$/i.test(value);
}

/** The URL the archive is PUT to / GET from. */
export function resolveSyncArchiveUrl(raw: string): string {
  const base = normalizeSyncUrl(raw);
  if (!base) return '';
  return isZipUrl(base) ? base : `${base}/${SYNC_ARCHIVE_NAME}`;
}

/**
 * The folder used for the PROPFIND probe. A file URL is narrowed to its parent
 * folder; directories keep a trailing slash so servers do not answer the probe
 * with a redirect to the canonical folder URL.
 */
export function resolveSyncDirectoryUrl(raw: string): string {
  const base = normalizeSyncUrl(raw);
  if (!base) return '';
  let directory = base;
  if (isZipUrl(base)) {
    const slash = base.lastIndexOf('/');
    const schemeEnd = base.indexOf('://') + 3;
    directory = slash >= schemeEnd ? base.slice(0, slash) : base;
  }
  return directory.endsWith('/') ? directory : `${directory}/`;
}

/** UTF-8 bytes of a JS string (no TextEncoder dependency). */
function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function authHeader(config: SyncConfig): string {
  const token = bytesToBase64(utf8Bytes(`${config.user}:${config.password}`));
  return `Basic ${token}`;
}

function assertConfig(config: SyncConfig): void {
  if (!config.url) {
    throw new SyncError('E_SYNC_URL', syncText('settings.sync.needUrl'));
  }
}

/**
 * The sync errors need wording the shared dictionaries do not carry yet
 * (they are specific to WebDAV's PROPFIND diagnosis). Keep the Chinese copy
 * here, beside the status mapping, and mirror it for the English UI.
 */
function syncPick(zh: string, en: string): string {
  return resolveLanguage(useStore.getState().settings.language) === 'zh'
    ? zh
    : en;
}

function authErrorMessage(): string {
  return syncPick(
    '认证失败（401）：用户名或密码错误。坚果云请填写「应用密码」，不是登录密码。',
    'Authentication failed (401): wrong username or password. On Jianguoyun use an app password (应用密码), not your login password.',
  );
}

function pathErrorMessage(): string {
  return syncPick(
    '路径不存在（404）：请检查服务器地址和文件夹路径。坚果云文件夹地址为 https://dav.jianguoyun.com/dav/',
    'Path not found (404): check the server URL and folder. On Jianguoyun the folder is https://dav.jianguoyun.com/dav/',
  );
}

function forbiddenErrorMessage(): string {
  return syncPick(
    '没有权限（403）：该账号无法访问这个目录。',
    'Forbidden (403): this account cannot access that folder.',
  );
}

/** A non-2xx WebDAV answer, with the useful 4xx cases spelled out. */
function webdavStatusError(status: number): SyncError {
  if (status === 401) return new SyncError('E_SYNC_AUTH', authErrorMessage());
  if (status === 403) {
    return new SyncError('E_SYNC_FORBIDDEN', forbiddenErrorMessage());
  }
  if (status === 404) return new SyncError('E_SYNC_PATH', pathErrorMessage());
  return new SyncError(
    'E_SYNC_HTTP',
    syncText('settings.sync.errors.http', { status }),
  );
}

/** The minimal Depth: 0 PROPFIND body: servers only need to prove they exist. */
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';

/**
 * Ask the destination folder for itself (Depth: 0) before the PUT. This turns
 * a generic 404 on the archive into a precise diagnosis: 401 bad credentials,
 * 403 forbidden, 404 wrong folder. 405 / 501 mean PROPFIND is not implemented,
 * which is fine — the upload continues. A network failure here is reported as
 * a network error, not as an HTTP failure.
 */
async function probeSyncDirectory(config: SyncConfig): Promise<void> {
  const directoryUrl = resolveSyncDirectoryUrl(config.url);
  let response: Response;
  try {
    response = await fetch(directoryUrl, {
      method: 'PROPFIND',
      headers: {
        Authorization: authHeader(config),
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: PROPFIND_BODY,
    });
  } catch {
    throw new SyncError('E_SYNC_NETWORK', syncText('settings.sync.errors.network'));
  }
  const status = response.status;
  if (status === 405 || status === 501) return;
  if (status >= 200 && status < 300) return;
  throw webdavStatusError(status);
}

/**
 * A stable fingerprint of everything the backup carries that should trigger an
 * automatic upload: the SET of wallpaper ids (so adding / deleting a wallpaper
 * changes it, while simply re-reading the same library does not), plus the
 * albums, their items and the rules. Sorting the ids makes the signature a set
 * comparison rather than an order comparison.
 */
export function computeSyncSignature(
  state: Pick<State, 'wallpapers' | 'pools' | 'poolItems' | 'rules'>,
): string {
  const wallpaperIds = state.wallpapers
    .map((wallpaper) => wallpaper.id)
    .sort();
  return JSON.stringify({
    wallpapers: wallpaperIds,
    pools: state.pools,
    poolItems: state.poolItems,
    rules: state.rules,
  });
}

function readSyncSignature(settings: Settings): string {
  return ((settings as SyncSettings).syncSignature ?? '').trim();
}

function writeSyncSignature(signature: string): void {
  useStore.setState((state) => ({
    settings: { ...state.settings, syncSignature: signature } as SyncSettings,
  }));
}

/**
 * Upload the current library as `wallflow-backup.zip` to the configured
 * WebDAV URL. The credentials are persisted first, so a successful (or failed)
 * attempt still remembers the URL the user typed. This is the manual path and
 * always performs the upload; incremental gating lives in the watcher below.
 */
export async function uploadBackup(
  patch?: Partial<SyncConfig>,
): Promise<SyncResult> {
  const config = mergeConfig(
    readSyncConfig(useStore.getState().settings),
    patch,
  );
  assertConfig(config);
  saveSyncConfig(config);

  // Diagnose the destination before spending time building the archive.
  await probeSyncDirectory(config);

  // Stamp the data this upload is about to carry. It is written only after a
  // successful PUT, so a failed upload leaves the previous signature in place
  // and the change is retried on the next automatic pass.
  const signature = computeSyncSignature(useStore.getState());

  let built;
  try {
    built = await buildBackupZipBase64();
  } catch (error) {
    if (error instanceof BackupError) {
      throw new SyncError('E_SYNC_BUILD', error.message);
    }
    throw new SyncError('E_SYNC_BUILD', syncText('settings.sync.errors.buildFailed'));
  }

  const bytes = base64ToBytes(built.base64);
  let response: Response;
  try {
    response = await fetch(resolveSyncArchiveUrl(config.url), {
      method: 'PUT',
      headers: {
        Authorization: authHeader(config),
        'Content-Type': 'application/zip',
      },
      body: bytes,
    });
  } catch {
    throw new SyncError('E_SYNC_NETWORK', syncText('settings.sync.errors.network'));
  }
  if (!response.ok) {
    throw webdavStatusError(response.status);
  }

  const lastSyncAt = Date.now();
  useStore.setState((state) => {
    const next = { ...state.settings } as SyncSettings;
    next.lastSyncAt = lastSyncAt;
    next.syncSignature = signature;
    return { settings: next };
  });
  return {
    ...built.counts,
    missingMedia: built.missingMedia,
    bytes: bytes.length,
    lastSyncAt,
  };
}

/**
 * Download the archive, extract its media into app storage, validate the JSON,
 * rewrite the uris and replace the library. Local WebDAV credentials and the
 * auto-sync switch survive because the restored settings slice is overlaid
 * with the values read before the restore.
 */
export async function downloadBackup(
  patch?: Partial<SyncConfig>,
): Promise<SyncResult> {
  const before = useStore.getState().settings;
  const config = mergeConfig(readSyncConfig(before), patch);
  assertConfig(config);
  const url = resolveSyncArchiveUrl(config.url);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: authHeader(config),
        Accept: 'application/zip',
      },
    });
  } catch {
    throw new SyncError('E_SYNC_NETWORK', syncText('settings.sync.errors.network'));
  }
  if (!response.ok) {
    if (response.status === 404) {
      throw new SyncError(
        'E_SYNC_PATH',
        syncPick(
          '云端还没有备份文件（404）：请先上传一次，或检查服务器地址。',
          'No backup file on the server yet (404): upload once first or check the server URL.',
        ),
      );
    }
    throw webdavStatusError(response.status);
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch {
    throw new SyncError('E_SYNC_NETWORK', syncText('settings.sync.errors.network'));
  }
  if (!buffer || buffer.byteLength === 0) {
    throw new SyncError('E_SYNC_EMPTY', syncText('settings.sync.errors.emptyDownload'));
  }

  const base64 = bytesToBase64(new Uint8Array(buffer));
  let imported;
  try {
    imported = await importBackupArchiveBase64(base64);
  } catch (error) {
    const detail =
      error instanceof Error && error.message.trim()
        ? error.message
        : syncText('settings.backup.errors.readFailed');
    throw new SyncError(
      'E_SYNC_RESTORE',
      syncText('settings.sync.errors.restoreFailed', { detail }),
    );
  }

  // Replacing the library changes its signature. Pause the auto watcher while
  // that write happens so a restore never immediately uploads the freshly
  // restored data back to the server it just came from.
  const resumeAutoSync = pauseAutoSync();
  let restored;
  try {
    try {
      restored = await restoreBackup(imported.backup);
    } catch (error) {
      const detail =
        error instanceof Error && error.message.trim()
          ? error.message
          : syncText('settings.backup.errors.restoreFailed');
      throw new SyncError(
        'E_SYNC_RESTORE',
        syncText('settings.sync.errors.restoreFailed', { detail }),
      );
    }

    const lastSyncAt = Date.now();
    // The remote backup is now the local library: record its signature as the
    // synced baseline. The remote backup carried its own settings; keep the
    // local server details and the auto-sync switch, then stamp the sync.
    const signature = computeSyncSignature(useStore.getState());
    useStore.setState((state) => {
      const next = { ...state.settings } as SyncSettings;
      next.syncUrl = config.url;
      next.syncUser = config.user;
      next.syncPassword = config.password;
      next.syncEnabled = before.syncEnabled;
      next.lastSyncAt = lastSyncAt;
      next.syncSignature = signature;
      return { settings: next };
    });

    return {
      ...restored,
      media: imported.mediaRestored,
      missingMedia: imported.missingMedia,
      bytes: buffer.byteLength,
      lastSyncAt,
    };
  } finally {
    resumeAutoSync();
  }
}

/** A tiny probe the UI can use before enabling sync; throws on missing native. */
export function hasSyncBridge(): boolean {
  const module = NativeModules.WallpaperModule as
    | {
        createBackupArchiveData?: unknown;
        importBackupArchiveData?: unknown;
      }
    | undefined;
  return (
    !!module &&
    typeof module.createBackupArchiveData === 'function' &&
    typeof module.importBackupArchiveData === 'function'
  );
}

/* ---------------------------------------------------- incremental auto sync */

let autoSyncPaused = 0;
let autoUploadRunning = false;
let autoUploadQueued = false;
let autoSyncWatcherArmed = false;
let lastObservedSignature = '';

/** Pause the watcher while a restore is writing the library (see downloadBackup). */
function pauseAutoSync(): () => void {
  autoSyncPaused += 1;
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    autoSyncPaused = Math.max(0, autoSyncPaused - 1);
  };
}

/**
 * Upload only when the library's signature differs from the last successfully
 * synced one. Returns null when there is nothing to do, so the automatic path
 * stays silent; the manual 立即上传 button calls `uploadBackup()` instead and
 * therefore always uploads.
 */
export async function autoUploadBackup(): Promise<SyncResult | null> {
  const state = useStore.getState();
  if (!state.settings.syncEnabled) return null;
  if (!readSyncConfig(state.settings).url) return null;
  if (computeSyncSignature(state) === readSyncSignature(state.settings)) {
    return null;
  }
  return uploadBackup();
}

function requestAutoUpload(): void {
  if (autoUploadRunning) {
    autoUploadQueued = true;
    return;
  }
  void drainAutoUpload();
}

/**
 * One automatic pass at a time. If the library changes while an upload is in
 * flight, `autoUploadQueued` makes the loop run again with the newer library;
 * a failed pass is swallowed because a later change / the manual button will
 * report it in the sheet.
 */
async function drainAutoUpload(): Promise<void> {
  autoUploadRunning = true;
  try {
    do {
      autoUploadQueued = false;
      if (autoSyncPaused > 0) return;
      const result = await autoUploadBackup();
      if (!result && !autoUploadQueued) return;
    } while (autoUploadQueued);
  } catch {
    // Best-effort; the next library change or the manual button retries.
  } finally {
    autoUploadRunning = false;
  }
}

function armSyncWatcher(): void {
  if (autoSyncWatcherArmed) return;
  autoSyncWatcherArmed = true;

  const initial = useStore.getState();
  lastObservedSignature = computeSyncSignature(initial);

  if (readSyncSignature(initial.settings) === '') {
    // Fresh install or upgrade from a build without signatures: remember the
    // library as the baseline so app start alone does not upload. Only a later
    // set change (or the manual button) causes a transfer.
    if (initial.settings.syncEnabled) writeSyncSignature(lastObservedSignature);
  } else if (
    initial.settings.syncEnabled &&
    readSyncSignature(initial.settings) !== lastObservedSignature
  ) {
    // Changes made since the last successful sync (for example an upload that
    // failed after a wallpaper was added) are uploaded now, not on every start.
    requestAutoUpload();
  }

  useStore.subscribe((state) => {
    const signature = computeSyncSignature(state);
    if (signature === lastObservedSignature) return;
    lastObservedSignature = signature;
    requestAutoUpload();
  });
}

/**
 * Arm the incremental watcher once the persisted store has hydrated. Importing
 * this module starts it because App.tsx statically imports the settings screen,
 * which imports this service; keeping it here also covers the app-start case
 * where the settings screen itself is not open.
 */
export function startSyncWatcher(): void {
  const persistApi = (
    useStore as unknown as {
      persist?: {
        hasHydrated?: () => boolean;
        onFinishHydration?: (listener: () => void) => unknown;
      };
    }
  ).persist;

  if (!persistApi) {
    armSyncWatcher();
    return;
  }
  if (persistApi.hasHydrated?.()) {
    armSyncWatcher();
    return;
  }
  if (persistApi.onFinishHydration) {
    persistApi.onFinishHydration(() => armSyncWatcher());
    return;
  }
  armSyncWatcher();
}

startSyncWatcher();
