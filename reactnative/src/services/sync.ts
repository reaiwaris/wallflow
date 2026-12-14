/**
 * 云同步 — WebDAV backup upload / download.
 *
 * The whole backup is ONE archive (`backup.zip`): `backup.json` plus every
 * referenced image and Live clip under `media/`. The configured URL is the
 * remote file itself; a URL that is a folder (no `.zip` suffix) gets
 * `/backup.zip` appended. Authentication is HTTP Basic with the configured
 * user + password.
 *
 *   upload    build the archive with `buildBackupZipBase64()` and `PUT` the
 *             bytes (`application/zip`) to the URL
 *   download  `GET` the URL, hand the bytes to `importBackupArchiveBase64()`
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
 */
import { NativeModules } from 'react-native';

import { resolveLanguage, translate } from '../i18n';
import { useStore, type Settings } from '../store/state';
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
    url: (settings.syncUrl ?? '').trim(),
    user: (extra.syncUser ?? '').trim(),
    password: extra.syncPassword ?? '',
  };
}

/** Persist whatever credentials the sheet committed (URL stays `syncUrl`). */
export function saveSyncConfig(config: Partial<SyncConfig>): void {
  useStore.setState((state) => {
    const next = { ...state.settings } as SyncSettings;
    if (config.url !== undefined) next.syncUrl = config.url.trim();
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
    url: (patch?.url ?? stored.url).trim(),
    user: (patch?.user ?? stored.user).trim(),
    password: patch?.password ?? stored.password,
  };
}

/** `https://dav.example.com/WallFlow/backup.zip`, or a folder + `/backup.zip`. */
function resolveBackupUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/\.zip(?:[?#].*)?$/i.test(trimmed)) return trimmed;
  return `${trimmed.replace(/\/+$/, '')}/backup.zip`;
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
 * Upload the current library as `backup.zip` to the configured WebDAV URL.
 * The credentials are persisted first, so a successful (or failed) attempt
 * still remembers the URL the user typed.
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
    response = await fetch(resolveBackupUrl(config.url), {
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
    throw new SyncError(
      'E_SYNC_HTTP',
      syncText('settings.sync.errors.http', { status: response.status }),
    );
  }

  const lastSyncAt = Date.now();
  useStore.getState().setSettings({ lastSyncAt });
  return {
    ...built.counts,
    missingMedia: built.missingMedia,
    bytes: bytes.length,
    lastSyncAt,
  };
}

/**
 * Download `backup.zip`, extract its media into app storage, validate the JSON,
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
  const url = resolveBackupUrl(config.url);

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
    throw new SyncError(
      'E_SYNC_HTTP',
      syncText('settings.sync.errors.http', { status: response.status }),
    );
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

  let restored;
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
  // The remote backup carried its own settings; keep the local server details
  // and the auto-sync switch, then stamp the successful sync.
  useStore.setState((state) => {
    const next = { ...state.settings } as SyncSettings;
    next.syncUrl = config.url;
    next.syncUser = config.user;
    next.syncPassword = config.password;
    next.syncEnabled = before.syncEnabled;
    next.lastSyncAt = lastSyncAt;
    return { settings: next };
  });

  return {
    ...restored,
    media: imported.mediaRestored,
    missingMedia: imported.missingMedia,
    bytes: buffer.byteLength,
    lastSyncAt,
  };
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
