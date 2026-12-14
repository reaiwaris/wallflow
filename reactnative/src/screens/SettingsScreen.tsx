/**
 * Settings — 设置
 *
 * Port of src/views/settings.js (render + appCard) together with the settings
 * blocks of styles/{tokens,base,components,screens}.css. Every number below is
 * copied from those files, and where several rules match, the last one wins in
 * the load order tokens → base → components → screens:
 *
 *   .topbar              height 52, padding 0 17, gap 10                (--topbar-h)
 *   .icon-btn            36×36, radius 50%, glyph 24,
 *                        :active background rgba(255,255,255,.08)
 *   .icon-btn--back      36×36, margin-left -8, glyph 22              (components.css:134)
 *   .topbar__title       22 / 700 / -0.3, single line, ellipsis       (base.css:191)
 *   .screen--settings    gap 10, no margins between blocks            (screens.css:3179)
 *   .app-card            radius 16 (--r-lg), padding 18 16 20, gap 4, centred
 *   .app-card__info      28×28 circle at top 12 / left 12, #f2f2f5,
 *                        glyph 15, ink #0a0a0a                      (screens.css:1111)
 *   .app-card__logo      92×92, radius 24, #0a0a0a, margin-bottom 10, glyph h 64
 *   .app-card__name      18 / 700 / -0.2
 *   .app-card__version   12 (--fs-small), --text-2
 *   .app-card__stats     margin-top 10, 12 / 500, #e7e7ec, <b> 700 #fff
 *   .list-group          --surface, radius 16 (screens.css:3190), clipped, 12 apart,
 *                        with no border and no inset hairlines: two rows are
 *                        separated by their own 58px height, never by a rule
 *   .list-row            min-height 58, padding 0 14, gap 12 — the press is
 *                        scale 0.985 + a 10ms tick, never a lighter surface
 *   .list-row__icon      21×21 box, 22px glyph, #fff
 *   .list-row__label     16 / 600 / -0.1
 *   .list-row__value     14 / --text-3
 *                        (the standardised pass: the WebView uses 13 / --text-2)
 *   .list-row__chevron   18×18, #fff, opacity .5
 *   --safe-bottom        max(env(...), 12px)                          (base.css:269)
 *
 * The sheet is a rows-first surface with one keyboard-safe body. Its chrome is
 * a balance pass of the .sheet/.icon-btn rules above (components.css:1215,
 * screens.css:2797):
 *
 *   .sheet               #17171b, radius 24 24 0 0, max-height 84%,
 *                        handle 38×4 rgba(255,255,255,.22) at margin-top 9
 *   .sheet__head         56 high, padding 0 20; the title is 16 / 700 / -0.2
 *                        (screens.css:2801), pinned to the left, and the close
 *                        button sits on the 20px right gutter
 *   .icon-btn (close)    36×36, radius 50%, no negative margin — its right edge
 *                        sits on the 20px gutter. It is the only close control
 *                        in the sheet: the old .sheet__foot 关闭 button is gone
 *                        and no sheet repeats its title in the body
 *   .sheet__body         padding 20: the header and the body share one gutter,
 *                        rows carry no horizontal padding of their own, and the
 *                        blocks that are not rows (the field groups, the
 *                        确认恢复 note) sit on the same 20px edge
 *   .sheet .list-row     min-height 52 (screens.css:2797), label on the left,
 *                        control on the right, one hairline divider between
 *                        rows, and never a line under the last row
 *   .field__input        height 46, radius 12, #1E1D22, a 1px border that is
 *                        transparent until focus and then takes the accent;
 *                        15px ink, text3 placeholder, 14px inner gutter
 *   .btn--primary        48 high, radius 14, accent plate, ink #0A0A0A (the
 *                        .btn--ghost is the same box with no plate and a
 *                        hairline edge)
 *
 * Keyboard safety: the header stays outside the KeyboardAvoidingView, so it is
 * never covered or pushed off screen; the body below it is wrapped in that one
 * KeyboardAvoidingView (padding on iOS, height on Android) and its offset is
 * the sheet's own distance from the top of the window. The scroll view keeps
 * keyboardShouldPersistTaps="handled", and the host scrolls the focused field
 * above the keyboard itself (measure + the reported keyboard top), so a field
 * is reachable even when the platform does not pan it into view. Every TextInput
 * is a <SheetInput/>, so 云同步's 服务器地址 / 用户名 / 密码 and 许可证's
 * 激活码 all ask the host to reveal them on focus. The 许可证 field is the one
 * monospace input, because a code is checked symbol by symbol.
 *
 * Motion — the screen owns exactly ONE sheet host (<SheetHost/>) and the host
 * owns exactly one Animated.Value (`elapsed`, a 0…320ms clock on a linear
 * timing). The backdrop and the panel each read it through an interpolation
 * that carries its own duration and curve, so they stay on the native driver:
 *
 *   scrim   opacity 0 → 1 over 220ms, --ease-out (cubic-bezier(.16,1,.3,1))
 *   panel   translateY(measured height) → 0 over 320ms
 *           cubic-bezier(.22,1,.36,1)
 *
 * The panel is measured with onLayout, so it always travels exactly its own
 * height. Closing reverses the same clock and only calls `onClose` once the
 * native animation reports back, so the sheet is never unmounted mid-motion.
 * The body is memoised, and because the host never unmounts, switching from one
 * panel to another replaces only that body: the backdrop keeps its identity and
 * its fade is never replayed.
 *
 * The page itself enters once, through the shared <FadeUpView/> the pools and
 * rules lists use: SettingsList asks it for 200ms / 8px, so the content fades in
 * and translates 8 → 0 on one Animated.Value on the native driver, starting on
 * the commit after mount. The header is chrome and stays put.
 *
 * Inline panels own two Animated.Values in the row: `progress` (native driver)
 * carries opacity 0 → 1, translateY 6 → 0 and the chevron's 0° → 180° turn over
 * 200ms, and `height` (JS driver, layout prop) carries the container from 0 to
 * the panel's measured height over the same 200ms. Closing reverses both from
 * their live values and unmounts the block once the run reports back, so a
 * half-faded block is never left behind and a reversal never jumps. The open row
 * is owned by SettingsList, so only one inline panel is open at a time.
 *
 * The top edge is the shared <TopBar /> (src/components/TopBar.tsx) instead of
 * a flat `backgroundColor: colors.bg` header: back button + 22/700 title sit in
 * the same 52px row, and the header itself is fully transparent — no ramp, no
 * shade, no gradient — so the page's background is what shows behind the
 * status-bar inset. The shell mounts no full-width top shade (App.tsx).
 *
 * Two interaction models, split by how much the panel asks of the user:
 *
 *   • Small sets of choices expand IN PLACE, in the group card under their own
 *     row (系统语言, 外观自定义). The block mounts at height 0,
 *     is measured, then grows to its real height over 200ms while it fades in
 *     and rises 6px; the chevron turns 180° on the same clock. Opening another
 *     row closes the open one first — the panels are an accordion.
 *   • Panels that need real input keep the bottom sheet (云同步 / 自动化 /
 *     备份与恢复 / 许可证 / 清理缓存, plus 关于); 检查更新 only opens a sheet
 *     when a newer release is found. They keep the reference chrome and their
 *     actual controls, writing through `store.setSettings` (and
 *     `patchExtraSettings` for the one field that type does not declare yet):
 *
 *   云同步      URL + user + password fields, 自动同步 switch, 立即上传 / 立即下载
 *   自动化      后台常驻 switch, 唤醒精度 pill, 精确闹钟权限 + 去授权
 *   备份与恢复  导出为 ZIP / 从备份恢复 buttons, a status line, and a 确认恢复
 *               step between picking a .zip (or old .json) backup and
 *               replacing the library
 *   许可证      状态 (未激活 / Pro 已激活), and for Pro the stored 激活码 and
 *               激活时间 plus 取消授权; 未激活 shows the monospace key field
 *               and 激活. Activation is the offline checksum in
 *               src/services/licence.ts — never a network call.
 *   清理缓存    壁纸 / 未引用 counts + 清理未引用壁纸 button
 *   检查更新     checks Gitee (zh) / GitHub (en) from the row itself: 检测中 /
 *               网络不可用 / 已是最新版本, or the notes sheet with 立即更新 / 稍后
 *   关于        version and the three library counts
 *
 * Inline panels reuse the two body components of the same name (LanguageBody,
 * AppearanceBody): they render the standard sheet rows
 * inside a 14px inset block that opens directly under their row, so a choice can
 * be changed without covering the list. That block carries no border and no
 * hairline of its own — the rows inside it separate by their height, exactly
 * like the group rows above them — so the card stays a single unbroken surface.
 *
 * Two rows navigate instead of expanding or opening a sheet:
 *   • 权限配置 — pushes Permissions, exactly like src/views/settings.js
 *     (#/permissions), so the RN build does not need a placeholder copy of that
 *     page.
 *   • 自动化自检 — the bottom row of the 自动化 group, pushes Diagnostics, the
 *     in-app self-check page for the background automation.
 *
 * The live-wallpaper row is gone: the parallax picker
 * (src/screens/ParallaxScreen.tsx) is no longer part of the settings list at
 * all — it is reachable only through the rule flow — so neither the row nor its
 * Pro gate belongs to this page. 设置 therefore has no live-wallpaper
 * preference, no premium sheet and no Pro upsell of its own.
 *
 * 关于 is its own one-row group at the bottom: its value carries the version
 * plus the three library counts, and the press opens the same settings.about
 * sheet as the card's info plate. The 关于与帮助 group — 用户手册 / 隐私政策 /
 * 免责声明 — is the one block whose rows are plain navigations: each carries its
 * LegalDocId and pushes the Legal screen, exactly like src/views/settings.js
 * (#/legal/manual, #/legal/privacy, #/legal/terms).
 *
 * The store gaps are wired as far as the current `Settings` type allows:
 *   • WebDAV credentials (user / password) have no fields in `Settings`, so
 *     src/services/sync.ts persists them beside the URL as `syncUser` /
 *     `syncPassword` in the same settings slice (`syncUrl`, `syncEnabled`,
 *     `lastSyncAt` are the typed fields); the sheet reads them back on open.
 *   • The licence is real now: `settings.licence` stores `{ tier, code,
 *     activatedAt }` and src/services/licence.ts validates a
 *     `WF-XXXX-XXXX-XXXX` code with the checksum documented in that file. The
 *     许可证 row value reads it back through `licenceFromSettings`, which
 *     re-runs the check, so a corrupted value never reads 已激活.
 *     `licenseTier` stays as a legacy mirror only.
 *   • The live-wallpaper row (and its `canApplyLiveWallpaper()` Pro gate) has
 *     been removed from this screen: the picker now lives in the rule flow only.
 *   • `settings.keepAlive` (后台常驻) is not in the shared `Settings` type yet.
 *     It is written through `useStore.setState` with a local `ExtendedSettings`
 *     shape — same slice, same persistence — and an older payload reads 关闭
 *     (NOTES).
 *   • the 后台常驻 switch starts / stops a foreground service only when
 *     `NativeModules.WallpaperModule` exposes one; the shipped Android module
 *     only schedules alarms, so today the persisted flag is the mechanism
 *     (NOTES). 唤醒精度 re-reads `hasExactAlarmPermission()` on open and again
 *     whenever the app returns to the foreground.
 *
 * There is no 通知设置 row: this build has no "switch result" notifier, and the
 * only notification the app posts is the foreground service's own silent status
 * line, which the service owns natively (NOTES). The page therefore carries no
 * notification preference and no notification switch at all.
 *
 * Row glyphs: `shield`, `refresh`, `sparkles` and `trash` come from the shared
 * <Icon/> set; the rest are not bundled yet, so their exact MingCute path is
 * inlined from src/icons-mingcute.js (same convention as PoolScreen's
 * EXTRA_GLYPHS) — cloud, translate, brush, database, key, manual, privacy,
 * warning and the card's info glyph.
 *
 * Performance contract for this screen:
 *   • the blocks live in one FlatList with windowSize 5 / removeClippedSubviews
 *     off. It deliberately has NO getItemLayout: an inline panel grows its group
 *     cell by 52–156px when it opens, so item heights are only known after
 *     layout and a fixed frame table would drift out of sync with the content.
 *     It is windowed exactly like the rules tab (initialNumToRender 4,
 *     maxToRenderPerBatch 3): opening settings mounts the app card and the
 *     groups that fit on screen, and the rest of the cells stream in
 *     through the same scheduler the rules tab uses, so the first commit — the
 *     one the entrance animation starts from — stays small and the open matches
 *     the rules tab frame for frame
 *   • SettingsList is a memo component with stable props. It subscribes to one
 *     derived string per displayed value (sync / language /
 *     automation / license / about) instead of to the whole `settings`
 *     object, so a write to a setting no row shows (accent, rotationMinutes, a
 *     keystroke in a URL field) never enters this subtree; of the other library
 *     slices it reads only the three counts the 清理缓存 and 关于 rows display,
 *     so adding a wallpaper to an album does not re-render the list until that
 *     count actually changes. Each group keeps its previous row array when none
 *     of its values changed, so a memoised GroupItem bails out even when a
 *     sibling group did change.
 *   • rows are plain memoised components (SettingsRow / ExpandableRow compare
 *     key/label/icon/value/inline, not object identity) with module-scope
 *     styles. The screen owns ONE press handler — `openRow(rowId)` — and passes
 *     it down unchanged; a row builds its own zero-argument callback once per
 *     instance from that handler and its id, so a row that did not change never
 *     re-renders and no closure is allocated per row per render. SettingsList
 *     owns the one open inline row and one stable `toggleInline(rowId)`; an
 *     expandable row owns the two Animated.Values its panel needs, and the
 *     plain rows own neither. A flip of the open row only re-renders the two
 *     groups that own the old / new row.
 *   • SheetHost is a memo component with stable props, mounted for the whole
 *     life of the screen, and owns all of the sheet state. While no panel is
 *     open it renders nothing at all — not even the Modal — so the mount path
 *     never touches a sheet tree. A panel that replaces another while the host
 *     is open only swaps the memoised body, so the rise is never replayed and
 *     the backdrop never remounts.
 *   • sheet bodies are lazy by construction: SheetBody's switch builds only the
 *     branch for `sheet.kind`, so the other panels are never mounted,
 *     never run their hooks and never subscribe to the store until they are
 *     opened. Every in-sheet press handler is a useCallback or an id-keyed
 *     handler map built in a useMemo, and each control's style array is either
 *     pre-computed at module scope or memoised once per (accent, focus, tone)
 *     pair, so a body re-render allocates no click closures and no style
 *     arrays.
 *   • the only animations are the shared FadeUpView entrance (200ms fade +
 *     8px rise, the same component the pools / rules lists use), the 200ms
 *     inline-panel height + fade + 6px rise (with the chevron rotating to 180°
 *     on the same clock), the sheet rise and the scrim fade. All core Animated.
 *     Everything except the inline container height runs on
 *     `useNativeDriver: true` and animates transform / opacity only; the height
 *     is the one deliberately JS-driven value, because a layout prop cannot run
 *     on the native driver. No reanimated, no gesture-handler, no
 *     LayoutAnimation, no width / top / left animation. The keyboard shrink is
 *     KeyboardAvoidingView's own platform layout pass (only while a field is
 *     focused), not a screen animation.
 *
 * Not ported here (needs files outside this one, see NOTES):
 *   • 备份与恢复 exports the whole library in a real ZIP archive (`backup.json`
 *     plus referenced stills / clips under `media/`) and imports either that
 *     `.zip` or an older `.json` backup (src/services/backup.ts,
 *     `exportBackupZip` / `importBackupArchive` on `WallpaperModule`). A restore
 *     copies the media back into app storage and rewrites the wallpaper uris;
 *     云同步 uploads / downloads the same archive through WebDAV
 *   • 清理未引用壁纸 drops the store records only — the RN build has no file API,
 *     so the image files behind their uris stay on disk
 */
import React, {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Animated,
  AppState,
  Dimensions,
  Easing,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  NativeModules,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableStateCallbackType,
  type ScrollViewInstance,
  type TextInputInstance,
  type TextInputProps,
} from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { Icon } from '../components/Icon';
import { useCoach, type CoachViewRef } from '../components/CoachMark';
import { TopBar } from '../components/TopBar';
import ScalePressable, {
  FadeUpView,
} from '../components/Pressable/ScalePressable';
import {
  useStore,
  type LanguagePreference,
  type PoolItem,
  type Rule,
  type Settings,
  type Wallpaper,
} from '../store/state';
import { hasExactAlarmPermission } from '../native/rules';
import {
  BackupError,
  exportBackup,
  pickBackupArchive,
  restoreBackup,
  type ImportedBackup,
} from '../services/backup';
import {
  downloadBackup,
  saveSyncConfig,
  uploadBackup,
} from '../services/sync';
import { success as successHaptic, warn as warnHaptic } from '../services/haptics';
import {
  MAX_CODE_INPUT,
  activate,
  deactivate,
  licenceFromSettings,
  type ActivationError,
} from '../services/licence';
import {
  CURRENT_APP_VERSION,
  checkForUpdate,
  type UpdateResult,
} from '../services/update';
import {
  useLanguage,
  useT,
  type Language,
} from '../i18n';
import { colors, radius, space } from '../theme';
import type { LegalDocId } from '../content/legal';
import type { RootStackParamList } from '../../App';

const APP_NAME = 'wallflow'; // i18n "app.name"
/** package.json is the one version source; About / the card / updates share it. */
const APP_VERSION = CURRENT_APP_VERSION;
const GUTTER = space.gutter; // 17 (--gutter)

const ROW_H = 58; // .list-row min-height
/** The one gap between two blocks: no caption row sits in it any more. */
const ITEM_GAP = 12;
/** `.app-card` / `.list-group` corner: radius 16 (--r-lg), no border, no rule. */
const CARD_RADIUS = radius.lg; // 16
const ROW_ICON_BOX = 21; // .list-row__icon
const ROW_ICON_SIZE = 22; // .list-row__icon svg
const CHEVRON_SIZE = 18; // .list-row__chevron
/**
 * The inline block under an expandable row: its container height (measured, on
 * the JS driver), opacity 0 → 1, translateY 6 → 0 and the chevron's 0° → 180°
 * turn all run on one 200ms clock.
 */
const INLINE_MS = 200;
const INLINE_OFFSET = 6;
const INLINE_EASE = Easing.bezier(0.22, 1, 0.36, 1);

/** .app-card__info — 28×28 circle, glyph 15, light plate with dark ink. */
const APP_INFO_SIZE = 28;
const APP_INFO_INSET = 12;
const APP_INFO_GLYPH = 15;
const APP_INFO_BG = '#F2F2F5';
const APP_INFO_INK = '#0A0A0A';

/** `.app-card__logo` plate and `.app-card__stats` ink are literal CSS values. */
const LOGO_BG = '#0A0A0A';
const STATS_INK = '#E7E7EC';
const WHITE = '#FFFFFF';
const INK = '#0A0A0A';
/** 许可证 codes are compared symbol by symbol: use the platform monospace face. */
const MONO_FONT = Platform.select({ ios: 'Menlo', default: 'monospace' });

/**
 * `.perm-badge`-style pills on the 自动化 sheet: the 精确 state wears the green
 * "on" wash, 非精确 the neutral one, and the 去授权 button reuses the neutral
 * plate with the live accent as its ink.
 */
const PILL_ON_INK = '#6EE7A8';
const PILL_ON_BG = 'rgba(110, 231, 168, 0.14)';
const PILL_OFF_INK = colors.text2;
const PILL_OFF_BG = 'rgba(255, 255, 255, 0.08)';

/** .sheet — #17171B; the panel rises from its own height. */
const SHEET_BG = '#17171B';
/** The backdrop: opacity 0 → 1 over 220ms. */
const SHEET_FADE_MS = 220;
/** The panel: translateY(height) → 0 over 320ms, in and out. */
const SHEET_RISE_MS = 320;
/** --ease-out (components.css:1018) for the backdrop. */
const SCRIM_EASE = Easing.bezier(0.16, 1, 0.3, 1);
/** cubic-bezier(0.22, 1, 0.36, 1) — "no overshoot on sheets". */
const SHEET_EASE = Easing.bezier(0.22, 1, 0.36, 1);

/**
 * Page entrance — the one motion the screen owns outside the sheet: the content
 * fades in and rises 8 → 0 over 200ms on the native driver. It is the shared
 * <FadeUpView/> the pools / rules lists mount, told the page-level 200ms / 8px
 * spec instead of its 240ms hero default. The component's effect depends only
 * on the duration and the (stable) value, so a store update re-renders this
 * subtree without ever replaying the entrance: it runs once per mount.
 */
const PAGE_ENTER_MS = 200;
const PAGE_ENTER_OFFSET = 8;

/** .sheet__head — one 56px row with the title pinned to the left. */
const SHEET_HEAD_H = 56;
/** Sheet gutter: header padding, body padding and the close button's inset. */
const SHEET_GUTTER = 20;
/** .icon-btn — 36×36, radius 50%. */
const SHEET_CLOSE_SIZE = 36;
/** .sheet .list-row min-height (screens.css:2797). */
const SHEET_ROW_H = 52;
/** The window the sheet is anchored to; the modal never rotates it. */
const WINDOW_HEIGHT = Dimensions.get('window').height;
/** Travel until the first onLayout has reported the real panel height. */
const SHEET_FALLBACK_TRAVEL = WINDOW_HEIGHT;
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;
/**
 * Rows answer a press with a shallow spring and a 10ms tick — no surface tint,
 * unlike the WebView's `.list-row:active` (see the header note). The sheet's
 * primary / ghost buttons use the same spring, a touch shallower.
 */
const ROW_PRESSED_SCALE = 0.985;
const ACTION_PRESSED_SCALE = 0.98;

/** .field__input — height 46, radius 12, #1E1D22, focus ring in the accent. */
const INPUT_HEIGHT = 46;
const INPUT_RADIUS = 12;
const INPUT_BG = '#1E1D22';
const INPUT_BORDER = 1;
const INPUT_PADDING = 14;
const INPUT_FONT = 15;

/** .btn--primary — 48 high, radius 14, accent plate with near-black ink. */
const ACTION_HEIGHT = 48;
const ACTION_RADIUS = 14;

/** Space kept between a revealed field and the top of the keyboard. */
const FIELD_REVEAL_GAP = 12;

/** The two a11y radio states, shared instead of allocated per control. */
const A11Y_SELECTED = { selected: true };
const A11Y_UNSELECTED = { selected: false };
const A11Y_DISABLED = { disabled: true };
/** Inline rows report 开 / 关 to the a11y tree; the chevron alone cannot. */
const A11Y_EXPANDED = { expanded: true };
const A11Y_COLLAPSED = { expanded: false };

/** src/views/settings.js ACCENTS — the five brand swatches, in order. */
const ACCENTS = [
  { id: 'magenta', color: '#FF007F', labelKey: 'settings.accents.magenta' },
  { id: 'violet', color: '#9D5CFF', labelKey: 'settings.accents.violet' },
  { id: 'cyan', color: '#2AD4FF', labelKey: 'settings.accents.cyan' },
  { id: 'amber', color: '#FF9F2E', labelKey: 'settings.accents.amber' },
  { id: 'lime', color: '#B6F24A', labelKey: 'settings.accents.lime' },
] as const;

/**
 * settings.language rows. 'system' is the first-launch default; the concrete
 * language is resolved by `resolveLanguage()` in src/i18n/index.ts.
 */
const LANGUAGES: readonly { id: LanguagePreference; labelKey: string }[] = [
  { id: 'system', labelKey: 'settings.values.languageSystem' },
  { id: 'zh', labelKey: 'settings.values.languageZh' },
  { id: 'en', labelKey: 'settings.values.languageEn' },
];

/** i18n keys for the three offline activation failures. */
const ACTIVATION_ERROR_KEYS: Record<ActivationError, string> = {
  empty: 'settings.license.error.empty',
  format: 'settings.license.error.format',
  checksum: 'settings.license.error.checksum',
};

/** Resolve the stored accent id to its swatch colour (fallback --accent). */
function accentColor(id: string): string {
  const match = ACCENTS.find((accent) => accent.id === id);
  return match ? match.color : colors.accent;
}

/** settings.lastSync — a short local date in the active language, no ICU. */
function formatLastSync(timestamp: number, language: Language): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return language === 'zh'
    ? `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
    : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

/** 许可证's 激活时间 — the local calendar day of the activation, no locale. */
function formatActivationDate(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/* ---------------------------------------------------------- settings extras */

/**
 * The one setting this screen owns that the shared `Settings` type does not
 * declare yet (see NOTES). It lives inside the same `settings` object, so
 * `persist` stores it next to the rest and an older payload just reads the
 * default.
 */
type ExtendedSettings = Settings & {
  keepAlive?: boolean;
  /** WebDAV credentials; persisted in the settings slice beside `syncUrl`. */
  syncUser?: string;
  syncPassword?: string;
};

/** 后台常驻 — absent means off, exactly like a fresh install. */
function readKeepAlive(settings: Settings): boolean {
  return (settings as ExtendedSettings).keepAlive === true;
}

/**
 * Write the extra fields through the store itself: `setSettings` only accepts
 * `Partial<Settings>`, so widening the shared type is the one change this file
 * may not make (NOTES). The patch lands in the same slice and is persisted.
 */
function patchExtraSettings(patch: Partial<ExtendedSettings>) {
  useStore.setState(state => {
    const next: ExtendedSettings = { ...state.settings, ...patch };
    return { settings: next };
  });
}

/**
 * `WallpaperModule` as seen by this screen. The shipped Android module only
 * schedules alarms, so none of these members exist today; the 后台常驻 switch
 * then falls back to persisting `settings.keepAlive` (NOTES).
 */
type KeepAliveModule = {
  setKeepAlive?: (enabled: boolean) => Promise<unknown>;
  startKeepAlive?: () => Promise<unknown>;
  stopKeepAlive?: () => Promise<unknown>;
};

/** Resolved per call: the native proxy is not guaranteed at module scope. */
function keepAliveModule(): KeepAliveModule | undefined {
  return NativeModules.WallpaperModule as KeepAliveModule | undefined;
}

/** Whether the module really exposes a foreground-service control. */
function hasKeepAliveBridge(): boolean {
  const module = keepAliveModule();
  if (!module) return false;
  return (
    typeof module.setKeepAlive === 'function' ||
    typeof module.startKeepAlive === 'function' ||
    typeof module.stopKeepAlive === 'function'
  );
}

/**
 * What the 后台常驻 switch achieved:
 *   native  — the bridge started / stopped the foreground service
 *   setting — no bridge: the persisted flag is the whole mechanism
 *   error   — the bridge threw; the flag is still written
 */
type KeepAliveSync = 'native' | 'setting' | 'error';

async function syncForegroundService(enabled: boolean): Promise<KeepAliveSync> {
  if (Platform.OS !== 'android') return 'setting';
  const module = keepAliveModule();
  if (!module) return 'setting';

  try {
    if (typeof module.setKeepAlive === 'function') {
      await module.setKeepAlive(enabled);
      return 'native';
    }
    if (enabled && typeof module.startKeepAlive === 'function') {
      await module.startKeepAlive();
      return 'native';
    }
    if (!enabled && typeof module.stopKeepAlive === 'function') {
      await module.stopKeepAlive();
      return 'native';
    }
  } catch {
    return 'error';
  }
  return 'setting';
}

/**
 * Android 12+ special access for exact alarms. `sendIntent` only passes an
 * action, so the page it lands on is the system's exact-alarm list; when the
 * device has no such activity (or this is iOS) the app's own settings page is
 * the fallback — exactly what PermissionsScreen does for its rows.
 */
const EXACT_ALARM_INTENT = 'android.settings.REQUEST_SCHEDULE_EXACT_ALARM';
async function openExactAlarmSettings(): Promise<void> {
  if (Platform.OS === 'android') {
    try {
      await Linking.sendIntent(EXACT_ALARM_INTENT);
      return;
    } catch {
      // no exact-alarm settings activity: fall through to the app page
    }
  }
  try {
    await Linking.openSettings();
  } catch {
    // no system settings activity on this device — the tap is a no-op
  }
}

/* ------------------------------------------------------------- cache helpers */

/** A one-line reason for a failed native / backup call, safe to render. */
function describeError(
  error: unknown,
  t: (key: string) => string,
): string {
  if (error instanceof Error) {
    const detail = error.message.trim();
    if (detail) return detail;
  }
  return t('settings.backup.unknownError');
}

/**
 * The ids the library still uses: any album, any rule, and the wallpaper that
 * is on screen right now. Everything else is "未引用" and what 清理缓存 offers
 * to drop.
 */
function collectUnreferencedIds(
  wallpapers: readonly Wallpaper[],
  poolItems: readonly PoolItem[],
  rules: readonly Rule[],
  current: readonly (string | null)[],
): string[] {
  const used = new Set<string>();
  poolItems.forEach(item => used.add(item.wallpaperId));
  rules.forEach(rule => {
    rule.screens.lock.forEach(id => used.add(id));
    rule.screens.home.forEach(id => used.add(id));
  });
  current.forEach(id => {
    if (id) used.add(id);
  });
  return wallpapers
    .filter(wallpaper => !used.has(wallpaper.id))
    .map(wallpaper => wallpaper.id);
}

/**
 * Drop the given ids in ONE store update. `removeWallpaper` would run the same
 * cleanup but once per id, and every `set` is a persist write — a batch is the
 * same result in a single write.
 */
function pruneWallpapers(ids: readonly string[]) {
  if (ids.length === 0) return;
  const doomed = new Set(ids);
  useStore.setState(state => ({
    wallpapers: state.wallpapers.filter(item => !doomed.has(item.id)),
    poolItems: state.poolItems.filter(item => !doomed.has(item.wallpaperId)),
    rules: state.rules.map(rule => ({
      ...rule,
      screens: {
        lock: rule.screens.lock.filter(id => !doomed.has(id)),
        home: rule.screens.home.filter(id => !doomed.has(id)),
      },
    })),
  }));
}

/* ------------------------------------------------------------------ glyphs */

/**
 * The RN icon set does not bundle these MingCute glyphs yet. Their exact
 * `d` paths are copied from src/icons-mingcute.js (the same file the WebView
 * `icon()` reads), so the rows keep the reference artwork instead of a
 * stand-in. `shield`, `refresh`, `sparkles` and `trash` already exist as
 * <Icon/> assets.
 */
const INLINE_GLYPHS = {
  cloud: 'M17.586 8.212c.896.291 1.704.681 2.413 1.315c2.964 2.652 2.551 7.449-.815 9.56c-.966.605-2.051.886-3.184.913H7a5 5 0 0 1-1.008-.102a5.02 5.02 0 0 1-2.85-1.718c-1.568-1.899-1.492-4.749.177-6.563c.483-.526 1.049-.884 1.682-1.201c.033-.585.087-1.142.249-1.708a6.55 6.55 0 0 1 2.526-3.536c2.739-1.918 6.527-1.42 8.686 1.129c.49.579.828 1.218 1.124 1.911',
  translate: 'M13.378 7.5c-.272 1.863-1.122 3.637-2.279 5.109c.384.307.777.597 1.199.851l1.834-4.076l.176-.295c.719-.941 2.038-.706 2.56.295l4.5 10c.343.895-.088 1.889-1.072 2.087a1.5 1.5 0 0 1-.982-.137c-.314-.161-.522-.41-.682-.718L17.68 18.5h-4.36l-.952 2.116c-.16.308-.368.557-.682.718c-1.11.57-2.403-.407-2.157-1.63l.103-.32l1.426-3.169A19 19 0 0 1 9 14.772c-1.057.906-2.279 1.652-3.542 2.231c-.115.053-.866.412-1.183.472c-1.383.258-2.33-1.392-1.41-2.456c.348-.402.902-.537 1.36-.751l.741-.374c.688-.372 1.313-.808 1.936-1.278c-.508-.646-1.633-2.294-1.639-3.104c-.01-1.248 1.444-1.962 2.426-1.192c.388.305.52.766.748 1.187c.258.476.306.529.564.896c.606-.892 1.091-1.843 1.321-2.903H4l-.334-.038c-1.216-.277-1.577-1.857-.601-2.635c.276-.22.588-.308.935-.327h3.5c0-.397-.029-.782.149-1.151c.541-1.124 2.161-1.124 2.702 0c.178.369.149.754.149 1.151H14c.255.014.418.036.651.149c1.124.541 1.124 2.161 0 2.702c-.402.194-.841.149-1.273.149m1.292 8h1.66l-.83-1.845Z',
  brush: 'M14.006 14.368c.072.475.11.594.105 1.076c-.02 1.826-.995 3.283-2.451 4.319a6.3 6.3 0 0 1-2.994 1.149c-1.389.144-2.789-.194-4.042-.784a9 9 0 0 1-1.244-.713c-.125-.086-.559-.379-.72-.59a1 1 0 0 1-.204-.621c.015-.647.712-1.002 1.096-1.427c.239-.265.457-.56.589-.895c.158-.404.164-.843.211-1.268c.05-.441.13-.877.285-1.295c.597-1.612 2.203-2.695 3.88-2.895c.552-.065 1.068-.013 1.615.07c.82-1.406 1.696-2.833 2.886-3.961c1.474-1.399 3.429-2.36 5.283-3.153l1.589-.634c.585-.217 1.229-.534 1.787-.074c.671.554.323 1.275.077 1.938l-.634 1.589c-.793 1.853-1.754 3.809-3.153 5.283c-1.129 1.19-2.555 2.066-3.961 2.886m-2.027-3.075c.476.365.862.752 1.228 1.228l1.19-.732a3.57 3.57 0 0 0-1.686-1.686Zm1.946-2.818a5.9 5.9 0 0 1 2.1 2.099c1.613-1.474 2.554-3.517 3.397-5.496c-1.979.843-4.022 1.784-5.497 3.397',
  database: 'M19.324 13.026c.984.16 1.637 1.005 1.676 1.974v4c-.03.748-.403 1.426-1.081 1.777c-.291.151-.594.21-.919.223H5c-.856-.034-1.622-.535-1.898-1.368A2 2 0 0 1 3 19v-4c.046-1.146.854-1.954 2-2h14ZM7 16c-.923.053-1.385 1.171-.625 1.78c.184.149.392.207.625.22h2c.383-.022.725-.206.898-.56a1 1 0 0 0 0-.88c-.173-.354-.515-.538-.898-.56ZM19.324 4.026C20.308 4.186 20.961 5.031 21 6v4c-.03.748-.403 1.426-1.081 1.777c-.291.151-.594.21-.919.223H5c-.856-.034-1.622-.535-1.898-1.368A2 2 0 0 1 3 10V6c.046-1.146.854-1.954 2-2h14ZM7 7c-.923.053-1.385 1.171-.625 1.78c.184.149.392.207.625.22h2c.383-.022.725-.206.898-.56a1 1 0 0 0 0-.88C9.725 7.206 9.383 7.022 9 7Z',
  key: 'M11.791 14.913v1.828c-.017.308-.129.584-.374.781a1.05 1.05 0 0 1-.626.219H8.963v1.829c-.014.232-.072.44-.22.625c-.197.246-.473.357-.78.375H3.72c-.568-.033-.967-.432-1-1v-2.829c.014-.278.106-.5.293-.707l5.673-5.672c-.145-.858-.205-1.682-.051-2.545c.617-3.46 3.923-5.813 7.394-5.278a6.54 6.54 0 0 1 4.075 2.355c2.897 3.6 1.15 9.065-3.296 10.323a6.54 6.54 0 0 1-3.169.095l-.621-.168l-.605-.231Zm3.679-8.129a1.515 1.515 0 0 0-1.206 1.745a1.515 1.515 0 0 0 1.746 1.207a1.516 1.516 0 0 0 1.206-1.746a1.516 1.516 0 0 0-1.746-1.206',
  manual: 'M18.324 2.026C19.308 2.186 19.961 3.031 20 4v12.99c-.038.663-.59 1.154-.738 1.782c-.234.996 1.296 1.884.518 2.853c-.197.246-.473.357-.78.375H7c-.538-.018-1.046-.136-1.514-.41C4.551 21.043 4.036 20.066 4 19V5c.057-1.708 1.292-2.943 3-3h11ZM17.408 20c-.207-.742-.207-1.258 0-2H7c-.544.031-1 .431-1 1s.456.969 1 1ZM10 7c-1.039.06-1.407 1.425-.44 1.898A1 1 0 0 0 10 9h4c.46-.026.865-.305.974-.771c.15-.645-.344-1.193-.974-1.229Z',
  privacy: 'M21 16c.587.068.965.385 1 1v4a1.04 1.04 0 0 1-.22.625c-.197.246-.473.357-.78.375h-5c-.568-.033-.967-.432-1-1v-4c.035-.615.413-.932 1-1c0-.543-.002-1.051.232-1.554c.96-2.064 4.007-1.85 4.662.332c.121.402.106.807.106 1.222m-3 0h1c0-.03.027-.503-.025-.658c-.15-.446-.8-.446-.95 0c-.052.155-.025.628-.025.658m-6.335-2.982c.661.035 1.389.072 1.53.874a1 1 0 0 1-.041.504c-.061.172-.395.68-.421.728l-.256.526a6.04 6.04 0 0 0-.264 3.943l.161.497c.191.516.471.898.146 1.434a1 1 0 0 1-.634.448c-.393.086-1.471.026-1.833.019c-1.167-.024-2.338-.085-3.494-.256c-1.381-.204-3.192-.585-4.079-1.787c-1.006-1.363-.278-2.97.769-4.046c2.069-2.126 5.527-3.038 8.416-2.884m-.154-10.992a5 5 0 0 1 2.669 1.116a5 5 0 0 1 1.595 2.371c1.06 3.412-1.737 6.821-5.286 6.461a5 5 0 0 1-2.669-1.116a5 5 0 0 1-1.595-2.371c-1.06-3.412 1.737-6.821 5.286-6.461',
  warning: 'M12.302 2.428c.437.089.759.354.997.72l8.634 14.954c.249.481.276 1.022 0 1.5c-.276.479-.758.726-1.299.75H3.366a1.57 1.57 0 0 1-.771-.211c-.718-.43-.9-1.321-.528-2.039l8.634-14.954c.354-.543.946-.852 1.601-.72m-.531 12.599c-1.273.297-.822 2.247.459 1.947c1.274-.297.822-2.245-.459-1.947m0-7c-.466.109-.744.514-.77.974v4c.031.544.431 1 1 1c.568 0 .968-.456 1-1v-4c-.037-.63-.584-1.124-1.23-.974',
  info: 'M11 12c-.466-.061-.834-.25-.966-.741a1 1 0 0 1 .1-.759c.186-.322.506-.476.866-.5h1c.571.037.963.429 1 1v5.134c.182.14.248.162.366.366A1.01 1.01 0 0 1 13 17.866c-.292.169-.679.155-1 .134c-.271-.018-.511-.096-.707-.293c-.197-.196-.275-.436-.293-.707Zm.741-3.034a1 1 0 0 1-.607-.466c-.439-.76.29-1.69 1.127-1.466c.254.068.475.238.607.466c.439.76-.29 1.69-1.127 1.466m-.483 13.006c-1.75-.119-3.446-.731-4.895-1.712C1.054 16.668.538 9.075 5.166 4.701a9.8 9.8 0 0 1 3.148-1.999a10.2 10.2 0 0 1 4.428-.674c1.75.119 3.446.731 4.895 1.712c5.309 3.592 5.825 11.185 1.197 15.559a9.8 9.8 0 0 1-3.148 1.999a10.2 10.2 0 0 1-4.428.674m.116-17.947a8 8 0 0 0-4.377 1.733C2.03 9.744 3.51 17.709 9.585 19.629a8 8 0 0 0 7.418-1.387c4.967-3.985 3.487-11.951-2.588-13.871a8.1 8.1 0 0 0-3.041-.346',
} as const;

type InlineGlyphName = keyof typeof INLINE_GLYPHS;

/**
 * Glyphs the <Icon/> bundle already ships. 自动化 / 清理缓存 reuse `sparkles`
 * and `trash` instead of inlining a path this file could import, so only the
 * genuinely missing artwork lives in INLINE_GLYPHS.
 */
const BUNDLED_GLYPHS = [
  'shield',
  'refresh',
  'sparkles',
  'trash',
] as const;
type BundledGlyphName = (typeof BUNDLED_GLYPHS)[number];

type RowGlyphName = InlineGlyphName | BundledGlyphName;

function isBundledGlyph(name: RowGlyphName): name is BundledGlyphName {
  return (BUNDLED_GLYPHS as readonly string[]).includes(name);
}

type RowGlyphProps = {
  name: RowGlyphName;
  size?: number;
  color?: string;
};

/**
 * 24×24 MingCute glyph; the bundled names fall through to <Icon/>. Memoised on
 * its three primitives, so a row that re-renders for an unrelated reason does
 * not rebuild the SVG subtree underneath it.
 */
const RowGlyph = memo(function RowGlyph({
  name,
  size = ROW_ICON_SIZE,
  color = WHITE,
}: RowGlyphProps) {
  if (isBundledGlyph(name)) {
    return <Icon name={name} size={size} color={color} />;
  }
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path d={INLINE_GLYPHS[name]} fill={color} />
    </Svg>
  );
});

/** The `brand` mark from src/icons.js: a 16×24 viewBox drawn at height 64. */
const BrandMark = memo(function BrandMark({ height }: { height: number }) {
  const width = (height * 16) / 24; // intrinsic 16×24
  return (
    <Svg width={width} height={height} viewBox="0 0 16 24" fill="none">
      <Rect width={16} height={5} rx={2} fill={WHITE} />
      <Rect y={10} width={16} height={5} rx={2} fill={WHITE} />
      <Rect width={5} height={24} rx={2} fill={WHITE} />
      <Rect x={7} y={19} width={9} height={5} rx={2} fill={colors.accent} />
    </Svg>
  );
});

/* -------------------------------------------------------------------- data */

/**
 * The two small choice sets that open IN PLACE, as an inline block under their
 * own row. They reuse the shared language / accent bodies, so each control has
 * exactly one implementation.
 */
type InlinePanelId = 'language' | 'appearance';

type SettingsRowData = {
  /** Stable key; also the row key inside its group. */
  key: string;
  /** i18n key for `.list-row__label`. Resolved with the live `t`. */
  labelKey: string;
  icon: RowGlyphName;
  /**
   * i18n key for a value that never changes while the screen is open (品牌色,
   * 陀螺仪, the version line). Live values (sync / language / automation /
   * license / cache / about) are resolved by SettingsList instead.
   */
  valueKey?: string;
  /** Rows the WebView routes to a page: open the real screen, not a sheet. */
  legal?: LegalDocId;
  /**
   * The inline panel this row expands; a row with one never opens a sheet and
   * its chevron turns 180° while open.
   */
  inline?: InlinePanelId;
};

/**
 * A row after SettingsList has resolved its label and value through the live
 * `t`. Everything below the list renders this shape; only the static GROUPS
 * table carries keys.
 */
type ResolvedRow = SettingsRowData & { label: string; value?: string };


/**
 * The eight `.list-group` blocks of the screen, in order:
 * sync | language + appearance | automation (+ 自动化自检) | permissions |
 * backup + license + cache | update | 关于与帮助 (manual / privacy / terms) |
 * 关于.
 *
 * The groups carry no captions: the card itself is the grouping, and two blocks
 * are separated by the list's one 12px rhythm (ITEM_GAP) and nothing else — the
 * old 12/600 section titles are gone, so no skipped line sits above a card.
 *
 * The value of sync / language / automation / license is resolved
 * from the live settings slice by `SettingsList`; the remaining values are
 * i18n keys (品牌色, and the version line), so this module never subscribes to
 * the store on its own. The two rows whose value is a library count — 清理缓存 and
 * 关于 — are resolved by SettingsList too, the one component that reads those
 * slices.
 *
 * 系统语言 / 外观自定义 carry an `inline` panel and open
 * under their row; every other row either navigates or opens its sheet. 权限配置
 * and 自动化自检 route to a page instead: this port follows the WebView for
 * 权限配置 (navigation → Permissions) and adds 自动化自检 → Diagnostics for the
 * automation self-check. The 关于与帮助 block is the same shape: its three rows
 * carry a LegalDocId and push the Legal screen instead of opening a sheet. 关于
 * opens its sheet like any other panel.
 */
const GROUPS: readonly {
  key: string;
  rows: readonly SettingsRowData[];
}[] = [
  {
    key: 'sync',
    rows: [
      { key: 'sync', labelKey: 'settings.rows.sync', icon: 'cloud' },
    ],
  },
  {
    key: 'prefs',
    rows: [
      {
        key: 'language',
        labelKey: 'settings.rows.language',
        icon: 'translate',
        inline: 'language',
      },
      // The Pro-gated parallax live-wallpaper row used to sit here. It is gone:
      // that picker is reachable only through the rule flow now, so the 偏好
      // group is just 系统语言 + 外观自定义.
      {
        key: 'appearance',
        labelKey: 'settings.rows.appearance',
        icon: 'brush',
        valueKey: 'settings.values.brandColor',
        inline: 'appearance',
      },
    ],
  },
  {
    // 自动化: 后台常驻 + 唤醒精度 + 精确闹钟授权; 自动化自检 audits them
    key: 'automation',
    rows: [
      { key: 'automation', labelKey: 'settings.rows.automation', icon: 'sparkles' },
      {
        key: 'diagnostics',
        labelKey: 'settings.rows.diagnostics',
        icon: 'refresh',
      },
    ],
  },
  {
    key: 'permissions',
    rows: [
      { key: 'permissions', labelKey: 'settings.rows.permissions', icon: 'shield' },
    ],
  },
  {
    key: 'backup',
    rows: [
      { key: 'backup', labelKey: 'settings.rows.backup', icon: 'database' },
      { key: 'license', labelKey: 'settings.rows.license', icon: 'key' },
      { key: 'cache', labelKey: 'settings.rows.cache', icon: 'trash' },
    ],
  },
  {
    key: 'support',
    rows: [
      // A check runs directly from the row; its state (检测中 / 已是最新 /
      // 网络不可用 / 发现新版本) is carried by SettingsList's live updateStatus.
      {
        key: 'update',
        labelKey: 'settings.rows.update',
        icon: 'refresh',
      },
    ],
  },
  {
    // 关于与帮助 — plain navigations to the Legal screen, never a sheet
    key: 'help',
    rows: [
      { key: 'manual', labelKey: 'settings.rows.manual', icon: 'manual', legal: 'manual' },
      { key: 'privacy', labelKey: 'settings.rows.privacy', icon: 'privacy', legal: 'privacy' },
      { key: 'terms', labelKey: 'settings.rows.terms', icon: 'warning', legal: 'terms' },
    ],
  },
  {
    // 关于 — version + the three library counts in the value; opens settings.about
    key: 'about',
    rows: [{ key: 'about', labelKey: 'settings.rows.about', icon: 'info' }],
  },
];

/**
 * Row id → LegalDocId for the three rows that push the Legal screen. Built once
 * at module scope, so the screen's single `openRow(rowId)` handler resolves the
 * destination from an id without walking GROUPS on a press.
 */
const LEGAL_BY_ROW: Readonly<Record<string, LegalDocId>> = (() => {
  const map: Record<string, LegalDocId> = {};
  GROUPS.forEach(group => {
    group.rows.forEach(row => {
      if (row.legal) map[row.key] = row.legal;
    });
  });
  return map;
})();

/*
 * The live row values (sync / language / automation / license) and the two
 * library counts used to be resolved here from a `Settings` snapshot. They now
 * live in `SettingsList`, which subscribes to the raw primitives and translates
 * them with the live `t` — a change of language must rebuild the values too.
 */

/**
 * What the sheet is showing. A single object per opening keeps the memo props
 * stable: `SheetHost` only re-renders when the sheet opens or closes.
 *
 * The two small choice sets (系统语言 / 外观自定义) are
 * deliberately absent: they are inline panels (see ExpandableRow), not sheets.
 */
type SheetState =
  | { kind: 'sync' }
  | { kind: 'automation' }
  | { kind: 'backup' }
  | { kind: 'license' }
  | { kind: 'cache' }
  | { kind: 'about' }
  | { kind: 'update'; release: UpdateResult };

/** Module constants so re-opening a sheet is the same identity every time. */
const SYNC_SHEET: SheetState = { kind: 'sync' };
const AUTOMATION_SHEET: SheetState = { kind: 'automation' };
const BACKUP_SHEET: SheetState = { kind: 'backup' };
const LICENSE_SHEET: SheetState = { kind: 'license' };
const CACHE_SHEET: SheetState = { kind: 'cache' };
const ABOUT_SHEET: SheetState = { kind: 'about' };

/** The one title line of a sheet; nothing inside the body repeats it. */
const SHEET_TITLE_KEYS: Record<SheetState['kind'], string> = {
  sync: 'settings.sheetTitles.sync',
  automation: 'settings.sheetTitles.automation',
  backup: 'settings.sheetTitles.backup',
  license: 'settings.sheetTitles.license',
  cache: 'settings.sheetTitles.cache',
  about: 'settings.sheetTitles.about',
  update: 'settings.sheetTitles.update',
};

function sheetTitle(sheet: SheetState, t: (key: string) => string): string {
  return t(SHEET_TITLE_KEYS[sheet.kind]);
}

type ListItem =
  | { kind: 'app'; key: 'app' }
  | { kind: 'group'; key: string };

/** FlatList data: the app card first, then one cell per `.list-group`. */
const ITEMS: readonly ListItem[] = [
  { kind: 'app', key: 'app' },
  ...GROUPS.map(group => ({ kind: 'group' as const, key: group.key })),
];

/**
 * No getItemLayout: a group cell grows when one of its rows expands, so the
 * list measures its cells for real instead of trusting a static frame table
 * (see the performance contract in the header).
 */
const keyExtractor = (item: ListItem) => item.key;

/* -------------------------------------------------------------------------- */
/* Rows                                                                       */
/* -------------------------------------------------------------------------- */

type RowProps = {
  row: ResolvedRow;
  /** The screen's single press handler; it takes the row id, never the row. */
  onPressRow: (rowId: string) => void;
  /**
   * Coach-mark handle. Only 备份与恢复 receives one: the guide's
   * `settings.backup` mark points at that row, and the row is wrapped in a
   * measuring View while the ref is present (ScalePressable is not a
   * forwardRef). Every other row renders exactly its old tree.
   */
  anchorRef?: CoachViewRef;
};

/** Content equality for a row: a rebuilt object with the same data is equal. */
function isSameRowData(a: ResolvedRow, b: ResolvedRow): boolean {
  return (
    a === b ||
    (a.key === b.key &&
      a.label === b.label &&
      a.icon === b.icon &&
      a.value === b.value &&
      a.legal === b.legal &&
      a.inline === b.inline)
  );
}

/**
 * Compare the row's data, not its object identity: SettingsList rebuilds a row
 * object only when its value changed, but the comparator also protects the rows
 * from any future caller that maps them into fresh objects. `onPressRow` is a
 * stable useCallback owned by the screen, so a handler identity change is a real
 * change; `anchorRef` is a stable ref, compared so a row that gained or lost one
 * really re-renders.
 */
function areRowPropsEqual(prev: RowProps, next: RowProps): boolean {
  return (
    prev === next ||
    (prev.onPressRow === next.onPressRow &&
      prev.anchorRef === next.anchorRef &&
      isSameRowData(prev.row, next.row))
  );
}

/**
 * The shared inside of a settings row: glyph, label, value, chevron. A plain
 * function, not a memo component — SettingsRow / ExpandableRow are already
 * memoised on their own props, so this only ever runs for a row that really
 * re-rendered. There is no divider view: the group card is clipped and the rows
 * separate by their own 58px height, with no inset line anywhere (the card has
 * no border either).
 */
function RowFace({
  row,
  chevron,
}: {
  row: ResolvedRow;
  /** The trailing control — the static chevron, or the one that turns. */
  chevron: React.ReactNode;
}) {
  return (
    <>
      <View style={styles.rowIcon}>
        <RowGlyph name={row.icon} />
      </View>
      <Text style={styles.rowLabel} numberOfLines={1}>
        {row.label}
      </Text>
      {row.value ? (
        <Text style={styles.rowValue} numberOfLines={1}>
          {row.value}
        </Text>
      ) : null}
      {chevron}
    </>
  );
}

const SettingsRow = memo(function SettingsRow({
  row,
  onPressRow,
  anchorRef,
}: RowProps) {
  /**
   * One handler per row instance, built from the screen's `openRow(rowId)` and
   * the row's own id — `row.key` is a string, so a value change on this row does
   * not rebuild the callback, and no closure is allocated per render.
   */
  const { key: rowId } = row;
  const handlePress = useCallback(
    () => onPressRow(rowId),
    [onPressRow, rowId],
  );

  const face = (
    <ScalePressable
      accessibilityRole="button"
      accessibilityLabel={row.label}
      onPress={handlePress}
      style={styles.row}
      pressedScale={ROW_PRESSED_SCALE}
      haptic
    >
      <RowFace
        row={row}
        chevron={
          <View style={styles.rowChevron}>
            <Icon name="chevronRight" size={CHEVRON_SIZE} color={WHITE} />
          </View>
        }
      />
    </ScalePressable>
  );

  // The coach target (备份与恢复) needs a measurable view; the wrapper adds no
  // style, so the row keeps its 58px height and full width.
  if (!anchorRef) return face;
  return (
    <View ref={anchorRef} collapsable={false}>
      {face}
    </View>
  );
}, areRowPropsEqual);

/* ---------------------------------------------------------- inline panels */

type ExpandableRowProps = {
  row: ResolvedRow;
  /** The panel that opens under this row. */
  panel: InlinePanelId;
  /** Whether this is the one open inline row of the list (see SettingsList). */
  expanded: boolean;
  /** The list's one toggle handler; it takes a row id, never the row. */
  onToggle: (rowId: string) => void;
};

/** Same content comparison as a plain row, plus the panel and the open flag. */
function areExpandablePropsEqual(
  prev: ExpandableRowProps,
  next: ExpandableRowProps,
): boolean {
  return (
    prev === next ||
    (prev.panel === next.panel &&
      prev.expanded === next.expanded &&
      prev.onToggle === next.onToggle &&
      isSameRowData(prev.row, next.row))
  );
}

/**
 * A row whose content is a small choice set: tapping it expands a block IN
 * PLACE, inside the group card, instead of covering the list with a sheet.
 *
 * The motion is one 200ms clock spread over two Animated.Values:
 *
 *   progress  native driver — opacity 0 ↔ 1, translateY 6 ↔ 0, and the
 *             chevron's 0° ↔ 180° turn (one interpolation)
 *   height    JS driver — the container's layout height, 0 ↔ the panel's
 *             measured height: a layout prop cannot run on the native driver
 *
 * The block mounts inside a clipped, 0-height container and is measured with
 * onLayout, so the height animation always targets a real measurement instead
 * of a guess. Closing reverses both values from wherever they currently are and
 * unmounts the block only once the run reports back, so an interrupted opening
 * collapses from its live height and nothing jumps.
 *
 * The open row is owned by SettingsList, not by this component: only one inline
 * panel can be open at a time, and the list's single `toggleInline(rowId)`
 * closes whichever row was open before. The row still owns its own animated
 * values and its press callback, so toggling one row never rebuilds a sibling.
 */
const ExpandableRow = memo(function ExpandableRow({
  row,
  panel,
  expanded,
  onToggle,
}: ExpandableRowProps) {
  /** Reverses opacity / translateY / the chevron — native driver. */
  const progress = useRef(new Animated.Value(0)).current;
  /** The block's layout height — the one property on the JS driver. */
  const height = useRef(new Animated.Value(0)).current;
  /** The run in flight, so a reversal can stop it instead of stacking. */
  const animationRef = useRef<Animated.CompositeAnimation | null>(null);
  /** The last measured panel height, reused when the block never unmounted. */
  const contentHeight = useRef(0);
  /** The height the run is aiming at: a matching measure must not restart it. */
  const targetHeight = useRef(-1);
  /** The block is mounted while open and while its closing motion runs. */
  const [visible, setVisible] = useState(expanded);

  const { key: rowId } = row;
  const handlePress = useCallback(() => onToggle(rowId), [onToggle, rowId]);

  // Mount the block before its motion starts, so the first frame that animates
  // is a view that already exists (onLayout then reports the real height).
  useEffect(() => {
    if (expanded) setVisible(true);
  }, [expanded]);

  /**
   * One 200ms run: `toHeight` is 0 when closing and the measured panel height
   * when opening. Both timings start together, so the clip and the fade stay in
   * step; the completion only unmounts the block after a finished close.
   */
  const animate = useCallback(
    (toExpanded: boolean, toHeight: number) => {
      animationRef.current?.stop();
      targetHeight.current = toHeight;
      const run = Animated.parallel([
        Animated.timing(progress, {
          toValue: toExpanded ? 1 : 0,
          duration: INLINE_MS,
          easing: INLINE_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(height, {
          toValue: toHeight,
          duration: INLINE_MS,
          easing: INLINE_EASE,
          // `height` is a layout prop: the JS driver is the only one that can
          // animate it, which is why it does not share `progress`.
          useNativeDriver: false,
        }),
      ]);
      animationRef.current = run;
      run.start(({ finished }) => {
        if (!finished) return;
        animationRef.current = null;
        if (!toExpanded) setVisible(false);
      });
    },
    [height, progress],
  );

  /**
   * Closing is driven from here; opening is driven by the measurement below.
   * The cleanup stops the run when the direction flips (or the row unmounts),
   * and the next run starts from the live values, so a reversal never jumps.
   */
  useEffect(() => {
    if (!visible) return undefined;
    if (expanded) {
      // Already measured (an opening interrupted by a second tap): the panel
      // stays mounted, so onLayout will not fire again — restart from here.
      if (contentHeight.current > 0) animate(true, contentHeight.current);
      return undefined;
    }
    animate(false, 0);
    return () => {
      animationRef.current?.stop();
    };
  }, [animate, expanded, visible]);

  // The list can recycle an open row while it animates: never leave a run (or
  // a native-driver node) behind on an unmounted row.
  useEffect(
    () => () => {
      animationRef.current?.stop();
      animationRef.current = null;
    },
    [],
  );

  /**
   * The panel inside the clipped container lays out at its natural height, so
   * this is the opening trigger AND the target: a content height change while
   * open re-targets the container instead of clipping it.
   */
  const handlePanelLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const measured = event.nativeEvent.layout.height;
      if (measured <= 0) return;
      contentHeight.current = measured;
      if (!expanded || measured === targetHeight.current) return;
      animate(true, measured);
    },
    [animate, expanded],
  );

  /** One style array per animated view, built with the values, never per render. */
  const blockStyle = useMemo(() => [styles.inlineBlock, { height }], [height]);

  const panelStyle = useMemo(
    () => [
      styles.inlinePanel,
      {
        opacity: progress,
        transform: [
          {
            translateY: progress.interpolate({
              inputRange: [0, 1],
              outputRange: [INLINE_OFFSET, 0],
            }),
          },
        ],
      },
    ],
    [progress],
  );

  const chevronStyle = useMemo(
    () => [
      styles.rowChevron,
      {
        transform: [
          {
            rotate: progress.interpolate({
              inputRange: [0, 1],
              outputRange: ['0deg', '180deg'],
            }),
          },
        ],
      },
    ],
    [progress],
  );

  return (
    <View>
      <ScalePressable
        accessibilityRole="button"
        accessibilityLabel={row.label}
        accessibilityState={expanded ? A11Y_EXPANDED : A11Y_COLLAPSED}
        onPress={handlePress}
        style={styles.row}
        pressedScale={ROW_PRESSED_SCALE}
        haptic
      >
        <RowFace
          row={row}
          chevron={
            <Animated.View style={chevronStyle}>
              <Icon name="chevronRight" size={CHEVRON_SIZE} color={WHITE} />
            </Animated.View>
          }
        />
      </ScalePressable>
      {visible ? (
        <Animated.View style={blockStyle}>
          <Animated.View style={panelStyle} onLayout={handlePanelLayout}>
            <InlinePanel id={panel} />
          </Animated.View>
        </Animated.View>
      ) : null}
    </View>
  );
}, areExpandablePropsEqual);

type GroupItemProps = {
  rows: readonly ResolvedRow[];
  onPressRow: (rowId: string) => void;
  /** The one open inline row id, shared by every group (accordion). */
  expandedRow: string | null;
  /** Stable — flips the open inline row from anywhere in the list. */
  onToggleInline: (rowId: string) => void;
  /** Coach target for the 备份与恢复 row; every other group ignores it. */
  backupRowRef?: CoachViewRef;
};

/** Whether `rowId` is one of this group's inline rows. */
function ownsInlineRow(
  rows: readonly ResolvedRow[],
  rowId: string | null,
): boolean {
  if (rowId === null) return false;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row.key === rowId) return row.inline !== undefined;
  }
  return false;
}

/**
 * One `.list-group` card. Memoised on its content props — all stable — so a
 * sheet opening above it cannot re-render the rows.
 *
 * The comparator is content-based: SettingsList may hand over a freshly mapped
 * array (e.g. when the wallpaper count changed for the 清理缓存 group), but a
 * group whose displayed rows are all identical must not re-render. A flip of
 * `expandedRow` only re-renders the groups that own one of the two row ids, so
 * opening 系统语言 does not touch the 自动化 card.
 *
 * A row that carries an `inline` panel becomes an ExpandableRow — it expands
 * under itself instead of calling `onPressRow`; the open / closed state lives
 * in SettingsList, which is what makes the inline panels one-at-a-time.
 */
function areGroupPropsEqual(prev: GroupItemProps, next: GroupItemProps): boolean {
  if (prev.onPressRow !== next.onPressRow) return false;
  if (prev.onToggleInline !== next.onToggleInline) return false;
  if (prev.backupRowRef !== next.backupRowRef) return false;
  if (prev.expandedRow !== next.expandedRow) {
    const wasOurs = ownsInlineRow(prev.rows, prev.expandedRow);
    const isOurs = ownsInlineRow(next.rows, next.expandedRow);
    if (wasOurs || isOurs) return false;
  }
  const a = prev.rows;
  const b = next.rows;
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!isSameRowData(a[index], b[index])) return false;
  }
  return true;
}

const GroupItem = memo(function GroupItem({
  rows,
  onPressRow,
  expandedRow,
  onToggleInline,
  backupRowRef,
}: GroupItemProps) {
  return (
    <View style={styles.group}>
      {rows.map(row =>
        row.inline ? (
          <ExpandableRow
            key={row.key}
            row={row}
            panel={row.inline}
            expanded={expandedRow === row.key}
            onToggle={onToggleInline}
          />
        ) : (
          <SettingsRow
            key={row.key}
            row={row}
            onPressRow={onPressRow}
            anchorRef={row.key === 'backup' ? backupRowRef : undefined}
          />
        ),
      )}
    </View>
  );
}, areGroupPropsEqual);

/* -------------------------------------------------------------------------- */
/* App card                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * `.app-card`. It owns the screen's always-on store subscriptions, one
 * primitive per count, so the surrounding list never re-renders when the
 * library changes. The info plate and the logo are positioned like the
 * WebView box: 12/12 absolute, centred column for the rest.
 */
const AppCard = memo(function AppCard({
  onOpenAbout,
}: {
  onOpenAbout: () => void;
}) {
  const wallpaperCount = useStore(state => state.wallpapers.length);
  const poolCount = useStore(state => state.pools.length);
  const ruleCount = useStore(state => state.rules.length);
  const t = useT();

  return (
    <View style={styles.appCard}>
      {/* .app-card__info — 28×28 plate at 12/12, opens settings.about */}
      <ScalePressable
        style={styles.appInfo}
        onPress={onOpenAbout}
        pressedScale={0.92}
        hitSlop={6}
        haptic
        accessibilityRole="button"
        accessibilityLabel={t('settings.appInfoA11y')}
      >
        <RowGlyph name="info" size={APP_INFO_GLYPH} color={APP_INFO_INK} />
      </ScalePressable>

      <View style={styles.logo}>
        <BrandMark height={64} />
      </View>
      <Text style={styles.appName}>{APP_NAME}</Text>
      <Text style={styles.appVersion}>{APP_VERSION}</Text>
      {/* settings.saved* — one line whose <b> counts keep the same rhythm */}
      <Text style={styles.appStats} numberOfLines={2}>
        {t('settings.savedPrefix')}
        <Text style={styles.appStatsStrong}>{wallpaperCount}</Text>
        {t('settings.savedWallpapers')}
        <Text style={styles.appStatsStrong}>{poolCount}</Text>
        {t('settings.savedAlbums')}
        <Text style={styles.appStatsStrong}>{ruleCount}</Text>
        {t('settings.savedRules')}
      </Text>
    </View>
  );
});

/* -------------------------------------------------------------------------- */
/* Sheet bodies                                                               */
/* -------------------------------------------------------------------------- */

/** The stored accent id, resolved to the colour the controls should use. */
function useAccentColor(): string {
  const accent = useStore(state => state.settings.accent);
  return useMemo(() => accentColor(accent), [accent]);
}

/**
 * The Switch tint pair. Memoised per accent so a body render never allocates the
 * `trackColor` object again — the three switches share this one shape.
 */
function useSwitchColors(accent: string) {
  return useMemo(
    () => ({ false: colors.surface3, true: accent }),
    [accent],
  );
}

/**
 * The `list-row__check` equivalent used by the language radios. The two style
 * arrays are built once per accent, not once per render.
 */
const Radio = memo(function Radio({
  selected,
  color,
}: {
  selected: boolean;
  color: string;
}) {
  const looks = useMemo(
    () => ({
      on: [styles.radio, { borderColor: color }],
      off: styles.radio,
      dot: [styles.radioDot, { backgroundColor: color }],
    }),
    [color],
  );

  return (
    <View style={selected ? looks.on : looks.off}>
      {selected ? <View style={looks.dot} /> : null}
    </View>
  );
});

/** .list-row__value — the right-hand text of a row that has no control. */
const SheetValue = memo(function SheetValue({
  children,
  monospace,
}: {
  children: React.ReactNode;
  /** 许可证密钥 / 激活码: fixed-width symbols are easier to verify. */
  monospace?: boolean;
}) {
  return (
    <Text style={monospace ? SHEET_VALUE_MONO : styles.sheetRowValue} numberOfLines={1}>
      {children}
    </Text>
  );
});

/**
 * `.perm-badge`-style pill: 激活 is the green "on" tone, everything else the
 * neutral wash. Used by 唤醒精度 for 精确 / 非精确 and by 去授权 as the button
 * plate (with the accent as its ink). The plate / ink arrays are memoised per
 * (tone, colour) pair.
 */
const Pill = memo(function Pill({
  label,
  tone,
  color,
}: {
  label: string;
  tone: 'on' | 'off';
  /** Overrides the pill ink — the 去授权 button passes the live accent. */
  color?: string;
}) {
  const looks = useMemo(() => {
    const on = tone === 'on';
    return {
      plate: [styles.pill, on ? styles.pillOn : styles.pillOff],
      ink: [
        styles.pillText,
        on ? styles.pillTextOn : styles.pillTextOff,
        color ? { color } : null,
      ],
    };
  }, [color, tone]);

  return (
    <View style={looks.plate}>
      <Text style={looks.ink} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
});

type SheetRowProps = {
  label: string;
  /** The control on the right edge; a row without one is a pure label. */
  control?: React.ReactNode;
  /**
   * Hairline above the row. It separates two rows, so the first row of a sheet
   * has none and nothing is ever drawn under the last one.
   */
  divider?: boolean;
  /** Makes the whole row act (立即同步 / 导出备份 / 检查更新 …). */
  onPress?: () => void;
  /** Dims the row while its action is in flight. */
  disabled?: boolean;
  /** Radio rows expose their checked state to the a11y tree. */
  selected?: boolean;
};

/**
 * One row inside a sheet: min-height 52, the label on the left and its control
 * on the right, and at most one hairline divider — flush with the body gutter
 * (the body owns the 20px padding) and never drawn under the last row. Bodies
 * mix these rows with <SheetField/> blocks and the <SheetAction/> buttons.
 */
const SheetRow = memo(function SheetRow({
  label,
  control,
  divider,
  onPress,
  disabled,
  selected,
}: SheetRowProps) {
  const content = (
    <>
      {divider ? <View style={styles.sheetRowDivider} /> : null}
      <Text style={styles.sheetRowLabel} numberOfLines={1}>
        {label}
      </Text>
      <View style={styles.sheetRowControl}>{control}</View>
    </>
  );

  /** Same object across renders unless the checked state changes. */
  const a11yState = useMemo(
    () => (selected === undefined ? undefined : { selected }),
    [selected],
  );

  if (!onPress) {
    return <View style={styles.sheetRow}>{content}</View>;
  }

  return (
    <ScalePressable
      style={disabled ? SHEET_ROW_DISABLED : styles.sheetRow}
      onPress={onPress}
      disabled={disabled}
      pressedScale={ROW_PRESSED_SCALE}
      haptic
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={a11yState}
    >
      {content}
    </ScalePressable>
  );
});

/* ------------------------------------------------------ keyboard-safe fields */

/**
 * One host per sheet, handed to every body through context: a field that gains
 * focus asks the host to reveal it, so the sheet never depends on the platform
 * panning the scroll view by itself.
 */
type SheetKeyboardApi = {
  reveal: (input: TextInputInstance | null) => void;
};

const SheetKeyboardContext = React.createContext<SheetKeyboardApi | null>(null);

/** .field__input tokens — see the header note. */
type SheetInputProps = {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  /** Live accent: the focus ring, caret and selection colour. */
  accent: string;
  onBlur?: () => void;
  /** Runs before the return key dismisses the keyboard. */
  onSubmitEditing?: () => void;
  secureTextEntry?: boolean;
  keyboardType?: TextInputProps['keyboardType'];
  autoCapitalize?: TextInputProps['autoCapitalize'];
  autoCorrect?: boolean;
  maxLength?: number;
  /** Render in the platform monospace face (许可证's activation code). */
  monospace?: boolean;
  accessibilityLabel?: string;
};

/**
 * A boxed sheet field: height 46, radius 12,
 * #1E1D22, a 1px border that stays transparent at rest and takes the accent on
 * focus, 15px ink, a text3 placeholder and a 14px inner gutter. The return key
 * always ends editing, and focus is handed to the host so the field is scrolled
 * above the keyboard instead of being left under it.
 */
const SheetInput = memo(function SheetInput({
  value,
  onChangeText,
  placeholder,
  accent,
  onBlur,
  onSubmitEditing,
  secureTextEntry,
  keyboardType,
  autoCapitalize = 'none',
  autoCorrect = false,
  maxLength,
  monospace = false,
  accessibilityLabel,
}: SheetInputProps) {
  const keyboard = useContext(SheetKeyboardContext);
  const inputRef = useRef<TextInputInstance | null>(null);
  const [focused, setFocused] = useState(false);

  const handleFocus = useCallback(() => {
    setFocused(true);
    // The host owns the scroll view: it reveals this field once the keyboard
    // has reported its top, and again when focus moves between fields.
    keyboard?.reveal(inputRef.current);
  }, [keyboard]);

  const handleBlur = useCallback(() => {
    setFocused(false);
    onBlur?.();
  }, [onBlur]);

  /** The return key never leaves the keyboard covering the sheet. */
  const handleSubmit = useCallback(() => {
    onSubmitEditing?.();
    Keyboard.dismiss();
  }, [onSubmitEditing]);

  /** One style array per (focus, monospace) pair — never rebuilt per keystroke. */
  const boxStyle = useMemo(
    () => [
      styles.inputBox,
      focused ? { borderColor: accent } : null,
    ],
    [accent, focused],
  );
  const textStyle = useMemo(
    () => [
      styles.inputText,
      monospace ? styles.monoText : null,
    ],
    [monospace],
  );

  return (
    <View style={boxStyle}>
      <TextInput
        ref={inputRef}
        style={textStyle}
        value={value}
        onChangeText={onChangeText}
        onFocus={handleFocus}
        onBlur={handleBlur}
        placeholder={placeholder}
        placeholderTextColor={colors.text3}
        selectionColor={accent}
        returnKeyType="done"
        onSubmitEditing={handleSubmit}
        submitBehavior="blurAndSubmit"
        secureTextEntry={secureTextEntry}
        keyboardType={keyboardType}
        autoCapitalize={autoCapitalize}
        autoCorrect={autoCorrect}
        maxLength={maxLength}
        textAlignVertical="center"
        underlineColorAndroid="transparent"
        accessibilityLabel={accessibilityLabel}
      />
    </View>
  );
});

/** A labelled field block: the 13px label above the boxed input. */
const SheetField = memo(function SheetField({
  label,
  ...input
}: SheetInputProps & { label: string }) {
  return (
    <View style={styles.fieldBlock}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <SheetInput {...input} accessibilityLabel={label} />
    </View>
  );
});

/** .btn — primary wears the accent plate, secondary is the ghost box. */
type SheetActionProps = {
  label: string;
  onPress: () => void;
  /** Live accent, used by the primary plate. */
  accent: string;
  tone?: 'primary' | 'secondary';
  disabled?: boolean;
};

const SheetAction = memo(function SheetAction({
  label,
  onPress,
  accent,
  tone = 'primary',
  disabled,
}: SheetActionProps) {
  /** Pre-composed per (tone, accent, disabled) instead of per render. */
  const plate = useMemo(
    () => [
      styles.action,
      tone === 'primary' ? { backgroundColor: accent } : styles.actionGhost,
      disabled ? styles.controlDisabled : null,
    ],
    [accent, disabled, tone],
  );
  const ink = useMemo(
    () =>
      tone === 'primary' ? styles.actionLabelPrimary : styles.actionLabelGhost,
    [tone],
  );

  return (
    <ScalePressable
      style={plate}
      onPress={onPress}
      disabled={disabled}
      pressedScale={ACTION_PRESSED_SCALE}
      haptic
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={disabled ? A11Y_DISABLED : undefined}
    >
      <Text style={ink} numberOfLines={1}>
        {label}
      </Text>
    </ScalePressable>
  );
});

/**
 * 云同步 — the WebDAV panel.
 *
 * `syncUrl` / `lastSyncAt` are typed settings; the credentials live beside them
 * in the same slice (written through `saveSyncConfig`) and the 立即上传 / 立即下载
 * buttons run src/services/sync.ts. A download replaces the library (and its
 * settings), so the service keeps the local server details; the last-sync row
 * re-reads `lastSyncAt` from the store after either direction.
 */
const SyncBody = memo(function SyncBody() {
  const t = useT();
  const language = useLanguage();
  const syncUrl = useStore(state => state.settings.syncUrl);
  const syncEnabled = useStore(state => state.settings.syncEnabled);
  const lastSyncAt = useStore(state => state.settings.lastSyncAt);
  const syncUser = useStore(
    state => (state.settings as ExtendedSettings).syncUser ?? '',
  );
  const syncPassword = useStore(
    state => (state.settings as ExtendedSettings).syncPassword ?? '',
  );
  const setSettings = useStore(state => state.setSettings);
  const accent = useAccentColor();
  const switchColors = useSwitchColors(accent);

  const [url, setUrl] = useState(syncUrl);
  const [user, setUser] = useState(syncUser);
  const [password, setPassword] = useState(syncPassword);
  const [busy, setBusy] = useState<'upload' | 'download' | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const commitConfig = useCallback(() => {
    saveSyncConfig({ url, user, password });
  }, [password, url, user]);

  const toggleAutoSync = useCallback(
    (next: boolean) => setSettings({ syncEnabled: next }),
    [setSettings],
  );

  /**
   * One async action for both directions. The visible error is the service's
   * own localized message (missing URL, HTTP status, network, …); the status
   * line is replaced at the start of the next attempt, so an old error never
   * lingers after a retry.
   */
  const runSync = useCallback(
    async (mode: 'upload' | 'download') => {
      if (busy) return;
      const trimmed = url.trim();
      if (!trimmed) {
        setStatus(t('settings.sync.needUrl'));
        return;
      }
      saveSyncConfig({ url: trimmed, user, password });
      setBusy(mode);
      setStatus(
        mode === 'upload'
          ? t('settings.sync.uploading')
          : t('settings.sync.downloading'),
      );
      try {
        const result =
          mode === 'upload'
            ? await uploadBackup({
                url: trimmed,
                user: user.trim(),
                password,
              })
            : await downloadBackup({
                url: trimmed,
                user: user.trim(),
                password,
              });
        successHaptic();
        setStatus(
          mode === 'upload'
            ? t('settings.sync.uploadDone', {
                wallpapers: result.wallpapers,
                media: result.media,
              })
            : t('settings.sync.downloadDone', {
                wallpapers: result.wallpapers,
                pools: result.pools,
                poolItems: result.poolItems,
                rules: result.rules,
                media: result.media,
              }),
        );
      } catch (error) {
        warnHaptic();
        setStatus(
          t(
            mode === 'upload'
              ? 'settings.sync.uploadFailed'
              : 'settings.sync.downloadFailed',
            { detail: describeError(error, t) },
          ),
        );
      } finally {
        setBusy(null);
      }
    },
    [busy, password, t, url, user],
  );

  const handleUpload = useCallback(() => {
    void runSync('upload');
  }, [runSync]);

  const handleDownload = useCallback(() => {
    void runSync('download');
  }, [runSync]);

  /**
   * formatLastSync builds a Date and a formatted string, so it runs once per
   * timestamp — never in the render path of the sheet.
   */
  const lastSyncLabel = useMemo(
    () =>
      lastSyncAt
        ? formatLastSync(lastSyncAt, language)
        : t('settings.sync.never'),
    [language, lastSyncAt, t],
  );

  return (
    <>
      <SheetField
        label={t('settings.sync.server')}
        accent={accent}
        value={url}
        onChangeText={setUrl}
        onBlur={commitConfig}
        onSubmitEditing={commitConfig}
        placeholder={t('settings.sync.urlPlaceholder')}
        keyboardType="url"
      />
      <SheetField
        label={t('settings.sync.username')}
        accent={accent}
        value={user}
        onChangeText={setUser}
        onBlur={commitConfig}
        onSubmitEditing={commitConfig}
        placeholder={t('settings.sync.userPlaceholder')}
      />
      <SheetField
        label={t('settings.sync.password')}
        accent={accent}
        value={password}
        onChangeText={setPassword}
        onBlur={commitConfig}
        onSubmitEditing={commitConfig}
        placeholder={t('settings.sync.passwordPlaceholder')}
        secureTextEntry
      />
      <SheetRow
        label={t('settings.sync.autoSync')}
        control={
          <Switch
            value={syncEnabled}
            onValueChange={toggleAutoSync}
            trackColor={switchColors}
            thumbColor={WHITE}
            ios_backgroundColor={colors.surface3}
          />
        }
      />
      <SheetRow
        divider
        label={t('settings.sync.lastSync')}
        control={<SheetValue>{lastSyncLabel}</SheetValue>}
      />
      <View style={styles.actionsBlock}>
        <View style={styles.actionsRow}>
          <SheetAction
            label={t('settings.sync.uploadNow')}
            accent={accent}
            onPress={handleUpload}
            disabled={busy !== null}
          />
          <SheetAction
            label={t('settings.sync.downloadNow')}
            tone="secondary"
            accent={accent}
            onPress={handleDownload}
            disabled={busy !== null}
          />
        </View>
        <Text style={styles.actionNote}>
          {status ?? t('settings.sync.idle')}
        </Text>
      </View>
    </>
  );
});

/** 系统语言 — 跟随系统 / 简体中文 / English radio rows. */
const LanguageBody = memo(function LanguageBody() {
  const t = useT();
  const language = useStore(state => state.settings.language);
  const setSettings = useStore(state => state.setSettings);
  const accent = useAccentColor();

  /**
   * One handler per row id, built once per store action: the rows borrow these
   * instead of allocating a closure inside the map on every render.
   */
  const pressById = useMemo(() => {
    const handlers: Record<string, () => void> = {};
    LANGUAGES.forEach(option => {
      handlers[option.id] = () => setSettings({ language: option.id });
    });
    return handlers;
  }, [setSettings]);

  return (
    <>
      {LANGUAGES.map(option => {
        const selected = language === option.id;
        return (
          <SheetRow
            key={option.id}
            label={t(option.labelKey)}
            onPress={pressById[option.id]}
            selected={selected}
            control={<Radio selected={selected} color={accent} />}
          />
        );
      })}
    </>
  );
});

/** 外观自定义 — the five accent swatches from the WebView. */
const AppearanceBody = memo(function AppearanceBody() {
  const t = useT();
  const accent = useStore(state => state.settings.accent);
  const setSettings = useStore(state => state.setSettings);

  /** Keyed by swatch id, so tapping a colour allocates nothing. */
  const pressById = useMemo(() => {
    const handlers: Record<string, () => void> = {};
    ACCENTS.forEach(option => {
      handlers[option.id] = () => setSettings({ accent: option.id });
    });
    return handlers;
  }, [setSettings]);

  return (
    <SheetRow
      label={t('settings.appearance.brandColor')}
      control={
        <View style={styles.swatchRow}>
          {ACCENTS.map((option, index) => {
            const selected = accent === option.id;
            return (
              <ScalePressable
                key={option.id}
                style={
                  selected ? SWATCH_SELECTED_STYLES[index] : SWATCH_STYLES[index]
                }
                onPress={pressById[option.id]}
                pressedScale={0.92}
                accessibilityRole="radio"
                accessibilityLabel={t(option.labelKey)}
                accessibilityState={selected ? A11Y_SELECTED : A11Y_UNSELECTED}
              >
                {selected ? <Icon name="check" size={18} color={INK} /> : null}
              </ScalePressable>
            );
          })}
        </View>
      }
    />
  );
});

/**
 * The content of an inline panel. It reuses the two choice bodies unchanged, so
 * 系统语言 / 外观自定义 have exactly one implementation no
 * matter where they are mounted; the switch keeps it lazy, so only the expanded
 * panel mounts (and only it subscribes to the store).
 */
const InlinePanel = memo(function InlinePanel({ id }: { id: InlinePanelId }) {
  switch (id) {
    case 'language':
      return <LanguageBody />;
    case 'appearance':
      return <AppearanceBody />;
  }
});

/**
 * 自动化 — 后台常驻, 唤醒精度 and the exact-alarm grant.
 *
 * The switch is the source of truth: it writes `settings.keepAlive` first and
 * then asks the native module to start / stop a foreground service when one is
 * exposed (the shipped module exposes none, so 仅保存设置 is the mechanism that
 * runs). 唤醒精度 reads `hasExactAlarmPermission()` when the sheet opens and
 * again on every return to the foreground, so coming back from the system page
 * updates the pill. 精确闹钟权限 is the button that opens that page.
 */
const AutomationBody = memo(function AutomationBody() {
  const t = useT();
  const keepAlive = useStore(state => readKeepAlive(state.settings));
  const accent = useAccentColor();
  const switchColors = useSwitchColors(accent);
  /** null until the first query resolves — the pill reads 检测中. */
  const [exactAlarm, setExactAlarm] = useState<boolean | null>(null);
  /** A failed bridge call, shown in the 后台服务 row instead of its mechanism. */
  const [serviceNote, setServiceNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      hasExactAlarmPermission()
        .then(granted => {
          if (alive) setExactAlarm(granted);
        })
        .catch(() => {
          if (alive) setExactAlarm(false);
        });
    };
    refresh();
    // returning from the system settings page must re-read the grant
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active') refresh();
    });
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);

  const toggleKeepAlive = useCallback((next: boolean) => {
    patchExtraSettings({ keepAlive: next });
    setServiceNote(null);
    syncForegroundService(next).then(result => {
      if (result === 'error') setServiceNote(t('settings.automation.serviceError'));
    });
  }, [t]);

  const handleExactAlarm = useCallback(() => {
    openExactAlarmSettings();
  }, []);

  /** Native proxy lookup once per mount — the render path never probes it. */
  const mechanism = useMemo(
    () =>
      hasKeepAliveBridge()
        ? t('settings.automation.serviceSystem')
        : t('settings.automation.serviceSetting'),
    [t],
  );

  return (
    <>
      <SheetRow
        label={t('settings.automation.keepAlive')}
        control={
          <Switch
            value={keepAlive}
            onValueChange={toggleKeepAlive}
            trackColor={switchColors}
            thumbColor={WHITE}
            ios_backgroundColor={colors.surface3}
          />
        }
      />
      <SheetRow
        divider
        label={t('settings.automation.service')}
        control={<SheetValue>{serviceNote ?? mechanism}</SheetValue>}
      />
      <SheetRow
        divider
        label={t('settings.automation.wakeAccuracy')}
        control={
          <Pill
            label={
              exactAlarm === null
                ? t('settings.automation.checking')
                : exactAlarm
                  ? t('settings.automation.exact')
                  : t('settings.automation.notExact')
            }
            tone={exactAlarm === true ? 'on' : 'off'}
          />
        }
      />
      <SheetRow
        divider
        label={t('settings.automation.exactAlarm')}
        onPress={handleExactAlarm}
        control={
          <Pill
            label={t('settings.automation.grant')}
            tone="off"
            color={accent}
          />
        }
      />
    </>
  );
});

/**
 * 清理缓存 — the library count, the 未引用 count, and 清理未引用壁纸.
 *
 * A wallpaper is referenced while an album holds it, a rule lists it or it is
 * the one on screen; everything else is unreferenced. The action drops those
 * records in one store update (pruneWallpapers) and then reports how many went
 * away. Image bytes are not touched: the RN build has no file API (NOTES).
 */
const CacheBody = memo(function CacheBody() {
  const t = useT();
  const wallpapers = useStore(state => state.wallpapers);
  const poolItems = useStore(state => state.poolItems);
  const rules = useStore(state => state.rules);
  const homeWallpaperId = useStore(state => state.homeWallpaperId);
  const lockWallpaperId = useStore(state => state.lockWallpaperId);

  const orphans = useMemo(
    () =>
      collectUnreferencedIds(wallpapers, poolItems, rules, [
        homeWallpaperId,
        lockWallpaperId,
      ]),
    [homeWallpaperId, lockWallpaperId, poolItems, rules, wallpapers],
  );

  const [status, setStatus] = useState<string | null>(null);
  const empty = orphans.length === 0;
  const accent = useAccentColor();

  const clean = useCallback(() => {
    if (orphans.length === 0) {
      setStatus(t('settings.cache.nothing'));
      return;
    }
    const removed = orphans.length;
    pruneWallpapers(orphans);
    setStatus(t('settings.cache.cleaned', { count: removed }));
  }, [orphans, t]);

  return (
    <>
      <SheetRow
        label={t('settings.cache.total')}
        control={
          <SheetValue>
            {t('common.photosCount', { count: wallpapers.length })}
          </SheetValue>
        }
      />
      <SheetRow
        divider
        label={t('settings.cache.unreferenced')}
        control={
          <SheetValue>
            {t('common.photosCount', { count: orphans.length })}
          </SheetValue>
        }
      />
      <View style={styles.actionsBlock}>
        <View style={styles.actionsRow}>
          <SheetAction
            label={t('settings.cache.clean')}
            accent={accent}
            onPress={clean}
            disabled={empty}
          />
        </View>
        {status ? (
          <Text style={styles.actionNote}>{status}</Text>
        ) : empty ? (
          <Text style={styles.actionNote}>{t('settings.cache.noNeed')}</Text>
        ) : null}
      </View>
    </>
  );
});

/**
 * 备份与恢复 — 导出为 ZIP writes a real archive containing backup.json and every
 * referenced still / Live clip under media/; 从备份恢复 reads that .zip (or an
 * older .json backup), extracts the media into app storage, rewrites the uris
 * and validates the JSON.
 *
 * Import never restores straight from the picker: the picked document is
 * validated, its counts and any media warnings are shown, and the user has to
 * confirm (确认恢复) before the store is replaced — a wrong file would otherwise
 * wipe the library without warning. 保留当前数据 keeps the current data and stays
 * on the sheet. The 状态 row reports progress, a written path, 已取消, warnings,
 * or a validation error.
 */
const BackupBody = memo(function BackupBody() {
  const t = useT();
  const accent = useAccentColor();
  /** The validated, media-rewritten backup waiting for confirmation. */
  const [pending, setPending] = useState<ImportedBackup | null>(null);
  /** Non-fatal findings from the last restore, kept visible after the sheet resets. */
  const [resultWarnings, setResultWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState<'export' | 'import' | 'restore' | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const handleExport = useCallback(async () => {
    if (busy) return;
    setBusy('export');
    setStatus(null);
    setResultWarnings([]);
    try {
      const result = await exportBackup();
      successHaptic();
      let line = t('settings.backup.exportDone', {
        count: result.wallpapers,
        media: result.media,
        path: result.path,
      });
      if (result.missingMedia.length > 0) {
        line += `\n${t('settings.backup.missingMedia', {
          count: result.missingMedia.length,
          names: result.missingMedia.join(', '),
        })}`;
      }
      setStatus(line);
      setResultWarnings(result.warnings);
    } catch (error) {
      warnHaptic();
      setStatus(
        t('settings.backup.exportFailed', { detail: describeError(error, t) }),
      );
    } finally {
      setBusy(null);
    }
  }, [busy, t]);

  const handleImport = useCallback(async () => {
    if (busy) return;
    setBusy('import');
    setPending(null);
    setStatus(null);
    setResultWarnings([]);
    try {
      const imported = await pickBackupArchive();
      setPending(imported);
      let line = t('settings.backup.readDone', {
        wallpapers: imported.backup.wallpapers.length,
        pools: imported.backup.pools.length,
        poolItems: imported.backup.poolItems.length,
        rules: imported.backup.rules.length,
        media: imported.mediaRestored,
      });
      if (imported.missingMedia.length > 0) {
        line += `\n${t('settings.backup.missingMedia', {
          count: imported.missingMedia.length,
          names: imported.missingMedia.join(', '),
        })}`;
      }
      setStatus(line);
    } catch (error) {
      if (error instanceof BackupError && error.code === 'E_BACKUP_CANCELLED') {
        setStatus(t('settings.backup.cancelled'));
      } else {
        warnHaptic();
        setStatus(
          t('settings.backup.readFailed', { detail: describeError(error, t) }),
        );
      }
    } finally {
      setBusy(null);
    }
  }, [busy, t]);

  const cancelRestore = useCallback(() => {
    setPending(null);
    setResultWarnings([]);
    setStatus(t('settings.backup.restoreCancelled'));
  }, [t]);

  const confirmRestore = useCallback(async () => {
    if (!pending || busy) return;
    setBusy('restore');
    try {
      // The file was validated when it was picked; this is the one store write.
      const restored = await restoreBackup(pending.backup);
      const mediaRestored = pending.mediaRestored;
      const missingMedia = pending.missingMedia;
      setPending(null);
      successHaptic();
      let line = t('settings.backup.restoreDone', {
        wallpapers: restored.wallpapers,
        pools: restored.pools,
        poolItems: restored.poolItems,
        rules: restored.rules,
        media: mediaRestored,
      });
      if (missingMedia.length > 0) {
        line += `\n${t('settings.backup.missingMedia', {
          count: missingMedia.length,
          names: missingMedia.join(', '),
        })}`;
      }
      setStatus(line);
      setResultWarnings(restored.warnings);
    } catch (error) {
      warnHaptic();
      setStatus(
        t('settings.backup.restoreFailed', {
          detail: describeError(error, t),
        }),
      );
    } finally {
      setBusy(null);
    }
  }, [busy, pending, t]);

  /** One status line for both flows — a written path, 已取消 or an error. */
  const statusLine =
    busy === 'export'
      ? t('settings.backup.exporting')
      : busy === 'import'
        ? t('settings.backup.selecting')
        : busy === 'restore'
          ? t('settings.backup.restoring')
          : status ?? t('settings.backup.idle');

  return (
    <>
      <SheetRow
        label={t('settings.backup.status')}
        control={
          <Text style={styles.statusText} numberOfLines={2}>
            {statusLine}
          </Text>
        }
      />
      <View style={styles.actionsBlock}>
        <View style={styles.actionsRow}>
          <SheetAction
            label={t('settings.backup.exportZip')}
            accent={accent}
            onPress={handleExport}
            disabled={busy !== null}
          />
          <SheetAction
            label={t('settings.backup.restore')}
            tone="secondary"
            accent={accent}
            onPress={handleImport}
            disabled={busy !== null}
          />
        </View>
        <Text style={styles.actionNote}>{t('settings.backup.zipNote')}</Text>
      </View>
      {pending ? (
        <>
          {/* The confirmation block: counts + what the replacement will do. */}
          <View style={styles.sheetNote}>
            <Text style={styles.sheetNoteText}>
              {t('settings.backup.confirmNote', {
                wallpapers: pending.backup.wallpapers.length,
                pools: pending.backup.pools.length,
                poolItems: pending.backup.poolItems.length,
                rules: pending.backup.rules.length,
                media: pending.mediaRestored,
              })}
            </Text>
            <Text style={styles.sheetNoteText}>
              {t('settings.backup.confirmNote2')}
            </Text>
            {pending.missingMedia.length > 0 ? (
              <Text style={styles.sheetNoteText}>
                {t('settings.backup.missingMedia', {
                  count: pending.missingMedia.length,
                  names: pending.missingMedia.join(', '),
                })}
              </Text>
            ) : null}
            {(pending.backup.warnings ?? []).map((warning, index) => (
              <Text
                key={`${index}-${warning}`}
                style={styles.sheetNoteText}
              >
                {warning}
              </Text>
            ))}
          </View>
          <View style={styles.actionsBlock}>
            <View style={styles.actionsRow}>
              <SheetAction
                label={t('settings.backup.keepData')}
                tone="secondary"
                accent={accent}
                onPress={cancelRestore}
                disabled={busy !== null}
              />
              <SheetAction
                label={t('settings.backup.confirmRestore')}
                accent={accent}
                onPress={confirmRestore}
                disabled={busy !== null}
              />
            </View>
          </View>
        </>
      ) : null}
      {resultWarnings.length > 0 ? (
        <View style={styles.sheetNote}>
          {resultWarnings.map((warning, index) => (
            <Text key={`${index}-${warning}`} style={styles.sheetNoteText}>
              {warning}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  );
});

/**
 * 许可证 — the offline activation sheet.
 *
 * 未激活 shows the activation-code field and 激活; Pro shows the stored code and
 * the day it was activated, plus 取消授权. The field is monospace because a code
 * is verified symbol by symbol. `activate()` does all of the work — normalising
 * the input, checking the checksum and writing the settings slice — so this body
 * only maps its three failure reasons to copy, fires the shared success haptic
 * on a good code, and lets the list's 许可证 row re-derive its value from the
 * store.
 */
const LicenseBody = memo(function LicenseBody() {
  const t = useT();
  const licence = useStore(state => licenceFromSettings(state.settings));
  const accent = useAccentColor();

  const [key, setKey] = useState('');
  const [status, setStatus] = useState<string | null>(null);

  const handleActivate = useCallback(() => {
    const result = activate(key);
    if (!result.ok) {
      warnHaptic();
      setStatus(t(ACTIVATION_ERROR_KEYS[result.reason]));
      return;
    }
    successHaptic();
    setKey('');
    setStatus(t('settings.license.activated'));
  }, [key, t]);

  const handleDeactivate = useCallback(() => {
    deactivate();
    setStatus(t('settings.license.deactivated'));
  }, [t]);

  return (
    <>
      <SheetRow
        label={t('settings.license.status')}
        control={
          <SheetValue>
            {licence
              ? t('settings.license.activeValue')
              : t('settings.license.inactiveValue')}
          </SheetValue>
        }
      />
      {licence ? (
        <>
          <SheetRow
            divider
            label={t('settings.license.code')}
            control={<SheetValue monospace>{licence.code}</SheetValue>}
          />
          <SheetRow
            divider
            label={t('settings.license.activatedAt')}
            control={
              <SheetValue>{formatActivationDate(licence.activatedAt)}</SheetValue>
            }
          />
          <View style={styles.actionsBlock}>
            <View style={styles.actionsRow}>
              <SheetAction
                label={t('settings.license.deactivate')}
                tone="secondary"
                accent={accent}
                onPress={handleDeactivate}
              />
            </View>
            {status ? <Text style={styles.actionNote}>{status}</Text> : null}
          </View>
        </>
      ) : (
        <>
          <SheetField
            label={t('settings.license.key')}
            accent={accent}
            value={key}
            onChangeText={setKey}
            onSubmitEditing={handleActivate}
            placeholder="WF-XXXX-XXXX-XXXX"
            autoCapitalize="characters"
            maxLength={MAX_CODE_INPUT}
            monospace
          />
          <View style={styles.actionsBlock}>
            <View style={styles.actionsRow}>
              <SheetAction
                label={t('settings.license.activate')}
                accent={accent}
                onPress={handleActivate}
                disabled={!key.trim()}
              />
            </View>
            {status ? (
              <Text style={styles.actionNote}>{status}</Text>
            ) : (
              <Text style={styles.actionNote}>
                {t('settings.license.offlineNote')}
              </Text>
            )}
          </View>
        </>
      )}
    </>
  );
});

/**
 * The About body: the version line and the three counts the card already
 * renders, as rows. The reference hero ("wallflow 0.1.0") is not repeated —
 * the sheet header already carries the title.
 */
const AboutBody = memo(function AboutBody() {
  const t = useT();
  const wallpaperCount = useStore(state => state.wallpapers.length);
  const poolCount = useStore(state => state.pools.length);
  const ruleCount = useStore(state => state.rules.length);

  return (
    <>
      <SheetRow
        label={t('settings.about.version')}
        control={<SheetValue>{APP_VERSION}</SheetValue>}
      />
      <SheetRow
        divider
        label={t('settings.about.wallpapers')}
        control={
          <SheetValue>
            {t('common.photosCount', { count: wallpaperCount })}
          </SheetValue>
        }
      />
      <SheetRow
        divider
        label={t('settings.about.albums')}
        control={
          <SheetValue>{t('common.albumsCount', { count: poolCount })}</SheetValue>
        }
      />
      <SheetRow
        divider
        label={t('settings.about.rules')}
        control={
          <SheetValue>{t('common.rulesCount', { count: ruleCount })}</SheetValue>
        }
      />
    </>
  );
});

/**
 * 检查更新 — shown only after a check found a newer release. The host's
 * ScrollView makes the plain-text release notes scrollable when they are long;
 * 立即更新 hands the first `.apk` asset URL to the system browser / downloader,
 * 稍后 (and the sheet's X / scrim / back) simply dismisses the panel.
 */
type UpdateBodyProps = {
  release: UpdateResult;
  /** The host's close motion; 稍后 ends the same way the X does. */
  onClose: () => void;
};

const UpdateBody = memo(function UpdateBody({
  release,
  onClose,
}: UpdateBodyProps) {
  const t = useT();
  const accent = useAccentColor();
  const [openFailed, setOpenFailed] = useState(false);
  const notes = release.notes.trim();

  const handleUpdate = useCallback(() => {
    if (!release.url) {
      setOpenFailed(true);
      return;
    }
    setOpenFailed(false);
    // The system browser / downloader owns the APK; a rejected open (no
    // handler installed) surfaces here instead of escaping the press handler.
    Linking.openURL(release.url).catch(() => setOpenFailed(true));
  }, [release.url]);

  return (
    <>
      <Text style={styles.updateVersion}>
        {t('settings.update.available', { version: release.latest })}
      </Text>
      <Text style={styles.updateNotes} selectable>
        {notes || t('settings.update.noNotes')}
      </Text>
      <View style={styles.actionsBlock}>
        <View style={styles.actionsRow}>
          <SheetAction
            label={t('settings.update.updateNow')}
            accent={accent}
            onPress={handleUpdate}
            disabled={!release.url}
          />
          <SheetAction
            label={t('settings.update.later')}
            tone="secondary"
            accent={accent}
            onPress={onClose}
          />
        </View>
        {openFailed ? (
          <Text style={styles.actionNote}>
            {t('settings.update.openFailed')}
          </Text>
        ) : null}
      </View>
    </>
  );
});

type SheetBodyProps = {
  sheet: SheetState;
  /** The host's close request; only the update-available panel uses it. */
  onClose: () => void;
};

const SheetBody = memo(function SheetBody({ sheet, onClose }: SheetBodyProps) {
  // Lazy by construction: the switch builds only the open panel's element, so
  // the other bodies are never mounted, never run their hooks and never
  // subscribe to the store until their row opens them.
  switch (sheet.kind) {
    case 'sync':
      return <SyncBody />;
    case 'automation':
      return <AutomationBody />;
    case 'backup':
      return <BackupBody />;
    case 'license':
      return <LicenseBody />;
    case 'cache':
      return <CacheBody />;
    case 'about':
      return <AboutBody />;
    case 'update':
      return <UpdateBody release={sheet.release} onClose={onClose} />;
  }
});

/* -------------------------------------------------------------------------- */
/* Sheet                                                                      */
/* -------------------------------------------------------------------------- */

type SheetHostProps = {
  /** What the sheet should show — a panel; null asks the host to close. */
  sheet: SheetState | null;
  /** Called once the sheet has slid away, never before. */
  onClose: () => void;
};

/**
 * The one and only sheet mount point of the screen.
 *
 * It lives for as long as the screen does and owns everything that survives an
 * opening: the single Animated.Value (`elapsed`, a 0…SHEET_RISE_MS clock on a
 * linear timing), the measured panel height and the one backdrop. Replacing the
 * open panel only replaces the memoised body — the backdrop, the head and the
 * motion value are the same elements, so the scrim never remounts and its 220ms
 * fade never replays.
 *
 * The panel mounts below the screen edge and only rises once onLayout has
 * reported its height, so the travel is always exactly one panel height. Closing
 * reverses the same clock and calls `onClose` only when the animation reports
 * back, keeping the sheet mounted for the whole motion.
 *
 * Requirement: opening a sheet must not move the page. Everything below is
 * rendered by a transparent <Modal>, which is a separate native window over the
 * screen: the TopBar and the FlatList keep their exact frames and scroll offset
 * underneath, so a panel never pushes, reflows or re-measures the list.
 *
 * Both properties read the one clock through an interpolation that carries its
 * own curve and duration, so they stay on the native driver:
 *
 *   scrim   opacity 0 → 1 over 220ms, cubic-bezier(.16,1,.3,1)
 *   panel   translateY(height) → 0 over 320ms,
 *           cubic-bezier(.22,1,.36,1)
 *
 * Keyboard: the 56px header is a sibling of the body's KeyboardAvoidingView,
 * so it is never covered and never pushed away — only the scroll area below it
 * gives way (padding on iOS, height on Android). The host also reveals the
 * focused field itself, measuring it against the keyboard's reported top, so a
 * form field is never left hidden behind the keyboard.
 */
const SheetHost = memo(function SheetHost({
  sheet,
  onClose,
}: SheetHostProps) {
  const insets = useSafeAreaInsets();
  const t = useT();

  /** The single Animated.Value of the sheet: a 0…320ms clock, linear. */
  const elapsed = useRef(new Animated.Value(0)).current;
  /** What the host is showing; stays set through the closing motion. */
  const [content, setContent] = useState<SheetState | null>(sheet);
  /** The measured panel height — the translateY the panel starts from. */
  const [panelHeight, setPanelHeight] = useState(0);
  /** The rise runs once per opening; a later layout change never replays it. */
  const risenRef = useRef(false);
  const closingRef = useRef(false);

  /** The sheet's one scroll view — every body renders inside it. */
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  /** Last reported scroll offset, the origin a field reveal scrolls from. */
  const scrollOffsetRef = useRef(0);
  /** The field that is editing right now; keyboard events reveal it again. */
  const focusedInputRef = useRef<TextInputInstance | null>(null);
  /** Keyboard top in screen space; null while the keyboard is closed. */
  const keyboardTopRef = useRef<number | null>(null);

  /**
   * Bring a field above the keyboard. `measure()` is asynchronous and reports
   * the field's real screen position, so the host scrolls by exactly the
   * overlap it finds: a field that is already visible never moves the body.
   */
  const revealFocusedInput = useCallback((input: TextInputInstance | null) => {
    focusedInputRef.current = input;
    const keyboardTop = keyboardTopRef.current;
    if (!input || keyboardTop === null) return;

    input.measure((_x, _y, _width, height, _pageX, pageY) => {
      const overlap = pageY + height - (keyboardTop - FIELD_REVEAL_GAP);
      if (overlap <= 0) return;
      scrollRef.current?.scrollTo({
        y: scrollOffsetRef.current + overlap,
        animated: true,
      });
    });
  }, []);

  /**
   * The keyboard reports its top once per opening. A field that asked to be
   * revealed just before that point (the usual first focus) is revealed here;
   * once the keyboard is up, every later focus reveals itself immediately.
   */
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', event => {
      keyboardTopRef.current = event.endCoordinates.screenY;
      revealFocusedInput(focusedInputRef.current);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardTopRef.current = null;
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [revealFocusedInput]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
    },
    [],
  );

  /** Stable context value: a field never re-subscribes when the host renders. */
  const keyboardApi = useMemo(
    () => ({ reveal: revealFocusedInput }),
    [revealFocusedInput],
  );

  const travel = panelHeight > 0 ? panelHeight : SHEET_FALLBACK_TRAVEL;

  /**
   * The sheet body's KeyboardAvoidingView sits inside the panel, so its frame
   * is panel-relative: on iOS the offset that turns its computed overlap into
   * the real overlap is the panel's own distance from the top of the window.
   * Android already resizes the modal window (SOFT_INPUT_ADJUST_RESIZE), so
   * there the offset stays 0 and the KAV only ever confirms the new frame.
   */
  const keyboardOffset =
    Platform.OS === 'ios' && panelHeight > 0
      ? Math.max(0, WINDOW_HEIGHT - panelHeight)
      : 0;

  /** Panel: 320ms cubic-bezier(.22,1,.36,1), height → 0. */
  const translateY = useMemo(
    () =>
      elapsed.interpolate({
        inputRange: [0, SHEET_RISE_MS],
        outputRange: [travel, 0],
        easing: SHEET_EASE,
        extrapolate: 'clamp',
      }),
    [elapsed, travel],
  );

  /** Backdrop: the same clock, but 0 → 1 over the first 220ms. */
  const scrimOpacity = useMemo(
    () =>
      elapsed.interpolate({
        inputRange: [0, SHEET_FADE_MS],
        outputRange: [0, 1],
        easing: SCRIM_EASE,
        extrapolate: 'clamp',
      }),
    [elapsed],
  );

  /**
   * Adopt the requested sheet. A fresh opening forgets the previous panel's
   * height, so the new panel rises from its own measured bottom edge; a swap
   * while open leaves the motion value untouched.
   */
  useEffect(() => {
    if (!sheet) return;
    if (content === null) {
      setPanelHeight(0);
      risenRef.current = false;
      closingRef.current = false;
    }
    setContent(sheet);
  }, [content, sheet]);

  /**
   * Every dismissal ends here — the X, a tap on the scrim, Android back or the
   * parent clearing `sheet`: the panel slides back down and only then does
   * `onClose` drop it.
   */
  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;

    const finish = () => {
      closingRef.current = false;
      risenRef.current = false;
      focusedInputRef.current = null;
      keyboardTopRef.current = null;
      setContent(null);
      setPanelHeight(0);
      onClose();
    };

    if (!risenRef.current) {
      // nothing rose yet: there is no motion to finish
      elapsed.setValue(0);
      finish();
      return;
    }

    risenRef.current = false;
    elapsed.stopAnimation();
    Animated.timing(elapsed, {
      toValue: 0,
      duration: SHEET_RISE_MS,
      easing: Easing.linear, // the curves live on the interpolations
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) {
        finish();
        return;
      }
      // interrupted by something else: let the X try again instead of sticking
      closingRef.current = false;
    });
  }, [elapsed, onClose]);

  // A parent that clears `sheet` without the X (a navigation event, a reload)
  // still gets the closing motion instead of a panel that vanishes.
  useEffect(() => {
    if (sheet !== null || content === null || closingRef.current) return;
    requestClose();
  }, [content, requestClose, sheet]);

  // Rise as soon as the real height is known: one commit after the opening,
  // with the panel already parked exactly its own height below the screen edge.
  useEffect(() => {
    if (!content || panelHeight <= 0) return;
    if (closingRef.current || risenRef.current) return;
    risenRef.current = true;
    elapsed.setValue(0);
    Animated.timing(elapsed, {
      toValue: SHEET_RISE_MS,
      duration: SHEET_RISE_MS,
      easing: Easing.linear, // the curves live on the interpolations
      useNativeDriver: true,
    }).start();
  }, [content, elapsed, panelHeight]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height;
    if (height > 0) setPanelHeight(height);
  }, []);

  // never leave a native animation running behind an unmounted host
  useEffect(() => () => elapsed.stopAnimation(), [elapsed]);

  /** Memoised on the panel: neither the rise nor a scrim fade re-renders it. */
  const body = useMemo(
    () => (content ? <SheetBody sheet={content} onClose={requestClose} /> : null),
    [content, requestClose],
  );

  /** .sheet__body: 20 on every edge; the safe area keeps the bottom honest. */
  const bodyStyle = useMemo(
    () => [
      styles.sheetBody,
      {
        paddingBottom: Math.max(insets.bottom, SAFE_BOTTOM_MIN, SHEET_GUTTER),
      },
    ],
    [insets.bottom],
  );

  /** The two animated wrappers: one style array each, rebuilt with the value. */
  const scrimStyle = useMemo(
    () => [styles.scrim, { opacity: scrimOpacity }],
    [scrimOpacity],
  );
  const panelStyle = useMemo(
    () => [styles.sheet, { transform: [{ translateY }] }],
    [translateY],
  );

  /** X-only close: the pressed wash is one pre-built array, not a closure. */
  const closeStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) =>
      pressed ? SHEET_CLOSE_PRESSED : styles.sheetClose,
    [],
  );

  // Sheets render nothing until opened: the host keeps its single motion value
  // and its measurement state, but the Modal and every body below it stay out
  // of the tree while no panel is open, so mounting the screen costs one screen
  // and zero sheet hosts.
  if (content === null) return null;

  return (
    <Modal
      visible={content !== null}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={requestClose}
    >
      <View style={styles.modalRoot}>
        <Animated.View style={scrimStyle}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={requestClose}
            accessibilityRole="button"
            accessibilityLabel={t('settings.close')}
          />
        </Animated.View>

        <Animated.View style={panelStyle} onLayout={handleLayout}>
          <View style={styles.sheetHandle} />

          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {content ? sheetTitle(content, t) : ''}
            </Text>
            <Pressable
              style={closeStyle}
              onPress={requestClose}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t('settings.close')}
            >
              {/* no close glyph in the MingCute set: the add glyph rotated 45° */}
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={WHITE} />
              </View>
            </Pressable>
          </View>

          {/* The page body is the FlatList in SettingsList; this ScrollView only
              scrolls a sheet body that is capped at 84% of the window, and it
              lives inside the Modal, so it never scrolls the screen itself.
              The header above stays outside the KeyboardAvoidingView, so it is
              never pushed off screen when the keyboard opens. */}
          <KeyboardAvoidingView
            style={styles.sheetKeyboard}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={keyboardOffset}
          >
            <SheetKeyboardContext.Provider value={keyboardApi}>
              <ScrollView
                ref={scrollRef}
                style={styles.sheetScroll}
                contentContainerStyle={bodyStyle}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                onScroll={handleScroll}
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
              >
                {body}
              </ScrollView>
            </SheetKeyboardContext.Provider>
          </KeyboardAvoidingView>
        </Animated.View>
      </View>
    </Modal>
  );
});

/* -------------------------------------------------------------------------- */
/* List                                                                       */
/* -------------------------------------------------------------------------- */

type SettingsListProps = {
  /** Stable forever — the screen's one handler, keyed by row id. */
  onPressRow: (rowId: string) => void;
  /** Stable — the card's info plate opens settings.about. */
  onOpenAbout: () => void;
  /** Coach target for the 备份与恢复 row (see SettingsScreen). */
  backupRowRef?: CoachViewRef;
  /**
   * 检查更新's live state, already translated by the screen: 检测中, 已是最新,
   * 网络不可用, 发现新版本. Empty / undefined renders a blank row value.
   */
  updateStatus?: string;
};

/**
 * The scrolling body of the screen. The screen's one piece of local state is
 * the inline row that is open: keeping it here (not in the rows) is what makes
 * the inline panels an accordion, and it lets the row ids stay the only
 * interface — a row still owns its Animated.Values and its press callback.
 *
 * It subscribes to ONE derived value per displayed row instead of to the whole
 * `settings` object: zustand compares each selector result by value, so writing
 * `accent`, `rotationMinutes` or a URL that no row shows never re-renders the
 * list, and writing a value that a row does show re-renders only that group.
 * The three library counts are the 清理缓存 and 关于 row values, which is why
 * they are the only library slices this list reads — and each selector is the
 * length, not the array, so editing an album does not re-render the list.
 */
const SettingsList = memo(function SettingsList({
  onPressRow,
  onOpenAbout,
  backupRowRef,
  updateStatus,
}: SettingsListProps) {
  const insets = useSafeAreaInsets();
  /**
   * The one open inline row of the list. A null means every panel is closed;
   * tapping a row stores its id, and tapping the open row clears it again.
   */
  const [expandedRow, setExpandedRow] = useState<string | null>(null);

  const toggleInline = useCallback((rowId: string) => {
    setExpandedRow(current => (current === rowId ? null : rowId));
  }, []);

  const t = useT();
  /**
   * Raw primitives, so a write that no row displays still costs nothing: the
   * label / value text is derived here, with the live `t`, from these values.
   */
  const syncUrl = useStore(state => state.settings.syncUrl);
  const syncEnabled = useStore(state => state.settings.syncEnabled);
  const languagePreference = useStore(state => state.settings.language);
  const keepAlive = useStore(state => readKeepAlive(state.settings));
  const licenceActive = useStore(
    state => licenceFromSettings(state.settings) !== null,
  );
  const wallpaperCount = useStore(state => state.wallpapers.length);
  const poolCount = useStore(state => state.pools.length);
  const ruleCount = useStore(state => state.rules.length);

  /**
   * Row values and labels. A row is rebuilt only when its displayed text
   * changed; `GroupItem` compares content, so a group whose rows are all equal
   * still bails out of re-rendering.
   */
  const groups = useMemo<Record<string, readonly ResolvedRow[]>>(() => {
    const languageRow =
      LANGUAGES.find(option => option.id === languagePreference) ??
      LANGUAGES[0];
    const values: Record<string, string> = {
      sync: !syncUrl.trim()
        ? t('settings.values.webdavMissing')
        : syncEnabled
          ? t('settings.values.webdavEnabled')
          : t('settings.values.webdavConfigured'),
      language: t(languageRow.labelKey),
      automation: keepAlive
        ? t('settings.values.keepAliveOn')
        : t('settings.values.keepAliveOff'),
      license: licenceActive
        ? t('settings.values.licenseActive')
        : t('settings.values.licenseInactive'),
      cache: t('settings.values.wallpaperCount', { count: wallpaperCount }),
      // 检查更新: the screen resolves its async state to this one line
      update: updateStatus ?? '',
      // 关于: version + the three counts, one line (the About sheet expands them)
      about: t('settings.values.aboutLine', {
        version: APP_VERSION,
        wallpapers: wallpaperCount,
        pools: poolCount,
        rules: ruleCount,
      }),
    };
    const resolved: Record<string, readonly ResolvedRow[]> = {};
    GROUPS.forEach(group => {
      resolved[group.key] = group.rows.map(row => ({
        ...row,
        label: t(row.labelKey),
        value:
          values[row.key] ??
          (row.valueKey ? t(row.valueKey, { version: APP_VERSION }) : undefined),
      }));
    });
    return resolved;
  }, [
    keepAlive,
    languagePreference,
    licenceActive,
    poolCount,
    ruleCount,
    syncEnabled,
    syncUrl,
    t,
    updateStatus,
    wallpaperCount,
  ]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<ListItem>) => (
      <View style={styles.cell}>
        {item.kind === 'app' ? (
          <AppCard onOpenAbout={onOpenAbout} />
        ) : (
          <GroupItem
            rows={groups[item.key]}
            onPressRow={onPressRow}
            expandedRow={expandedRow}
            onToggleInline={toggleInline}
            backupRowRef={backupRowRef}
          />
        )}
      </View>
    ),
    [backupRowRef, expandedRow, groups, onOpenAbout, onPressRow, toggleInline],
  );

  // no tab bar on this stack screen: safe bottom + 28 of breathing room
  const contentStyle = useMemo(
    () => [styles.content, { paddingBottom: insets.bottom + 28 }],
    [insets.bottom],
  );

  return (
    <FadeUpView
      style={styles.listWrap}
      distance={PAGE_ENTER_OFFSET}
      duration={PAGE_ENTER_MS}
    >
      <FlatList
        data={ITEMS}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        // the rules tab's windowing: the first commit mounts only the cells
        // that fit on screen, the rest stream in through the same scheduler
        initialNumToRender={4}
        maxToRenderPerBatch={3}
        windowSize={5}
        removeClippedSubviews={false}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={contentStyle}
        style={styles.list}
      />
    </FadeUpView>
  );
});

/* -------------------------------------------------------------------------- */
/* Screen                                                                     */
/* -------------------------------------------------------------------------- */

/** 检查更新's state machine: the row value is the only place it is shown. */
type UpdateCheckState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'error' }
  | { status: 'latest'; version: string }
  | { status: 'available'; version: string };

export default function SettingsScreen() {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const t = useT();
  const language = useLanguage();

  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [updateState, setUpdateState] = useState<UpdateCheckState>({
    status: 'idle',
  });

  /** One request at a time; the row's own tap haptic is the press feedback. */
  const updateBusyRef = useRef(false);
  /** Never set state after the screen leaves the tree mid-request. */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * The one update check. The language picks the mirror (zh → Gitee,
   * en → GitHub); the service never throws, so every path ends in either the
   * inline 已是最新 / 网络不可用 line or the release-notes sheet.
   */
  const runUpdateCheck = useCallback(async () => {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdateState({ status: 'checking' });
    try {
      const result = await checkForUpdate(language);
      if (!mountedRef.current) return;
      if (result.error) {
        warnHaptic();
        setUpdateState({ status: 'error' });
        return;
      }
      if (result.available) {
        setUpdateState({ status: 'available', version: result.latest });
        setSheet({ kind: 'update', release: result });
        return;
      }
      successHaptic();
      setUpdateState({
        status: 'latest',
        version: result.current || APP_VERSION,
      });
    } catch {
      if (!mountedRef.current) return;
      warnHaptic();
      setUpdateState({ status: 'error' });
    } finally {
      updateBusyRef.current = false;
    }
  }, [language]);

  /** The row's right-hand value; idle stays blank until a check runs. */
  let updateStatus: string | undefined;
  switch (updateState.status) {
    case 'checking':
      updateStatus = t('settings.update.checking');
      break;
    case 'error':
      updateStatus = t('settings.update.error');
      break;
    case 'latest':
      updateStatus = t('settings.update.upToDate', {
        version: updateState.version,
      });
      break;
    case 'available':
      updateStatus = t('settings.update.available', {
        version: updateState.version,
      });
      break;
    default:
      break;
  }

  /**
   * The screen's ONE row handler — every plain row hands over its id and nothing
   * else, so the callback identity never follows a row's displayed value. Rows
   * with a `legal` destination push the Legal page (the WebView's #/legal/<id>);
   * 权限配置 / 自动化自检 push their screens; every other row opens its sheet.
   * 检查更新 is the exception: it runs its own network check in place.
   * The two `inline` rows never reach this handler: ExpandableRow toggles its
   * own panel instead of pressing through.
   */
  const openRow = useCallback(
    (rowId: string) => {
      const legal = LEGAL_BY_ROW[rowId];
      if (legal) {
        navigation.navigate('Legal', { id: legal });
        return;
      }
      switch (rowId) {
        case 'sync':
          setSheet(SYNC_SHEET);
          return;
        case 'automation':
          setSheet(AUTOMATION_SHEET);
          return;
        case 'backup':
          setSheet(BACKUP_SHEET);
          return;
        case 'license':
          setSheet(LICENSE_SHEET);
          return;
        case 'cache':
          setSheet(CACHE_SHEET);
          return;
        case 'update':
          // The release sheet opens only when a newer version was found.
          runUpdateCheck();
          return;
        case 'about':
          // 关于 row: same settings.about sheet the card's info plate opens
          setSheet(ABOUT_SHEET);
          return;
        case 'permissions':
          // the WebView navigates to #/permissions; this is that page
          navigation.navigate('Permissions');
          return;
        case 'diagnostics':
          // 自动化自检: the in-app automation self-check page
          navigation.navigate('Diagnostics');
          return;
        default:
          return;
      }
    },
    [navigation, runUpdateCheck],
  );

  const openAbout = useCallback(() => setSheet(ABOUT_SHEET), []);

  const closeSheet = useCallback(() => setSheet(null), []);

  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  /* ------------------------------------------------------------ coach mark */

  /**
   * The one control this screen teaches: 备份与恢复. It is a row inside the
   * fifth group, so the ref travels down SettingsList → GroupItem → SettingsRow;
   * the shared store measures it only while it is really on screen, which means
   * the mark appears when the list has been scrolled to it (see
   * src/components/CoachMark.tsx).
   */
  const backupRowRef = useRef<React.ComponentRef<typeof View>>(null);
  useCoach('settings.backup', backupRowRef);

  /** One pressed-style function for the life of the screen. */
  const backStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) =>
      pressed ? BACK_PRESSED : styles.backBtn,
    [],
  );

  return (
    <View style={styles.root}>
      {/* .topbar.topbar--back — 52 high, gutter 17, gap 10; transparent, 52 +
          safe-top tall, with no shade of its own (TopBar). */}
      <TopBar
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('settings.backA11y')}
            hitSlop={8}
            onPress={goBack}
            style={backStyle}
          >
            <Icon name="chevronLeft" size={22} color={WHITE} />
          </Pressable>
        }
        center={
          <Text style={styles.topbarTitle} numberOfLines={1}>
            {t('settings.title')}
          </Text>
        }
      />

      <SettingsList
        onPressRow={openRow}
        onOpenAbout={openAbout}
        backupRowRef={backupRowRef}
        updateStatus={updateStatus}
      />

      <SheetHost sheet={sheet} onClose={closeSheet} />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Styles — hoisted once, never rebuilt in a render path                       */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar--back: the back button is shifted 8px into the 17px gutter */
  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backPressed: { backgroundColor: 'rgba(255, 255, 255, 0.08)' },
  topbarTitle: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },

  listWrap: { flex: 1 },
  list: { flex: 1 },
  content: { paddingHorizontal: GUTTER },
  /**
   * The list's only vertical rhythm: 12px under every cell, including the app
   * card, so two cards are always exactly ITEM_GAP apart. No caption row sits
   * between them any more, which is why the cell carries no top padding.
   */
  cell: { paddingBottom: ITEM_GAP },

  // ---------------------------------------------------------------- app card
  appCard: {
    backgroundColor: colors.surface,
    borderRadius: CARD_RADIUS,
    paddingTop: 18,
    paddingHorizontal: 16,
    paddingBottom: 20,
    alignItems: 'center',
    gap: 4,
  },
  appInfo: {
    position: 'absolute',
    top: APP_INFO_INSET,
    left: APP_INFO_INSET,
    width: APP_INFO_SIZE,
    height: APP_INFO_SIZE,
    borderRadius: APP_INFO_SIZE / 2,
    backgroundColor: APP_INFO_BG,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logo: {
    width: 92,
    height: 92,
    borderRadius: 24,
    backgroundColor: LOGO_BG,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  appName: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: 25,
  },
  appVersion: { color: colors.text2, fontSize: 12, lineHeight: 17 },
  appStats: {
    marginTop: 10,
    color: STATS_INK,
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 17,
    textAlign: 'center',
  },
  appStatsStrong: { color: WHITE, fontWeight: '700' },

  // ------------------------------------------------------------- list groups
  group: {
    backgroundColor: colors.surface,
    borderRadius: CARD_RADIUS,
    overflow: 'hidden',
  },
  row: {
    minHeight: ROW_H,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowIcon: {
    width: ROW_ICON_BOX,
    height: ROW_ICON_BOX,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
    lineHeight: 22,
  },
  rowValue: {
    color: colors.text3,
    fontSize: 14,
    lineHeight: 19,
    // the 关于 row carries version + three counts: let it ellipsise instead of
    // pushing the chevron off the row on a narrow screen
    flexShrink: 1,
  },
  rowChevron: { width: CHEVRON_SIZE, height: CHEVRON_SIZE, opacity: 0.5 },
  /**
   * The animated container under an expandable row. It is clipped and its
   * `height` is the one JS-driven animated value: the block mounts at 0 and
   * grows to the measured panel height (and back), while the panel inside
   * carries the native-driver fade / rise. The padding lives on the panel, so
   * the height the container animates to is exactly the panel's own height.
   */
  inlineBlock: { overflow: 'hidden' },
  /**
   * The panel inside that container: the row's 14px gutter and 8px of breathing
   * room below the last choice. It draws no rule and no border of its own — it
   * opens straight out of its row inside the card, and the option rows are
   * separated by their own height, never by a hairline.
   */
  inlinePanel: {
    paddingHorizontal: 14,
    paddingBottom: 8,
  },

  // ------------------------------------------------------------------ sheet
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
  },
  sheet: {
    maxHeight: '84%',
    backgroundColor: SHEET_BG,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.55,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 18 },
    elevation: 24,
  },
  sheetScroll: { flexShrink: 1 },
  /**
   * The KeyboardAvoidingView around the body: it lives below the 56px header,
   * and it is allowed to shrink so the keyboard never pushes the header away.
   */
  sheetKeyboard: { flexShrink: 1 },
  sheetHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    marginTop: 9,
    alignSelf: 'center',
  },
  /** .sheet__head — one 56px row; title left, close button right. */
  sheetHead: {
    height: SHEET_HEAD_H,
    paddingHorizontal: SHEET_GUTTER,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetTitle: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  /**
   * .icon-btn — 36×36, radius 50%, glyph 24. No negative margin here: the
   * header's 20px padding is the gutter, so the button's right edge sits on it.
   */
  sheetClose: {
    width: SHEET_CLOSE_SIZE,
    height: SHEET_CLOSE_SIZE,
    borderRadius: SHEET_CLOSE_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetClosePressed: { backgroundColor: 'rgba(255, 255, 255, 0.08)' },
  closeGlyph: { transform: [{ rotate: '45deg' }] },
  /** .sheet__body padding 20 — the rows below carry no horizontal padding. */
  sheetBody: { padding: SHEET_GUTTER },

  // -------------------------------------------------------------- sheet rows
  sheetRow: {
    minHeight: SHEET_ROW_H,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  /** Hairline between two rows: flush with the body gutter, none last. */
  sheetRowDivider: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.line,
  },
  sheetRowLabel: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: -0.1,
    lineHeight: 20,
  },
  /** The right-hand third of a row: values, switches, swatches. */
  sheetRowControl: {
    flex: 1,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  sheetRowValue: {
    color: colors.text2,
    fontSize: 14,
    lineHeight: 19,
    textAlign: 'right',
  },
  /**
   * 许可证 codes (input and stored value): the platform monospace face keeps
   * every symbol the same width, so a mistyped group is easy to spot.
   */
  monoText: { fontFamily: MONO_FONT },
  /**
   * 备份与恢复's 状态 line: the only row value that may wrap — a written path or
   * a validation error is longer than one line of the 52px row.
   */
  statusText: {
    flex: 1,
    color: colors.text2,
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'right',
  },
  /**
   * .field__input — the boxed field: 46 high, radius 12,
   * #1E1D22, a 1px border that is transparent until focus and then takes the
   * live accent, a 14px inner gutter and 15px ink.
   */
  inputBox: {
    height: INPUT_HEIGHT,
    borderRadius: INPUT_RADIUS,
    borderWidth: INPUT_BORDER,
    borderColor: 'transparent',
    backgroundColor: INPUT_BG,
    paddingHorizontal: INPUT_PADDING,
    justifyContent: 'center',
  },
  inputText: {
    flex: 1,
    paddingHorizontal: 0,
    paddingVertical: 0,
    color: colors.text,
    fontSize: INPUT_FONT,
    lineHeight: 20,
    textAlignVertical: 'center',
  },
  /** The 13px label above a boxed field; the body supplies the 20px gutter. */
  fieldBlock: { paddingTop: 4, paddingBottom: 16, gap: 8 },
  fieldLabel: {
    color: colors.text2,
    fontSize: 13,
    fontWeight: '500',
    letterSpacing: -0.1,
    lineHeight: 18,
  },
  controlDisabled: { opacity: 0.4 },

  // ----------------------------------------------------------- sheet actions
  /** The action block sits below the rows, on the body gutter. */
  actionsBlock: { paddingTop: 16, gap: 10 },
  actionsRow: { flexDirection: 'row', gap: 12 },
  /** .btn--primary — 48 high, radius 14, accent plate, near-black ink. */
  action: {
    flex: 1,
    height: ACTION_HEIGHT,
    borderRadius: ACTION_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  /** .btn--ghost — the same box with no plate, only a hairline edge. */
  actionGhost: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: colors.line,
  },
  actionLabelPrimary: {
    color: INK,
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  actionLabelGhost: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  /** The one-line result under an action (已保存 / 校验失败 / 就绪). */
  actionNote: {
    color: colors.text2,
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
  },

  // ------------------------------------------------------------ update sheet
  /** 发现新版本 x.y.z — the headed line above the release notes. */
  updateVersion: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: 22,
    paddingBottom: 10,
  },
  /** Release notes: plain text, wrapped, the host ScrollView does the scrolling. */
  updateNotes: {
    color: colors.text2,
    fontSize: 14,
    lineHeight: 21,
    paddingBottom: 4,
  },

  /** A paragraph block in a sheet body (the 确认恢复 step, the licence note). */
  sheetNote: { paddingTop: 4, paddingBottom: 16, gap: 8 },
  sheetNoteText: { color: colors.text2, fontSize: 13, lineHeight: 19 },

  // ---------------------------------------------------------- sheet controls
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: colors.text3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioDot: { width: 10, height: 10, borderRadius: 5 },

  /** `.perm-badge` pill: 10 4, fully rounded, 12/700 ink. */
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillOn: { backgroundColor: PILL_ON_BG },
  pillOff: { backgroundColor: PILL_OFF_BG },
  pillText: { fontSize: 12, fontWeight: '700', lineHeight: 16 },
  pillTextOn: { color: PILL_ON_INK },
  pillTextOff: { color: PILL_OFF_INK },

  swatchRow: { flexDirection: 'row', gap: 8 },
  swatch: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 2,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchSelected: { borderColor: WHITE },
});

/* -------------------------------------------------------------------------- */
/* Pre-composed styles                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The mixed style arrays the render paths used to build inline, allocated once
 * at module scope. Flattening is unchanged — each entry is still a registered
 * style object — but a row render no longer creates a new array for a disabled
 * row or a pressed button.
 */
const SHEET_ROW_DISABLED = [styles.sheetRow, styles.controlDisabled];
const SHEET_VALUE_MONO = [styles.sheetRowValue, styles.monoText];
const SHEET_CLOSE_PRESSED = [styles.sheetClose, styles.sheetClosePressed];
const BACK_PRESSED = [styles.backBtn, styles.backPressed];

/** 外观自定义 — one background per swatch, in its normal and selected form. */
const SWATCH_STYLES = ACCENTS.map(option => [
  styles.swatch,
  { backgroundColor: option.color },
]);
const SWATCH_SELECTED_STYLES = ACCENTS.map(option => [
  styles.swatch,
  { backgroundColor: option.color },
  styles.swatchSelected,
]);
