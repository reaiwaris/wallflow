/**
 * PermissionsScreen — 权限配置.
 *
 * Port of src/views/permissions.js, reshaped for the RN build. The reference
 * spreads its rows over three captioned groups and puts a progress ring in the
 * hero; this page keeps the rows, puts every switch the automation needs into
 * ONE card, and drops the parts that do not apply to this build.
 *
 * WHAT THE PAGE IS (375pt canvas, gutter 17 → a 341pt card):
 *
 *   hero          权限配置 22/700 · one-sentence explanation 14/--text-2 ·
 *                 the last action's result, 12/--text-3
 *   section title 12/600 in --text-3, 8 above its card
 *   权限开关       写入壁纸 · 忽略电池优化 · 精准闹钟 · 后台运行 · 自启动 ·
 *                 定位(Wi-Fi 名称) · 蓝牙 · 相册读取 · 通知(可选)
 *   只读信息       the device's API level and the detected OEM, plus the note
 *                 about ColorOS 景深效果 — nothing here can be granted
 *
 *   card          solid #1C1C22, radius 20 and the soft
 *                 `0 12px 30px rgba(0,0,0,.35)` drop shadow — nothing else: no
 *                 border, no inset highlight line, no row separators
 *   row           58 high, padding 0 16, gap 12 — icon 21, title 16/600,
 *                 hint 12/--text-3 on its own line, status pill on the right
 *   pill          已授权 = accent tint (14% --accent wash, --accent ink)
 *                 去设置 = --surface-2 plate, --text-2 ink
 *   10px          the rhythm between every block (hero, each section, footnote)
 *
 * The card holds every switch the wallpaper pipeline reads, one row per group:
 * the five whose absence makes it fail silently (the wallpaper write, the
 * battery exemption, exact alarms, the foreground service and autostart)
 * followed by the four the rules can use — location for the Wi-Fi name,
 * Bluetooth for a connected device, the gallery for imports, and the
 * notification grant that is nice to have but never required. They are one
 * card, not two groups, because every one of the first five is required — the
 * old 必需 / 建议 split was the WebView's — and the last four are all optional in
 * the same way, so a second card would only draw a line through a list that
 * reads fine as one.
 *
 * The two pills are the honest pair: 已授权 only for a grant the OS confirmed —
 * or an install-time grant Android never asks about — and 去设置 for everything
 * else, because an unreadable switch is a call to action, not a claim. See
 * src/native/permissions.ts: a build that cannot query a switch answers
 * `unknown`, which lands on 去设置.
 *
 * EVERY ROW OPENS THE MOST SPECIFIC PAGE THAT EXISTS (openRowTarget):
 *
 *   写入壁纸      ACTION_SET_WALLPAPER                the wallpaper surface
 *   忽略电池优化  ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
 *                                                    the exemption list
 *   精准闹钟      bridge → native intent + package    "Alarms & reminders"
 *   后台运行      the app details page                no public page exists
 *   自启动        OEM autostart action → app details  no public API exists
 *   定位(Wi-Fi)   bridge → the app details page       the permission toggle
 *   蓝牙          the app details page                "Nearby devices" is there
 *   相册读取      the app details page                the media grant lives there
 *   通知(可选)    bridge → notification settings      then the app details page
 *
 * 精准闹钟 goes through src/native/permissions.ts, which owns the
 * intent-then-app-page fallback and passes the app's package uri the settings
 * activity needs. 写入壁纸 and 忽略电池优化 have no bridge method on the shipped
 * APK, so this screen sends their action itself — the same two actions the
 * WebView build's `openPermission()` uses
 * (android/src/com/wallflow/app/MainActivity.java). 后台运行 and 自启动 have no
 * dedicated settings activity that can be addressed with an action alone
 * (`Linking.sendIntent` carries an action, never a component), so each tries
 * the one page that might answer and otherwise lands on the app details page,
 * where the same switches live one tap deeper. 定位 / 蓝牙 / 相册读取 end on that
 * same app details page on purpose: a runtime permission's toggle has no intent
 * of its own, and the page is where Android lists it once the dialog has been
 * refused for good.
 *
 * There is no 一键授权 button. It only ever popped every runtime dialog at once,
 * which is exactly what the four grantable rows now do one at a time:
 *
 * 定位(Wi-Fi 名称)  ACCESS_FINE_LOCATION + ACCESS_COARSE_LOCATION → dialog
 * 蓝牙              BLUETOOTH_CONNECT (API 31+)                    → dialog
 * 相册读取          READ_MEDIA_IMAGES (33+) / READ_EXTERNAL_STORAGE (≤32)
 *                                                                  → dialog
 * 通知(可选)        POST_NOTIFICATIONS (API 33+)                    → dialog
 *
 * A press on one of them calls `PermissionsAndroid.request()` BEFORE opening
 * anything and then re-reads every switch: a grant the dialog just handed out
 * shows up on the pill without a round trip through Settings. Only a refusal —
 * or `never_ask_again`, where the OS suppresses the dialog — falls through to
 * the row's deep link, because that page is the one place the switch can still
 * be flipped by hand. The other five rows are special accesses or install-time
 * grants Android never asks about, so they are pure calls to action, and the
 * footnote says so.
 *
 * 通知(可选) is the one row that is genuinely optional: the foreground service
 * posts its own low-importance status line with or without POST_NOTIFICATIONS,
 * so the schedule keeps ticking when the grant is missing — some ROMs just hide
 * the line. It is listed, and requestable, because hiding the status of a
 * service the user asked to keep running is worth one optional row.
 *
 * The pills are live, not hard-coded: `readPermissionState()` (the five bridge
 * switches) and `readExtraState()` (蓝牙, 相册读取) run on mount, after every
 * request and again every time the app returns to the foreground, because a
 * settings page is a different task and coming back is the only reliable "the
 * user may have flipped a switch" signal.
 *
 * 只读信息 is read from the platform instead of being written down:
 * `Platform.Version` is `Build.VERSION.SDK_INT`, and `Platform.constants`
 * carries `Release`, `Manufacturer` and `Brand`. The note under it is the one
 * OEM fact that actually changes what the wallpaper looks like: ColorOS's
 * lock-screen 景深效果 blurs and dims the image on top of whatever the app wrote,
 * so the colours on screen can differ from the preview.
 */
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AppState,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type Permission as AndroidPermission,
  type Rationale,
  type ViewStyle,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '../components/Icon';
import { TopBar } from '../components/TopBar';
import ScalePressable from '../components/Pressable/ScalePressable';
import {
  INITIAL_PERMISSION_STATE,
  openPermissionPage,
  readPermissionState,
  type OpenPageResult,
  type PermissionPage,
  type PermissionState,
  type PermissionStatus,
} from '../native/permissions';
import { colors, radius, space } from '../theme';
import { useT, type TFunction } from '../i18n';
import type { RootStackParamList } from '../../App';

/** The page gutter: a 375pt canvas leaves a 341pt card. */
const GUTTER = space.gutter; // 17
/** The rhythm between every block on the page. */
const BLOCK_GAP = 10;
/** Space between a section title and the card it names. */
const TITLE_GAP = 8;

/**
 * The card surface the rest of the redesign uses: solid #1C1C22, radius 20 and
 * the soft `0 12px 30px rgba(0,0,0,.35)` drop shadow. No border and no inset
 * highlight, so nothing draws a 1px line across the rounded corners — the rows
 * separate by their own 58px height, not by hairlines.
 */
const CARD_RADIUS = radius.xl; // 20
const CARD_SHADOW: ViewStyle = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
};
const CARD_SURFACE: ViewStyle = {
  backgroundColor: colors.cardTop,
  borderRadius: CARD_RADIUS,
  ...CARD_SHADOW,
};

/** A permission row: 58 high, gutter 16, icon 21. */
const ROW_H = 58;
const ROW_PAD_X = 16;
const ROW_GAP = 12;
const ICON_SIZE = 21;

/** The status pill — 11/700 on a full pill radius. */
const PILL_PAD_Y = 5;
const PILL_PAD_X = 10;
/** `.is-on`: a 14% wash of --accent (#FF0068) with the accent as its ink. */
const PILL_ON_BG = 'rgba(255, 0, 104, 0.14)';

/** i18n keys for the hero, footnote and the ColorOS note. */
const HERO_TITLE = 'permissions.title';
const HERO_TEXT = 'permissions.heroText';
const FOOTNOTE = 'permissions.footnote';
const COLOR_OS_NOTE = 'permissions.colorOsNote';

/* ----------------------------------------------------------------- pages */

/**
 * The two actions this screen sends itself — the same ones `openPermission()`
 * uses in the WebView build (android/src/com/wallflow/app/MainActivity.java).
 * The shipped APK has no bridge method for either row, and both actions resolve
 * without extra data, which is all `Linking.sendIntent` can carry:
 *
 *   Intent.ACTION_SET_WALLPAPER                     the wallpaper surface
 *   Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
 *                                                   the exemption list
 */
const WALLPAPER_ACTION = 'android.intent.action.SET_WALLPAPER';
const BATTERY_ACTION = 'android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS';

/**
 * 自启动 — Android has no public auto-start permission and `Linking.sendIntent`
 * can carry an action but never a component, so the OEM screens that are only
 * reachable by component name cannot be addressed from JS. MIUI / HyperOS
 * publishes an action for its security centre's auto-start list, so that one is
 * tried first; on every other ROM (and on a build where the action does not
 * resolve) the row lands on the app details page, which is where the same
 * switch lives one tap deeper.
 */
const AUTOSTART_ACTIONS: readonly string[] = [
  'miui.intent.action.OP_AUTO_START',
];

/**
 * Where a row goes:
 *   bridge     — src/native/permissions.ts owns the intent and its fallback
 *   intent     — this screen sends the action, with the app page as its fallback
 *   oem        — OEM actions tried in order, then the app page
 *   appDetails — the app page is the most specific surface that exists
 */
type RowTarget =
  | { readonly via: 'bridge'; readonly page: PermissionPage }
  | { readonly via: 'intent'; readonly action: string }
  | { readonly via: 'oem'; readonly actions: readonly string[] }
  | { readonly via: 'appDetails' };

/**
 * The two switches this screen reads itself — no bridge method exists for them.
 */
type ExtraSwitch = 'bluetooth' | 'media';

/** Both locally-read switches; `unknown` until the first probe lands. */
type ExtraState = Record<ExtraSwitch, PermissionStatus>;

const INITIAL_EXTRA_STATE: ExtraState = {
  bluetooth: 'unknown',
  media: 'unknown',
};

/* ---------------------------------------------------- runtime permissions */

/** `Build.VERSION.SDK_INT`, or 0 on a platform that has no API levels. */
function apiLevel(): number {
  return Platform.OS === 'android' ? Number(Platform.Version) : 0;
}

/**
 * The permissions one group needs on THIS device, because Android renamed its
 * grants instead of keeping the old names working:
 *
 *   定位       ACCESS_FINE_LOCATION + ACCESS_COARSE_LOCATION (runtime, API 23+)
 *   蓝牙       BLUETOOTH_CONNECT (API 31+); Bluetooth is install-time before
 *              that, so there is nothing to ask for
 *   相册读取   READ_MEDIA_IMAGES (33+), READ_EXTERNAL_STORAGE up to 32, and
 *              nothing at all before M, where storage was install-time too
 *   通知       POST_NOTIFICATIONS (API 33+); nothing to ask before that
 *
 * An empty list is meaningful: the OS never asks, so the row is an install-time
 * grant and its pill reads 已授权.
 */
function locationPermissions(): readonly AndroidPermission[] {
  if (apiLevel() < 23) return [];
  return [
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
  ];
}

function bluetoothPermissions(): readonly AndroidPermission[] {
  if (apiLevel() < 31) return [];
  return [PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT];
}

function mediaPermissions(): readonly AndroidPermission[] {
  const level = apiLevel();
  if (level >= 33) return [PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES];
  if (level >= 23) {
    return [PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE];
  }
  return [];
}

function notificationPermissions(): readonly AndroidPermission[] {
  if (apiLevel() < 33) return [];
  return [PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS];
}

/**
 * Where a row's pill comes from:
 *   page    — one of the five switches src/native/permissions.ts reads
 *   extra   — a switch this screen probes itself (蓝牙, 相册读取)
 *   install — granted at install time: nothing to flip, so it always reads 已授权
 */
type StatusSource =
  | { readonly kind: 'page'; readonly page: PermissionPage }
  | { readonly kind: 'extra'; readonly key: ExtraSwitch }
  | { readonly kind: 'install' };

/**
 * The runtime dialog a row asks for before it opens any page. `permissions` is
 * what `PermissionsAndroid.request()` is handed; an empty list means this API
 * level has nothing to ask, and the row is then page-only.
 */
type RowRequest = {
  readonly permissions: readonly AndroidPermission[];
  /**
   * Shown by the OS when it decides a reason is needed before the dialog.
   * Optional: the row table carries no copy of its own — the screen builds the
   * localized rationale on press, so nothing here has to be translated.
   */
  readonly rationale?: Rationale;
};

type PermissionRow = {
  /** Stable row id; also its key inside the card. */
  readonly id: string;
  readonly icon: IconName;
  /** The most specific system page for this switch. */
  readonly target: RowTarget;
  /** The switch the pill reads. */
  readonly status: StatusSource;
  /** The runtime grant to ask for first; rows without one use `target`. */
  readonly request?: RowRequest;
};

/* -------------------------------------------------- reading the two extras */

/**
 * One group's state. `notRequired` is the honest answer when the list is
 * empty — there is nothing to ask on this API level — and `unknown` when the
 * platform cannot answer at all, which the pill renders as 去设置.
 */
async function checkGroup(
  permissions: readonly AndroidPermission[]
): Promise<PermissionStatus> {
  if (Platform.OS !== 'android') return 'unknown';
  if (permissions.length === 0) return 'notRequired';
  try {
    const answers = await Promise.all(
      permissions.map(permission => PermissionsAndroid.check(permission))
    );
    return answers.every(Boolean) ? 'granted' : 'missing';
  } catch {
    return 'unknown';
  }
}

/**
 * Asks for one group and reports the dialog's answer: `true` granted, `false`
 * refused or `never_ask_again` (the OS then hides the dialog for good), and
 * `undefined` when this device had nothing to ask — an empty list, or a
 * platform without runtime permissions.
 *
 * `requestMultiple` keeps 定位's fine / coarse pair in one tri-state dialog,
 * while a single permission goes through `request()` so its rationale copy is
 * shown. A bridge that throws counts as a refusal: a press must never throw.
 */
async function requestGroup(
  rowRequest: RowRequest
): Promise<boolean | undefined> {
  if (Platform.OS !== 'android') return undefined;
  const { permissions, rationale } = rowRequest;
  if (permissions.length === 0) return undefined;

  const granted = PermissionsAndroid.RESULTS.GRANTED;
  try {
    if (permissions.length === 1) {
      const answer = await PermissionsAndroid.request(
        permissions[0],
        rationale
      );
      return answer === granted;
    }
    const answers = await PermissionsAndroid.requestMultiple([...permissions]);
    return permissions.every(permission => answers[permission] === granted);
  } catch {
    return false;
  }
}

/** Both locally-read switches, in one pass so a refresh repaints every row. */
async function readExtraState(): Promise<ExtraState> {
  const [bluetooth, media] = await Promise.all([
    checkGroup(bluetoothPermissions()),
    mediaStatus(),
  ]);
  return { bluetooth, media };
}

/**
 * 相册读取, with the API 34+ "selected photos" case folded in. A partial grant
 * hands out READ_MEDIA_VISUAL_USER_SELECTED while READ_MEDIA_IMAGES stays
 * denied; the import flow works fine with the selection, so both read 已授权 —
 * the pill is about what the app can read, not about which name the OS used.
 */
async function mediaStatus(): Promise<PermissionStatus> {
  const full = await checkGroup(mediaPermissions());
  if (full !== 'missing' || apiLevel() < 34) return full;
  const partial = await checkGroup([
    PermissionsAndroid.PERMISSIONS.READ_MEDIA_VISUAL_USER_SELECTED,
  ]);
  return partial === 'granted' ? 'granted' : full;
}

/**
 * 通知 — the grant only exists on API 33+. Before that every app could post and
 * the switch lives in the notification settings page, so the row is an
 * install-time grant rather than a check that would answer `missing` forever.
 */
function notificationStatus(): StatusSource {
  return apiLevel() >= 33
    ? { kind: 'page', page: 'notifications' }
    : { kind: 'install' };
}

/** The pill's status: bridge record, local probe, or install-time. */
function statusOf(
  state: PermissionState,
  extra: ExtraState,
  source: StatusSource
): PermissionStatus {
  switch (source.kind) {
    case 'page':
      return state[source.page];
    case 'extra':
      return extra[source.key];
    case 'install':
      return 'notRequired';
  }
}

/**
 * 权限开关 — every switch the wallpaper pipeline reads, one row per group, in the
 * order they matter. The first five decide whether the schedule runs at all:
 * SET_WALLPAPER is what writes the image, the battery exemption and the
 * foreground service keep the 15 s tick alive through Doze and a swipe-away,
 * exact alarms are the schedule on API 31+, and 自启动 brings the app back after
 * a reboot. The last four are the rules' optional inputs — the Wi-Fi name, a
 * connected Bluetooth device, the gallery, and the service status line — listed
 * because a rule quietly does nothing without them.
 *
 * The visible title / hint / rationale copy lives in the dictionaries
 * (`permissions.rows.<id>.*`); this table carries only ids and platform facts,
 * so nothing here can go stale in one language.
 */
const PERMISSION_ROWS: readonly PermissionRow[] = [
  {
    id: 'wallpaper',
    icon: 'image',
    target: { via: 'intent', action: WALLPAPER_ACTION },
    status: { kind: 'install' },
  },
  {
    id: 'battery',
    icon: 'battery',
    target: { via: 'intent', action: BATTERY_ACTION },
    status: { kind: 'page', page: 'battery' },
  },
  {
    id: 'exactAlarm',
    icon: 'clock',
    target: { via: 'bridge', page: 'exactAlarm' },
    status: { kind: 'page', page: 'exactAlarm' },
  },
  {
    id: 'foreground',
    icon: 'refresh',
    target: { via: 'appDetails' },
    status: { kind: 'install' },
  },
  {
    id: 'autostart',
    icon: 'sparkles',
    target: { via: 'oem', actions: AUTOSTART_ACTIONS },
    status: { kind: 'page', page: 'autostart' },
  },
  {
    id: 'location',
    icon: 'location',
    target: { via: 'bridge', page: 'location' },
    status: { kind: 'page', page: 'location' },
    request: { permissions: locationPermissions() },
  },
  {
    id: 'bluetooth',
    icon: 'bluetooth',
    target: { via: 'appDetails' },
    status: { kind: 'extra', key: 'bluetooth' },
    request: { permissions: bluetoothPermissions() },
  },
  {
    id: 'media',
    icon: 'album',
    target: { via: 'appDetails' },
    status: { kind: 'extra', key: 'media' },
    request: { permissions: mediaPermissions() },
  },
  {
    id: 'notifications',
    icon: 'bell',
    target: { via: 'bridge', page: 'notifications' },
    status: notificationStatus(),
    request: { permissions: notificationPermissions() },
  },
];

/** The action a row sends, when it has one. */
async function sendAction(action: string): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    await Linking.sendIntent(action);
    return true;
  } catch {
    // no activity answers that action here — the app details page is next
    return false;
  }
}

/** The app details page — the one settings surface that always exists. */
async function openAppDetails(): Promise<OpenPageResult> {
  try {
    await Linking.openSettings();
    return { ok: true, via: 'settings' };
  } catch {
    return { ok: false, via: 'none' };
  }
}

/**
 * Opens a row's page and reports what happened.
 *
 * `bridge` rows defer to src/native/permissions.ts, which tries the native
 * intent and falls back to the app details page. `intent` / `oem` rows send
 * their action(s) straight from here; a `sendIntent` rejection means this ROM
 * has no activity for it. Every failed path ends on `Linking.openSettings()`
 * (the app details page), the last surface that always exists — and an
 * `appDetails` row starts there on purpose. Never throws, so a press handler
 * always gets an answer.
 */
async function openRowTarget(target: RowTarget): Promise<OpenPageResult> {
  if (target.via === 'bridge') return openPermissionPage(target.page);

  if (target.via === 'intent' && (await sendAction(target.action))) {
    return { ok: true, via: 'native' };
  }

  if (target.via === 'oem') {
    for (let index = 0; index < target.actions.length; index += 1) {
      if (await sendAction(target.actions[index])) {
        return { ok: true, via: 'native' };
      }
    }
  }

  return openAppDetails();
}

/* ----------------------------------------------------------------- pills */

type PillTone = 'on' | 'ask';

type Pill = { readonly labelKey: string; readonly tone: PillTone };

/** Module constants: a pill is the same object every render. */
const PILL_GRANTED: Pill = { labelKey: 'permissions.granted', tone: 'on' };
const PILL_ASK: Pill = { labelKey: 'permissions.goSettings', tone: 'ask' };

/**
 * A status → one of the two pills the page draws. 已授权 covers a live grant and
 * an install-time permission; `missing` and the unreadable `unknown` both read
 * 去设置, because the row is then a call to action.
 */
function pillFor(status: PermissionStatus): Pill {
  return status === 'granted' || status === 'notRequired'
    ? PILL_GRANTED
    : PILL_ASK;
}

/* ------------------------------------------------------------ device info */

type DeviceInfo = {
  /** "API 34 · Android 14" — where the page's figures come from. */
  readonly api: string;
  /** "OPPO · ColorOS" for a known OEM, otherwise the raw brand string. */
  readonly oem: string;
};

/**
 * OEMs worth naming. The ROM skin matters on this page because 自启动 and
 * 电池优化 are exactly the switches each vendor renames and hides in its own
 * settings app. Matched case-insensitively against `Build.MANUFACTURER` and
 * `Build.BRAND`, since a rebranded device reports both (a Redmi reports
 * "Xiaomi" / "Redmi", a realme "realme" / "realme").
 */
const OEM_PROFILES: readonly {
  readonly match: RegExp;
  readonly nameKey: string;
  readonly rom: string;
}[] = [
  { match: /xiaomi|redmi|poco/i, nameKey: 'permissions.oem.xiaomi', rom: 'HyperOS / MIUI' },
  { match: /huawei/i, nameKey: 'permissions.oem.huawei', rom: 'HarmonyOS' },
  { match: /honor/i, nameKey: 'permissions.oem.honor', rom: 'MagicOS' },
  { match: /oppo/i, nameKey: 'permissions.oem.oppo', rom: 'ColorOS' },
  { match: /realme/i, nameKey: 'permissions.oem.realme', rom: 'realme UI' },
  { match: /oneplus|one plus/i, nameKey: 'permissions.oem.oneplus', rom: 'OxygenOS' },
  { match: /vivo|iqoo/i, nameKey: 'permissions.oem.vivo', rom: 'OriginOS' },
  { match: /samsung/i, nameKey: 'permissions.oem.samsung', rom: 'One UI' },
  { match: /google/i, nameKey: 'permissions.oem.google', rom: 'Pixel' },
  { match: /motorola|moto/i, nameKey: 'permissions.oem.motorola', rom: 'My UX' },
  { match: /meizu/i, nameKey: 'permissions.oem.meizu', rom: 'Flyme' },
  { match: /sony/i, nameKey: 'permissions.oem.sony', rom: 'Xperia' },
];

/**
 * The 只读信息 figures. `Platform.Version` is the API level on Android
 * (`Build.VERSION.SDK_INT`) and `Platform.constants` carries the release and the
 * manufacturer / brand strings; a platform without an API level says so instead
 * of inventing one. Pure, so it can be memoised once per mount.
 */
function readDeviceInfo(t: TFunction): DeviceInfo {
  if (Platform.OS !== 'android') {
    return { api: t('permissions.nonAndroid'), oem: '—' };
  }

  const level = Number(Platform.Version);
  const release = Platform.constants.Release || '';
  let api = t('permissions.unknown');
  if (Number.isFinite(level) && level > 0) {
    api = release ? `API ${level} · Android ${release}` : `API ${level}`;
  }

  const manufacturer = Platform.constants.Manufacturer || '';
  const brand = Platform.constants.Brand || '';
  const reported = `${manufacturer} ${brand}`;
  const profile = OEM_PROFILES.find(entry => entry.match.test(reported));
  // OEM display names are proper nouns, localized through the dictionaries.
  const oem = profile
    ? `${t(profile.nameKey)} · ${profile.rom}`
    : brand || manufacturer || t('permissions.unknown');

  return { api, oem };
}

/* ------------------------------------------------------------- the note */

/** The line under the hero after a row tap. */
function describeOpen(
  item: PermissionRow,
  result: OpenPageResult,
  t: TFunction
): string {
  if (result.via === 'none') {
    return t('permissions.notes.openFailed');
  }
  const title = t(`permissions.rows.${item.id}.title`);
  if (result.via === 'settings') {
    // `settings` is always the app details page (Linking.openSettings)
    return t('permissions.notes.noPage', { title });
  }
  return t('permissions.notes.opened', { title });
}

/* --------------------------------------------------------------- widgets */

type SectionProps = {
  /** The 12/600 --text-3 label above the card. */
  title: string;
  children: React.ReactNode;
};

/** A section label and the card under it — the page's only grouping. */
function Section({ title, children }: SectionProps) {
  return (
    <View>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

type PermissionRowViewProps = {
  item: PermissionRow;
  status: PermissionStatus;
  /** The screen's single row handler; it takes the row, never a closure. */
  onPress: (item: PermissionRow) => void;
};

/**
 * One row of the permission card: icon 21 on the title's line, the two-line text
 * block, then the status pill. The press is the shared spring plus `tap()`, and
 * the pill is the honest pair from `pillFor`.
 */
const PermissionRowView = memo(function PermissionRowBody({
  item,
  status,
  onPress,
}: PermissionRowViewProps) {
  const t = useT();
  const pill = pillFor(status);
  const granted = pill.tone === 'on';
  const title = t(`permissions.rows.${item.id}.title`);
  const hint = t(`permissions.rows.${item.id}.hint`);
  const pillLabel = t(pill.labelKey);

  const handlePress = useCallback(() => onPress(item), [item, onPress]);

  return (
    <ScalePressable
      style={styles.row}
      onPress={handlePress}
      pressedScale={0.985}
      haptic
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${hint}, ${pillLabel}`}
      accessibilityHint={t('permissions.a11yOpenHint')}
    >
      <View style={styles.iconBox}>
        <Icon name={item.icon} size={ICON_SIZE} color={colors.text} />
      </View>

      <View style={styles.textBlock}>
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.hint} numberOfLines={1} ellipsizeMode="tail">
          {hint}
        </Text>
      </View>

      <View style={[styles.pill, granted ? styles.pillOn : styles.pillAsk]}>
        <Text
          style={[
            styles.pillText,
            granted ? styles.pillTextOn : styles.pillTextAsk,
          ]}
          numberOfLines={1}
        >
          {pillLabel}
        </Text>
      </View>
    </ScalePressable>
  );
});

/* ----------------------------------------------------------------- screen */

export default function PermissionsScreen() {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const insets = useSafeAreaInsets();
  const t = useT();

  /** Last OS answer; `INITIAL_PERMISSION_STATE` until the first query lands. */
  const [state, setState] = useState<PermissionState>(INITIAL_PERMISSION_STATE);
  /** The two switches this screen probes itself — 蓝牙 and 相册读取. */
  const [extra, setExtra] = useState<ExtraState>(INITIAL_EXTRA_STATE);
  /** The one-line result of the last row tap, under the hero. */
  const [note, setNote] = useState<string | null>(null);

  /** A resolved query must not setState after the screen unmounted. */
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /**
   * Re-read every switch from the OS — the five bridge ones and the two probed
   * here — in one pass, so the pills never show a half-updated record. Never
   * throws (see src/native/permissions.ts), so a device without the bridge just
   * keeps the 去设置 pills.
   */
  const refresh = useCallback(async () => {
    const [permissions, extras] = await Promise.all([
      readPermissionState(),
      readExtraState(),
    ]);
    if (!alive.current) return;
    setState(permissions);
    setExtra(extras);
  }, []);

  useEffect(() => {
    refresh();
    // The system settings pages are a different task: coming back to the app
    // is the only reliable "the user may have flipped a switch" signal.
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active') refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  /** The 只读信息 figures never change while the screen is mounted. */
  const device = useMemo(() => readDeviceInfo(t), [t]);

  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  /**
   * A row tap. The runtime rows ask the OS first — the dialog is the only thing
   * that can hand out the grant without leaving the app — and only a refusal
   * (or `never_ask_again`, where the OS suppresses the dialog) falls through to
   * the system page. Every other row goes straight to its page.
   */
  const handleOpenRow = useCallback(
    async (item: PermissionRow) => {
      if (item.request) {
        const rowTitle = t(`permissions.rows.${item.id}.title`);
        const localizedRequest: RowRequest = {
          permissions: item.request.permissions,
          rationale: {
            title: t(`permissions.rows.${item.id}.rationaleTitle`),
            message: t(`permissions.rows.${item.id}.rationaleMessage`),
            buttonPositive: t('permissions.allow'),
            buttonNegative:
              item.id === 'notifications'
                ? t('permissions.dontNeed')
                : t('permissions.notNow'),
          },
        };
        const granted = await requestGroup(localizedRequest);
        if (!alive.current) return;
        if (granted === true) {
          // The dialog just granted it: repaint from the OS, stay in the app.
          await refresh();
          if (!alive.current) return;
          setNote(t('permissions.notes.granted', { title: rowTitle }));
          return;
        }
        if (granted === undefined && Platform.OS === 'android') {
          // Nothing to ask on this API level (pre-31 Bluetooth, pre-33
          // notifications): there is no dialog and no switch to flip.
          setNote(t('permissions.notes.notNeeded', { title: rowTitle }));
          return;
        }
        // Refused: the system page is the only place the switch still exists.
      }

      const result = await openRowTarget(item.target);
      if (!alive.current) return;
      setNote(describeOpen(item, result, t));
      // The grant (if any) can only change on the system page; the AppState
      // listener above repaints once the user comes back, and this refresh
      // keeps the pills honest when the settings app was already in front.
      refresh();
    },
    [refresh, t]
  );

  const contentStyle = [
    styles.content,
    { paddingBottom: insets.bottom + BLOCK_GAP },
  ];

  return (
    <View style={styles.root}>
      {/* The hero owns the page title, so the bar carries the back button only. */}
      <TopBar
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('permissions.backA11y')}
            hitSlop={8}
            onPress={goBack}
            style={({ pressed }) => [
              styles.backBtn,
              pressed && styles.backPressed,
            ]}
          >
            <Icon name="chevronLeft" size={22} color={colors.text} />
          </Pressable>
        }
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={contentStyle}
        showsVerticalScrollIndicator={false}
      >
        <View>
          <Text style={styles.heroTitle}>{t(HERO_TITLE)}</Text>
          <Text style={styles.heroText}>{t(HERO_TEXT)}</Text>

          {note ? (
            <Text style={styles.note} accessibilityLiveRegion="polite">
              {note}
            </Text>
          ) : null}
        </View>

        <Section title={t('permissions.sectionSwitches')}>
          <View style={styles.card}>
            {PERMISSION_ROWS.map(row => (
              <PermissionRowView
                key={row.id}
                item={row}
                status={statusOf(state, extra, row.status)}
                onPress={handleOpenRow}
              />
            ))}
          </View>
        </Section>

        <Section title={t('permissions.sectionInfo')}>
          <View style={[styles.card, styles.infoCard]}>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>{t('permissions.apiLabel')}</Text>
              <Text style={styles.infoValue} numberOfLines={1}>
                {device.api}
              </Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>{t('permissions.oemLabel')}</Text>
              <Text style={styles.infoValue} numberOfLines={1}>
                {device.oem}
              </Text>
            </View>
            <Text style={styles.infoNote}>{t(COLOR_OS_NOTE)}</Text>
          </View>
        </Section>

        <Text style={styles.footnote}>{t(FOOTNOTE)}</Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  scroll: { flex: 1 },
  /* Gutter 17 and the 10px rhythm: every block below is one child of this gap. */
  content: {
    paddingHorizontal: GUTTER,
    paddingTop: 4,
    gap: BLOCK_GAP,
  },

  /* .icon-btn--back — 36 disc with the -8 gutter nudge */
  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backPressed: { backgroundColor: 'rgba(255, 255, 255, 0.08)' },

  /* -------------------------------------------------------------- hero */
  heroTitle: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },
  heroText: {
    marginTop: 6,
    color: colors.text2,
    fontSize: 14,
    lineHeight: 20,
  },
  /* the last action's result, right under the hero it came from */
  note: {
    marginTop: TITLE_GAP,
    color: colors.text2,
    fontSize: 12,
    lineHeight: 17,
  },

  /* ------------------------------------------------------------ section */
  sectionTitle: {
    marginBottom: TITLE_GAP,
    paddingHorizontal: 2,
    color: colors.text3,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
    lineHeight: 16,
  },

  /* --------------------------------------------------------------- card */
  /* #1C1C22 · radius 20 · the soft drop shadow — no border, no inset line. */
  card: CARD_SURFACE,

  /* ---------------------------------------------------------- perm row */
  row: {
    height: ROW_H,
    paddingHorizontal: ROW_PAD_X,
    flexDirection: 'row',
    alignItems: 'center',
    gap: ROW_GAP,
  },
  iconBox: {
    width: ICON_SIZE,
    height: ICON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textBlock: { flex: 1, gap: 2 },
  title: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
    lineHeight: 21,
  },
  hint: {
    color: colors.text3,
    fontSize: 12,
    lineHeight: 16,
  },

  /* the status pill, on the title's optical line */
  pill: {
    paddingVertical: PILL_PAD_Y,
    paddingHorizontal: PILL_PAD_X,
    borderRadius: 999,
  },
  pillOn: { backgroundColor: PILL_ON_BG },
  pillAsk: { backgroundColor: colors.surface2 },
  pillText: {
    fontSize: 11,
    fontWeight: '700',
    lineHeight: 15,
  },
  pillTextOn: { color: colors.accent },
  pillTextAsk: { color: colors.text2 },

  /* ------------------------------------------------------- read-only card */
  infoCard: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  infoRow: {
    minHeight: 30,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  infoLabel: {
    color: colors.text2,
    fontSize: 13,
    lineHeight: 18,
  },
  infoValue: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  infoNote: {
    marginTop: BLOCK_GAP,
    color: colors.text3,
    fontSize: 12,
    lineHeight: 17,
  },

  /* ------------------------------------------------------------ footnote */
  footnote: {
    paddingHorizontal: 4,
    textAlign: 'center',
    color: colors.text3,
    fontSize: 11,
    lineHeight: 16,
  },
});
