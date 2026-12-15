/**
 * Live Photo style support — the practical Android equivalent of an iOS Live
 * Photo: **a still image plus an optional short video**.
 *
 * Android has no public "Live Photo" API, so the pair is assembled from what the
 * platform does offer:
 *
 *  - a Motion Photo — the MP4 that Pixel / GCam / Samsung cameras append to a
 *    JPEG (and describe in its XMP packet) — is detected and extracted by
 *    `LivePlaybackModule.kt` (`hasMotionPhoto` / `extractMotionVideo`);
 *  - a clip the user picked is already the moving half (see {@link isVideoUri});
 *  - the replay itself is `LiveVideoView`, a native looping `VideoView` the
 *    preview mounts full-bleed through `requireNativeComponent`.
 *
 * Setting the wallpaper keeps writing the **still frame** to the system (Android
 * offers no public way for an app to install an animated wallpaper); the replay
 * is an in-app preview, which the apply bubble in `PreviewScreen` states.
 *
 * Detection is cached per uri for the lifetime of the JS runtime: a probe reads
 * up to 256 KiB of the file, and the extraction copies the clip into the app
 * cache, so repeating either for the same photo (preview → apply → preview)
 * would be wasted work. The answer — `false` included — is what gets cached,
 * because "this is an ordinary photo" is a result too.
 */
import {
  NativeModules,
  Platform,
  requireNativeComponent,
  type HostComponent,
  type ViewProps,
} from 'react-native';

/**
 * What a source turned out to be:
 *
 *  - `live: false` — an ordinary still (or an unsupported platform);
 *  - `live: true, videoUri` — the still plus the clip the preview replays.
 *
 * `videoUri` is optional in the type rather than required because the field it
 * lands in (`Wallpaper.videoUri`) is optional too; every answer this module
 * produces for `live: true` carries one, since a badge whose tap plays nothing
 * would be worse than no badge.
 */
export type LiveInfo = {
  live: boolean;
  videoUri?: string;
};

/** The `LivePlaybackModule` bridge surface (Android only). */
type LivePlaybackNativeModule = {
  hasMotionPhoto: (uri: string) => Promise<boolean>;
  extractMotionVideo: (uri: string) => Promise<string>;
};

const native = NativeModules.LivePlaybackModule as
  | LivePlaybackNativeModule
  | undefined;

/** Extensions a picked clip can carry through the image picker. */
const VIDEO_PATH = /\.(mp4|m4v|mov|webm|3gp|mkv|avi)$/i;

/** `scheme:` at the start of an already-absolute uri. */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A fresh "not live" answer — never a shared object a caller could mutate. */
function notLive(): LiveInfo {
  return { live: false };
}

/** Whether the native replay half exists on this platform / build. */
export const livePlaybackAvailable: boolean =
  Platform.OS === 'android' && Boolean(native);

/**
 * True when [uri] (or its picker mime type) is already a video.
 *
 * The importer only asks for photos, but the module and the preview are built
 * for both halves of the pair: a caller that hands a clip to `detectLive` gets
 * `{ live: true, videoUri }` back without a native probe.
 */
export function isVideoUri(uri: string, mime?: string): boolean {
  const type = (mime ?? '').trim().toLowerCase();
  if (type.startsWith('video/')) return true;

  const clean = (uri ?? '').trim().split(/[?#]/)[0];
  return VIDEO_PATH.test(clean);
}

/**
 * The `file://` form of a native path, so the value stored on the record is an
 * uri the rest of React Native understands.
 *
 * `content://` / `http(s)://` values are passed through untouched, and an
 * already-`file://` value is left exactly as it is.
 */
export function toVideoUri(path: string): string {
  const trimmed = (path ?? '').trim();
  if (!trimmed) return '';
  if (HAS_SCHEME.test(trimmed)) return trimmed;
  return trimmed.startsWith('/') ? `file://${trimmed}` : `file:///${trimmed}`;
}

/* ------------------------------------------------------------------- cache */

/**
 * Resolved answers, keyed by uri. A Map (not an object) because a picked uri is
 * an arbitrary string, including `content://` values with `:` and `/` in them.
 */
const resolved = new Map<string, LiveInfo>();

/** Probes that are still running, so two callers share one native call. */
const running = new Map<string, Promise<LiveInfo>>();

/* --------------------------------------------------------------- detection */

/**
 * Inspects [uri] once and reports whether it is live media.
 *
 * Android Motion Photos: `hasMotionPhoto` finds the appended MP4 (XMP
 * `MicroVideoOffset` / trailing `ftyp` box, validated with `MediaExtractor`),
 * then `extractMotionVideo` writes it into the app cache and the returned
 * `videoUri` points at that copy. An ordinary photo answers `{ live: false }`
 * once its head (and, when it is a JPEG, its trailer) has been looked at; on
 * iOS / a build without the module the answer is always `{ live: false }`.
 *
 * The result is cached per uri (see the `resolved` map above), so the importer
 * and the preview's legacy-record probe can both ask without re-reading the
 * file. The promise itself never rejects: a probe that fails is reported as
 * `{ live: false }`, because "this is a plain photo" is exactly how the caller
 * must treat an unreadable file.
 */
export async function detectLive(
  uri: string,
  mime?: string,
): Promise<LiveInfo> {
  const key = (uri ?? '').trim();
  if (!key) return notLive();

  const cached = resolved.get(key);
  if (cached) return cached;

  const pending = running.get(key);
  if (pending) return pending;

  const probe = inspect(key, mime);
  running.set(key, probe);
  try {
    const info = await probe;
    resolved.set(key, info);
    return info;
  } finally {
    running.delete(key);
  }
}

/** The uncached half of {@link detectLive}. */
async function inspect(uri: string, mime?: string): Promise<LiveInfo> {
  // A picked clip is already the moving half of the pair: no probe needed.
  if (isVideoUri(uri, mime)) return { live: true, videoUri: uri };

  if (!livePlaybackAvailable || !native) return notLive();

  try {
    if (!(await native.hasMotionPhoto(uri))) return notLive();

    const extracted = await native.extractMotionVideo(uri);
    const videoUri = toVideoUri(extracted);
    if (!videoUri) return notLive();

    return { live: true, videoUri };
  } catch {
    /*
     * A still that advertises a motion track the platform cannot decode stays a
     * plain photo: marking it live would show a badge whose tap plays nothing.
     */
    return notLive();
  }
}

/* ------------------------------------------------------------ the native view */

/**
 * Props of `LiveVideoView` (`LiveVideoViewManager.kt`): the clip to replay, and
 * how to play it. Everything else is a normal `View` prop, so the preview can
 * position it with `style`.
 */
export type LiveVideoViewProps = ViewProps & {
  /** `file://` uri (or absolute path) of the clip to loop. */
  source?: string;
  /** Repeat the clip forever. Defaults to true. */
  looping?: boolean;
  /** Play silently. Defaults to true — a wallpaper replay has no soundtrack. */
  muted?: boolean;
  /** Hold the clip on its current frame. Defaults to false (it plays). */
  paused?: boolean;
};

/**
 * The replay surface: a `VideoView` inside the module, mounted by JS through
 * `requireNativeComponent`.
 *
 * `null` off Android — the preview only ever renders it for a live wallpaper,
 * and those only exist where the native module does. Resolving it lazily (at
 * import, but only on Android) also keeps a non-Android bundle / test run from
 * asking the UIManager for a view class that this platform never registers.
 */
export const LiveVideoView: HostComponent<LiveVideoViewProps> | null =
  Platform.OS === 'android'
    ? requireNativeComponent<LiveVideoViewProps>('LiveVideoView')
    : null;
