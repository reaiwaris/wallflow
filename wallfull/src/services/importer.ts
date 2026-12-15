/**
 * 导入服务 — port of actions.importImages in src/state.js and the add flow in
 * src/main.js (openAddSheet → importImages).
 *
 * Web version reads <input type="file" multiple> File objects, stores the bytes
 * in IndexedDB and records width/height from a thumbnail pass. Here the system
 * gallery returns a content:// (or file://) uri that stays valid for the app, so
 * nothing is copied or re-encoded: the picker uri becomes Wallpaper.uri.
 *
 * Wallpaper records match the store type exactly:
 *   { id, uri, title, width, height, favorite: false, createdAt, live?, videoUri? }
 * Missing dimensions fall back to 1080×1920, the same default the web importer
 * uses when it cannot measure the image.
 *
 * LIVE PHOTOS. Android has no Live Photo API, so the practical equivalent is a
 * still plus an optional short video. After the picker returns, every asset is
 * probed once by `detectLive` (src/services/live.ts): a Motion Photo — the MP4
 * a Pixel / Samsung camera appends to the JPEG — answers `live: true` with the
 * extracted clip's uri, a plain photo answers `live: false`. The flag is stored
 * either way, so "ordinary still" and "never probed" stay distinguishable on the
 * record. The probe never rejects, so an import can only lose the badge, never
 * the photo.
 */
import { launchImageLibrary, type Asset } from 'react-native-image-picker';

import { detectLive, type LiveInfo } from './live';
import { useStore, type Wallpaper } from '../store/state';

/** src/state.js importImages: width || 1080, height || 1920 */
const FALLBACK_WIDTH = 1080;
const FALLBACK_HEIGHT = 1920;
/** src/state.js: file name without extension, else t("grid.import") */
const FALLBACK_TITLE = '导入壁纸';

export type ImportResult = {
  /** wallpapers appended to the library */
  imported: number;
  /** assets that could not become a wallpaper record (no uri) */
  failed: number;
  /** the user dismissed the system picker */
  cancelled: boolean;
  items: Wallpaper[];
};

let sequence = 0;

/** src/state.js uid("wp") — timestamp based, still unique inside one batch. */
function nextId(): string {
  sequence += 1;
  return `wp-${Date.now().toString(36)}-${sequence}`;
}

function titleFor(asset: Asset): string {
  const name = (asset.fileName ?? '').replace(/\.[^.]+$/, '').trim();
  return name || FALLBACK_TITLE;
}

/** Builds a Wallpaper record from a picker asset; the uri is reused as-is. */
export function wallpaperFromAsset(asset: Asset, createdAt: number = Date.now()): Wallpaper | null {
  const uri = asset.uri;
  if (!uri) return null;

  const width = asset.width ?? 0;
  const height = asset.height ?? 0;

  return {
    id: nextId(),
    uri,
    title: titleFor(asset),
    width: width > 0 ? width : FALLBACK_WIDTH,
    height: height > 0 ? height : FALLBACK_HEIGHT,
    favorite: false,
    createdAt,
  };
}

/**
 * Attaches the live half of a record — the `live` flag, plus the `videoUri` of
 * the replayable clip when there is one.
 *
 * `live` is always written, `false` included: that is what lets the preview tell
 * "already probed, a plain still" from "imported before this feature, probe it
 * once" (`entry.live === undefined` in PreviewScreen). A `videoUri` is only
 * stored when there really is a clip, so a plain photo keeps a single extra
 * field instead of a dangling `undefined`.
 */
export function withLive(wallpaper: Wallpaper, info: LiveInfo): Wallpaper {
  const next: Wallpaper = { ...wallpaper, live: info.live };
  if (info.videoUri) next.videoUri = info.videoUri;
  return next;
}

/** Opens the system gallery with no selection limit (selectionLimit: 0). */
export async function pickImageAssets(): Promise<{ assets: Asset[]; cancelled: boolean }> {
  try {
    const response = await launchImageLibrary({
      mediaType: 'photo',
      selectionLimit: 0,
    });
    if (response.didCancel) return { assets: [], cancelled: true };
    return { assets: response.assets ?? [], cancelled: false };
  } catch (error) {
    console.warn('[wallflow] image picker failed', error);
    return { assets: [], cancelled: false };
  }
}

/**
 * Persists the batch. Inside an album the store also appends poolItems; from the
 * global add button (no poolId) this behaves like the web library import: the
 * wallpapers only join the library and show up on 首页, newest first
 * (src/state.js uses wallpapers.unshift for imports).
 */
function saveWallpapers(items: Wallpaper[], poolId: string): void {
  if (!items.length) return;
  if (poolId) {
    useStore.getState().addWallpapers(items, poolId);
    return;
  }
  useStore.setState((state) => ({ wallpapers: [...items, ...state.wallpapers] }));
}

/**
 * Full add-sheet import: pick images, build records, probe them for a live
 * video, save them to the store.
 *
 * The probes run one after another rather than in parallel: each one reads the
 * head of the file and may decode a video track, so a batch of photos would
 * otherwise hold several decoders and several file descriptors open at once.
 * Returns counts so the caller can toast "已导入 N 张" like the WebView build.
 */
export async function importImages(poolId: string = ''): Promise<ImportResult> {
  const { assets, cancelled } = await pickImageAssets();
  if (cancelled) return { imported: 0, failed: 0, cancelled: true, items: [] };

  const createdAt = Date.now();
  const items: Wallpaper[] = [];
  let failed = 0;

  for (const asset of assets) {
    const wallpaper = wallpaperFromAsset(asset, createdAt);
    if (!wallpaper) {
      failed += 1;
      continue;
    }
    // `{ live: false }` on a plain photo, `{ live: true, videoUri }` on a live one
    const info = await detectLive(wallpaper.uri, asset.type);
    items.push(withLive(wallpaper, info));
  }

  saveWallpapers(items, poolId);
  return { imported: items.length, failed, cancelled: false, items };
}
