/* ==========================================================================
   PreviewScreen — port of src/views/preview.js and the `.preview*` rules in
   styles/screens.css / styles/components.css.

   Layout (all values read from the WebView styles, after the cascade in
   styles/screens.css — the last `.preview …` block wins):
     .preview                     absolute inset 0, bg #000, overflow hidden
     .pv-lock                     column, centred, padding-top statusbar + 66
     .pv-lock__date               16 / 700 / +0.2 letter-spacing / opacity .92
     .pv-lock__time               92 / 700 / -5 letter-spacing / line-height .98
     .preview .preview__chrome    row, space-between, left/right 17 (--gutter),
                                  top statusbar + 6, fades out when idle
     .preview__circle-btn         38px circle, gradient surface flattened to cardTop
     .preview__actions            row, space-between, gutter 17, bottom safe + 6
     .preview__actions-pill       h 56, radius 16, pad 0 20, gap 20, surface
     .preview__act                44 hit target (48 in the CSS), 24 glyph,
                                  colour #f2f2f5, on = #ff4d80
     .preview__apply              56 × 56 apply treatment, radius 16, surface
     .apply-bubble                one block, pad 6, radius 16, three 46px rows,
                                  1px hairline dividers, anchored 12px above the
                                  apply treatment
     .apply-backdrop              rgba(0,0,0,.22)
     .toast / .toast-layer        pill, 13/600, icon 15 accent, bottom safe + 84
     .sheet / .list-group         bottom sheet 84vh, row 52 inside a sheet,
                                  title 16/700, label 14/600, value 14

   CLEAN / EDGE-TO-EDGE. Unlike the WebView this screen paints no
   `.preview__slide::after` scrim: the photo runs untouched from edge to edge,
   with neither a top darkening nor a bottom shade and no opacity / tint over
   it. The same applies to the shell: while this screen is focused it marks
   itself immersive in the module-level store below, so App.tsx skips the
   shell's bottom scrim (its top ramp is per-screen TopBar, which this screen
   does not mount) and the tab bar. Cleared again on blur.

   Ink: preview.js `setInk()` averages the luminance of the top 45% of the
   photo and picks dark ink above 0.6. React Native has no canvas, so the same
   measurement is taken through react-native-view-shot: a 16 × h probe view
   holding the photo is captured as a 16 × h raw pixel buffer (Android), then
   averaged in JS. Any failure keeps the default white ink, exactly like the
   WebView's 0.2 luminance fallback. The probe is a pixel source, NOT a
   picture: it is parked outside the clipped root, so the photo is only ever
   painted once on screen (parked at the top-left corner it showed up as a
   small thumbnail of the wallpaper). The ink now serves the lock clock and the
   status bar only — it never paints a scrim over the photo.

   Framing: preview.js's touchstart / touchmove / touchend pinch-and-pan became
   a PanResponder over the full-bleed frame — two-pointer distance maths,
   1×…4×, one finger pans once the photo overflows, and a double tap glides
   back to 1×. The photo is laid out at its `object-fit: cover` size — the
   photo's aspect scaled up until it fills the frame on both axes — and an
   offset is clamped to (coverSize × scale − frameSize) / 2 per axis, i.e. the
   exact point where an edge of the photo meets an edge of the frame. A pan
   therefore only ever reveals more photo, never the black root behind it.
   The framing the user dialled in is remembered per wallpaper in
   AsyncStorage under `wallflow:pos:<id>` (preview.js used IndexedDB).

   Opening: the photo enters on a 220ms native-driver animation, opacity
   0 → 1 and scale .94 → 1, so a tap on a Home tile feels like the picture
   grows out of it — no shared-element library. A back action (button,
   hardware back or edge swipe) is held by `beforeRemove` for 160ms while the
   photo shrinks and the whole preview (black root included) fades out to the
   screen underneath, and is then dispatched.

   Applying: the untouched file and the framing saved under
   `wallflow:pos:<id>` are handed to src/native/wallpaper.ts, whose Kotlin
   module centre-covers, scales about the centre and shifts by that offset, so
   every entry point (preview, home shuffle, scheduled rule) agrees. A
   view-shot capture stays the fallback for a URI the native decoder cannot
   open (drawable / dev-server assets).

   Everything animated runs on the native driver and touches only transform /
   opacity. No reanimated, no gesture-handler.

   LIVE PHOTOS. Android has no Live Photo API, so a "live" wallpaper here is a
   still plus an optional short video — the MP4 a Motion Photo appends to its
   JPEG, or a clip the user picked. `src/services/live.ts` probes and extracts
   it, the importer stores `live` / `videoUri` on the record, and this screen
   owns the live UI:
     .preview__live   a 24px MingCute "live" glyph immediately to the right of
                      the favourite heart in the bottom pill; it only exists on
                      a live wallpaper (a record the detection says is not live
                      hides it, and so does one without a playable clip).
     inline replay    the clip is NOT an overlay: `LiveVideoView`
                      (`requireNativeComponent`, a centre-cropping VideoView
                      inside the native module) is mounted inside the preview
                      frame, at the still's own cover box and under the exact
                      same pinch / pan transform, so the still and the video
                      share one rect and the lock clock, the top circular
                      buttons and the bottom action pill all stay on screen and
                      usable while it plays. The badge toggles play / stop,
                      turns brand-coloured while the clip runs and returns to
                      white when it stops, and the chrome is kept awake for the
                      whole playback (`.preview--idle` never fades it away
                      mid-clip). The clip loops, muted.
     apply bubble     a fourth 动态壁纸 row under the still 锁屏 / 主屏 / 两者
                      choices. It stores the clip for `WallflowLiveWallpaperService`
                      (the native `setLiveWallpaper`, or the `setLiveWallpaperVideo`
                      + `openLiveWallpaperPicker` pair on the shipped module) and
                      hands the user to the system picker, which is the only public
                      way to bind an animated wallpaper. The system wallpaper is
                      still the still frame: `WallpaperManager.setBitmap` cannot
                      animate, which is why the three normal rows stay.
   ========================================================================== */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Animated,
  AppState,
  Easing,
  Image,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  Vibration,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeTouchEvent,
  type PanResponderGestureState,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { captureRef, releaseCapture } from 'react-native-view-shot';
import {
  useFocusEffect,
  useNavigation,
  useRoute,
  type RouteProp,
} from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Svg, { Circle, Defs, RadialGradient, Stop } from 'react-native-svg';

import { Icon, type IconName } from '../components/Icon';
import { useCoach } from '../components/CoachMark';
import LiveBadge from '../components/LiveBadge';
import ScalePressable from '../components/Pressable/ScalePressable';
import { wallpaper as wallpaperBridge } from '../native/wallpaper';
import {
  canOpenLiveWallpaperPicker,
  canSetLiveWallpaper,
  canSetLiveWallpaperVideo,
  isLiveWallpaperSelected as readLiveWallpaperSelected,
  openLiveWallpaperPicker as openLiveWallpaperPickerNative,
  setLiveWallpaper as setLiveWallpaperNative,
  setLiveWallpaperVideo as setLiveWallpaperVideoNative,
  saveWallpaperFraming,
  subscribeLiveWallpaperSelected,
} from '../native/wallpaper';
import { photo, tap } from '../services/haptics';
import { LiveVideoView, detectLive } from '../services/live';
import { useStore, type Pool } from '../store/state';
import { useT } from '../i18n';
import { colors, radius, space } from '../theme';
import type { RootStackParamList } from '../../App';

/* ----------------------------------------------------------------- tokens */

/**
 * `linear-gradient(180deg, #1b1b21 0%, #131317 100%)` is flattened to
 * colors.cardTop everywhere in the RN build (App.tsx tab bar, cards, sheets),
 * so the preview controls share the exact same surface.
 */
const SURFACE = colors.cardTop;

/** .preview .preview__chrome top: calc(var(--statusbar-h) + 6px). */
const CHROME_TOP_GAP = 6;
/**
 * `.preview .preview__chrome { left: var(--gutter); right: var(--gutter) }` is
 * the last word in the cascade: the `padding-left/right: 24px` rules further
 * up are reset by `.preview .preview__chrome { padding: 0 !important }`, so
 * both buttons sit on the 17px gutter, exactly like the action bar below.
 */
const CHROME_INSET = space.gutter; // 17
/** .preview__circle-btn — 38 × 38, border-radius 50%. */
const CHROME_SIZE = 38;
/** .preview__circle-btn svg — 19px. */
const CHROME_ICON = 19;
/** .preview--idle: chrome + actions fade out 3.2s after the last touch. */
const CHROME_IDLE_MS = 3200;
const CHROME_IDLE_FADE_MS = 280;
const CHROME_IDLE_SHIFT = 10;

/** .pv-lock padding-top: calc(var(--statusbar-h) + 66px). */
const LOCK_TOP_GAP = 66;

/** .preview__actions bottom: calc(var(--safe-bottom) + 6px). */
const ACTIONS_BOTTOM_GAP = 6;
/** .preview__actions-pill — height 56, radius r-lg, padding 0 20, gap 20. */
const PILL_HEIGHT = 56;
const PILL_PAD_X = 20;
const PILL_GAP = 20;
/**
 * The acts of the action row: the heart and the folder sit inside the pill at
 * 44 × 44 (with the live badge between them on a live wallpaper), and the phone
 * act gets the apply treatment on the right.
 */
const ACT_SIZE = 44;
const ACT_ICON = 24;
/** .preview__act colour and the `.preview__act--on` override (#ff4d80). */
const ACT_COLOR = '#F2F2F5';
const ACT_ON_COLOR = '#FF4D80';
/**
 * The live badge sits immediately right of the heart, inside the same pill: a
 * 24px MingCute "live" glyph, white at 90% at rest. It only exists on a live
 * wallpaper, keeps the same 44px hit target as the acts, and turns the brand
 * accent (fully opaque) while the clip is playing so the toggle reads as on.
 */
const LIVE_ICON_SIZE = 24;
const LIVE_ICON_COLOR = '#FFFFFF';
const LIVE_ICON_OPACITY = 0.9;
/** Playing: `.preview__act--on` reads brand, so the glyph follows the accent. */
const LIVE_ICON_ON_COLOR = colors.accent;
const LIVE_ICON_ON_OPACITY = 1;
/**
 * The apply bubble's live row stores the clip and lets the native module bind
 * `WallflowLiveWallpaperService` directly; only when the OS refuses that direct
 * call is the user handed to the system preview. This is the hint for that
 * remaining step — the normal, in-app success shows 已设为动态壁纸 instead.
 */
const LIVE_PICK_HINT = 'preview.livePickHint';
/** Native status: the clip is stored but the service is not bound yet. */
const LIVE_NEEDS_USER_PICK = 'needs_user_pick';
/** `.preview__apply` — square apply treatment, same height as the pill. */
const APPLY_W = 56;
const APPLY_H = 56;
/** .preview__apply--busy: 900ms ease-in-out loop, scale .93 / opacity .65. */
const APPLY_BUSY_MS = 900;
const APPLY_BUSY_SCALE = 0.93;
const APPLY_BUSY_OPACITY = 0.65;
/** .apply-flash — a 280px radial ring, .25 → 1.55 in 560ms. */
const FLASH_SIZE = 280;
const FLASH_MS = 560;
const FLASH_FROM_SCALE = 0.25;
const FLASH_TO_SCALE = 1.55;
const FLASH_FROM_OPACITY = 0.9;

/**
 * .apply-bubble: ONE rounded block — 6px of padding, three 46px rows split by
 * 1px hairlines, 154 wide (the 142px rows plus the padding). It is anchored
 * 12px above the apply treatment, exactly like preview.js
 * (`bottom = hostRect.bottom - anchorRect.top + 12`).
 */
const BUBBLE_W = 154;
const BUBBLE_PAD = 6;
const BUBBLE_ROW_H = 46;
const BUBBLE_GAP = 12;
/** The block rises 12px and fades in over 160ms, and leaves the same way. */
const BUBBLE_MS = 160;
const BUBBLE_SHIFT = 12;
/** .apply-backdrop background: 220ms var(--ease-out). */
const BUBBLE_BACKDROP_MS = 220;

/** .toast-layer (detail screens): calc(var(--safe-bottom) + 84px). */
const TOAST_BOTTOM = 84;
/** ui.js toast() hold time before the fade-out. */
const TOAST_VISIBLE_MS = 2200;
/** toast-in 380ms: translateY 14 + scale .96; toast-out 220ms: 8 + .98. */
const TOAST_IN_MS = 380;
const TOAST_OUT_MS = 220;
const TOAST_IN_SHIFT = 14;
const TOAST_OUT_SHIFT = 8;
const TOAST_IN_SCALE = 0.96;
const TOAST_OUT_SCALE = 0.98;

/** .sheet: bg #17171b, radius 24 24 0 0, max-height 84vh, rises 102%. */
const SHEET_BG = '#17171B';
const SHEET_MAX_HEIGHT = '84%';
const SHEET_RISE_RATIO = 1.02;
const SHEET_RISE_MS = 380;
const SHEET_FADE_MS = 260;
/** .sheet__body max-height: min(60dvh, 520px). */
const SHEET_BODY_SHARE = 0.6;
const SHEET_BODY_MAX = 520;
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;

/** preview.js setInk(): luminance > 0.6 → dark ink for the clock / status bar. */
const INK_LUMINANCE_THRESHOLD = 0.6;
const INK_LIGHT = '#FFFFFF';
const INK_DARK = '#0B0B0D';
/** Width of the luminance probe, in pixels of the captured buffer. */
const PROBE_W = 16;
/** Top share of the frame the clock / status icons sit in. */
const INK_REGION = 0.45;

/** --ease-out as finally redefined at the bottom of styles/components.css. */
const EASE_OUT = Easing.bezier(0.16, 1, 0.3, 1);
/** .sheet { transition: transform 380ms cubic-bezier(0.22, 1, 0.36, 1) }. */
const SHEET_EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** preview.js `paintZoom(true)` — transform 260ms cubic-bezier(.22,1,.36,1). */
const ZOOM_EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** --ease-spring (components.css) — toast-in and the favourite pop. */
const SPRING_EASE = Easing.bezier(0.34, 1.32, 0.64, 1);
/** preview.js: the favourite pop is 1 → 1.18 → 1 in 220ms. */
const HEART_POP_MS = 220;
const HEART_POP_SCALE = 1.18;

/**
 * The lightbox entrance / exit. Opening is a mount animation on the photo
 * itself (no shared-element library): opacity 0 → 1 and scale .94 → 1 over
 * 220ms on the native driver, so the preview grows out of the tile the finger
 * just left. A back navigation reverses the photo's scale and fades the whole
 * preview out before the stack pops, which keeps the screen from snapping to
 * black.
 */
const ENTER_MS = 220;
const ENTER_SCALE = 0.94;
const EXIT_MS = 160;
const EXIT_EASE = Easing.in(Easing.cubic);

/** preview.js pinch: the framing stays between 1× and 4×. */
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
/** Below 1.05 the framing snaps back to exactly 1× (preview.js settleZoom). */
const ZOOM_SNAP = 0.05;
/** The glide after a pinch / pan ends — the 260ms transform transition. */
const ZOOM_SETTLE_MS = 260;
/** A finger that stays inside this radius for this long is a tap. */
const TAP_SLOP = 8;
const TAP_MS = 260;
/** Two taps inside this window are a double tap (back to the untouched frame). */
const DOUBLE_TAP_MS = 280;
/** preview.js storage/positions.js: one framing record per wallpaper. */
const POSITION_KEY_PREFIX = 'wallflow:pos:';

/* --------------------------------------------------------- shell chrome store */

/**
 * The preview is a lightbox: while it is on screen the shell must not paint its
 * bottom scrim or its tab bar.
 *
 * Those two live in App.tsx, OUTSIDE the navigator and therefore outside this
 * screen's subtree, so the preview cannot hide them by rendering differently.
 * This tiny module-level store is the hand-off. A provider + context would
 * work too, but it would have to wrap the whole navigator and memoise a value
 * just to carry one boolean; the store keeps the dependency one-directional
 * (App imports the read hook, the screen writes the flag) and re-renders the
 * shell exactly once per change through useSyncExternalStore. No reanimated,
 * no gesture-handler, no new file.
 *
 * Preview sets it in a focus effect and clears it on blur, so a push / pop
 * that happens mid-transition still restores the shell before the next frame.
 */
type ChromeListener = () => void;

let previewImmersive = false;
const previewImmersiveListeners = new Set<ChromeListener>();

/** Write side — called by this screen when it gains / loses navigation focus. */
export function setPreviewImmersive(immersive: boolean): void {
  if (previewImmersive === immersive) return;
  previewImmersive = immersive;
  previewImmersiveListeners.forEach((listener) => listener());
}

function subscribePreviewImmersive(listener: ChromeListener): () => void {
  previewImmersiveListeners.add(listener);
  return () => {
    previewImmersiveListeners.delete(listener);
  };
}

function getPreviewImmersive(): boolean {
  return previewImmersive;
}

/** Read side — App.tsx skips the shades / tab bar while this is true. */
export function usePreviewImmersive(): boolean {
  return useSyncExternalStore(
    subscribePreviewImmersive,
    getPreviewImmersive,
    getPreviewImmersive
  );
}

/* ------------------------------------------------------------------ i18n */
/* The RN build carries its Chinese strings inline (see SettingsScreen), so
   these are the zh values of the preview.* / common.* keys from i18n.js. */

const SCREEN_CHOICES: readonly {
  value: 'lock' | 'home' | 'both';
  label: string;
  icon: IconName;
}[] = [
  { value: 'lock', label: 'rule.screen.lock', icon: 'lock' },
  { value: 'home', label: 'rule.screen.home', icon: 'cellphone' },
  { value: 'both', label: 'rule.screen.both', icon: 'cellphone' },
];

/* ------------------------------------------------- live wallpaper bridge */

/**
 * The live-wallpaper flow, as this screen drives it:
 *
 *  - `setLiveWallpaper(videoUri, stillUri)` stores BOTH halves and tries
 *    `WallpaperManager.setWallpaperComponent` itself. A normal bind resolves
 *    `{ ok: true, needsPick: false }`, so no system panel opens;
 *  - when the OS refuses the direct bind it resolves
 *    `{ ok: true, needsPick: true }`, and this screen calls
 *    `openLiveWallpaperPicker()`, which retries the direct bind and otherwise
 *    opens the system preview;
 *  - the picker returns asynchronously (usually with no result code), so the
 *    module emits `WallflowLiveWallpaperSelected` on resume and this screen
 *    also polls `isLiveWallpaperSelected()` on the next foreground activation.
 *  - `setLiveWallpaperVideo(uri)` is the clip-only legacy form of the path.
 *
 * The bridge wrappers live in `src/native/wallpaper.ts`; every one of them is
 * optional in the installed APK, so the still rows keep working on an older
 * build. The pair of arguments on `setLiveWallpaper` must match the Kotlin
 * signature exactly: React Native rejects the wrong arity before the call
 * reaches the module.
 */

/**
 * True when the native answer asks the user to confirm in the system picker.
 *
 * Both spellings are read: `status: 'needs_user_pick'` (the documented code)
 * and the boolean `needsPick` a newer bridge may answer without a status.
 */
function needsUserPick(result: unknown): boolean {
  if (typeof result === 'string') return result.trim() === LIVE_NEEDS_USER_PICK;
  if (result && typeof result === 'object') {
    const answer = result as { status?: unknown; needsPick?: unknown };
    if (typeof answer.status === 'string') {
      return answer.status.trim() === LIVE_NEEDS_USER_PICK;
    }
    if (typeof answer.needsPick === 'boolean') return answer.needsPick;
  }
  return false;
}

/** True when a native live-wallpaper answer is an explicit failure. */
function liveBridgeFailed(result: unknown): boolean {
  if (result === false) return true;
  if (result && typeof result === 'object') {
    return (result as { ok?: unknown }).ok === false;
  }
  return false;
}

/**
 * True only when a native answer says the service is really bound — `ok` is not
 * false and either `needsPick` is false or the answer reports `selected` /
 * `status: 'selected'`. A bare `true` from an older bridge is not enough to
 * claim 已设为动态壁纸: the user may still be in the system panel.
 */
function liveWallpaperBound(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const answer = result as {
    ok?: unknown;
    needsPick?: unknown;
    selected?: unknown;
    status?: unknown;
  };
  if (answer.ok === false) return false;
  if (answer.needsPick === false) return true;
  return (
    answer.selected === true ||
    (typeof answer.status === 'string' && answer.status.trim() === 'selected')
  );
}

/** A rejected bridge call → its native reason, never an empty string. */
function bridgeErrorText(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown };
    const message =
      typeof candidate.message === 'string' ? candidate.message.trim() : '';
    const code = typeof candidate.code === 'string' ? candidate.code.trim() : '';
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    if (code) return code;
  }
  return '';
}

/* ----------------------------------------------------------------- utils */

const pad2 = (value: number) => String(value).padStart(2, '0');

/** utils.js formatClock(). */
function formatClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** utils.js formatDateLine(), localized per the active language. */
function formatDateLine(
  date: Date,
  t: (key: string, vars?: Record<string, string | number>) => string
): string {
  return t('preview.dateLine', {
    month: date.getMonth() + 1,
    day: date.getDate(),
    weekday: t(`preview.weekday.${date.getDay()}`),
  });
}

/** Clamp a live framing value into its range. */
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** The pan / pinch transform of the framed photo, in px and scale. */
type Zoom = { scale: number; x: number; y: number };

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** ASCII → 6-bit value; -1 for padding / anything not in the alphabet. */
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/**
 * Minimal base64 decoder. Hermes has no Buffer, and the probe payload is a
 * few hundred bytes, so a hand-rolled decoder keeps the screen dependency-free.
 */
function decodeBase64(input: string, byteLength: number): Uint8Array | null {
  const out = new Uint8Array(byteLength);
  let written = 0;
  let accumulator = 0;
  let bits = 0;

  for (let index = 0; index < input.length && written < byteLength; index += 1) {
    const code = input.charCodeAt(index);
    if (code === 61 /* '=' */) break;
    const value = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (value < 0) continue;

    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (accumulator >> bits) & 0xff;
      written += 1;
      accumulator &= (1 << bits) - 1;
    }
  }

  return written === byteLength ? out : null;
}

/**
 * Average luminance (0-1) of the top `INK_REGION` rows of the buffer.
 *
 * `Bitmap.copyPixelsToBuffer()` writes the native channel order: an ARGB_8888
 * pixel is one 0xAARRGGBB int, which little-endian Android stores as
 * B, G, R, A. The snapshot is opaque, so the byte that is 255 on every pixel
 * is the alpha channel — and where it sits tells us how the other three run
 * without guessing at the endianness.
 */
function averageLuminance(bytes: Uint8Array, width: number, height: number): number {
  const pixelCount = Math.min(Math.floor(bytes.length / 4), width * height);
  if (pixelCount <= 0) return 0.2;

  // which of the four byte lanes behaves like the opaque alpha channel?
  const opaque = [0, 0, 0, 0];
  for (let index = 0; index < pixelCount; index += 1) {
    const offset = index * 4;
    for (let lane = 0; lane < 4; lane += 1) {
      if (bytes[offset + lane] === 255) opaque[lane] += 1;
    }
  }
  let alphaLane = 3;
  for (let lane = 0; lane < 4; lane += 1) {
    if (opaque[lane] > opaque[alphaLane]) alphaLane = lane;
  }
  // alpha last → B, G, R, A (little-endian ARGB); alpha first → A, R, G, B
  const redLane = alphaLane === 3 ? 2 : 1;
  const greenLane = alphaLane === 3 ? 1 : 2;
  const blueLane = alphaLane === 3 ? 0 : 3;

  const rows = Math.max(1, Math.min(height, Math.floor(height * INK_REGION)));
  let sum = 0;
  let samples = 0;
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const red = bytes[offset + redLane];
      const green = bytes[offset + greenLane];
      const blue = bytes[offset + blueLane];
      sum += (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
      samples += 1;
    }
  }

  // 0.2 is utils.js averageLuminance()'s error fallback → white ink.
  return samples > 0 ? sum / samples : 0.2;
}

/* -------------------------------------------------------------- sub-views */

const DetailRow = React.memo(function DetailRow({
  label,
  value,
  divider,
}: {
  label: string;
  value: string;
  divider: boolean;
}) {
  return (
    <View style={styles.detailRow}>
      {divider ? <View style={styles.rowDivider} /> : null}
      <Text style={styles.detailLabel} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.detailValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
});

const PoolRow = React.memo(function PoolRow({
  pool,
  count,
  divider,
  onPress,
}: {
  pool: Pool;
  count: number;
  divider: boolean;
  onPress: (pool: Pool) => void;
}) {
  const t = useT();
  const handlePress = useCallback(() => onPress(pool), [onPress, pool]);

  return (
    <Pressable
      style={({ pressed }) => [styles.poolRow, pressed && styles.poolRowPressed]}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={pool.name}
    >
      {divider ? <View style={styles.rowDivider} /> : null}
      <View style={styles.poolIcon}>
        <Icon name={pool.kind === 'favorites' ? 'heart' : 'folder'} size={22} color={colors.text} />
      </View>
      <Text style={styles.poolLabel} numberOfLines={1}>
        {pool.name}
      </Text>
      <Text style={styles.poolCount}>
        {t('preview.photoCount', { count })}
      </Text>
    </Pressable>
  );
});

/**
 * The `.sheet` shell shared by the details sheet and the add-to-album sheet:
 * scrim + rise-from-the-bottom, status-bar translucent, no animation library.
 *
 * components.css:
 *   .sheet         max-height 84vh, translateY(102%) → 0 in 380ms
 *                  cubic-bezier(0.22, 1, 0.36, 1)
 *   .scrim         opacity 0 → 1 in 260ms var(--ease-out)
 * The 102% offset needs the sheet's own height, so the first layout pass hands
 * it over before the rise starts; until then the block waits below the screen.
 */
function SheetFrame({
  visible,
  title,
  onClose,
  children,
  footer,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const t = useT();
  // before the first measurement the block sits a full screen below its place
  const rise = useRef(new Animated.Value(windowHeight)).current;
  const fade = useRef(new Animated.Value(0)).current;
  const [sheetHeight, setSheetHeight] = useState(0);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setSheetHeight((current) => (current === next ? current : next));
  }, []);

  useEffect(() => {
    if (!visible) {
      rise.setValue(windowHeight);
      fade.setValue(0);
      return;
    }
    // wait for the layout pass: translateY(102%) of the sheet, not of the screen
    if (sheetHeight <= 0) return;

    rise.setValue(sheetHeight * SHEET_RISE_RATIO);
    fade.setValue(0);
    const riseAnimation = Animated.timing(rise, {
      toValue: 0,
      duration: SHEET_RISE_MS,
      easing: SHEET_EASE,
      useNativeDriver: true,
    });
    const fadeAnimation = Animated.timing(fade, {
      toValue: 1,
      duration: SHEET_FADE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    });
    riseAnimation.start();
    fadeAnimation.start();
    return () => {
      riseAnimation.stop();
      fadeAnimation.stop();
    };
  }, [fade, rise, sheetHeight, visible, windowHeight]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.sheetRoot}>
        <Animated.View style={[styles.scrim, { opacity: fade }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('preview.a11y.close')}
          />
        </Animated.View>

        <Animated.View
          onLayout={handleLayout}
          style={[styles.sheet, { transform: [{ translateY: rise }] }]}
        >
          <View style={styles.sheetHandle} />
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {title}
            </Text>
            <ScalePressable
              style={styles.sheetClose}
              pressedStyle={styles.sheetClosePressed}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t('preview.a11y.close')}
              hitSlop={4}
            >
              {/* the icon set ships no close glyph: rotate the add glyph 45° */}
              <View style={styles.sheetCloseGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </ScalePressable>
          </View>

          {children}

          {footer ? (
            <View style={[styles.sheetFoot, { paddingBottom: Math.max(insets.bottom, SAFE_BOTTOM_MIN) + 8 }]}>
              {footer}
            </View>
          ) : null}
        </Animated.View>
      </View>
    </Modal>
  );
}

/* ----------------------------------------------------------------- screen */

export default function PreviewScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const route = useRoute<RouteProp<RootStackParamList, 'Preview'>>();
  const { wallpaperId } = route.params;
  const insets = useSafeAreaInsets();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const t = useT();

  const item = useStore((state) => state.wallpapers.find((entry) => entry.id === wallpaperId));
  const pools = useStore((state) => state.pools);
  const poolItems = useStore((state) => state.poolItems);
  const setCurrent = useStore((state) => state.setCurrent);
  const deactivateActiveRules = useStore((state) => state.deactivateActiveRules);
  const toggleFavorite = useStore((state) => state.toggleFavorite);
  const removeWallpaper = useStore((state) => state.removeWallpaper);

  const [now, setNow] = useState(() => new Date());
  const [inkLight, setInkLight] = useState(false);
  const [probeLoaded, setProbeLoaded] = useState(false);
  const [bubbleOpen, setBubbleOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [poolsOpen, setPoolsOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; icon: IconName } | null>(null);
  /** `.preview--idle` — the chrome is invisible and untouchable. */
  const [chromeHidden, setChromeHidden] = useState(false);
  const [flashVisible, setFlashVisible] = useState(false);
  /**
   * Whether the live clip is looping inside the preview frame right now. It is
   * a toggle, not an overlay: the video shares the still's rect and transform,
   * so the lock clock and the chrome stay exactly where they are.
   */
  const [livePlaying, setLivePlaying] = useState(false);
  /** The measured frame: the pinch limits are relative to it. */
  const [frame, setFrame] = useState({ width: screenWidth, height: screenHeight });
  /** The photo's real pixel size — the pan limits need the true aspect ratio. */
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(
    null
  );

  const frameRef = useRef<React.ComponentRef<typeof View>>(null);
  const probeRef = useRef<React.ComponentRef<typeof View>>(null);
  const applyingRef = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** preview.js keeps the chrome awake while the apply bubble is open. */
  const bubbleOpenRef = useRef(false);
  /**
   * `livePlaying` for the idle timer: a running clip must never let the chrome
   * fade, and the timer callback cannot wait for the next render to find out.
   */
  const livePlayingRef = useRef(false);
  /**
   * Set while the system live-wallpaper panel is in front of the app. The
   * picker's return is asynchronous and usually carries no result code, so the
   * native selection callback / the next foreground poll settles this flag and
   * turns it into 已启用 exactly once.
   */
  const livePickPendingRef = useRef(false);
  /**
   * Rule ids that were active when the live flow suspended the schedule. A
   * cancelled picker restores exactly these so trying 动态壁纸 and backing out
   * does not silently disable the user's automation. A successful picker keeps
   * them off: the moving wallpaper is the single owner of the surface.
   */
  const suspendedRuleIdsRef = useRef<string[]>([]);

  /* ------------------------------------------------------------ coach mark */

  /**
   * The one control this screen teaches: 设为壁纸. The target is the apply
   * treatment in the bottom action row; it is registered only while the chrome
   * is awake, because `.preview--idle` fades that whole row out and a mark
   * pointing at an invisible button would be worse than none.
   */
  const applyRef = useRef<React.ComponentRef<typeof View>>(null);
  useCoach('preview.apply', applyRef, !chromeHidden);

  const heartPop = useRef(new Animated.Value(0)).current;
  /** 0 → 1 drives the apply bubble's translateY + fade as one animation. */
  const bubbleIn = useRef(new Animated.Value(0)).current;
  const backdropFade = useRef(new Animated.Value(0)).current;
  const toastIn = useRef(new Animated.Value(0)).current;
  const toastOut = useRef(new Animated.Value(0)).current;
  const idle = useRef(new Animated.Value(0)).current;
  const applyPulse = useRef(new Animated.Value(0)).current;
  const flash = useRef(new Animated.Value(0)).current;
  const zoomScale = useRef(new Animated.Value(MIN_ZOOM)).current;
  const zoomOffsetX = useRef(new Animated.Value(0)).current;
  const zoomOffsetY = useRef(new Animated.Value(0)).current;
  /** 0 → 1 drives the photo's entrance (and 1 → 0 the fade-out before pop). */
  const enter = useRef(new Animated.Value(0)).current;
  /** 1 → 0 fades the WHOLE preview (black root included) back to the screen below. */
  const exitFade = useRef(new Animated.Value(1)).current;
  /** Wallpaper id the entrance already ran for, so re-renders never replay it. */
  const enterForRef = useRef<string | null>(null);
  /** Set once a back action has been intercepted, so the pop is never looped. */
  const leavingRef = useRef(false);

  /* ------------------------------------------------- shell chrome handoff */

  /**
   * Focus, not mount, is the signal: a stack may keep this screen mounted
   * under another push, and the shell has to come back the moment the preview
   * is no longer the front page — including the frame the pop starts on.
   */
  useFocusEffect(
    useCallback(() => {
      setPreviewImmersive(true);
      return () => {
        setPreviewImmersive(false);
      };
    }, [])
  );

  /* ------------------------------------------------------ lightbox transition */

  /**
   * Play the entrance once, as soon as the record exists. The id guard makes
   * follow-up renders (a favourite toggle, a probe answering, a live probe
   * patching the record) leave the photo alone; a true route change to another
   * wallpaper still gets its own entrance.
   */
  useEffect(() => {
    if (!item || enterForRef.current === item.id) return;
    enterForRef.current = item.id;
    enter.setValue(0);
    Animated.timing(enter, {
      toValue: 1,
      duration: ENTER_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
  }, [enter, item]);

  /**
   * Every pop goes through `beforeRemove` — the back button, Android's hardware
   * back and the iOS edge swipe alike. The removal is held for the 160ms
   * reverse of the entrance and then dispatched: the photo shrinks and fades
   * while `exitFade` takes the whole preview (the opaque black root included)
   * down to the screen underneath, so the pop never snaps from a black frame.
   * `leavingRef` lets the dispatched action through without being intercepted
   * again.
   */
  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (event) => {
      if (leavingRef.current) return;
      leavingRef.current = true;
      event.preventDefault();
      Animated.parallel([
        Animated.timing(enter, {
          toValue: 0,
          duration: EXIT_MS,
          easing: EXIT_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(exitFade, {
          toValue: 0,
          duration: EXIT_MS,
          easing: EXIT_EASE,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) navigation.dispatch(event.data.action);
      });
    });
    return unsubscribe;
  }, [enter, exitFade, navigation]);

  /* --------------------------------------------------------- idle chrome */

  /**
   * preview.js wakeChrome(): any touch revives the chrome instantly, and 3.2s
   * later it fades 10px down over 280ms unless the apply bubble is still open
   * or the live clip is running. A playing clip is a live control surface: the
   * user must always be able to reach the badge to stop it, so the idle fade is
   * simply not armed until playback ends (the stop path calls this again).
   */
  const wakeChrome = useCallback(() => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    // a touch never tweens the chrome back in — it is simply there again
    idle.stopAnimation();
    idle.setValue(0);
    setChromeHidden(false);

    // A running clip keeps the chrome on screen for as long as it plays.
    if (livePlayingRef.current) return;

    idleTimer.current = setTimeout(() => {
      // the apply bubble keeps the chrome awake, exactly like preview.js
      if (bubbleOpenRef.current || livePlayingRef.current) return;
      setChromeHidden(true);
      Animated.timing(idle, {
        toValue: 1,
        duration: CHROME_IDLE_FADE_MS,
        easing: EASE_OUT,
        useNativeDriver: true,
      }).start();
    }, CHROME_IDLE_MS);
  }, [idle]);

  useEffect(() => {
    wakeChrome();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, [wakeChrome]);

  /* ------------------------------------------------------------- the clock */

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const next = new Date();
      setNow(next);
      // re-arm for the exact minute boundary instead of polling every second
      timer = setTimeout(tick, 60_000 - (next.getSeconds() * 1000 + next.getMilliseconds()));
    };
    timer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => clearTimeout(timer);
  }, []);

  /* --------------------------------------------------------------- the ink */

  // Same framing as the screen: the probe keeps the display aspect ratio, so
  // its centre-crop matches the full-bleed cover image. The probe itself never
  // renders on screen (see the probe style) — it only exists to be captured.
  const probeH = Math.max(
    1,
    Math.round((PROBE_W * screenHeight) / Math.max(1, screenWidth))
  );

  useEffect(() => {
    // a new photo starts on the default white ink until it is measured
    setProbeLoaded(false);
    setInkLight(false);
  }, [item?.uri]);

  useEffect(() => {
    if (!probeLoaded) return;
    // `raw` captures only exist on Android; elsewhere the default white ink
    // stays, which is exactly preview.js's 0.2-luminance fallback.
    if (Platform.OS !== 'android') return;
    let cancelled = false;

    const measure = async () => {
      try {
        const raw = await captureRef(probeRef, {
          format: 'raw',
          result: 'base64',
          width: PROBE_W,
          height: probeH,
        });
        if (cancelled) return;
        // Android prefixes the payload with "W:H|"; only the bytes matter here.
        const separator = raw.indexOf('|');
        if (separator < 0) return;
        const bytes = decodeBase64(raw.slice(separator + 1), PROBE_W * probeH * 4);
        if (!bytes) return;
        setInkLight(averageLuminance(bytes, PROBE_W, probeH) > INK_LUMINANCE_THRESHOLD);
      } catch {
        /* not an Android raw capture: keep the white ink default */
      }
    };

    // let the probe be drawn before its pixels are read back
    const raf = requestAnimationFrame(() => {
      void measure();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [probeH, probeLoaded]);

  const handleProbeLoad = useCallback(() => setProbeLoaded(true), []);

  /* -------------------------------------------------------------- framing */

  /**
   * Pinch / pan framing — preview.js's `touchstart` / `touchmove` / `touchend`
   * maths, rebuilt on PanResponder (gesture-handler is not in this build).
   *
   * preview.js's `fitCover()` grows the <img> element to the photo's aspect so
   * a landscape photo already overflows the frame at 1× and one finger can pan
   * it. The RN port does the same thing explicitly: the photo is laid out at
   * its cover size (see `coverSize` below) instead of being squeezed into a
   * frame-sized element, because a frame-sized element panned by the cover
   * limits slides off its own bounds and leaves black down the edges.
   */
  const itemUri = item?.uri ?? '';
  const itemWidth = item?.width ?? 0;
  const itemHeight = item?.height ?? 0;

  // The stored width/height are metadata; the pixels are the truth, and the
  // pan limits have to be derived from the real aspect ratio.
  useEffect(() => {
    setNaturalSize(null);
    if (!itemUri) return undefined;
    let cancelled = false;
    try {
      Image.getSize(
        itemUri,
        (width, height) => {
          if (cancelled || width <= 0 || height <= 0) return;
          setNaturalSize({ width, height });
        },
        () => {
          /* keep the stored dimensions when the image cannot be inspected */
        }
      );
    } catch {
      /* an unsupported URI keeps the stored dimensions too */
    }
    return () => {
      cancelled = true;
    };
  }, [itemUri]);

  const photoWidth = naturalSize?.width ?? itemWidth;
  const photoHeight = naturalSize?.height ?? itemHeight;

  /**
   * The base size of the framed photo — `object-fit: cover` of the frame.
   *
   * The photo's own aspect ratio decides which axis is the tight one: a photo
   * wider than the frame keeps the frame's height and overflows horizontally,
   * a taller photo keeps the frame's width and overflows vertically. Either
   * way the result is >= the frame on BOTH axes, which is the whole point:
   * at 1× every pixel of the frame is photo, so panning can never slide a
   * black band into view. Rounded up, because a layout that rounds *down* by
   * half a pixel leaves a one-pixel seam of the root's black behind.
   */
  const coverSize = useMemo(() => {
    const frameW = Math.max(1, frame.width);
    const frameH = Math.max(1, frame.height);
    // the pixels are the truth; the stored metadata is only the fallback
    const aspect =
      photoWidth > 0 && photoHeight > 0 ? photoWidth / photoHeight : frameW / frameH;
    const cover =
      aspect > frameW / frameH
        ? { width: frameH * aspect, height: frameH }
        : { width: frameW, height: frameW / aspect };
    return { width: Math.ceil(cover.width), height: Math.ceil(cover.height) };
  }, [frame.height, frame.width, photoHeight, photoWidth]);

  /**
   * preview.js `limits()` — how far the framed photo can travel at a scale:
   * `(imageSize × scale − frameSize) / 2` on both axes. At that offset the
   * photo's edge sits exactly on the frame's edge, so it is the largest travel
   * that still shows nothing but photo.
   */
  const boundsFor = useCallback(
    (scale: number) => ({
      x: Math.max(0, (coverSize.width * scale - frame.width) / 2),
      y: Math.max(0, (coverSize.height * scale - frame.height) / 2),
    }),
    [coverSize.height, coverSize.width, frame.height, frame.width]
  );

  /** Live framing — a ref: a moving finger must never re-render the screen. */
  const zoom = useRef<Zoom>({ scale: MIN_ZOOM, x: 0, y: 0 });
  /** Gesture bookkeeping, one object so a move touches no React state. */
  const gesture = useRef({
    mode: 'none' as 'none' | 'pan' | 'pinch',
    scale: MIN_ZOOM,
    x: 0,
    y: 0,
    distance: 1,
    focalX: 0,
    focalY: 0,
    fromX: 0,
    fromY: 0,
    moved: 0,
    startedAt: 0,
    /** Set by the first finger: a pending storage read must not override it. */
    touched: false,
  });
  const lastTapAt = useRef(0);

  const paintZoom = useCallback(
    (next: Zoom) => {
      zoom.current = next;
      zoomScale.setValue(next.scale);
      zoomOffsetX.setValue(next.x);
      zoomOffsetY.setValue(next.y);
    },
    [zoomOffsetX, zoomOffsetY, zoomScale]
  );

  /** preview.js storage/positions.js — one record per wallpaper. */
  const positionKey = item ? `${POSITION_KEY_PREFIX}${item.id}` : '';

  const savePosition = useCallback(
    (next: Zoom) => {
      if (!positionKey) return;
      // the frame is stored too, so a different screen maps the offsets back
      AsyncStorage.setItem(
        positionKey,
        JSON.stringify({ scale: next.scale, x: next.x, y: next.y, w: frame.width, h: frame.height })
      ).catch(() => {
        /* storage full must not break the preview */
      });
      // Keep a native copy too: the gyroscope wallpaper reads it when it
      // recomposes its layers, so it shows the same composition.
      if (item) void saveWallpaperFraming(item.id, next);
    },
    [frame.height, frame.width, positionKey]
  );

  const handleFrameLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setFrame((current) =>
      Math.abs(current.width - width) < 1 && Math.abs(current.height - height) < 1
        ? current
        : { width, height }
    );
  }, []);

  /**
   * Where the cover-sized photo sits: centred on the frame, at its cover size.
   * The frame is the clipping viewport (`overflow: hidden`), exactly like the
   * WebView's `.preview__slide`, so the overflowing part of the photo is what
   * panning travels into.
   */
  const photoBox = useMemo(
    () => ({
      width: coverSize.width,
      height: coverSize.height,
      left: (frame.width - coverSize.width) / 2,
      top: (frame.height - coverSize.height) / 2,
    }),
    [coverSize.height, coverSize.width, frame.height, frame.width]
  );

  /**
   * A new cover size — the photo finished measuring, or the frame changed —
   * moves the limits, so the framing on screen is clamped into the new ones.
   * Without this a remembered offset measured against the old cover size
   * would sit outside the photo and show the black root again.
   */
  useEffect(() => {
    const current = zoom.current;
    const bounds = boundsFor(current.scale);
    const x = clamp(current.x, -bounds.x, bounds.x);
    const y = clamp(current.y, -bounds.y, bounds.y);
    if (x === current.x && y === current.y) return;
    paintZoom({ scale: current.scale, x, y });
  }, [boundsFor, paintZoom]);

  /** Glide to a framing: 260ms cubic-bezier(.22,1,.36,1), compositor only. */
  const glideTo = useCallback(
    (next: Zoom) => {
      Animated.parallel([
        Animated.timing(zoomScale, {
          toValue: next.scale,
          duration: ZOOM_SETTLE_MS,
          easing: ZOOM_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(zoomOffsetX, {
          toValue: next.x,
          duration: ZOOM_SETTLE_MS,
          easing: ZOOM_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(zoomOffsetY, {
          toValue: next.y,
          duration: ZOOM_SETTLE_MS,
          easing: ZOOM_EASE,
          useNativeDriver: true,
        }),
      ]).start();
    },
    [zoomOffsetX, zoomOffsetY, zoomScale]
  );

  /**
   * preview.js `settleZoom()` — below 1.05 the scale snaps to exactly 1× and
   * both offsets clamp into `limits()`; only a real gesture persists.
   */
  const settleZoom = useCallback(
    (persist: boolean) => {
      const current = zoom.current;
      const scale =
        current.scale < MIN_ZOOM + ZOOM_SNAP
          ? MIN_ZOOM
          : Math.min(MAX_ZOOM, current.scale);
      const bounds = boundsFor(scale);
      const next: Zoom = {
        scale,
        x: Math.min(bounds.x, Math.max(-bounds.x, current.x)),
        y: Math.min(bounds.y, Math.max(-bounds.y, current.y)),
      };
      zoom.current = next;
      if (persist) savePosition(next);
      glideTo(next);
    },
    [boundsFor, glideTo, savePosition]
  );

  /** A double tap drops the framing back to the untouched photo. */
  const resetZoom = useCallback(() => {
    zoom.current = { scale: MIN_ZOOM, x: 0, y: 0 };
    savePosition(zoom.current);
    glideTo(zoom.current);
  }, [glideTo, savePosition]);

  /** Two fingers down: remember the distance and the pinch focal point. */
  const beginPinch = useCallback(
    (touches: ReadonlyArray<NativeTouchEvent>) => {
      const [a, b] = touches;
      if (!a || !b) return;
      const state = gesture.current;
      state.mode = 'pinch';
      state.scale = zoom.current.scale;
      state.x = zoom.current.x;
      state.y = zoom.current.y;
      state.distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) || 1;
      // the photo scales about the frame centre, so measure from that origin
      state.focalX = (a.pageX + b.pageX) / 2 - frame.width / 2;
      state.focalY = (a.pageY + b.pageY) / 2 - frame.height / 2;
    },
    [frame.height, frame.width]
  );

  /** One finger down: pan from the framing that is on screen right now. */
  const beginPan = useCallback((touch: NativeTouchEvent) => {
    const state = gesture.current;
    state.mode = 'pan';
    state.x = zoom.current.x;
    state.y = zoom.current.y;
    state.fromX = touch.pageX;
    state.fromY = touch.pageY;
  }, []);

  /**
   * preview.js touchmove with two pointers:
   *   scale = clamp(startScale * distance / startDistance, 1, 4)
   * and the point under the finger midpoint stays put, so a pinch feels
   * anchored instead of jumping to the centre.
   */
  const movePinch = useCallback(
    (touches: ReadonlyArray<NativeTouchEvent>) => {
      const [a, b] = touches;
      if (!a || !b) return;
      const state = gesture.current;
      if (state.mode !== 'pinch') beginPinch(touches);

      const distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) || 1;
      const scale = clamp((state.scale * distance) / state.distance, MIN_ZOOM, MAX_ZOOM);
      const growth = scale / state.scale;
      const bounds = boundsFor(scale);
      state.moved = Math.max(state.moved, Math.abs(distance - state.distance));

      paintZoom({
        scale,
        x: clamp(state.focalX - (state.focalX - state.x) * growth, -bounds.x, bounds.x),
        y: clamp(state.focalY - (state.focalY - state.y) * growth, -bounds.y, bounds.y),
      });
    },
    [beginPinch, boundsFor, paintZoom]
  );

  /** preview.js touchmove with one pointer: translate, clamped to `limits()`. */
  const movePan = useCallback(
    (touch: NativeTouchEvent) => {
      const state = gesture.current;
      if (state.mode !== 'pan') beginPan(touch);

      const dx = touch.pageX - state.fromX;
      const dy = touch.pageY - state.fromY;
      const bounds = boundsFor(zoom.current.scale);
      state.moved = Math.max(state.moved, Math.hypot(dx, dy));

      paintZoom({
        scale: zoom.current.scale,
        x: clamp(state.x + dx, -bounds.x, bounds.x),
        y: clamp(state.y + dy, -bounds.y, bounds.y),
      });
    },
    [beginPan, boundsFor, paintZoom]
  );

  /**
   * preview.js endZoom(): only a real gesture may rewrite the stored framing.
   * A tap still only reveals the chrome (this is a lock-screen preview), and
   * two taps in quick succession reset the photo.
   */
  const endGesture = useCallback(
    (state: PanResponderGestureState) => {
      const motion = gesture.current;
      const active = motion.mode !== 'none';
      motion.mode = 'none';

      const isTap =
        state.numberActiveTouches === 0 &&
        motion.moved < TAP_SLOP &&
        Date.now() - motion.startedAt < TAP_MS;

      if (isTap) {
        const tappedAt = Date.now();
        if (tappedAt - lastTapAt.current < DOUBLE_TAP_MS) {
          lastTapAt.current = 0;
          resetZoom();
          return;
        }
        lastTapAt.current = tappedAt;
        // A tap on the photo is feedback of its own. A drag never reaches this
        // branch (it settles through settleZoom), so panning stays silent.
        photo();
        wakeChrome();
        return;
      }

      if (active) settleZoom(true);
    },
    [resetZoom, settleZoom, wakeChrome]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // the photo owns every touch that is not taken by a control above it
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (event) => {
          const motion = gesture.current;
          motion.startedAt = Date.now();
          motion.moved = 0;
          motion.mode = 'none';
          motion.touched = true;
          wakeChrome();
          const touches = event.nativeEvent.touches;
          if (touches.length >= 2) beginPinch(touches);
          else if (touches[0]) beginPan(touches[0]);
        },
        // a second finger can land after the responder was already granted
        onPanResponderStart: (event) => {
          const touches = event.nativeEvent.touches;
          if (touches.length >= 2) beginPinch(touches);
        },
        onPanResponderMove: (event) => {
          const touches = event.nativeEvent.touches;
          if (touches.length >= 2) movePinch(touches);
          else if (touches[0]) movePan(touches[0]);
        },
        onPanResponderRelease: (_event, state) => endGesture(state),
        onPanResponderTerminate: (_event, state) => endGesture(state),
      }),
    [beginPan, beginPinch, endGesture, movePan, movePinch, wakeChrome]
  );

  // reopen the framing this wallpaper was last given on this phone
  const restoredFor = useRef('');
  useEffect(() => {
    if (!positionKey || restoredFor.current === positionKey) return;
    restoredFor.current = positionKey;
    gesture.current.touched = false;
    paintZoom({ scale: MIN_ZOOM, x: 0, y: 0 });

    AsyncStorage.getItem(positionKey)
      .then((raw) => {
        // a finger that beat the read owns the framing now
        if (!raw || gesture.current.touched) return;
        const saved = JSON.parse(raw) as Partial<Zoom> & { w?: number; h?: number };
        if (
          typeof saved.scale !== 'number' ||
          typeof saved.x !== 'number' ||
          typeof saved.y !== 'number' ||
          !Number.isFinite(saved.scale) ||
          !Number.isFinite(saved.x) ||
          !Number.isFinite(saved.y)
        ) {
          return;
        }
        const scale = clamp(saved.scale, MIN_ZOOM, MAX_ZOOM);
        // offsets were measured on the frame they were saved with
        const ratioX = saved.w && saved.w > 0 ? frame.width / saved.w : 1;
        const ratioY = saved.h && saved.h > 0 ? frame.height / saved.h : 1;
        const bounds = boundsFor(scale);
        paintZoom({
          scale,
          x: clamp(saved.x * ratioX, -bounds.x, bounds.x),
          y: clamp(saved.y * ratioY, -bounds.y, bounds.y),
        });
      })
      .catch(() => {
        /* unreadable storage: the untouched framing is still correct */
      });
  }, [boundsFor, frame.height, frame.width, paintZoom, positionKey]);

  /* ------------------------------------------------------------ navigation */

  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.navigate('Tabs');
  }, [navigation]);

  /* ---------------------------------------------------------------- toasts */

  const showToast = useCallback(
    (text: string, icon: IconName) => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      setToast({ text, icon });

      // .toast has no exit class swap in the RN build, so the enter and the
      // leave keep their own curves: 380ms spring in, 220ms ease-out away.
      toastIn.stopAnimation();
      toastOut.stopAnimation();
      toastOut.setValue(0);
      toastIn.setValue(0);
      Animated.timing(toastIn, {
        toValue: 1,
        duration: TOAST_IN_MS,
        easing: SPRING_EASE,
        useNativeDriver: true,
      }).start();

      toastTimer.current = setTimeout(() => {
        Animated.timing(toastOut, {
          toValue: 1,
          duration: TOAST_OUT_MS,
          easing: EASE_OUT,
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (finished) setToast(null);
        });
      }, TOAST_VISIBLE_MS);
    },
    [toastIn, toastOut]
  );

  /* ------------------------------------------------- live wallpaper return */

  /**
   * Remember which rules are active and switch them off before the picker
   * opens. The live wallpaper is about to own the surface, and both the native
   * `onAppForeground` catch-up tick and the JS scheduler's AppState tick run on
   * the resume from the picker; a due rule would write a still image over it.
   * The 光栅 flow does the same through `activateParallaxRule`.
   */
  const suspendRulesForLiveWallpaper = useCallback(() => {
    suspendedRuleIdsRef.current = useStore
      .getState()
      .rules.filter((rule) => rule.active)
      .map((rule) => rule.id);
    if (suspendedRuleIdsRef.current.length > 0) deactivateActiveRules();
  }, [deactivateActiveRules]);

  /** Put the rules a cancelled picker suspended back exactly as they were. */
  const restoreSuspendedRules = useCallback(() => {
    const ids = suspendedRuleIdsRef.current;
    suspendedRuleIdsRef.current = [];
    if (ids.length === 0) return;
    const { setRuleActive } = useStore.getState();
    ids.forEach((id) => setRuleActive(id, true));
  }, []);

  /**
   * The one success path after the system panel / direct bind: remember the
   * home surface and show 已启用. Guarded by livePickPendingRef, so the native
   * picker-return event and the foreground poll can never toast twice.
   */
  const showLiveWallpaperEnabled = useCallback(() => {
    if (!livePickPendingRef.current) return;
    livePickPendingRef.current = false;
    // The live service owns the surface now; an active scheduled rule must not
    // put a still image back over it when this same resume runs its tick.
    suspendedRuleIdsRef.current = [];
    deactivateActiveRules();
    if (item) setCurrent(item.id, 'home');
    showToast(t('parallax.statusApplied'), 'sparkles');
  }, [deactivateActiveRules, item, setCurrent, showToast, t]);

  /**
   * The deterministic picker-return callback: `WallpaperModule` emits the fresh
   * `getWallpaperInfo` verdict on resume because the system preview is its own
   * task and usually delivers no activity result.
   */
  useEffect(
    () =>
      subscribeLiveWallpaperSelected((event) => {
        if (!livePickPendingRef.current) return;
        if (event.selected) {
          showLiveWallpaperEnabled();
        } else {
          // The user cancelled; the clip stays stored for the next attempt and
          // the rules this flow suspended go back on.
          livePickPendingRef.current = false;
          restoreSuspendedRules();
        }
      }),
    [restoreSuspendedRules, showLiveWallpaperEnabled]
  );

  /**
   * Fallback for a build / OEM where the event is dropped: when the app comes
   * back to the foreground after the picker, ask `isLiveWallpaperSelected()`
   * directly (same check the native event uses) and retry briefly, because the
   * binder can land a moment after the activity resumes.
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const check = async (attempt: number) => {
      if (cancelled || !livePickPendingRef.current) return;
      const selected = await readLiveWallpaperSelected();
      if (cancelled || !livePickPendingRef.current) return;
      if (selected) {
        showLiveWallpaperEnabled();
        return;
      }
      if (attempt < 4) {
        timer = setTimeout(() => {
          void check(attempt + 1);
        }, 700);
      }
    };

    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' || !livePickPendingRef.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void check(0);
      }, 400);
    });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      subscription.remove();
    };
  }, [showLiveWallpaperEnabled]);

  /* ------------------------------------------------------------- favourite */

  const onFavorite = useCallback(() => {
    if (!item) return;
    const nextFavorite = !item.favorite;
    toggleFavorite(item.id);

    // preview.js toggleFavorite() also adds / removes the photo in the
    // "favourites" album; the RN store action only flips the flag, so the
    // album membership is kept in step here.
    const favoritesPool = pools.find((pool) => pool.kind === 'favorites');
    if (favoritesPool) {
      const { poolItems: currentItems } = useStore.getState();
      const inside = currentItems.some(
        (entry) => entry.poolId === favoritesPool.id && entry.wallpaperId === item.id
      );
      if (nextFavorite && !inside) {
        const orderIndex = currentItems.filter(
          (entry) => entry.poolId === favoritesPool.id
        ).length;
        useStore.setState({
          poolItems: [
            ...currentItems,
            { poolId: favoritesPool.id, wallpaperId: item.id, orderIndex },
          ],
        });
      } else if (!nextFavorite && inside) {
        useStore.setState({
          poolItems: currentItems.filter(
            (entry) =>
              !(entry.poolId === favoritesPool.id && entry.wallpaperId === item.id)
          ),
        });
      }
    }

    // a small pop is the only feedback: no toast, no page rebuild.
    // preview.js runs one 220ms keyframe (1 → 1.18 → 1) on the spring curve.
    heartPop.stopAnimation();
    heartPop.setValue(0);
    Animated.timing(heartPop, {
      toValue: 1,
      duration: HEART_POP_MS,
      easing: SPRING_EASE,
      useNativeDriver: true,
    }).start();
    wakeChrome();
  }, [heartPop, item, pools, toggleFavorite, wakeChrome]);

  /* ------------------------------------------------------------ live photo */

  /**
   * The clip this record replays: `''` unless the wallpaper is live and the
   * importer (or the lazy probe below) stored a video uri for it.
   */
  const liveVideoUri = item?.live ? (item.videoUri ?? '') : '';

  /**
   * Records imported before this feature have neither `live` nor `videoUri`,
   * and the seed wallpapers never had them. One probe here — cached per uri in
   * src/services/live.ts, so it costs a single head read per photo — is what
   * makes the badge appear for the existing library instead of only for photos
   * imported from now on. The answer is persisted, `false` included, so the
   * probe happens once in the record's lifetime rather than once per session.
   */
  const liveUri = item?.uri ?? '';
  const liveKnown = item?.live !== undefined;
  useEffect(() => {
    if (!liveUri || liveKnown || Platform.OS !== 'android') return undefined;

    let cancelled = false;
    void detectLive(liveUri).then((info) => {
      if (cancelled) return;
      // Patch the record in place: it may have been deleted while probing.
      useStore.setState((state) => ({
        wallpapers: state.wallpapers.map((entry) =>
          entry.id === wallpaperId && entry.live === undefined
            ? { ...entry, live: info.live, videoUri: info.videoUri }
            : entry
        ),
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [liveKnown, liveUri, wallpaperId]);

  /**
   * Whether the badge can actually toggle a clip: a live record, a uri to
   * replay and the native view that draws it. A record the detection answered
   * `live: false` for never gets here, which is what removes the badge.
   */
  const canPlayLive = Boolean(liveVideoUri) && LiveVideoView !== null;

  /**
   * One helper writes the ref and the state together: the idle timer reads the
   * ref, and it must never act on a stale answer between a tap and a render.
   */
  const setLivePlayback = useCallback((playing: boolean) => {
    livePlayingRef.current = playing;
    setLivePlaying(playing);
  }, []);

  /**
   * The live badge's tap: play / stop the clip INSIDE the preview frame.
   *
   * Nothing is covered and nothing is hidden — the clip shares the still's rect
   * and transform, so the lock clock, the top circular buttons and the action
   * pill stay on screen, and the same badge stops the clip again. The ref is
   * written first because wakeChrome() decides from it whether the idle fade
   * may be armed at all.
   */
  const toggleLive = useCallback(() => {
    if (!liveVideoUri) return;
    setLivePlayback(!livePlayingRef.current);
    Vibration.vibrate(10);
    wakeChrome();
  }, [liveVideoUri, setLivePlayback, wakeChrome]);

  /**
   * A running clip is not screen state: a push over this screen (or a pop away
   * from it) must never leave a clip decoding underneath.
   */
  useFocusEffect(
    useCallback(() => {
      return () => setLivePlayback(false);
    }, [setLivePlayback])
  );

  /**
   * A record that stops being playable (the probe answered `live: false`, the
   * clip vanished) drops the player instead of leaving a view mounted forever.
   */
  useEffect(() => {
    if (livePlayingRef.current && !canPlayLive) setLivePlayback(false);
  }, [canPlayLive, setLivePlayback]);

  /* ---------------------------------------------------------- apply bubble */

  const closeBubble = useCallback(() => {
    bubbleOpenRef.current = false;
    // .apply-backdrop: background 220ms var(--ease-out)
    Animated.timing(backdropFade, {
      toValue: 0,
      duration: BUBBLE_BACKDROP_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
    // the block drops 12px while it fades, mirroring its 160ms entrance
    Animated.timing(bubbleIn, {
      toValue: 0,
      duration: BUBBLE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (!finished) return;
      setBubbleOpen(false);
      wakeChrome();
    });
  }, [backdropFade, bubbleIn, wakeChrome]);

  const openBubble = useCallback(() => {
    if (applying) return;
    Vibration.vibrate(10);
    wakeChrome();
    bubbleOpenRef.current = true;
    setBubbleOpen(true);

    bubbleIn.stopAnimation();
    backdropFade.stopAnimation();
    bubbleIn.setValue(0);
    backdropFade.setValue(0);
    // ONE rounded block rising into place: translateY 12 → 0 + fade, 160ms
    Animated.timing(bubbleIn, {
      toValue: 1,
      duration: BUBBLE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
    Animated.timing(backdropFade, {
      toValue: 1,
      duration: BUBBLE_BACKDROP_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
  }, [applying, backdropFade, bubbleIn, wakeChrome]);

  /* -------------------------------------------------------- apply flash */

  /** .apply-flash — a 280px ring that blooms out of the phone button. */
  const runApplyFlash = useCallback(() => {
    setFlashVisible(true);
    flash.stopAnimation();
    flash.setValue(0);
    Animated.timing(flash, {
      toValue: 1,
      duration: FLASH_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) setFlashVisible(false);
    });
  }, [flash]);

  /* ----------------------------------------------------------------- apply */

  const applyWallpaper = useCallback(
    async (screen: 'lock' | 'home' | 'both') => {
      if (!item || applyingRef.current) return;
      applyingRef.current = true;
      setApplying(true);
      Vibration.vibrate(20);
      // preview.js flashApply(): the ring lives outside the captured frame
      runApplyFlash();

      /*
       * Apply exactly what is on screen. The framing the user dialled in is
       * remembered in AsyncStorage (preview.js storage/positions.js); reading
       * it again here keeps the native transform in step with the finger, and
       * lets the other entry points reproduce it through
       * applyWithSavedFraming().
       */
      let framing: { scale: number; x: number; y: number } | undefined;

      try {
        const raw = positionKey ? await AsyncStorage.getItem(positionKey) : null;
        if (raw) {
          const decoded: unknown = JSON.parse(raw);
          if (typeof decoded === 'object' && decoded !== null) {
            const saved = decoded as Partial<{ scale: number; x: number; y: number }>;
            if (
              typeof saved.scale === 'number' &&
              typeof saved.x === 'number' &&
              typeof saved.y === 'number' &&
              Number.isFinite(saved.scale) &&
              Number.isFinite(saved.x) &&
              Number.isFinite(saved.y)
            ) {
              framing = {
                scale: clamp(saved.scale, MIN_ZOOM, MAX_ZOOM),
                x: saved.x,
                y: saved.y,
              };
            }
          }
        }
      } catch {
        /* unreadable storage: the untouched framing is still correct */
      }

      /*
       * A LIVE RECORD APPLIED THROUGH THE STILL ROWS WRITES ITS STILL FRAME.
       * Only a `WallpaperService` bound by the system picker can move, and that
       * is the bubble's 动态壁纸 row (`applyLiveWallpaper`); these three rows
       * always write a still, exactly like a normal photo.
       */
      let ok = await wallpaperBridge.apply(item.uri, screen, framing);

      /*
       * Drawable / dev-server asset URIs resolve to names the native decoder
       * cannot open; a capture of the framed view (pan and pinch already baked
       * in, the chrome is not part of it) stays the fallback for those.
       */
      if (!ok) {
        let framed = '';
        try {
          framed = await captureRef(frameRef, { format: 'jpg', quality: 0.92 });
        } catch {
          framed = '';
        }
        if (framed) {
          ok = await wallpaperBridge.apply(framed, screen);
          // both writes are done, so the temporary capture can go
          try {
            releaseCapture(framed);
          } catch {
            /* already released */
          }
        }
      }

      if (ok) {
        setCurrent(item.id, screen);
        showToast(
          screen === 'lock'
            ? t('preview.setLock')
            : screen === 'home'
              ? t('preview.setHome')
              : t('preview.setBoth'),
          screen === 'home' ? 'cellphone' : 'lock'
        );
      } else {
        showToast(t('preview.writeFailed'), 'shield');
      }

      applyingRef.current = false;
      setApplying(false);
    },
    [item, positionKey, runApplyFlash, setCurrent, showToast, t]
  );

  const chooseScreen = useCallback(
    (screen: 'lock' | 'home' | 'both') => {
      closeBubble();
      void applyWallpaper(screen);
    },
    [applyWallpaper, closeBubble]
  );

  /**
   * The bubble's 动态壁纸 row — the only path that installs the moving half.
   *
   * The native module stores the clip and then tries to bind
   * `WallflowLiveWallpaperService` with `WallpaperManager.setWallpaperComponent`
   * itself, so a device that permits the direct bind never opens the system
   * panel: the answer is `{ ok: true, needsPick: false }`, this row closes and
   * 已设为动态壁纸 is shown. Only when the OS refuses the direct call
   * (`SecurityException` / `IllegalArgumentException`, reported as
   * `needsPick: true`) does the flow open `openLiveWallpaperPicker` and show the
   * system-panel hint; that fallback may itself bind directly, in which case it
   * reports `needsPick: false` and the success toast wins.
   */
  const applyLiveWallpaper = useCallback(async () => {
    if (!item || applyingRef.current) return;
    closeBubble();

    if (!liveVideoUri) {
      showToast(t('preview.liveNoVideo'), 'sparkles');
      return;
    }
    if (!canSetLiveWallpaper() && !canSetLiveWallpaperVideo()) {
      showToast(t('preview.liveUnsupportedPlatform'), 'shield');
      return;
    }

    applyingRef.current = true;
    setApplying(true);
    Vibration.vibrate(20);
    runApplyFlash();

    try {
      suspendedRuleIdsRef.current = [];
      // The one-shot method is preferred when the installed APK has it: it
      // stores BOTH the clip and its still, then attempts the direct bind in
      // the same call. The two arguments match the Kotlin signature exactly —
      // a one-argument call is the old arity crash.
      if (canSetLiveWallpaper()) {
        const result = await setLiveWallpaperNative(liveVideoUri, item.uri);
        if (liveBridgeFailed(result)) {
          showToast(t('preview.liveSetFailed'), 'shield');
          return;
        }
        if (!needsUserPick(result)) {
          // The native call bound the service: the launcher now shows motion.
          // An Android live wallpaper is the home surface; the lock screen is
          // left to the still rows above.
          // A scheduled still rule would replace the motion with a static
          // wallpaper, so the live owner switches every other rule off — the
          // same single-owner contract `activateParallaxRule` has.
          deactivateActiveRules();
          setCurrent(item.id, 'home');
          showToast(t('preview.liveSet'), 'sparkles');
          return;
        }
      } else {
        // Stores the clip; the direct bind / system panel is still ahead.
        await setLiveWallpaperVideoNative(liveVideoUri);
      }

      // The direct bind was refused: hand over to the system panel, which is
      // the only other route to binding a `WallpaperService`.
      if (canOpenLiveWallpaperPicker()) {
        // The live clip is stored and the system picker is about to own the
        // surface. Switch the scheduled still rules off BEFORE the picker
        // returns: both the native `onAppForeground` catch-up tick and the JS
        // scheduler's AppState tick run on that resume, and a due rule would
        // write a static image straight over the live wallpaper. The 光栅 tap
        // does the same through `activateParallaxRule`; a cancelled picker
        // restores the snapshot taken here.
        suspendRulesForLiveWallpaper();
        // The picker is its own task and normally returns without a result
        // code, so mark the wait BEFORE it opens; the native callback and the
        // foreground poll both settle this flag into 已启用.
        livePickPendingRef.current = true;
        const picked = await openLiveWallpaperPickerNative();
        if (liveBridgeFailed(picked)) restoreSuspendedRules();
        if (!liveBridgeFailed(picked) && liveWallpaperBound(picked)) {
          // A second direct-bind attempt inside the picker succeeded, or the
          // system had already adopted the service: no panel is waiting.
          livePickPendingRef.current = false;
          suspendedRuleIdsRef.current = [];
          setCurrent(item.id, 'home');
          showToast(t('preview.liveSet'), 'sparkles');
          return;
        }
        showToast(t(LIVE_PICK_HINT), 'sparkles');
      } else {
        livePickPendingRef.current = false;
        showToast(t('preview.livePickerFailed'), 'shield');
      }
    } catch (error) {
      livePickPendingRef.current = false;
      restoreSuspendedRules();
      showToast(bridgeErrorText(error) || t('preview.liveSetFailed'), 'shield');
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  }, [
    closeBubble,
    deactivateActiveRules,
    item,
    liveVideoUri,
    restoreSuspendedRules,
    runApplyFlash,
    setCurrent,
    showToast,
    suspendRulesForLiveWallpaper,
    t,
  ]);

  /* --------------------------------------------------------------- details */

  /** preview.js openSheet() body, in the same order. */
  const memberPoolNames = useMemo(() => {
    if (!item) return [];
    const inside = new Set(
      poolItems.filter((entry) => entry.wallpaperId === item.id).map((entry) => entry.poolId)
    );
    return pools.filter((pool) => inside.has(pool.id)).map((pool) => pool.name);
  }, [item, poolItems, pools]);

  const detailRows = useMemo(() => {
    if (!item) return [];
    return [
      { key: 'name', label: t('preview.fields.name'), value: item.title || '—' },
      {
        key: 'size',
        label: t('preview.fields.size'),
        value: item.width && item.height ? `${item.width} × ${item.height}` : '—',
      },
      // preview.js always renders the byte count as "—" until it is measured
      { key: 'fileSize', label: t('preview.fields.fileSize'), value: '—' },
      {
        key: 'addedAt',
        label: t('preview.fields.addedAt'),
        value: item.createdAt ? new Date(item.createdAt).toLocaleDateString() : '—',
      },
      {
        key: 'albums',
        label: t('preview.fields.albums'),
        value: memberPoolNames.join(t('preview.albumJoin')) || '—',
      },
      {
        key: 'favorite',
        label: t('preview.fields.favorite'),
        value: item.favorite ? t('preview.yes') : t('preview.no'),
      },
    ];
  }, [item, memberPoolNames, t]);

  const poolCounts = useMemo(() => {
    const counts = new Map<string, number>();
    poolItems.forEach((entry) => {
      counts.set(entry.poolId, (counts.get(entry.poolId) ?? 0) + 1);
    });
    return counts;
  }, [poolItems]);

  const openDetails = useCallback(() => {
    wakeChrome();
    setDetailsOpen(true);
  }, [wakeChrome]);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  const openPools = useCallback(() => {
    wakeChrome();
    setPoolsOpen(true);
  }, [wakeChrome]);
  const closePools = useCallback(() => setPoolsOpen(false), []);

  const handleDelete = useCallback(() => {
    if (!item) return;
    const id = item.id;
    setDetailsOpen(false);
    removeWallpaper(id);
    // the WebView toasts after closing; here the screen is leaving the stack
    goBack();
  }, [goBack, item, removeWallpaper]);

  const handleAddToPool = useCallback(
    (pool: Pool) => {
      if (!item) return;
      const { poolItems: currentItems } = useStore.getState();
      const inside = currentItems.some(
        (entry) => entry.poolId === pool.id && entry.wallpaperId === item.id
      );
      if (!inside) {
        const orderIndex = currentItems.filter((entry) => entry.poolId === pool.id).length;
        useStore.setState({
          poolItems: [
            ...currentItems,
            { poolId: pool.id, wallpaperId: item.id, orderIndex },
          ],
        });
      }
      closePools();
      showToast(
        inside
          ? t('preview.alreadyInAlbum', { name: pool.name })
          : t('preview.addedToAlbum', { name: pool.name }),
        'folder'
      );
    },
    [closePools, item, showToast, t]
  );

  /* --------------------------------------------------------------- cleanup */

  // .preview__apply--busy { animation: apply-busy 900ms ease-in-out infinite }
  useEffect(() => {
    if (!applying) {
      applyPulse.stopAnimation();
      applyPulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(applyPulse, {
          toValue: 1,
          duration: APPLY_BUSY_MS / 2,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(applyPulse, {
          toValue: 0,
          duration: APPLY_BUSY_MS / 2,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [applyPulse, applying]);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (idleTimer.current) clearTimeout(idleTimer.current);
      heartPop.stopAnimation();
      bubbleIn.stopAnimation();
      backdropFade.stopAnimation();
      toastIn.stopAnimation();
      toastOut.stopAnimation();
      idle.stopAnimation();
      applyPulse.stopAnimation();
      flash.stopAnimation();
      zoomScale.stopAnimation();
      zoomOffsetX.stopAnimation();
      zoomOffsetY.stopAnimation();
      enter.stopAnimation();
      exitFade.stopAnimation();
    },
    [
      applyPulse,
      backdropFade,
      bubbleIn,
      enter,
      exitFade,
      flash,
      heartPop,
      idle,
      toastIn,
      toastOut,
      zoomOffsetX,
      zoomOffsetY,
      zoomScale,
    ]
  );

  /* ------------------------------------------------------------ animations */

  const heartStyle = useMemo(
    () => ({
      transform: [
        {
          scale: heartPop.interpolate({
            inputRange: [0, 0.5, 1],
            outputRange: [1, HEART_POP_SCALE, 1],
          }),
        },
      ],
    }),
    [heartPop]
  );

  /**
   * `.apply-bubble` — ONE rounded block: it rises 12px and fades in over
   * 160ms on the native driver, and leaves along the same path.
   */
  const bubbleStyle = useMemo(
    () => ({
      opacity: bubbleIn,
      transform: [
        {
          translateY: bubbleIn.interpolate({
            inputRange: [0, 1],
            outputRange: [BUBBLE_SHIFT, 0],
          }),
        },
      ],
    }),
    [bubbleIn]
  );

  /**
   * The framed photo: translate first, then scale — the same order as
   * preview.js's `translate3d(x, y, 0) scale(s)`, so the offsets stay in
   * screen pixels instead of being multiplied by the zoom.
   */
  /**
   * The entrance scale is multiplied into the pinch scale instead of being a
   * second 	ransform entry: React Native keeps only the LAST transform in a
   * style array, so a separate enterStyle transform silently killed pinch and
   * pan. Keeping one transform array makes both work together.
   */
  const enterScale = useMemo(
    () =>
      enter.interpolate({
        inputRange: [0, 1],
        outputRange: [ENTER_SCALE, 1],
      }),
    [enter]
  );

  const zoomStyle = useMemo(
    () => ({
      transform: [
        { translateX: zoomOffsetX },
        { translateY: zoomOffsetY },
        { scale: Animated.multiply(zoomScale, enterScale) },
      ],
    }),
    [zoomOffsetX, zoomOffsetY, zoomScale, enterScale]
  );

  /**
   * The lightbox entrance, layered on top of the pinch framing: the photo (and
   * a running clip, which shares its rect) starts at .94 and transparent, and
   * grows / fades into the untouched 1× framing. Only opacity and transform,
   * both native driven. The controls above the frame are already in place, so
   * the preview grows around them rather than popping in as a whole.
   */
  const enterStyle = useMemo(() => ({ opacity: enter }), [enter]);

  const backdropStyle = useMemo(() => ({ opacity: backdropFade }), [backdropFade]);

  /**
   * .toast-in: opacity 0 → 1, translateY 14 → 0, scale .96 → 1, 380ms spring;
   * .toast-out: opacity → 0, translateY → 8, scale → .98, 220ms ease-out.
   * Two drivers let both curves run exactly as the keyframes describe.
   */
  const toastStyle = useMemo(
    () => ({
      opacity: Animated.multiply(
        toastIn,
        toastOut.interpolate({ inputRange: [0, 1], outputRange: [1, 0] })
      ),
      transform: [
        {
          translateY: Animated.add(
            toastIn.interpolate({
              inputRange: [0, 1],
              outputRange: [TOAST_IN_SHIFT, 0],
            }),
            toastOut.interpolate({
              inputRange: [0, 1],
              outputRange: [0, TOAST_OUT_SHIFT],
            })
          ),
        },
        {
          scale: Animated.multiply(
            toastIn.interpolate({
              inputRange: [0, 1],
              outputRange: [TOAST_IN_SCALE, 1],
            }),
            toastOut.interpolate({
              inputRange: [0, 1],
              outputRange: [1, TOAST_OUT_SCALE],
            })
          ),
        },
      ],
    }),
    [toastIn, toastOut]
  );

  /** `.preview--idle` — opacity 0 + translateY 10px, 280ms ease-out. */
  const idleStyle = useMemo(
    () => ({
      opacity: idle.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
      transform: [
        {
          translateY: idle.interpolate({
            inputRange: [0, 1],
            outputRange: [0, CHROME_IDLE_SHIFT],
          }),
        },
      ],
    }),
    [idle]
  );

  /** .preview__apply--busy: scale .93 / opacity .65 at the half of 900ms. */
  const applyPulseStyle = useMemo(
    () => ({
      opacity: applyPulse.interpolate({
        inputRange: [0, 1],
        outputRange: [1, APPLY_BUSY_OPACITY],
      }),
      transform: [
        {
          scale: applyPulse.interpolate({
            inputRange: [0, 1],
            outputRange: [1, APPLY_BUSY_SCALE],
          }),
        },
      ],
    }),
    [applyPulse]
  );

  const flashStyle = useMemo(
    () => ({
      opacity: flash.interpolate({
        inputRange: [0, 1],
        outputRange: [FLASH_FROM_OPACITY, 0],
      }),
      transform: [
        {
          scale: flash.interpolate({
            inputRange: [0, 1],
            outputRange: [FLASH_FROM_SCALE, FLASH_TO_SCALE],
          }),
        },
      ],
    }),
    [flash]
  );

  const inkStyle = useMemo(() => ({ color: inkLight ? INK_DARK : INK_LIGHT }), [inkLight]);

  if (!item) {
    // deleted (or a stale deep link): leave a black frame while the stack pops
    return <View style={styles.root} />;
  }

  const favorited = item.favorite;
  /** .sheet__body { max-height: min(60dvh, 520px) } */
  const sheetBodyMax = Math.min(screenHeight * SHEET_BODY_SHARE, SHEET_BODY_MAX);
  /** base.css: --safe-bottom is max(env(safe-area-inset-bottom), 12px). */
  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);

  return (
    <Animated.View style={[styles.root, { opacity: exitFade }]}>
      {/* preview.js paints its status bar from --pv-ink; the real one follows
          the same measurement so the clock stays readable on bright photos */}
      <StatusBar barStyle={inkLight ? 'dark-content' : 'light-content'} />

      {/*
        Luminance probe — a pixel source, NOT a picture. React Native cannot
        read the pixels of an Image, so the brightness of the photo needs a
        view of its own; but that view must never be part of what is on screen.
        In the top-left corner it was visible as a small thumbnail of the
        wallpaper, so it is parked entirely outside the root, whose
        `overflow: hidden` clips it away. It can still be captured from the
        native view tree on its own.
      */}
      <View
        ref={probeRef}
        collapsable={false}
        pointerEvents="none"
        style={[styles.probe, { width: PROBE_W, height: probeH }]}
      >
        <Image
          source={{ uri: item.uri }}
          style={styles.probeImage}
          resizeMode="cover"
          fadeDuration={0}
          onLoad={handleProbeLoad}
        />
      </View>

      {/*
        The framed wallpaper — the preview's own copy of the photo. The native
        module reproduces this exact transform when applying; a view-shot
        capture of this frame is only the fallback for URIs it cannot decode.

        LOSSLESS: `photoBox` is the cover box (>= the frame on both axes) and
        the resting framing is exactly 1× (MIN_ZOOM), so the photo is never laid
        out smaller than the viewport and never scaled down on top of that — the
        frame only clips the overflow. `resizeMethod="scale"` draws that box
        from the decoded bitmap with Android's hardware scaler (the higher
        quality path, no pre-decode re-encode of the file) and
        `fadeDuration={0}` says the decoder must not cross-fade the image in:
        the only fade the photo has is the explicit 220ms lightbox entrance
        (`enterStyle`). No tint, no scrim. The pinch can still zoom in (up to
        4×) and pan, and a double tap returns to 1×.
      */}
      <View
        ref={frameRef}
        collapsable={false}
        style={styles.frame}
        onLayout={handleFrameLayout}
        {...panResponder.panHandlers}
      >
        <Animated.Image
          source={{ uri: item.uri }}
          style={[styles.image, photoBox, zoomStyle, enterStyle]}
          resizeMode="cover"
          resizeMethod="scale"
          fadeDuration={0}
        />

        {/*
          INLINE LIVE PLAYBACK — the clip shares the still's own rect: the same
          cover-sized box (`photoBox`) and the exact same pinch / pan transform
          (`zoomStyle`), inside this clipped frame. It is never a full-screen
          overlay, so the clock mock, the top circular buttons and the action
          pill are painted above it and stay on screen and usable while it runs.

          `LiveVideoView` is the native centre-cropping `VideoView` from
          LivePlaybackModule.kt: it scales the clip uniformly until it covers
          its own box and lets the layout clip the overlong axis — `cover`
          semantics, never stretched (an unmeasurable clip letterboxes rather
          than distorting). It loops and stays muted, and unmounting the view
          (the badge toggle) releases the player. The still underneath is the
          poster until the first frame is decoded.
        */}
        {livePlaying && liveVideoUri && LiveVideoView ? (
          <Animated.View style={[styles.image, photoBox, zoomStyle, enterStyle]}>
            <LiveVideoView
              style={styles.liveVideo}
              source={liveVideoUri}
              looping
              muted
            />
          </Animated.View>
        ) : null}
      </View>

      {/* .pv-lock — date + big clock, ink picked from the photo. The scrim
          that used to sit between the photo and this overlay is gone: the
          image runs clean edge to edge. */}
      <View
        style={[styles.lock, { paddingTop: insets.top + LOCK_TOP_GAP }]}
        pointerEvents="none"
      >
        <Text style={[styles.lockDate, inkStyle]}>{formatDateLine(now, t)}</Text>
        <Text style={[styles.lockTime, inkStyle]}>{formatClock(now)}</Text>
      </View>

      {/*
        .preview__chrome — back on the left, details on the right, both on the
        17px gutter. `.preview--idle` fades the bar 10px down after 3.2s.
      */}
      <Animated.View
        pointerEvents={chromeHidden ? 'none' : 'box-none'}
        style={[styles.chrome, { top: insets.top + CHROME_TOP_GAP }, idleStyle]}
      >
        <ScalePressable
          style={styles.circle}
          pressedScale={0.9}
          onPressIn={wakeChrome}
          onPress={() => {
            tap();
            goBack();
          }}
          accessibilityRole="button"
          accessibilityLabel={t('preview.a11y.back')}
        >
          <Icon name="chevronLeft" size={CHROME_ICON} color={colors.text} />
        </ScalePressable>

        <ScalePressable
          style={styles.circle}
          pressedScale={0.9}
          onPressIn={wakeChrome}
          onPress={() => {
            tap();
            openDetails();
          }}
          accessibilityRole="button"
          accessibilityLabel={t('preview.a11y.details')}
        >
          <Icon name="more" size={CHROME_ICON} color={colors.text} />
        </ScalePressable>
      </Animated.View>

      {/* .preview__actions — favourite + album pill on the left, apply right */}
      <Animated.View
        pointerEvents={chromeHidden ? 'none' : 'box-none'}
        style={[styles.actions, { bottom: safeBottom + ACTIONS_BOTTOM_GAP }, idleStyle]}
      >
        <View style={styles.pill}>
          <ScalePressable
            style={styles.act}
            pressedScale={0.9}
            onPressIn={wakeChrome}
            onPress={onFavorite}
            accessibilityRole="button"
            accessibilityLabel={
              favorited ? t('preview.a11y.unfavorite') : t('preview.a11y.favorite')
            }
            accessibilityState={{ selected: favorited }}
          >
            <Animated.View style={heartStyle}>
              <Icon
                name="heart"
                size={ACT_ICON}
                color={favorited ? ACT_ON_COLOR : ACT_COLOR}
              />
            </Animated.View>
          </ScalePressable>

          {/*
            The live badge, immediately right of the heart: a 24px MingCute
            "live" glyph on its own 44px act target. It exists only on a live
            wallpaper that the detection says has a playable clip (an ordinary
            photo hides it entirely), and it toggles the clip inside the frame:
            brand-coloured while playing, white again once it stops.
          */}
          {item.live && liveVideoUri && LiveVideoView ? (
            <ScalePressable
              style={styles.act}
              pressedScale={0.9}
              onPressIn={wakeChrome}
              onPress={toggleLive}
              accessibilityRole="button"
              accessibilityLabel={
                livePlaying ? t('preview.a11y.stopLive') : t('preview.a11y.playLive')
              }
              accessibilityState={{ selected: livePlaying }}
            >
              <LiveBadge
                size={LIVE_ICON_SIZE}
                color={livePlaying ? LIVE_ICON_ON_COLOR : LIVE_ICON_COLOR}
                opacity={livePlaying ? LIVE_ICON_ON_OPACITY : LIVE_ICON_OPACITY}
              />
            </ScalePressable>
          ) : null}

          <ScalePressable
            style={styles.act}
            pressedScale={0.9}
            onPressIn={wakeChrome}
            onPress={openPools}
            accessibilityRole="button"
            accessibilityLabel={t('preview.a11y.addToAlbum')}
          >
            <Icon name="folder" size={ACT_ICON} color={ACT_COLOR} />
          </ScalePressable>
        </View>

        {/* .preview__apply--busy breathes the whole button, not only its glyph */}
        <Animated.View style={[styles.applyShell, applying && applyPulseStyle]}>
          {/* The wrapper is the coach target for `preview.apply`; the button
              keeps its own 56 × 56 box inside it. */}
          <View ref={applyRef} collapsable={false}>
            <ScalePressable
              style={styles.apply}
              onPressIn={wakeChrome}
              onPress={openBubble}
              disabled={applying}
              accessibilityRole="button"
              accessibilityLabel={t('preview.a11y.setWallpaper')}
            >
              <Icon name="cellphone" size={ACT_ICON} color="#FFFFFF" />
            </ScalePressable>
          </View>
        </Animated.View>
      </Animated.View>

      {/* .apply-flash — the ring that blooms out of the phone button */}
      {flashVisible ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.flash,
            {
              left: screenWidth - CHROME_INSET - APPLY_W / 2 - FLASH_SIZE / 2,
              top: screenHeight - (safeBottom + ACTIONS_BOTTOM_GAP) - APPLY_H / 2 - FLASH_SIZE / 2,
            },
            flashStyle,
          ]}
        >
          <Svg width={FLASH_SIZE} height={FLASH_SIZE}>
            <Defs>
              <RadialGradient id="pvFlash" cx="50%" cy="50%" r="50%">
                <Stop offset="0%" stopColor="#FFFFFF" stopOpacity={0.5} />
                <Stop offset="45%" stopColor="#FFFFFF" stopOpacity={0.16} />
                <Stop offset="70%" stopColor="#FFFFFF" stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <Circle cx={FLASH_SIZE / 2} cy={FLASH_SIZE / 2} r={FLASH_SIZE / 2} fill="url(#pvFlash)" />
          </Svg>
        </Animated.View>
      ) : null}

      {/* .apply-backdrop + .apply-bubble — one block, three hairline rows */}
      {bubbleOpen ? (
        <>
          <Animated.View style={[styles.bubbleBackdrop, backdropStyle]}>
            <Pressable
              style={StyleSheet.absoluteFill}
              onPress={closeBubble}
              accessibilityRole="button"
              accessibilityLabel={t('preview.a11y.close')}
            />
          </Animated.View>

          <Animated.View
            style={[
              styles.bubble,
              { bottom: safeBottom + ACTIONS_BOTTOM_GAP + APPLY_H + BUBBLE_GAP },
              bubbleStyle,
            ]}
          >
            {SCREEN_CHOICES.map((choice, index) => (
              <ScalePressable
                key={choice.value}
                style={styles.bubbleRow}
                pressedStyle={styles.bubbleRowPressed}
                pressedScale={0.93}
                onPress={() => chooseScreen(choice.value)}
                accessibilityRole="button"
                accessibilityLabel={t(choice.label)}
              >
                {index > 0 ? <View style={styles.bubbleDivider} /> : null}
                <Icon name={choice.icon} size={19} color={colors.text} />
                <Text style={styles.bubbleLabel} numberOfLines={1}>
                  {t(choice.label)}
                </Text>
              </ScalePressable>
            ))}

            {/*
              The live-only choice: it stores the clip for the WallFlow live
              wallpaper service and then hands the user to the system picker.
              The three rows above stay — they are the still path, and the
              system's own wallpaper has to remain a still image.
            */}
            {item.live ? (
              <ScalePressable
                style={styles.bubbleRow}
                pressedScale={0.93}
                onPress={() => {
                  void applyLiveWallpaper();
                }}
                accessibilityRole="button"
                accessibilityLabel={t('preview.liveWallpaper')}
              >
                <View style={styles.bubbleDivider} />
                <Icon name="sparkles" size={19} color={colors.accent} />
                <Text style={styles.bubbleLabel} numberOfLines={1}>
                  {t('preview.liveWallpaper')}
                </Text>
              </ScalePressable>
            ) : null}
          </Animated.View>
        </>
      ) : null}

      {/* .toast — apply / album feedback, opacity + transform only */}
      {toast ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.toastLayer, { bottom: safeBottom + TOAST_BOTTOM }, toastStyle]}
        >
          <View style={styles.toast}>
            <Icon name={toast.icon} size={15} color={colors.accent} />
            <Text style={styles.toastText} numberOfLines={2}>
              {toast.text}
            </Text>
          </View>
        </Animated.View>
      ) : null}

      {/*
        NOTE: there is deliberately no live overlay here. The clip is mounted
        inside the preview frame above (same rect, same transform), so this
        screen never covers the lock clock, the chrome or the action pill to
        play it — the badge in the pill is the only toggle.
      */}

      {/* ------------------------------------------------ details sheet */}
      <SheetFrame
        visible={detailsOpen}
        title={t('preview.detailsTitle')}
        onClose={closeDetails}
        footer={
          <>
            <ScalePressable
              style={[styles.sheetBtn, styles.btnGhost]}
              pressedScale={0.97}
              onPress={closeDetails}
              accessibilityRole="button"
              accessibilityLabel={t('preview.cancel')}
            >
              <Text style={styles.btnText}>{t('preview.cancel')}</Text>
            </ScalePressable>
            <ScalePressable
              style={[styles.sheetBtn, styles.btnDanger]}
              pressedScale={0.97}
              onPress={handleDelete}
              accessibilityRole="button"
              accessibilityLabel={t('preview.a11y.deleteWallpaper')}
            >
              <Text style={[styles.btnText, styles.btnDangerText]}>
                {t('preview.deleteWallpaper')}
              </Text>
            </ScalePressable>
          </>
        }
      >
        <ScrollView
          style={[styles.sheetScroll, { maxHeight: sheetBodyMax }]}
          contentContainerStyle={styles.sheetBody}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.group}>
            {detailRows.map((row, index) => (
              <DetailRow
                key={row.key}
                label={row.label}
                value={row.value}
                divider={index > 0}
              />
            ))}
          </View>
        </ScrollView>
      </SheetFrame>

      {/* ------------------------------------------- add-to-album sheet */}
      <SheetFrame
        visible={poolsOpen}
        title={t('preview.addToAlbumTitle')}
        onClose={closePools}
      >
        <ScrollView
          style={[styles.sheetScroll, { maxHeight: sheetBodyMax }]}
          contentContainerStyle={styles.sheetBody}
          showsVerticalScrollIndicator={false}
        >
          <Text style={styles.sheetDesc}>{t('preview.addToAlbumDesc')}</Text>
          <View style={styles.group}>
            {pools.map((pool, index) => (
              <PoolRow
                key={pool.id}
                pool={pool}
                count={poolCounts.get(pool.id) ?? 0}
                divider={index > 0}
                onPress={handleAddToPool}
              />
            ))}
          </View>
        </ScrollView>
      </SheetFrame>
    </Animated.View>
  );
}

/* ----------------------------------------------------------------- styles */
/* One StyleSheet, created at module scope: the render path only ever appends
   small rects derived from the safe-area insets. */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000000', overflow: 'hidden' },

  /**
   * The luminance probe is parked just outside the clipped root: it is a pixel
   * source for react-native-view-shot, never a visible copy of the photo.
   */
  probe: { position: 'absolute', top: 0, left: -PROBE_W },
  probeImage: { width: '100%', height: '100%' },

  frame: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    // .preview { overflow: hidden } — the pinch never spills past the screen
    overflow: 'hidden',
    // last resort only: the cover-sized photo always fills this frame, so the
    // black is there for the instant before the photo's first layout (and for
    // the apply capture, which has no alpha channel to fall back on)
    backgroundColor: '#000000',
  },
  /**
   * The shared box of the frame: the still and the live clip are both laid out
   * at `photoBox` and both carry `zoomStyle`, so they occupy the SAME rect and
   * the same framing. Absolutely placed inside the clipped frame.
   */
  image: { position: 'absolute' },

  lock: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
  },
  lockDate: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.2,
    opacity: 0.92,
  },
  lockTime: {
    fontSize: 92,
    // .pv-lock__time line-height: 0.98 → 90px
    lineHeight: 90,
    fontWeight: '700',
    letterSpacing: -5,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlign: 'center',
  },

  chrome: {
    position: 'absolute',
    left: CHROME_INSET,
    right: CHROME_INSET,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    zIndex: 4,
  },
  circle: {
    width: CHROME_SIZE,
    height: CHROME_SIZE,
    borderRadius: CHROME_SIZE / 2,
    backgroundColor: SURFACE,
    alignItems: 'center',
    justifyContent: 'center',
  },

  actions: {
    position: 'absolute',
    left: CHROME_INSET,
    right: CHROME_INSET,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    zIndex: 4,
  },
  pill: {
    height: PILL_HEIGHT,
    borderRadius: radius.lg,
    backgroundColor: SURFACE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: PILL_GAP,
    paddingHorizontal: PILL_PAD_X,
  },
  act: {
    width: ACT_SIZE,
    height: ACT_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** Wrapper that carries `.preview__apply--busy` (the press scale lives inside). */
  applyShell: {
    width: APPLY_W,
    height: APPLY_H,
    borderRadius: radius.lg,
  },
  apply: {
    width: APPLY_W,
    height: APPLY_H,
    borderRadius: radius.lg,
    backgroundColor: SURFACE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  flash: {
    position: 'absolute',
    width: FLASH_SIZE,
    height: FLASH_SIZE,
    zIndex: 6,
  },

  bubbleBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.22)',
    zIndex: 5,
  },
  bubble: {
    position: 'absolute',
    right: CHROME_INSET,
    width: BUBBLE_W,
    padding: BUBBLE_PAD,
    borderRadius: radius.lg,
    backgroundColor: SURFACE,
    overflow: 'hidden',
    zIndex: 6,
    shadowColor: '#000000',
    shadowOpacity: 0.45,
    shadowRadius: 15,
    shadowOffset: { width: 0, height: 12 },
    elevation: 16,
  },
  bubbleRow: {
    height: BUBBLE_ROW_H,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
  },
  bubbleRowPressed: { backgroundColor: 'rgba(255,255,255,0.16)' },
  bubbleDivider: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: colors.line,
  },
  bubbleLabel: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 0.2,
  },

  /**
   * The live clip fills its wrapper, which is the still's own cover box: the
   * native view centre-crops the video inside that box (cover, never stretched)
   * and the frame clips whatever the box overflows.
   */
  liveVideo: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },

  toastLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 20,
    zIndex: 10,
  },
  toast: {
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: 999,
    backgroundColor: 'rgba(32,31,37,0.92)',
    borderWidth: 1,
    borderColor: colors.line,
    elevation: 12,
  },
  toastText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },

  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    maxHeight: SHEET_MAX_HEIGHT,
    backgroundColor: SHEET_BG,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
    elevation: 24,
  },
  sheetHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.22)',
    marginTop: 9,
    alignSelf: 'center',
  },
  sheetHead: {
    paddingTop: 14,
    paddingHorizontal: 20,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetTitle: {
    flexShrink: 1,
    color: colors.text,
    // screens.css pins the sheet title to 16px
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  sheetClose: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // .icon-btn:active { background: rgba(255, 255, 255, 0.08) }
  sheetClosePressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  sheetCloseGlyph: { transform: [{ rotate: '45deg' }] },
  sheetScroll: { flexGrow: 0, flexShrink: 1 },
  sheetBody: {
    paddingTop: 4,
    paddingHorizontal: 20,
    paddingBottom: 22,
    gap: 14,
  },
  // .sheet .sheet__desc { font-size: 14px !important; line-height: 1.35 }
  sheetDesc: { color: colors.text2, fontSize: 14, lineHeight: 19 },

  group: {
    backgroundColor: SURFACE,
    borderRadius: 20,
    overflow: 'hidden',
  },
  rowDivider: {
    position: 'absolute',
    top: 0,
    left: 14,
    right: 0,
    height: 1,
    backgroundColor: colors.line,
  },

  // .sheet .list-row { min-height: 52px } — a sheet packs its rows tighter
  detailRow: {
    minHeight: 52,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  detailLabel: {
    flex: 1,
    color: colors.text,
    // .sheet .list-row__label { font-size: 14px !important }
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  detailValue: {
    flexShrink: 1,
    color: colors.text2,
    // .sheet .list-row__value { font-size: 14px !important }
    fontSize: 14,
    textAlign: 'right',
  },

  poolRow: {
    minHeight: 52,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  poolRowPressed: { backgroundColor: 'rgba(255,255,255,0.04)' },
  poolIcon: { width: 21, height: 21, alignItems: 'center', justifyContent: 'center' },
  poolLabel: {
    flex: 1,
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  poolCount: { color: colors.text2, fontSize: 14 },

  sheetFoot: {
    paddingTop: 12,
    paddingHorizontal: 20,
    flexDirection: 'row',
    gap: 10,
  },
  sheetBtn: {
    flex: 1,
    height: 46,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnGhost: { backgroundColor: colors.surface2 },
  btnDanger: { backgroundColor: 'rgba(255,91,106,0.12)' },
  btnText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  btnDangerText: { color: '#FF5B6A' },
});
