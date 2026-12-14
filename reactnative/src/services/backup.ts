/**
 * 备份与恢复 — local and cloud backup behind Settings → 备份与恢复 / 云同步.
 *
 * A backup is schema v2: a real ZIP archive whose root carries `backup.json`
 * plus every referenced image (and Live clip) under `media/<id>.<ext>`.
 *
 * `backup.json` holds every persisted slice the app owns:
 *
 *   wallpapers  id, uri, title, width/height, byte size, favourite, createdAt,
 *               the adaptive Live flag + `videoUri`, and the remembered framing
 *               (kept in AsyncStorage under `wallflow:pos:<id>`)
 *   pools       the albums
 *   poolItems   the album membership / order
 *   rules       every rule field (`config`, screens, order, targetPoolId, …)
 *   settings    every setting, including unknown future keys
 *   licence     the offline activation record
 *   flags       the onboarding + coach-mark progress (`wallflow:onboarded`,
 *               `wallflow:coach`)
 *   active      the current home / lock wallpaper ids
 *   cursors     rotation cursors
 *   ruleFires   rule trigger bookkeeping
 *   media       the manifest linking each wallpaper id / kind to a ZIP entry
 *
 * Export writes the archive through `WallpaperModule.exportBackupZip` into
 * `Downloads/WallFlow` (MediaStore on API 29+, a real file below that).
 * `createBackupArchiveData` builds the same archive in the cache and returns it
 * base64 for WebDAV upload (src/services/sync.ts). Restore opens the picker via
 * `importBackupArchive` (or downloads through `importBackupArchiveData`), the
 * native side extracts every `media/` entry into app storage, and this service
 * rewrites the wallpaper uris to those copies, validates the JSON, and reports
 * counts. A missing media file is reported, never silently dropped; a plain
 * `.json` backup from an older build (or an old `images/` archive) still opens.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules } from 'react-native';

import { resolveLanguage, translate } from '../i18n';
import { POSITION_KEY_PREFIX, type WallpaperFraming } from '../native/wallpaper';
import {
  DEFAULT_SETTINGS,
  useStore,
  type Licence,
  type PlayMode,
  type Pool,
  type PoolItem,
  type Rule,
  type RuleFireState,
  type Settings,
  type Wallpaper,
} from '../store/state';

/** Marker written into every export; `parseBackup` also accepts a bare payload. */
export const BACKUP_APP = 'wallflow';
/** Bumped when the *meaning* of a field changes; `parseBackup` is tolerant. */
export const BACKUP_SCHEMA = 2;
/** Prefix every referenced media file is stored under inside the ZIP. */
export const BACKUP_MEDIA_PREFIX = 'media/';
/** The AsyncStorage keys propagated as `flags`. */
export const BACKUP_ONBOARDED_KEY = 'wallflow:onboarded';
export const BACKUP_COACH_KEY = 'wallflow:coach';

const APP_VERSION = '0.1.0';
/** src/state.js importer fallbacks, used when a record has no dimensions. */
const FALLBACK_WIDTH = 1080;
const FALLBACK_HEIGHT = 1920;

/** Non-hook translation, so service errors follow the active language too. */
function tr(key: string, vars?: Record<string, string | number>): string {
  return translate(resolveLanguage(useStore.getState().settings.language), key, vars);
}

/* ------------------------------------------------------------------- types */

export type BackupFraming = WallpaperFraming;

/** One wallpaper as stored in a backup; the store type plus backup extras. */
export type BackupWallpaper = Wallpaper & {
  /** Remembered preview framing (from `wallflow:pos:<id>`). */
  framing?: BackupFraming | null;
  /** Byte size of the still, when it could be measured. */
  size?: number;
  /** Byte size of the Live clip, when there is one and it was measured. */
  videoSize?: number;
};

export type BackupMediaKind = 'image' | 'video';

/** One media file inside the archive and the wallpaper field it belongs to. */
export type BackupMediaEntry = {
  id: string;
  kind: BackupMediaKind;
  /** ZIP entry name — `media/<id>.<ext>` or `media/<id>.video.<ext>`. */
  entry: string;
  /** The original uri (kept for provenance; rewritten to the app copy on import). */
  uri: string;
  size?: number;
};

export type BackupFlags = {
  onboarded: boolean;
  coach: string[];
  /** False for an older backup that never carried flags; restore leaves them alone. */
  present?: boolean;
  /** The raw AsyncStorage values, so a legacy numeric coach progress round-trips. */
  rawOnboarded?: string | null;
  rawCoach?: string | null;
};

export type BackupActive = {
  homeWallpaperId: string | null;
  lockWallpaperId: string | null;
};

/** Every persisted slice a backup carries. */
export type BackupSnapshot = {
  wallpapers: BackupWallpaper[];
  pools: Pool[];
  poolItems: PoolItem[];
  rules: Rule[];
  settings: Settings;
  licence?: Licence | null;
  flags?: BackupFlags;
  active?: BackupActive;
  cursors?: Record<string, number>;
  ruleFires?: Record<string, RuleFireState>;
  media?: BackupMediaEntry[];
  /** Non-fatal validation findings (localized), filled by parse/apply. */
  warnings?: string[];
};

/** A backup file: the snapshot plus the provenance header. */
export type BackupFile = BackupSnapshot & {
  app: string;
  schema: number;
  version: string;
  exportedAt: string;
};

export type BackupCounts = {
  wallpapers: number;
  pools: number;
  poolItems: number;
  rules: number;
  media: number;
  warnings: string[];
};

/** What `exportBackup()` reports back to the sheet. */
export type ExportedBackup = BackupCounts & {
  /** The display path the native writer resolved (e.g. `Download/WallFlow/…zip`). */
  path: string;
  /** Referenced media entries the native side could not read. */
  missingMedia: string[];
};

/** What `exportWallpapers()` reports back to the 导出壁纸 sheet. */
export type ExportedWallpapers = {
  /** How many wallpapers (still images) were written. */
  count: number;
  /** The folder / MediaStore relative path the files really landed in. */
  folder: string;
  /** How many live clips were copied next to their still (0 for photos only). */
  videos: number;
};

/** One picked / downloaded backup, already validated and media-rewritten. */
export type ImportedBackup = {
  backup: BackupFile;
  /** How many referenced media files were copied into app storage. */
  mediaRestored: number;
  /** Referenced media entries that were missing from the archive. */
  missingMedia: string[];
};

/** Result of building a ZIP in memory for WebDAV upload. */
export type BuiltBackupArchive = {
  file: BackupFile;
  base64: string;
  counts: BackupCounts;
  missingMedia: string[];
};

export type BackupErrorCode =
  | 'E_BACKUP_JSON'
  | 'E_BACKUP_SHAPE'
  | 'E_BACKUP_BRIDGE'
  | 'E_BACKUP_CANCELLED'
  | 'E_BACKUP_EXPORT'
  | 'E_BACKUP_READ'
  | 'E_BACKUP_MEDIA'
  | 'E_EXPORT_WALLPAPERS';

/** Every failure this service raises; `code` is what the settings sheet branches on. */
export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

/* --------------------------------------------------------------- native bridge */

type MediaRequest = {
  entry: string;
  uri: string;
  kind: BackupMediaKind;
};

/**
 * `WallpaperModule` as seen by this service. New methods are optional so a
 * binary that has not been rebuilt yet fails with a readable BackupError instead
 * of crashing with `undefined is not a function`.
 */
type BackupModule = {
  /** Writes the ZIP to Downloads; resolves a map or (legacy) a path string. */
  exportBackupZip?: (json: string, mediaJson: string | null) => Promise<unknown>;
  /** Legacy JSON-only writer. */
  exportBackup?: (json: string) => Promise<string>;
  /** Picks a backup, extracts media, resolves `{ backupJson, media, … }` or "". */
  importBackupArchive?: () => Promise<unknown>;
  /** Reads a backup ZIP from base64, extracts media, resolves the same map. */
  importBackupArchiveData?: (base64: string) => Promise<unknown>;
  /** Builds the ZIP in the cache and resolves `{ base64, media, missing }`. */
  createBackupArchiveData?: (
    json: string,
    mediaJson: string | null,
  ) => Promise<unknown>;
  /** Measures referenced media files for the wallpaper `size` fields. */
  measureBackupMedia?: (mediaJson: string) => Promise<unknown>;
  /** Legacy text-only readers. */
  importBackupZip?: () => Promise<string>;
  importBackup?: () => Promise<string>;
  pickBackupFile?: () => Promise<string>;
  /** Copies wallpapers into `Pictures/WallFlow`, stills and live clips. */
  exportWallpapers?: (request: string) => Promise<unknown>;
};

/** Resolved per call: the native proxy is not guaranteed at module scope. */
function backupModule(): BackupModule | undefined {
  return NativeModules.WallpaperModule as BackupModule | undefined;
}

type NativeError = { code?: unknown; message?: unknown };

/** Turns a native rejection into a [BackupError] with a readable message. */
function toBackupError(
  error: unknown,
  fallbackCode: BackupErrorCode,
  fallbackMessage: string,
): BackupError {
  const native = error as NativeError | null | undefined;
  const nativeCode = typeof native?.code === 'string' ? native.code : '';
  const detail =
    typeof native?.message === 'string' ? native.message.trim() : '';

  if (nativeCode === 'E_BACKUP_CANCELLED') {
    return new BackupError('E_BACKUP_CANCELLED', tr('settings.backup.cancelled'));
  }
  return new BackupError(fallbackCode, detail || fallbackMessage);
}

/* -------------------------------------------------------------- base64 helpers */

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/** Encode bytes as base64, chunked so a large ZIP does not create a giant concat. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = '';
  let index = 0;
  while (index < bytes.length) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
    const remaining = bytes.length - index;
    chunk += BASE64_ALPHABET[b0 >> 2];
    chunk += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    chunk += remaining > 1 ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    chunk += remaining > 2 ? BASE64_ALPHABET[b2 & 63] : '=';
    index += 3;
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = '';
    }
  }
  if (chunk.length > 0) parts.push(chunk);
  return parts.join('');
}

/** Decode a base64 string (whitespace tolerated) to bytes. */
export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '');
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const length = Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  const bytes = new Uint8Array(length);
  let out = 0;
  for (let index = 0; index < clean.length; index += 4) {
    const code0 = clean.charCodeAt(index);
    const code1 = clean.charCodeAt(index + 1);
    const code2 = index + 2 < clean.length ? clean.charCodeAt(index + 2) : -1;
    const code3 = index + 3 < clean.length ? clean.charCodeAt(index + 3) : -1;
    const a = code0 < 128 ? BASE64_LOOKUP[code0] : -1;
    const b = code1 < 128 ? BASE64_LOOKUP[code1] : -1;
    const c = code2 >= 0 && code2 < 128 ? BASE64_LOOKUP[code2] : -1;
    const d = code3 >= 0 && code3 < 128 ? BASE64_LOOKUP[code3] : -1;
    const triple =
      ((a < 0 ? 0 : a) << 18) |
      ((b < 0 ? 0 : b) << 12) |
      ((c < 0 ? 0 : c) << 6) |
      (d < 0 ? 0 : d);
    if (out < bytes.length) bytes[out++] = (triple >> 16) & 0xff;
    if (out < bytes.length) bytes[out++] = (triple >> 8) & 0xff;
    if (out < bytes.length) bytes[out++] = triple & 0xff;
  }
  return bytes;
}

/* ------------------------------------------------------------- AsyncStorage bits */

function readFramingValue(value: unknown): BackupFraming | null {
  if (!isJsonObject(value)) return null;
  const { scale, x, y } = value;
  if (
    typeof scale !== 'number' ||
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(scale) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return null;
  }
  return { scale, x, y };
}

/** The framing remembered for one wallpaper, or null. */
async function readFraming(id: string): Promise<BackupFraming | null> {
  if (!id) return null;
  try {
    const raw = await AsyncStorage.getItem(`${POSITION_KEY_PREFIX}${id}`);
    if (!raw) return null;
    return readFramingValue(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Write (or clear) the framing of one wallpaper. */
async function writeFraming(
  id: string,
  framing: BackupFraming | null | undefined,
): Promise<void> {
  if (!id) return;
  const key = `${POSITION_KEY_PREFIX}${id}`;
  if (framing) await AsyncStorage.setItem(key, JSON.stringify(framing));
  else await AsyncStorage.removeItem(key);
}

function parseCoachList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    return [];
  }
}

async function readBackupFlags(): Promise<BackupFlags> {
  let onboarded: string | null = null;
  let coach: string | null = null;
  try {
    [onboarded, coach] = await Promise.all([
      AsyncStorage.getItem(BACKUP_ONBOARDED_KEY),
      AsyncStorage.getItem(BACKUP_COACH_KEY),
    ]);
  } catch {
    // storage unavailable: the flags simply read as untouched
  }
  return {
    onboarded: onboarded === '1' || onboarded === 'true',
    coach: parseCoachList(coach),
    present: true,
    rawOnboarded: onboarded,
    rawCoach: coach,
  };
}

async function writeBackupFlags(flags: BackupFlags): Promise<void> {
  // An older backup had no flags slice: leave the current guide state untouched.
  if (flags.present === false) return;
  if (flags.rawCoach !== undefined) {
    if (flags.rawCoach === null) await AsyncStorage.removeItem(BACKUP_COACH_KEY);
    else await AsyncStorage.setItem(BACKUP_COACH_KEY, flags.rawCoach);
  } else {
    await AsyncStorage.setItem(BACKUP_COACH_KEY, JSON.stringify(flags.coach));
  }
  if (flags.rawOnboarded !== undefined) {
    if (flags.rawOnboarded === null) {
      await AsyncStorage.removeItem(BACKUP_ONBOARDED_KEY);
    } else {
      await AsyncStorage.setItem(BACKUP_ONBOARDED_KEY, flags.rawOnboarded);
    }
  } else if (flags.onboarded) {
    await AsyncStorage.setItem(BACKUP_ONBOARDED_KEY, '1');
  } else {
    await AsyncStorage.removeItem(BACKUP_ONBOARDED_KEY);
  }
}

/* ------------------------------------------------------------- media manifest */

function shortHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** A ZIP-safe id token; ids that needed changing get a short hash suffix. */
export function mediaIdToken(id: string): string {
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/-+/g, '-');
  const base = cleaned || 'wallpaper';
  return base === id ? base : `${base}-${shortHash(id)}`;
}

function mediaExtension(uri: string, kind: BackupMediaKind): string {
  const withoutQuery = uri.trim().split(/[?#]/, 1)[0] ?? '';
  const segment = withoutQuery.substring(withoutQuery.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  const extension = dot >= 0 ? segment.slice(dot + 1).toLowerCase() : '';
  if (/^[a-z0-9]{1,5}$/.test(extension)) return extension;
  return kind === 'video' ? 'mp4' : 'jpg';
}

function uniqueMediaEntry(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  const dot = base.lastIndexOf('.');
  while (used.has(candidate)) {
    candidate =
      dot > 0
        ? `${base.slice(0, dot)}-${suffix}${base.slice(dot)}`
        : `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Every wallpaper's still and Live clip as `media/<id>.<ext>` entries.
 * A Live clip uses `media/<id>.video.<ext>` so it never collides with the still.
 */
export function collectBackupMedia(
  wallpapers: readonly BackupWallpaper[],
): BackupMediaEntry[] {
  const used = new Set<string>();
  const media: BackupMediaEntry[] = [];
  const add = (
    id: string,
    kind: BackupMediaKind,
    rawUri: string | undefined,
  ): void => {
    const uri = typeof rawUri === 'string' ? rawUri.trim() : '';
    if (!uri) return;
    const token = mediaIdToken(id);
    const stem = kind === 'video' ? `${token}.video` : token;
    const entry = uniqueMediaEntry(
      `${BACKUP_MEDIA_PREFIX}${stem}.${mediaExtension(uri, kind)}`,
      used,
    );
    media.push({ id, kind, entry, uri });
  };
  wallpapers.forEach((wallpaper) => {
    add(wallpaper.id, 'image', wallpaper.uri);
    add(wallpaper.id, 'video', wallpaper.videoUri);
  });
  return media;
}

function mediaRequest(media: readonly BackupMediaEntry[]): string {
  const request: MediaRequest[] = media.map(({ entry, uri, kind }) => ({
    entry,
    uri,
    kind,
  }));
  return JSON.stringify(request);
}

async function measureMediaSizes(
  media: readonly BackupMediaEntry[],
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const module = backupModule();
  const measure = module?.measureBackupMedia;
  if (!module || typeof measure !== 'function' || media.length === 0) {
    return sizes;
  }
  try {
    const answer = await measure.call(module, mediaRequest(media));
    if (!Array.isArray(answer)) return sizes;
    answer.forEach((item) => {
      if (!isJsonObject(item)) return;
      const entry = asString(item.entry).trim();
      const size = item.size;
      if (entry && typeof size === 'number' && Number.isFinite(size) && size >= 0) {
        sizes.set(entry, size);
      }
    });
  } catch {
    // measurement is a nicety: leave size fields at their previous values
  }
  return sizes;
}

/* ------------------------------------------------------------------- writing */

/**
 * A one-shot snapshot of every persisted slice plus the provenance header.
 *
 * Async because framing, coach and onboarding live in AsyncStorage, outside the
 * zustand store; all three are folded in here so a backup really is complete.
 */
export async function buildBackup(): Promise<BackupFile> {
  const state = useStore.getState();
  const [flags, framings] = await Promise.all([
    readBackupFlags(),
    Promise.all(state.wallpapers.map((wallpaper) => readFraming(wallpaper.id))),
  ]);

  const baseWallpapers: BackupWallpaper[] = state.wallpapers.map(
    (wallpaper, index) => {
      const extra = wallpaper as Wallpaper & {
        size?: unknown;
        videoSize?: unknown;
      };
      const record: BackupWallpaper = {
        ...wallpaper,
        framing: framings[index] ?? null,
        size:
          typeof extra.size === 'number' &&
          Number.isFinite(extra.size) &&
          extra.size >= 0
            ? extra.size
            : 0,
      };
      if (
        typeof extra.videoSize === 'number' &&
        Number.isFinite(extra.videoSize) &&
        extra.videoSize >= 0
      ) {
        record.videoSize = extra.videoSize;
      }
      return record;
    },
  );

  const media = collectBackupMedia(baseWallpapers);
  const measured = await measureMediaSizes(media);
  media.forEach((entry) => {
    const size = measured.get(entry.entry);
    if (size !== undefined) entry.size = size;
  });

  const imageSizes = new Map<string, number>();
  const videoSizes = new Map<string, number>();
  media.forEach((entry) => {
    if (typeof entry.size !== 'number') return;
    if (entry.kind === 'video') videoSizes.set(entry.id, entry.size);
    else imageSizes.set(entry.id, entry.size);
  });
  const wallpapers: BackupWallpaper[] = baseWallpapers.map((wallpaper) => {
    const next: BackupWallpaper = { ...wallpaper };
    const imageSize = imageSizes.get(wallpaper.id);
    if (imageSize !== undefined) next.size = imageSize;
    const videoSize = videoSizes.get(wallpaper.id);
    if (videoSize !== undefined) next.videoSize = videoSize;
    return next;
  });

  return {
    app: BACKUP_APP,
    schema: BACKUP_SCHEMA,
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    wallpapers,
    pools: state.pools,
    poolItems: state.poolItems,
    rules: state.rules,
    settings: state.settings,
    licence: state.settings.licence ?? null,
    flags,
    active: {
      homeWallpaperId: state.homeWallpaperId,
      lockWallpaperId: state.lockWallpaperId,
    },
    cursors: state.cursors,
    ruleFires: state.ruleFires,
    media,
  };
}

/** Older name for [buildBackup], kept so existing callers keep compiling. */
export const createBackup = buildBackup;

/** The exact JSON document stored as `backup.json` inside the ZIP. */
export async function serializeBackup(): Promise<string> {
  const backup = await buildBackup();
  return JSON.stringify(backup, null, 2);
}

function countBackup(backup: BackupSnapshot): BackupCounts {
  return {
    wallpapers: backup.wallpapers.length,
    pools: backup.pools.length,
    poolItems: backup.poolItems.length,
    rules: backup.rules.length,
    media: Array.isArray(backup.media) ? backup.media.length : 0,
    warnings: [...(backup.warnings ?? [])],
  };
}

function parseExportAnswer(resolved: unknown): {
  path: string;
  media: number | null;
  missing: string[];
} {
  const fallbackPath = tr('settings.backup.defaultFolder');
  if (typeof resolved === 'string') {
    return {
      path: resolved.trim() || fallbackPath,
      media: null,
      missing: [],
    };
  }
  if (isJsonObject(resolved)) {
    const answer: {
      path: string;
      media: number | null;
      missing: string[];
    } = {
      path: asString(resolved.path).trim() || fallbackPath,
      media: null,
      missing: asStringList(resolved.missing)
        .map((entry) => normalizeBackupEntry(entry))
        .filter((entry) => entry.length > 0),
    };
    if (
      typeof resolved.media === 'number' &&
      Number.isFinite(resolved.media)
    ) {
      answer.media = Math.max(0, Math.round(resolved.media));
    }
    return answer;
  }
  return { path: fallbackPath, media: null, missing: [] };
}

/**
 * Serialises the store and writes it to `Downloads/WallFlow` as a real ZIP.
 *
 * Every referenced media file is added by the native side under `media/`; the
 * archive is not complete without them. Rejects with a [BackupError] when the
 * bridge is missing or the write fails.
 */
export async function exportBackup(): Promise<ExportedBackup> {
  const module = backupModule();
  const writeZip = module?.exportBackupZip;
  const writeJson = module?.exportBackup;
  if (
    !module ||
    (typeof writeZip !== 'function' && typeof writeJson !== 'function')
  ) {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noExportBridge'),
    );
  }

  const snapshot = await buildBackup();
  const json = JSON.stringify(snapshot, null, 2);
  const media = snapshot.media ?? [];

  try {
    const resolved =
      typeof writeZip === 'function'
        ? await writeZip.call(module, json, mediaRequest(media))
        : typeof writeJson === 'function'
          ? await writeJson.call(module, json)
          : undefined;
    const answer = parseExportAnswer(resolved);
    // A legacy writer ignores the media argument entirely: say so instead of
    // reporting a successful backup that lost every image.
    const missingMedia =
      typeof writeZip === 'function'
        ? answer.missing
        : media.map((entry) => entry.entry);
    const counts = countBackup(snapshot);
    return {
      ...counts,
      media: answer.media ?? 0,
      path: answer.path,
      missingMedia,
    };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_BACKUP_EXPORT',
      tr('settings.backup.errors.exportFailed'),
    );
  }
}

/**
 * Builds the same ZIP in the app cache and returns it base64, for WebDAV upload.
 * No file is written to Downloads.
 */
export async function buildBackupZipBase64(): Promise<BuiltBackupArchive> {
  const module = backupModule();
  const create = module?.createBackupArchiveData;
  if (!module || typeof create !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noArchiveBridge'),
    );
  }

  const snapshot = await buildBackup();
  const json = JSON.stringify(snapshot, null, 2);
  const media = snapshot.media ?? [];

  try {
    const raw = await create.call(module, json, mediaRequest(media));
    let base64 = '';
    let mediaCount: number | null = null;
    let missing: string[] = [];
    if (typeof raw === 'string') {
      base64 = raw.trim();
    } else if (isJsonObject(raw)) {
      base64 = asString(raw.base64).trim() || asString(raw.data).trim();
      if (typeof raw.media === 'number' && Number.isFinite(raw.media)) {
        mediaCount = Math.max(0, Math.round(raw.media));
      }
      missing = asStringList(raw.missing)
        .map((entry) => normalizeBackupEntry(entry))
        .filter((entry) => entry.length > 0);
    }
    if (!base64) {
      throw new BackupError(
        'E_BACKUP_EXPORT',
        tr('settings.backup.errors.exportFailed'),
      );
    }
    const counts = countBackup(snapshot);
    counts.media = mediaCount ?? media.length;
    return { file: snapshot, base64, counts, missingMedia: missing };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_BACKUP_EXPORT',
      tr('settings.backup.errors.exportFailed'),
    );
  }
}

/* --------------------------------------------------------- wallpaper export */

/** One wallpaper handed to the native export writer. */
type WallpaperExportRecord = {
  id: string;
  uri: string;
  /** The Live Photo / motion clip; present only on a live wallpaper. */
  videoUri?: string;
};

function toExportRecord(wallpaper: Wallpaper): WallpaperExportRecord {
  const record: WallpaperExportRecord = {
    id: wallpaper.id,
    uri: wallpaper.uri,
  };
  const videoUri =
    typeof wallpaper.videoUri === 'string' ? wallpaper.videoUri.trim() : '';
  if (videoUri) record.videoUri = videoUri;
  return record;
}

function looksLikeWallpaperSource(value: string): boolean {
  return (
    value.includes('://') ||
    value.startsWith('data:') ||
    value.startsWith('asset:') ||
    value.startsWith('assets/')
  );
}

/**
 * 导出壁纸 — copies wallpapers into `Pictures/WallFlow` through the native
 * writer and resolves `{ count, folder, videos }`.
 */
export async function exportWallpapers(
  idsCsv = '',
): Promise<ExportedWallpapers> {
  const module = backupModule();
  const write = module?.exportWallpapers;
  if (!module || typeof write !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noWallpaperBridge'),
    );
  }

  const wallpapers = useStore.getState().wallpapers;
  const tokens = idsCsv
    .split(/[,;\n\r\t]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const byId = new Map(wallpapers.map((wallpaper) => [wallpaper.id, wallpaper]));
  const records: WallpaperExportRecord[] = [];
  const seen = new Set<string>();

  const push = (record: WallpaperExportRecord) => {
    if (!record.uri || seen.has(record.uri)) return;
    seen.add(record.uri);
    records.push(record);
  };

  if (tokens.length === 0) {
    wallpapers.forEach((wallpaper) => push(toExportRecord(wallpaper)));
  } else {
    tokens.forEach((token) => {
      const stored = byId.get(token);
      if (stored) {
        push(toExportRecord(stored));
        return;
      }
      if (looksLikeWallpaperSource(token)) {
        push({ id: token, uri: token });
      }
    });
  }

  if (records.length === 0) {
    throw new BackupError(
      'E_EXPORT_WALLPAPERS',
      tokens.length === 0
        ? tr('settings.backup.errors.noWallpapers')
        : tr('settings.backup.errors.noSelectedWallpapers'),
    );
  }

  try {
    const result = await write.call(module, JSON.stringify(records));
    const answer = (result ?? {}) as {
      count?: unknown;
      folder?: unknown;
      videos?: unknown;
    };
    const count =
      typeof answer.count === 'number' && Number.isFinite(answer.count)
        ? Math.max(0, Math.round(answer.count))
        : typeof result === 'number' && Number.isFinite(result)
          ? Math.max(0, Math.round(result))
          : records.length;
    const videos =
      typeof answer.videos === 'number' && Number.isFinite(answer.videos)
        ? Math.max(0, Math.round(answer.videos))
        : 0;
    const folder =
      typeof answer.folder === 'string' && answer.folder.trim()
        ? answer.folder.trim()
        : tr('settings.backup.defaultPicturesFolder');
    return { count, folder, videos };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_EXPORT_WALLPAPERS',
      tr('settings.backup.errors.exportWallpapersFailed'),
    );
  }
}

/* ------------------------------------------------------------------- reading */

/**
 * Legacy text-only picker (`WallpaperModule.importBackupZip` / `importBackup`).
 * Kept for callers that only need the JSON text; the media-aware path is
 * [pickBackupArchive].
 */
export async function pickBackupFile(): Promise<string> {
  const module = backupModule();
  const pick =
    module?.importBackupZip ?? module?.importBackup ?? module?.pickBackupFile;
  if (!module || typeof pick !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noImportBridge'),
    );
  }

  try {
    const json = await pick.call(module);
    if (typeof json !== 'string') {
      throw new BackupError(
        'E_BACKUP_READ',
        tr('settings.backup.errors.readInvalid'),
      );
    }
    if (json === '') {
      throw new BackupError('E_BACKUP_CANCELLED', tr('settings.backup.cancelled'));
    }
    if (!json.trim()) {
      throw new BackupError('E_BACKUP_READ', tr('settings.backup.errors.empty'));
    }
    return json;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_BACKUP_READ',
      tr('settings.backup.errors.readFailed'),
    );
  }
}

/* ------------------------------------------------------------- archive import */

type RawMedia = { entry: string; uri: string };
type RawArchive = {
  backupJson: string;
  media: RawMedia[];
  missing: string[];
  ignored: number;
  source: string;
};

function normalizeBackupEntry(entry: string): string {
  return entry.replace(/\\/g, '/').trim().replace(/^\/+/, '');
}

/** Read the native archive map (or a legacy JSON string) into one shape. */
function readRawArchive(value: unknown): RawArchive | null {
  if (typeof value === 'string') {
    if (value === '') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isJsonObject(parsed) && typeof parsed.backupJson === 'string') {
          return readRawArchive(parsed);
        }
      } catch {
        // not an envelope: a plain backup document
      }
    }
    return { backupJson: value, media: [], missing: [], ignored: 0, source: 'text' };
  }
  if (!isJsonObject(value)) return null;
  const source = value.backupJson ?? value.backup ?? value.json;
  if (typeof source === 'string') {
    const media: RawMedia[] = [];
    if (Array.isArray(value.media)) {
      value.media.forEach((entry) => {
        if (!isJsonObject(entry)) return;
        const mediaEntry = normalizeBackupEntry(asString(entry.entry));
        const uri = asString(entry.uri).trim();
        if (mediaEntry && uri) media.push({ entry: mediaEntry, uri });
      });
    }
    const ignoredRaw = value.ignoredEntries;
    const ignored =
      typeof ignoredRaw === 'number' && Number.isFinite(ignoredRaw)
        ? Math.max(0, Math.round(ignoredRaw))
        : 0;
    return {
      backupJson: source,
      media,
      missing: asStringList(value.missing)
        .map((entry) => normalizeBackupEntry(entry))
        .filter((entry) => entry.length > 0),
      ignored,
      source: asString(value.source) || 'archive',
    };
  }
  // Tolerate a bridge that resolved the backup object itself.
  if (Array.isArray(value.wallpapers)) {
    return {
      backupJson: JSON.stringify(value),
      media: [],
      missing: [],
      ignored: 0,
      source: 'object',
    };
  }
  return null;
}

async function requestArchiveImport(): Promise<RawArchive | null> {
  const module = backupModule();
  if (!module) {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noImportBridge'),
    );
  }
  if (typeof module.importBackupArchive === 'function') {
    try {
      const raw = await module.importBackupArchive();
      if (raw === '' || raw === null || raw === undefined) return null;
      const normalized = readRawArchive(raw);
      if (!normalized) {
        throw new BackupError(
          'E_BACKUP_READ',
          tr('settings.backup.errors.readInvalid'),
        );
      }
      return normalized;
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw toBackupError(
        error,
        'E_BACKUP_READ',
        tr('settings.backup.errors.readFailed'),
      );
    }
  }

  const pick =
    module.importBackupZip ?? module.importBackup ?? module.pickBackupFile;
  if (typeof pick !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noImportBridge'),
    );
  }
  try {
    const text = await pick.call(module);
    if (typeof text !== 'string') {
      throw new BackupError(
        'E_BACKUP_READ',
        tr('settings.backup.errors.readInvalid'),
      );
    }
    if (text === '') return null;
    if (!text.trim()) {
      throw new BackupError('E_BACKUP_READ', tr('settings.backup.errors.empty'));
    }
    return { backupJson: text, media: [], missing: [], ignored: 0, source: 'text' };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_BACKUP_READ',
      tr('settings.backup.errors.readFailed'),
    );
  }
}

/** Rewrite a parsed backup's uris to the media files the native side extracted. */
function attachImportedMedia(
  backup: BackupFile,
  raw: RawArchive,
): ImportedBackup {
  const warnings = [...(backup.warnings ?? [])];
  const copied = new Map<string, string>();
  raw.media.forEach(({ entry, uri }) => {
    const key = normalizeBackupEntry(entry);
    if (key) copied.set(key, uri);
  });
  const manifestEntries = new Set<string>();
  const missing = new Set<string>(
    raw.missing.map((entry) => normalizeBackupEntry(entry)).filter(Boolean),
  );
  let mediaRestored = 0;

  (backup.media ?? []).forEach((entry) => {
    const key = normalizeBackupEntry(entry.entry);
    manifestEntries.add(key);
    const localUri = copied.get(key);
    if (!localUri) {
      missing.add(key);
      return;
    }
    const wallpaper = backup.wallpapers.find(
      (candidate) => candidate.id === entry.id,
    );
    if (!wallpaper) {
      // A media entry that names no wallpaper must not vanish silently.
      missing.add(key);
      return;
    }
    if (entry.kind === 'video') wallpaper.videoUri = localUri;
    else wallpaper.uri = localUri;
    entry.uri = localUri;
    mediaRestored += 1;
  });

  const unreferenced = Array.from(copied.keys()).filter(
    (key) => !manifestEntries.has(key),
  );
  if (unreferenced.length > 0) {
    warnings.push(
      tr('settings.backup.warnings.unreferencedMedia', {
        count: unreferenced.length,
      }),
    );
  }
  if (raw.ignored > 0) {
    warnings.push(
      tr('settings.backup.warnings.ignoredEntries', { count: raw.ignored }),
    );
  }
  backup.warnings = warnings;

  return {
    backup,
    mediaRestored,
    missingMedia: Array.from(missing),
  };
}

function prepareImportedBackup(raw: RawArchive): ImportedBackup {
  const backup = parseBackup(raw.backupJson);
  return attachImportedMedia(backup, raw);
}

/**
 * Picks a backup, extracts its media into app storage, validates the JSON and
 * rewrites the wallpaper uris. Throws `E_BACKUP_CANCELLED` when the picker is
 * dismissed.
 */
export async function pickBackupArchive(): Promise<ImportedBackup> {
  const raw = await requestArchiveImport();
  if (!raw) {
    throw new BackupError(
      'E_BACKUP_CANCELLED',
      tr('settings.backup.cancelled'),
    );
  }
  return prepareImportedBackup(raw);
}

/**
 * Restores a backup ZIP that was downloaded as base64 (WebDAV GET): the native
 * side writes it to the cache, extracts every media entry, then the JSON is
 * validated and its uris rewritten. Does not apply the backup to the store.
 */
export async function importBackupArchiveBase64(
  base64: string,
): Promise<ImportedBackup> {
  const module = backupModule();
  const read = module?.importBackupArchiveData;
  if (!module || typeof read !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      tr('settings.backup.errors.noDataImport'),
    );
  }
  if (!base64 || !base64.trim()) {
    throw new BackupError('E_BACKUP_READ', tr('settings.backup.errors.empty'));
  }
  try {
    const raw = await read.call(module, base64);
    const normalized = readRawArchive(raw);
    if (!normalized) {
      throw new BackupError(
        'E_BACKUP_READ',
        tr('settings.backup.errors.readInvalid'),
      );
    }
    return prepareImportedBackup(normalized);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(
      error,
      'E_BACKUP_READ',
      tr('settings.backup.errors.readFailed'),
    );
  }
}

/* ---------------------------------------------------------------- validation */

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asPositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed)
    : fallback;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

const RULE_TRIGGERS: readonly Rule['trigger'][] = [
  'daily',
  'interval',
  'screen',
  'battery',
  'weekday',
  'wifi',
  'sunrise',
  'parallax',
];
const PLAY_MODES: readonly PlayMode[] = ['sequence', 'random', 'shuffle'];

function asPlayMode(value: unknown, fallback: PlayMode): PlayMode {
  return PLAY_MODES.includes(value as PlayMode)
    ? (value as PlayMode)
    : fallback;
}

const FIELD_LABEL_KEYS = {
  wallpapers: 'settings.backup.fields.wallpapers',
  pools: 'settings.backup.fields.pools',
  poolItems: 'settings.backup.fields.poolItems',
  rules: 'settings.backup.fields.rules',
  media: 'settings.backup.fields.media',
} as const;

type FieldName = keyof typeof FIELD_LABEL_KEYS;

function fieldLabel(field: FieldName): string {
  return tr(FIELD_LABEL_KEYS[field]);
}

function badEntry(field: FieldName, index: number): BackupError {
  return new BackupError(
    'E_BACKUP_SHAPE',
    tr('settings.backup.errors.badEntry', {
      field: fieldLabel(field),
      index: index + 1,
    }),
  );
}

/** Reads one array field, rejecting a backup that does not carry it at all. */
function readList<T>(
  value: unknown,
  field: FieldName,
  read: (entry: unknown, index: number) => T,
): T[] {
  if (!Array.isArray(value)) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      tr('settings.backup.errors.missingList', { field: fieldLabel(field) }),
    );
  }
  return value.map(read);
}

function readWallpaper(
  value: unknown,
  index: number,
  warnings: string[],
): BackupWallpaper {
  if (!isJsonObject(value)) throw badEntry('wallpapers', index);
  const raw = { ...value };
  const id = asString(raw.id).trim();
  const uri = asString(raw.uri).trim();
  if (!id || !uri) throw badEntry('wallpapers', index);

  let framing: BackupFraming | null = null;
  if (raw.framing !== undefined && raw.framing !== null) {
    framing = readFramingValue(raw.framing);
    if (!framing) {
      warnings.push(
        tr('settings.backup.warnings.badFraming', { id }),
      );
    }
  }

  const record: BackupWallpaper = {
    ...(raw as Partial<BackupWallpaper>),
    id,
    uri,
    title: asString(raw.title).trim() || id,
    width: asPositiveInt(raw.width, FALLBACK_WIDTH),
    height: asPositiveInt(raw.height, FALLBACK_HEIGHT),
    favorite: raw.favorite === true,
    createdAt: asFiniteNumber(raw.createdAt, 0),
    framing: framing ?? null,
    size:
      typeof raw.size === 'number' &&
      Number.isFinite(raw.size) &&
      raw.size >= 0
        ? raw.size
        : 0,
  };
  if (
    typeof raw.videoSize === 'number' &&
    Number.isFinite(raw.videoSize) &&
    raw.videoSize >= 0
  ) {
    record.videoSize = raw.videoSize;
  } else {
    delete record.videoSize;
  }
  // Live Photo wallpapers round-trip: `live` is three-valued in the store
  // (`undefined` = never probed), so an absent field must not become `false`.
  if (raw.live === true || raw.live === false) record.live = raw.live;
  else delete record.live;
  const videoUri = asString(raw.videoUri).trim();
  if (videoUri) record.videoUri = videoUri;
  else delete record.videoUri;
  return record;
}

function readPool(value: unknown, index: number): Pool {
  if (!isJsonObject(value)) throw badEntry('pools', index);
  const id = asString(value.id).trim();
  if (!id) throw badEntry('pools', index);
  return {
    ...(value as Partial<Pool>),
    id,
    name: asString(value.name).trim() || id,
    kind: value.kind === 'favorites' ? 'favorites' : 'user',
  };
}

function readPoolItem(value: unknown, index: number): PoolItem {
  if (!isJsonObject(value)) throw badEntry('poolItems', index);
  const poolId = asString(value.poolId).trim();
  const wallpaperId = asString(value.wallpaperId).trim();
  if (!poolId || !wallpaperId) throw badEntry('poolItems', index);
  return {
    ...(value as Partial<PoolItem>),
    poolId,
    wallpaperId,
    orderIndex: asFiniteNumber(value.orderIndex, index),
  };
}

function readRule(value: unknown, index: number): Rule {
  if (!isJsonObject(value)) throw badEntry('rules', index);
  const id = asString(value.id).trim();
  if (!id) throw badEntry('rules', index);

  const rawScreens = isJsonObject(value.screens) ? value.screens : {};
  const rawOrder = isJsonObject(value.order) ? value.order : {};
  const rawTrigger = asString(value.trigger).trim();
  let trigger: Rule['trigger'];
  if (rawTrigger === 'unlock') {
    // Legacy trigger folded to its replacement, as the rest of the app does.
    trigger = 'parallax';
  } else if (RULE_TRIGGERS.includes(rawTrigger as Rule['trigger'])) {
    trigger = rawTrigger as Rule['trigger'];
  } else if (rawTrigger) {
    // Unknown future trigger: preserve it rather than silently turning it into
    // an interval rule the user never configured.
    trigger = rawTrigger as Rule['trigger'];
  } else {
    trigger = 'interval';
  }

  const screens = {
    ...rawScreens,
    lock: asStringList(rawScreens.lock),
    home: asStringList(rawScreens.home),
  } as Rule['screens'];
  const order = {
    ...rawOrder,
    lock: asPlayMode(rawOrder.lock, 'sequence'),
    home: asPlayMode(rawOrder.home, 'sequence'),
  } as Rule['order'];

  const rule: Rule = {
    ...(value as Partial<Rule>),
    id,
    name:
      asString(value.name).trim() ||
      tr('settings.backup.ruleFallbackName', { index: index + 1 }),
    trigger,
    config: isJsonObject(value.config) ? value.config : {},
    screens,
    order,
    active: value.active !== false,
  };

  const targetPoolId = asString(value.targetPoolId).trim();
  if (targetPoolId) rule.targetPoolId = targetPoolId;
  else delete rule.targetPoolId;
  return rule;
}

function readLicenceValue(value: unknown): Licence | null {
  if (!isJsonObject(value)) return null;
  if (value.tier !== 'pro') return null;
  const code = asString(value.code).trim();
  if (!code) return null;
  return {
    ...(value as Partial<Licence>),
    tier: 'pro',
    code,
    activatedAt: asFiniteNumber(value.activatedAt, 0),
  };
}

/**
 * The settings slice, hardened field by field. Unknown keys are preserved: the
 * 壁纸质量 / 后台常驻 / 通知设置 fields live outside the shared `Settings` type,
 * and a backup restored by a build that knows them must not drop them.
 */
function readSettings(value: unknown): Settings {
  const raw = isJsonObject(value) ? value : {};
  const merged = { ...DEFAULT_SETTINGS, ...raw } as Settings;
  const licence = readLicenceValue(raw.licence);
  const language =
    raw.language === 'en' || raw.language === 'zh' || raw.language === 'system'
      ? raw.language
      : DEFAULT_SETTINGS.language;
  return {
    ...merged,
    language,
    accent: asString(raw.accent).trim() || DEFAULT_SETTINGS.accent,
    target:
      raw.target === 'lock' || raw.target === 'home' ? raw.target : 'both',
    rotationMinutes: asPositiveInt(
      raw.rotationMinutes,
      DEFAULT_SETTINGS.rotationMinutes,
    ),
    syncEnabled: raw.syncEnabled === true,
    syncUrl: asString(raw.syncUrl),
    lastSyncAt:
      typeof raw.lastSyncAt === 'number' && Number.isFinite(raw.lastSyncAt)
        ? raw.lastSyncAt
        : null,
    licence,
    licenseTier: licence ? 'pro' : 'free',
  };
}

function readMedia(value: unknown): BackupMediaEntry[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      tr('settings.backup.errors.missingList', { field: fieldLabel('media') }),
    );
  }
  return value.map((entry, index) => {
    if (!isJsonObject(entry)) throw badEntry('media', index);
    const id = asString(entry.id).trim();
    const entryName = normalizeBackupEntry(asString(entry.entry));
    const uri = asString(entry.uri).trim();
    const kind =
      entry.kind === 'video' ? 'video' : entry.kind === 'image' ? 'image' : null;
    if (!id || !entryName || !uri || !kind) throw badEntry('media', index);
    const media: BackupMediaEntry = {
      ...(entry as Partial<BackupMediaEntry>),
      id,
      kind,
      entry: entryName,
      uri,
    };
    if (
      typeof entry.size === 'number' &&
      Number.isFinite(entry.size) &&
      entry.size >= 0
    ) {
      media.size = entry.size;
    } else {
      delete media.size;
    }
    return media;
  });
}

function readFlags(value: unknown): BackupFlags {
  if (!isJsonObject(value)) {
    return { onboarded: false, coach: [], present: false };
  }
  const flags: BackupFlags = {
    ...(value as Partial<BackupFlags>),
    onboarded: value.onboarded === true,
    coach: asStringList(value.coach),
    present: true,
  };
  if ('rawOnboarded' in value) {
    flags.rawOnboarded =
      typeof value.rawOnboarded === 'string' ? value.rawOnboarded : null;
  }
  if ('rawCoach' in value) {
    flags.rawCoach = typeof value.rawCoach === 'string' ? value.rawCoach : null;
  }
  return flags;
}

function readActive(value: unknown): BackupActive {
  const raw = isJsonObject(value) ? value : {};
  return {
    homeWallpaperId: asString(raw.homeWallpaperId).trim() || null,
    lockWallpaperId: asString(raw.lockWallpaperId).trim() || null,
  };
}

function readCursors(value: unknown): Record<string, number> {
  if (!isJsonObject(value)) return {};
  const cursors: Record<string, number> = {};
  Object.keys(value).forEach((key) => {
    const cursor = value[key];
    if (typeof cursor === 'number' && Number.isFinite(cursor)) {
      cursors[key] = cursor;
    }
  });
  return cursors;
}

function readRuleFires(value: unknown): Record<string, RuleFireState> {
  if (!isJsonObject(value)) return {};
  const fires: Record<string, RuleFireState> = {};
  Object.keys(value).forEach((key) => {
    const entry = value[key];
    if (!isJsonObject(entry)) return;
    fires[key] = {
      ...(entry as Partial<RuleFireState>),
      lastFireAt: asFiniteNumber(entry.lastFireAt, 0),
      lastSlot: typeof entry.lastSlot === 'string' ? entry.lastSlot : null,
    };
  });
  return fires;
}

/**
 * The schema version [parseBackup] must accept.
 *
 * A missing version is this build's own: the zustand `persist` payload has no
 * header. A version above [BACKUP_SCHEMA] was written by a newer app, whose
 * fields this build cannot understand, so it is refused instead of being
 * half-understood.
 */
function readSchema(value: unknown): number {
  if (value === undefined || value === null || value === '') return BACKUP_SCHEMA;

  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      tr('settings.backup.errors.schemaInvalid'),
    );
  }

  const schema = Math.round(parsed);
  if (schema > BACKUP_SCHEMA) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      tr('settings.backup.errors.schemaNewer', {
        schema,
        supported: BACKUP_SCHEMA,
      }),
    );
  }
  return schema;
}

/**
 * Parses and validates a backup document.
 *
 * Accepts this service's export and a raw zustand `persist` payload (wrapped in
 * `state`). Records are never dropped here: unknown fields are preserved, and
 * broken references are reported as warnings (or validated when a record is
 * structurally unusable). Throws [BackupError] with `E_BACKUP_JSON` for broken
 * JSON and `E_BACKUP_SHAPE` for an invalid document / newer schema.
 */
export function parseBackup(json: string): BackupFile {
  if (typeof json !== 'string' || !json.trim()) {
    throw new BackupError(
      'E_BACKUP_JSON',
      tr('settings.backup.errors.emptyBackup'),
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new BackupError(
      'E_BACKUP_JSON',
      tr('settings.backup.errors.invalidJson'),
    );
  }

  if (!isJsonObject(decoded)) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      tr('settings.backup.errors.rootNotObject'),
    );
  }

  const root = isJsonObject(decoded.state) ? decoded.state : decoded;
  const schema = readSchema(root.schema);
  const warnings: string[] = [];

  const wallpapers = readList(root.wallpapers, 'wallpapers', (entry, index) =>
    readWallpaper(entry, index, warnings),
  );
  const pools = readList(root.pools, 'pools', readPool);
  const poolItems = readList(root.poolItems, 'poolItems', readPoolItem);
  const rules = readList(root.rules, 'rules', readRule);
  const settings = readSettings(root.settings);
  const licence = readLicenceValue(root.licence) ?? settings.licence ?? null;
  const media = readMedia(root.media);
  const flags = readFlags(root.flags);
  const active = readActive(
    isJsonObject(root.active) ? root.active : root,
  );
  const cursors = readCursors(root.cursors);
  const ruleFires = readRuleFires(root.ruleFires);

  // Keep unknown fields (and the whole licence record) exactly as they were.
  const restoredSettings: Settings = {
    ...settings,
    licence,
    licenseTier: licence ? 'pro' : 'free',
  };

  return {
    app: asString(root.app) || BACKUP_APP,
    schema,
    version: asString(root.version) || APP_VERSION,
    exportedAt: asString(root.exportedAt) || new Date().toISOString(),
    wallpapers,
    pools,
    poolItems,
    rules,
    settings: restoredSettings,
    licence,
    flags,
    active,
    cursors,
    ruleFires,
    media,
    warnings,
  };
}

/* ----------------------------------------------------------------- restoring */

function pruneRuleFires(
  fires: Record<string, RuleFireState>,
  keep: Set<string>,
): Record<string, RuleFireState> {
  const next: Record<string, RuleFireState> = {};
  Object.keys(fires).forEach((id) => {
    if (keep.has(id)) next[id] = fires[id];
  });
  return next;
}

/**
 * Replaces the persisted library with [backup] in ONE store write, then writes
 * the framing / flags that live in AsyncStorage.
 *
 * References that no longer resolve are kept in the store where safe (album
 * entries, rule image references) and reported in `warnings`; dangling current
 * wallpaper ids are cleared and reported. Framing and flags write failures are
 * reported too — a restore never quietly loses data.
 */
export async function applyBackup(
  backup: BackupSnapshot,
): Promise<BackupCounts> {
  const warnings = [...(backup.warnings ?? [])];
  const wallpaperIds = new Set(backup.wallpapers.map((wallpaper) => wallpaper.id));
  const ruleIds = new Set(backup.rules.map((rule) => rule.id));
  const poolIds = new Set(backup.pools.map((pool) => pool.id));

  const orphanItems = backup.poolItems.filter(
    (item) => !wallpaperIds.has(item.wallpaperId),
  ).length;
  if (orphanItems > 0) {
    warnings.push(
      tr('settings.backup.warnings.poolItems', { count: orphanItems }),
    );
  }
  const orphanPoolItems = backup.poolItems.filter(
    (item) => !poolIds.has(item.poolId),
  ).length;
  if (orphanPoolItems > 0) {
    warnings.push(
      tr('settings.backup.warnings.poolItemsPool', { count: orphanPoolItems }),
    );
  }
  let missingRuleImages = 0;
  backup.rules.forEach((rule) => {
    rule.screens.lock.forEach((id) => {
      if (!wallpaperIds.has(id)) missingRuleImages += 1;
    });
    rule.screens.home.forEach((id) => {
      if (!wallpaperIds.has(id)) missingRuleImages += 1;
    });
  });
  if (missingRuleImages > 0) {
    warnings.push(
      tr('settings.backup.warnings.ruleImages', { count: missingRuleImages }),
    );
  }

  const homeCandidate = backup.active?.homeWallpaperId ?? null;
  const lockCandidate = backup.active?.lockWallpaperId ?? null;
  const homeWallpaperId =
    homeCandidate && wallpaperIds.has(homeCandidate) ? homeCandidate : null;
  const lockWallpaperId =
    lockCandidate && wallpaperIds.has(lockCandidate) ? lockCandidate : null;
  if (
    (homeCandidate && !homeWallpaperId) ||
    (lockCandidate && !lockWallpaperId)
  ) {
    warnings.push(tr('settings.backup.warnings.activeMissing'));
  }

  const sourceFires = backup.ruleFires ?? {};
  const ruleFires = pruneRuleFires(sourceFires, ruleIds);
  const droppedFires = Object.keys(sourceFires).length - Object.keys(ruleFires).length;
  if (droppedFires > 0) {
    warnings.push(
      tr('settings.backup.warnings.ruleFires', { count: droppedFires }),
    );
  }

  const licence = backup.licence ?? backup.settings.licence ?? null;
  const settings: Settings = {
    ...backup.settings,
    licence,
    licenseTier: licence ? 'pro' : 'free',
  };

  useStore.setState({
    wallpapers: backup.wallpapers,
    pools: backup.pools,
    poolItems: backup.poolItems,
    rules: backup.rules,
    settings,
    homeWallpaperId,
    lockWallpaperId,
    cursors: { ...(backup.cursors ?? {}) },
    ruleFires,
  });

  // Framing and coach/onboarding flags live outside zustand.
  let framingFailed = 0;
  await Promise.all(
    backup.wallpapers.map(async (wallpaper) => {
      try {
        await writeFraming(wallpaper.id, wallpaper.framing ?? null);
      } catch {
        framingFailed += 1;
      }
    }),
  );
  if (framingFailed > 0) {
    warnings.push(
      tr('settings.backup.warnings.framing', { count: framingFailed }),
    );
  }
  if (backup.flags) {
    try {
      await writeBackupFlags(backup.flags);
    } catch {
      warnings.push(tr('settings.backup.warnings.flags'));
    }
  }

  return {
    wallpapers: backup.wallpapers.length,
    pools: backup.pools.length,
    poolItems: backup.poolItems.length,
    rules: backup.rules.length,
    media: backup.media?.length ?? 0,
    warnings,
  };
}

/**
 * Validates the document (when given JSON) and replaces the store state with it,
 * returning the number of restored records plus any warnings.
 */
export async function restoreBackup(
  source: string | BackupSnapshot,
): Promise<BackupCounts> {
  const backup = typeof source === 'string' ? parseBackup(source) : source;
  return applyBackup(backup);
}

/** Older name for [restoreBackup], kept so existing callers keep compiling. */
export async function restore(json: string): Promise<BackupCounts> {
  return restoreBackup(json);
}
