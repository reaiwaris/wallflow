/**
 * 备份与恢复 — the backup service behind the 备份与恢复 settings sheet.
 *
 * A backup is one JSON document with the five persisted library slices:
 *
 *   wallpapers  the library records (uri, title, dimensions, favourite …)
 *   pools       the albums
 *   poolItems   the album membership / order
 *   rules       the automation rules
 *   settings    every setting, including the fields this build does not type yet
 *
 * The document is stored inside a real ZIP archive (schema unchanged):
 * `exportBackup()` hands the JSON to `WallpaperModule.exportBackupZip`, which
 * writes `backup.json` at the root of `WallFlow-backup-yyyyMMdd-HHmm.zip` in
 * `Downloads/WallFlow` (MediaStore on API 29+, a real file below that) and
 * resolves with the display path. `restoreBackup(json)` validates a picked
 * file and replaces the store state; the document picker lives in
 * `WallpaperModule.importBackupZip` (`ACTION_OPEN_DOCUMENT`, `application/zip`),
 * which sniffs the picked document: a ZIP has its single `backup.json` entry
 * inflated into memory (32MB limit, so a zip bomb is refused), while a plain
 * `.json` backup from an older build is read as text. A dismissed picker
 * resolves `""` instead of rejecting.
 *
 * Wallpapers are referenced by `uri`, not copied into the backup document. The
 * ZIP writer can carry image files when the native caller supplies an
 * `imagesDir`, but the library still restores its metadata records first; the
 * local image files are not rewritten from the archive. That matches the
 * reference build, which also backs up metadata only (NOTES).
 */
import { NativeModules } from 'react-native';

import {
  DEFAULT_SETTINGS,
  useStore,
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
export const BACKUP_SCHEMA = 1;
const APP_VERSION = '0.1.0';
/** src/state.js importer fallbacks, used when a record has no dimensions. */
const FALLBACK_WIDTH = 1080;
const FALLBACK_HEIGHT = 1920;

/** The five slices a backup carries. */
export type BackupSnapshot = {
  wallpapers: Wallpaper[];
  pools: Pool[];
  poolItems: PoolItem[];
  rules: Rule[];
  settings: Settings;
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
  rules: number;
};

/** What `exportBackup()` reports back to the sheet. */
export type ExportedBackup = BackupCounts & {
  /** The display path the native writer resolved (e.g. `Download/WallFlow/…zip`). */
  path: string;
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

export type BackupErrorCode =
  | 'E_BACKUP_JSON'
  | 'E_BACKUP_SHAPE'
  | 'E_BACKUP_BRIDGE'
  | 'E_BACKUP_CANCELLED'
  | 'E_BACKUP_EXPORT'
  | 'E_BACKUP_READ'
  | 'E_EXPORT_WALLPAPERS';

/**
 * Every failure this service raises. `code` is what the settings sheet branches
 * on — `E_BACKUP_CANCELLED` is a deliberate dismissal, not an error.
 */
export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

/* --------------------------------------------------------------- native bridge */

/**
 * `WallpaperModule` as seen by this service. The ZIP members are the current
 * contract; the JSON members are the previous build's, kept as a fallback so a
 * binary that has not been rebuilt yet still fails clearly instead of crashing
 * with `undefined is not a function`. Every member is optional.
 */
type BackupModule = {
  /** Writes the JSON as `backup.json` inside a real ZIP; resolves its path. */
  exportBackupZip?: (
    json: string,
    imagesDir: string | null,
  ) => Promise<string>;
  /** Legacy JSON-only writer, used only when the ZIP writer is absent. */
  exportBackup?: (json: string) => Promise<string>;
  /** Picks and reads a ZIP (or plain JSON) backup; resolves its text. */
  importBackupZip?: () => Promise<string>;
  /** Legacy JSON-only readers. */
  importBackup?: () => Promise<string>;
  pickBackupFile?: () => Promise<string>;
  /**
   * Copies wallpapers into `Pictures/WallFlow`, stills and live clips.
   *
   * Takes one JSON-string argument: an array of
   * `{ id, uri, videoUri? }` records. A JSON array (rather than bare ids) is
   * what lets a live wallpaper carry the clip the native writer copies next to
   * its still — the JS store is the only side that knows that uri, while an
   * empty request means "every wallpaper the native side knows".
   */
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
    return new BackupError('E_BACKUP_CANCELLED', '已取消选择备份文件');
  }
  return new BackupError(fallbackCode, detail || fallbackMessage);
}

/* ------------------------------------------------------------------- writing */

/**
 * A one-shot snapshot of the five persisted slices plus the provenance header.
 *
 * The header's `schema` is what [parseBackup] checks on restore: a document
 * written by a newer build carries a higher number and is refused instead of
 * being half-understood.
 */
export function buildBackup(): BackupFile {
  const state = useStore.getState();
  return {
    app: BACKUP_APP,
    schema: BACKUP_SCHEMA,
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    wallpapers: state.wallpapers,
    pools: state.pools,
    poolItems: state.poolItems,
    rules: state.rules,
    settings: state.settings,
  };
}

/** Older name for [buildBackup], kept so existing callers keep compiling. */
export const createBackup = buildBackup;

/** The exact JSON document stored as `backup.json` inside the ZIP. */
export function serializeBackup(): string {
  return JSON.stringify(buildBackup(), null, 2);
}

/**
 * Serialises the store and writes it to `Downloads/WallFlow` as a real ZIP
 * through the native module.
 *
 * [imagesDir] is optional: when the native side receives a readable directory
 * path it also stores those image files under `images/` inside the archive. The
 * JS service passes `null` because the RN build has no file API, so the archive
 * carries `backup.json` (the schema below) and the native default.
 *
 * Rejects with a [BackupError] when the bridge is missing or the write fails;
 * the settings sheet shows the message in its status line.
 */
export async function exportBackup(
  imagesDir: string | null = null,
): Promise<ExportedBackup> {
  const module = backupModule();
  const writeZip = module?.exportBackupZip;
  const writeJson = module?.exportBackup;
  if (
    !module ||
    (typeof writeZip !== 'function' && typeof writeJson !== 'function')
  ) {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      '当前版本没有接入备份导出模块，无法写入 ZIP 备份'
    );
  }

  const snapshot = buildBackup();
  const json = JSON.stringify(snapshot, null, 2);

  try {
    // The ZIP writer stores this exact document as backup.json at the root of
    // the archive; the JSON writer only remains for a binary built before the
    // ZIP container landed.
    const resolved =
      typeof writeZip === 'function'
        ? await writeZip.call(module, json, imagesDir)
        : typeof writeJson === 'function'
        ? await writeJson.call(module, json)
        : '';
    const path =
      typeof resolved === 'string' && resolved.trim()
        ? resolved.trim()
        : '系统「下载」目录';
    return {
      wallpapers: snapshot.wallpapers.length,
      pools: snapshot.pools.length,
      rules: snapshot.rules.length,
      path,
    };
  } catch (error) {
    throw toBackupError(error, 'E_BACKUP_EXPORT', '导出备份失败');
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

/**
 * The still + optional clip of one store record. `videoUri` is deliberately
 * omitted (never an empty string) when the record is an ordinary photo, so the
 * native writer only copies a video when there really is one.
 */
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

/** A token that is already a source (uri / data payload), not a library id. */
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
 * writer and resolves `{ count, folder }`.
 *
 * [idsCsv] is the selected ids as one comma (or newline / semicolon / tab)
 * separated string. **An empty string exports every wallpaper in the library**,
 * which is the call the 导出壁纸 row of the Settings sheet makes (this function
 * is the entry point it should use): the row does not need to know the ids, and
 * a library with live wallpapers still exports their clips.
 *
 * Each token is matched against the store by id first. A token that is not an
 * id but already looks like a source is exported as that source (handy for a
 * caller that only has uris). The whole record — `{ id, uri, videoUri }` — is
 * what goes to the native side, so for a live wallpaper the native writer can
 * copy the clip **next to** its still with the same basename and a `.mp4`
 * extension. Photos without a `videoUri` write the still only.
 *
 * Rejects with a [BackupError] when the bridge is missing, nothing in the
 * selection can be found in the library, or the native write fails; the sheet
 * shows the message in its status line.
 */
export async function exportWallpapers(
  idsCsv = '',
): Promise<ExportedWallpapers> {
  const module = backupModule();
  const write = module?.exportWallpapers;
  if (!module || typeof write !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      '当前版本没有接入壁纸导出模块，无法写入系统「图片」目录',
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
    // No selection: the whole library. Live records keep their videoUri.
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
        ? '没有可导出的壁纸：图库还是空的'
        : '没有可导出的壁纸：所选壁纸不在当前图库中',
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
        : '系统「图片」/WallFlow';
    return { count, folder, videos };
  } catch (error) {
    throw toBackupError(error, 'E_EXPORT_WALLPAPERS', '导出壁纸失败');
  }
}

/* ------------------------------------------------------------------- reading */

/**
 * Opens the document picker and resolves with the chosen backup's JSON text.
 *
 * The current picker accepts the exported `.zip` and, for an older backup, a
 * plain `.json`; the native reader sniffs which one was chosen. The native
 * picker answers `""` when the user dismisses it, so an empty resolved string
 * is a deliberate cancellation, not a broken file: it rejects with
 * `BackupError('E_BACKUP_CANCELLED')` and the sheet reports 已取消 without
 * treating it as a failure. A document that resolved as real text but is only
 * whitespace is a read failure (`E_BACKUP_READ`).
 */
export async function pickBackupFile(): Promise<string> {
  const module = backupModule();
  const pick =
    module?.importBackupZip ?? module?.importBackup ?? module?.pickBackupFile;
  if (!module || typeof pick !== 'function') {
    throw new BackupError(
      'E_BACKUP_BRIDGE',
      '当前版本没有接入备份导入模块，无法打开文件选择器'
    );
  }

  try {
    const json = await pick.call(module);
    if (typeof json !== 'string') {
      throw new BackupError('E_BACKUP_READ', '读取备份失败：文件内容无效');
    }
    if (json === '') {
      // The picker was dismissed: the caller reports 已取消, never an error.
      throw new BackupError('E_BACKUP_CANCELLED', '已取消选择备份文件');
    }
    if (!json.trim()) {
      throw new BackupError('E_BACKUP_READ', '备份文件为空');
    }
    return json;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw toBackupError(error, 'E_BACKUP_READ', '读取备份失败');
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
];
const PLAY_MODES: readonly PlayMode[] = ['sequence', 'random', 'shuffle'];

function asPlayMode(value: unknown, fallback: PlayMode): PlayMode {
  return PLAY_MODES.includes(value as PlayMode)
    ? (value as PlayMode)
    : fallback;
}

/** Reads one array field, rejecting a backup that does not carry it at all. */
function readList<T>(
  value: unknown,
  label: string,
  read: (entry: unknown, index: number) => T,
): T[] {
  if (!Array.isArray(value)) {
    throw new BackupError('E_BACKUP_SHAPE', `备份缺少${label}列表`);
  }
  return value.map(read);
}

function readWallpaper(value: unknown, index: number): Wallpaper {
  if (!isJsonObject(value)) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      `第 ${index + 1} 张壁纸不是对象`,
    );
  }
  const id = asString(value.id).trim();
  const uri = asString(value.uri).trim();
  if (!id || !uri) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      `第 ${index + 1} 张壁纸缺少 id 或 uri`
    );
  }
  // Live Photo wallpapers round-trip: `live` is three-valued in the store
  // (`undefined` = never probed), so an absent field must not become `false`,
  // and the clip a wallpaper plays has to survive the restore with it.
  const wallpaper: Wallpaper = {
    id,
    uri,
    title: asString(value.title).trim() || id,
    width: asPositiveInt(value.width, FALLBACK_WIDTH),
    height: asPositiveInt(value.height, FALLBACK_HEIGHT),
    favorite: value.favorite === true,
    createdAt: asFiniteNumber(value.createdAt, 0),
  };
  if (value.live === true || value.live === false) wallpaper.live = value.live;
  const videoUri = asString(value.videoUri).trim();
  if (videoUri) wallpaper.videoUri = videoUri;
  return wallpaper;
}

function readPool(value: unknown, index: number): Pool {
  if (!isJsonObject(value)) {
    throw new BackupError('E_BACKUP_SHAPE', `第 ${index + 1} 个专辑不是对象`);
  }
  const id = asString(value.id).trim();
  if (!id) {
    throw new BackupError('E_BACKUP_SHAPE', `第 ${index + 1} 个专辑缺少 id`);
  }
  return {
    id,
    name: asString(value.name).trim() || id,
    kind: value.kind === 'favorites' ? 'favorites' : 'user',
  };
}

function readPoolItem(value: unknown, index: number): PoolItem {
  if (!isJsonObject(value)) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      `第 ${index + 1} 条专辑条目不是对象`
    );
  }
  const poolId = asString(value.poolId).trim();
  const wallpaperId = asString(value.wallpaperId).trim();
  if (!poolId || !wallpaperId) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      `第 ${index + 1} 条专辑条目缺少 poolId 或 wallpaperId`
    );
  }
  return {
    poolId,
    wallpaperId,
    orderIndex: asFiniteNumber(value.orderIndex, index),
  };
}

function readRule(value: unknown, index: number): Rule {
  if (!isJsonObject(value)) {
    throw new BackupError('E_BACKUP_SHAPE', `第 ${index + 1} 条规则不是对象`);
  }
  const id = asString(value.id).trim();
  if (!id) {
    throw new BackupError('E_BACKUP_SHAPE', `第 ${index + 1} 条规则缺少 id`);
  }

  const screens = isJsonObject(value.screens) ? value.screens : {};
  const order = isJsonObject(value.order) ? value.order : {};
  const trigger = RULE_TRIGGERS.includes(value.trigger as Rule['trigger'])
    ? (value.trigger as Rule['trigger'])
    : 'interval';

  const rule: Rule = {
    id,
    name: asString(value.name).trim() || `规则 ${index + 1}`,
    trigger,
    config: isJsonObject(value.config) ? value.config : {},
    screens: {
      lock: asStringList(screens.lock),
      home: asStringList(screens.home),
    },
    order: {
      lock: asPlayMode(order.lock, 'sequence'),
      home: asPlayMode(order.home, 'sequence'),
    },
    active: value.active !== false,
  };

  const targetPoolId = asString(value.targetPoolId).trim();
  if (targetPoolId) rule.targetPoolId = targetPoolId;
  return rule;
}

/**
 * The settings slice, hardened field by field. Unknown keys are preserved: the
 * 壁纸质量 / 后台常驻 / 通知设置 fields live outside the shared `Settings` type,
 * and a backup restored by a build that knows them must not drop them.
 */
function readSettings(value: unknown): Settings {
  const raw = isJsonObject(value) ? value : {};
  const merged = { ...DEFAULT_SETTINGS, ...raw } as Settings;
  return {
    ...merged,
    language: raw.language === 'en' ? 'en' : 'zh',
    accent: asString(raw.accent).trim() || DEFAULT_SETTINGS.accent,
    target:
      raw.target === 'lock' || raw.target === 'home' ? raw.target : 'both',
    rotationMinutes: asPositiveInt(
      raw.rotationMinutes,
      DEFAULT_SETTINGS.rotationMinutes
    ),
    syncEnabled: raw.syncEnabled === true,
    syncUrl: asString(raw.syncUrl),
    lastSyncAt:
      typeof raw.lastSyncAt === 'number' && Number.isFinite(raw.lastSyncAt)
        ? raw.lastSyncAt
        : null,
    licenseTier: raw.licenseTier === 'pro' ? 'pro' : 'free',
  };
}

/**
 * The schema version [parseBackup] must accept.
 *
 * A missing version is this build's own: the zustand `persist` payload has no
 * header, and that is a document this service is meant to read. A version
 * *above* [BACKUP_SCHEMA] was written by a newer app, whose fields this build
 * cannot understand — restoring it would silently drop them, so it is refused
 * with a readable message instead.
 */
function readSchema(value: unknown): number {
  if (value === undefined || value === null || value === '') return BACKUP_SCHEMA;

  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BackupError('E_BACKUP_SHAPE', '备份的格式版本无效，无法恢复');
  }

  const schema = Math.round(parsed);
  if (schema > BACKUP_SCHEMA) {
    throw new BackupError(
      'E_BACKUP_SHAPE',
      `备份由更新版本的应用导出（格式 v${schema}），当前版本只支持 v${BACKUP_SCHEMA}，请先升级应用`
    );
  }
  return schema;
}

/**
 * Parses and validates a backup document.
 *
 * Accepts both this service's export and a raw zustand `persist` payload (the
 * same slices wrapped in `state`), so a file copied out of AsyncStorage can
 * still be restored. Throws [BackupError] with `E_BACKUP_JSON` for broken JSON,
 * `E_BACKUP_SHAPE` for a document that is not a backup, and the same
 * `E_BACKUP_SHAPE` for one written by a newer schema version.
 */
export function parseBackup(json: string): BackupFile {
  if (typeof json !== 'string' || !json.trim()) {
    throw new BackupError('E_BACKUP_JSON', '备份文件为空');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new BackupError('E_BACKUP_JSON', '备份文件不是有效的 JSON');
  }

  if (!isJsonObject(decoded)) {
    throw new BackupError('E_BACKUP_SHAPE', '备份的根节点不是对象');
  }

  const root = isJsonObject(decoded.state) ? decoded.state : decoded;
  const schema = readSchema(root.schema);

  const wallpapers = readList(root.wallpapers, '壁纸', readWallpaper);
  const pools = readList(root.pools, '专辑', readPool);
  const rules = readList(root.rules, '规则', readRule);

  // Album entries that point at a wallpaper the backup does not contain would
  // become invisible ghosts in the restored library: drop them here.
  const wallpaperIds = new Set(wallpapers.map((wallpaper) => wallpaper.id));
  const poolItems = readList(root.poolItems, '专辑条目', readPoolItem).filter(
    (item) => wallpaperIds.has(item.wallpaperId)
  );

  return {
    app: asString(root.app) || BACKUP_APP,
    schema,
    version: asString(root.version) || APP_VERSION,
    exportedAt: asString(root.exportedAt) || new Date().toISOString(),
    wallpapers,
    pools,
    poolItems,
    rules,
    settings: readSettings(root.settings),
  };
}

/* ----------------------------------------------------------------- restoring */

function pruneRuleFires(
  fires: Record<string, RuleFireState>,
  keep: Set<string>
): Record<string, RuleFireState> {
  const next: Record<string, RuleFireState> = {};
  Object.keys(fires).forEach((id) => {
    if (keep.has(id)) next[id] = fires[id];
  });
  return next;
}

/**
 * Replaces the persisted library with [backup] in ONE store write.
 *
 * The current wallpaper ids survive only when the restored library still has
 * them, the rotation cursors reset (the restored order is new) and the fire
 * history is trimmed to the rules that came back — otherwise the trigger gate
 * could reject a rule because of a fire recorded for a different library.
 */
export function applyBackup(backup: BackupSnapshot): BackupCounts {
  const wallpaperIds = new Set(backup.wallpapers.map((wallpaper) => wallpaper.id));
  const ruleIds = new Set(backup.rules.map((rule) => rule.id));

  useStore.setState((state) => ({
    wallpapers: backup.wallpapers,
    pools: backup.pools,
    poolItems: backup.poolItems,
    rules: backup.rules,
    settings: backup.settings,
    homeWallpaperId:
      state.homeWallpaperId && wallpaperIds.has(state.homeWallpaperId)
        ? state.homeWallpaperId
        : null,
    lockWallpaperId:
      state.lockWallpaperId && wallpaperIds.has(state.lockWallpaperId)
        ? state.lockWallpaperId
        : null,
    cursors: {},
    ruleFires: pruneRuleFires(state.ruleFires, ruleIds),
  }));

  return {
    wallpapers: backup.wallpapers.length,
    pools: backup.pools.length,
    rules: backup.rules.length,
  };
}

/**
 * Validates the document and replaces the store state with it, returning the
 * number of restored records.
 *
 * A [string] is the whole restore path — JSON parse, schema / shape validation
 * ([parseBackup]) and the one store write ([applyBackup]). A [BackupSnapshot] is
 * accepted for the sheet's two-step flow: the picked file is parsed and its
 * counts shown *before* the user confirms, and this call is what actually
 * overwrites the library. Everything that can fail is a [BackupError] with a
 * message the sheet renders as is.
 */
export function restoreBackup(
  source: string | BackupSnapshot,
): BackupCounts {
  const backup = typeof source === 'string' ? parseBackup(source) : source;
  return applyBackup(backup);
}

/** Older name for [restoreBackup], kept so existing callers keep compiling. */
export function restore(json: string): BackupCounts {
  return restoreBackup(json);
}
