/**
 * RuleEditorSheet — port of openRuleEditor() in src/views/rule-editor.js plus
 * .sheet / .field / .segmented from styles/components.css and
 * .trigger-grid / .day-row from styles/screens.css.
 *
 *   .sheet            bottom sheet, max-height 84%, bg #17171b,
 *                     radius 24 24 0 0, shadow 0 18 40 rgba(0,0,0,.55)
 *   .sheet__handle    38×4, radius 2, rgba(255,255,255,.22), margin 9 auto 0
 *   .sheet__head      padding 14 20 8, row, space-between, gap 10
 *   .sheet__title     18 / 700 / -0.2
 *   .icon-btn         36×36, radius 50%, 24px glyph, margin-right -6
 *   .sheet__body      padding 4 20 28 (20 gutter + 8 safe tail), column;
 *                     sections own their 16pt top margin, no container gap
 *   .sheet__desc      12 / text-2 / line-height 1.5
 *   .field            label 12 / 600 text-3, 6 above the control;
 *                     input 46, radius 12, surface-2, 15px,
 *                     focus = accent border + surface-3;
 *                     hint / error 12 below the control
 *   .trigger-grid     3 equal columns, wrapped, row gap 8
 *   .trigger-option   padding 9 2, radius 12, surface-2, 11 / 600,
 *                     18px glyph, pressed = accent-soft + 1px accent ring
 *   .day              38×38, radius 12, surface-2, 13 / 700;
 *                     .day--on = accent background, white label
 *   .segmented        height 46, padding 3, gap 3, radius 12, surface-2;
 *                     button flex 1, height 40, radius 9, 13 / 600,
 *                     pressed = surface-3 + text
 *   .list-group       surface-2, radius 16, clipped
 *   .list-row         min-height 58, padding 0 14, gap 12
 *   .list-row__label  16 / 600 / -0.1
 *   .switch           44×27, knob 21 at 3/3, travel 17, accent when on
 *   .sheet__foot      padding 12 20 safe+8, gap 10, buttons flex 1
 *   .btn              46, radius 12, 15 / 700; primary accent
 *
 * Motion — the final .scrim / .sheet rules in styles/components.css, driven the
 * way openSheet()/destroySheet() in src/ui.js drive them:
 *   scrim   opacity 0 → 1 over 260ms --ease-out, and back to 0 when closing
 *   panel   translateY(100%) → 0 over 380ms cubic-bezier(0.22, 1, 0.36, 1);
 *           closing reverses it, the panel stays mounted for the whole motion
 *           and `onClose` fires once it ends (ui.js drops the nodes after 420ms)
 *   handle  a downward swipe dismisses when dy > 60px or vy > 0.6px/ms
 * Both run on the core Animated API with useNativeDriver.
 *
 * Trigger kinds now number ten: the five the RN Rule union already carried
 * (daily / interval / screen / weekday / battery) plus wifi, bluetooth,
 * unlock, parallax and sunrise. Configs keep the store's keys — `at`, `minutes`,
 * `days`, `threshold`, `ssid`, `name`, `when` — because that is what RuleScreen,
 * services/scheduler and native/rules.ts read. `weekday` gained `at`, so a rule
 * can say "Mon–Fri at 07:30" instead of only "on these days"; native/rules.ts
 * already schedules weekday alarms from `config.at` + `config.days`.
 *
 * `unlock` (每次解锁切换) fires on Android's ACTION_USER_PRESENT through
 * ScreenOnReceiver / RuleRunner, so its config stays empty: like `screen`, it
 * has no time, threshold or SSID.
 *
 * 陀螺仪壁纸 (parallax) has **no time and no weekday config**. It is event driven:
 * enabling the rule applies the stack saved on the 陀螺仪壁纸 page immediately (by
 * binding the live-wallpaper service directly, so no system wallpaper picker is
 * ever opened) and keeps it applied — every app start / wallpaper change
 * re-asserts it. The form therefore shows only an explanation for this trigger,
 * never a TimeWheel or the weekday chips, and Save persists an empty config.
 *
 * `bluetooth` and `sunrise` are not in the Rule union yet, so they are
 * persisted verbatim through the `toRuleTrigger()` cast below; unknown kinds
 * already degrade gracefully in the read-only screens (RulesScreen falls back
 * to the clock glyph, RuleScreen to generic copy).
 *
 * Time editing is `components/TimeWheel.tsx`: a 46pt field in the same rhythm
 * as the inputs that shows `HH:MM` and opens the platform's own time picker
 * when tapped. Android shows the dialog imperatively
 * (`DateTimePickerAndroid.open`, 24-hour, every minute selectable) and hides it
 * again after the selection; iOS renders the native wheel in a small modal.
 * This replaced the custom two-column snapping wheel, so the sheet no longer
 * owns any scroll geometry — the value is still written back as `HH:MM`, the
 * exact shape the native alarm planner reads, and each committed value ticks
 * `select()` from services/haptics once. While the picker is up it reports the
 * interaction so the body's vertical scroll stays out of its way.
 *
 * Layout rhythm (the body below the head):
 *   • one 20pt gutter — the body padding, the footer and every control's left
 *     edge line up on it; nothing is inset a second time,
 *   • every section starts 16pt below the previous one (`marginTop`),
 *   • labels are 12 / 600 in text3, 6pt above their control,
 *   • standard controls (inputs, steppers, segmenteds, fill / delete buttons)
 *     are 46pt tall with a 12pt radius,
 *   • a control and the hint under it are 12pt apart,
 *   • the body keeps its 20pt padding plus an 8pt safe tail above the footer.
 * See the constants and the `body` / `field` styles at the bottom.
 *
 * The interval is no longer "type the number of minutes": a numeric stepper
 * (with the same keyboard entry) sits next to a 分钟 / 小时 segmented control,
 * so "4 小时" is picked instead of "240" being computed. `config.minutes`
 * stays the single persisted value (hours × 60), so nothing downstream had to
 * change; switching the unit converts the number in place (240 min ⇄ 4 h).
 *
 * Wi-Fi and Bluetooth pair their input with a full-width 使用当前 Wi-Fi /
 * 使用当前蓝牙 button that fills the field from the device. The read goes
 * through the optional `getWifiName` / `getBluetoothName` methods of the
 * Android `WallpaperModule` (WifiManager's connected SSID, BluetoothAdapter's
 * name); a build without them keeps the button and says the name is unreadable
 * instead of pretending. Button and input share the field's width; the button
 * is 46pt, radius 12, surface-2.
 *
 * 下次触发 is a card (background #16161A, radius 12, padding 12) under the
 * trigger config: one plain sentence per trigger kind, computed live from the
 * values in the form and mirroring the native `nextDue` log line (`sampleTrigger`
 * in RuleRunner.kt) — the battery latch with its +5 % reset, the Wi-Fi/BT
 * connection rather than a clock, the solar event, and "not on a clock" for the
 * broadcast triggers. It updates on every time pick, unit change and keystroke.
 *
 * Editing an existing rule adds a destructive 删除规则 button at the bottom of
 * the body (46pt, radius 12, red text). It asks for confirmation in an Alert
 * first and only then calls `store.deleteRule`; the panel still slides away
 * normally and the detail screen leaves the stack once the motion ends.
 *
 * The chooser is a wrapped 3-per-row grid of small tiles — ten kinds in four
 * rows (the last row padded) — inside the same ScrollView body, so the taller
 * grid still plays in with the 380ms motion and scrolls when the viewport is short.
 *
 * Validation is per trigger (`handleSave`), so the persisted config is exactly
 * what the user picked instead of a silently coerced default: an interval must
 * be 1…99999 minutes, a battery threshold 1…100 % (`0` could never fire) and a
 * Wi-Fi name / Bluetooth device name 1…32 characters. The errors render under
 * the field that caused them (`timeError` for the interval, `configError` for
 * the rest) and clear as soon as the input or the trigger changes.
 *
 * The 锁屏 / 主屏 / 两者 control is bound to `rule.screens`: the initial value
 * is derived from which lists hold images, and Save writes the lists back
 * (`both` mirrors the populated list when the other side is empty so the rule
 * really drives two screens). This replaces the WebView's separate
 * `actionScreen` field, which the RN Rule type does not have.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Animated,
  Dimensions,
  Easing,
  KeyboardAvoidingView,
  Modal,
  NativeModules,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from './Icon';
import { TimeWheel } from './TimeWheel';
import { useT, type TFunction } from '../i18n';
import {
  BATTERY_RESET_MARGIN,
  batteryThresholdFor,
  DEFAULT_INTERVAL_MINUTES,
} from '../store/ruleEngine';
import { useStore, type Rule } from '../store/state';
import { colors, radius } from '../theme';

/** components.css: the sheet is a slightly lighter surface than the page. */
const SHEET_BG = '#17171B';
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;

/* .scrim / .sheet motion — components.css (final rules) + ui.js openSheet() */
/** .scrim { transition: opacity 260ms var(--ease-out) } */
const SCRIM_MS = 260;
/** .sheet { transition: transform 380ms cubic-bezier(0.22, 1, 0.36, 1) } */
const PANEL_MS = 380;
/** --ease-out = cubic-bezier(0.16, 1, 0.3, 1) */
const SCRIM_EASE = Easing.bezier(0.16, 1, 0.3, 1);
/** cubic-bezier(0.22, 1, 0.36, 1) — "no overshoot on sheets" */
const PANEL_EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** travel until the first onLayout can report the real panel height */
const FALLBACK_TRAVEL = Dimensions.get('window').height;
/** handle swipe-to-dismiss: dy > 60 or a downward flick faster than 0.6px/ms */
const DISMISS_DY = 60;
const DISMISS_VY = 0.6;
/** the 38×4 handle is too thin to grab, so the touch area is padded out */
const HANDLE_HIT_SLOP = { top: 12, bottom: 12, left: 60, right: 60 };

/* ------------------------------------------------------------ layout rhythm */
/**
 * The one gutter the body, the footer and every control's left edge share.
 * Nothing inside the body adds horizontal padding of its own, so the 规则名称
 * input, the 触发条件 grid, the 时刻 field, the 下次触发 card and 删除规则 all line
 * up on this same 20pt line.
 */
const GUTTER = 20;
/** Every body section starts 16pt below the one above it. */
const SECTION_GAP = 16;
/** Standard control: 46pt tall, 12pt radius (input, stepper, segmented…). */
const CONTROL_HEIGHT = 46;
const CONTROL_RADIUS = 12;
/** A control and the hint under it are 12pt apart. */
const HINT_GAP = 12;
/** The body keeps its 20pt padding plus this safe tail above the footer. */
const BODY_SAFE_BOTTOM = 8;
/**
 * 20 − 16 = 4: the first section's own 16pt margin completes the 20pt gutter
 * under the head, while every later section gets the full 16pt separation.
 */
const BODY_TOP_PAD = GUTTER - SECTION_GAP;

/** 下次触发 card — tokens.css --surface is #16161A. */
const NEXT_CARD_BG = '#16161A';
/** The destructive button's red — the same value the field errors use. */
const DELETE_RED = '#FF5D5D';

type TriggerType =
  | 'daily'
  | 'interval'
  | 'screen'
  | 'unlock'
  | 'weekday'
  | 'battery'
  | 'wifi'
  | 'bluetooth'
  | 'parallax'
  | 'sunrise';
type ScreenTarget = 'lock' | 'home' | 'both';
type SunWhen = 'sunrise' | 'sunset';
type IntervalUnit = 'minute' | 'hour';

/** The chooser tiles, in .trigger-grid order (reference omits the random/system kind). */
const TRIGGERS: { type: TriggerType; labelKey: string; icon: IconName }[] = [
  { type: 'daily', labelKey: 'editor.trigger.daily', icon: 'clock' },
  { type: 'interval', labelKey: 'editor.trigger.interval', icon: 'refresh' },
  { type: 'screen', labelKey: 'editor.trigger.screen', icon: 'cellphone' },
  // 每次解锁切换 — ACTION_USER_PRESENT (the separate unlock trigger, not parallax).
  { type: 'unlock', labelKey: 'editor.trigger.unlock', icon: 'lock' },
  { type: 'weekday', labelKey: 'editor.trigger.weekday', icon: 'calendar' },
  { type: 'battery', labelKey: 'editor.trigger.battery', icon: 'battery' },
  { type: 'wifi', labelKey: 'editor.trigger.wifi', icon: 'wifi' },
  { type: 'bluetooth', labelKey: 'editor.trigger.bluetooth', icon: 'bluetooth' },
  // 陀螺仪壁纸 — the gyroscope parallax live wallpaper (Settings uses sparkles too).
  { type: 'parallax', labelKey: 'editor.trigger.parallax', icon: 'sparkles' },
  // ...nor a sun glyph, so 日出/日落 uses the sparkles icon.
  { type: 'sunrise', labelKey: 'editor.trigger.sunrise', icon: 'sparkles' },
];

/** 3 tiles per row; the last row is padded so `space-between` keeps the columns. */
const TRIGGER_COLUMNS = 3;
const TRIGGER_SLOTS =
  Math.ceil(TRIGGERS.length / TRIGGER_COLUMNS) * TRIGGER_COLUMNS;

const TRIGGER_TYPES: TriggerType[] = TRIGGERS.map(item => item.type);

/** 分钟 / 小时 — the unit the interval stepper is read in. */
const INTERVAL_UNITS: { value: IntervalUnit; labelKey: string }[] = [
  { value: 'minute', labelKey: 'editor.unit.minute' },
  { value: 'hour', labelKey: 'editor.unit.hour' },
];

/**
 * `store/state.ts` still types `Rule.trigger` as the original six kinds, and
 * this change is scoped to the editor. The wider TriggerType is written through
 * this one cast; the value is persisted verbatim and anything that does not
 * know a kind already has a fallback.
 */
function toRuleTrigger(trigger: TriggerType): Rule['trigger'] {
  return trigger as Rule['trigger'];
}

/** weekdayChips() renders Monday → Sunday, with Sunday = 0. */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/** A brand-new weekday rule starts on the 工作日 set the tile is named after. */
const DEFAULT_WEEKDAY_DAYS: number[] = [1, 2, 3, 4, 5];

/**
 * Quick presets for the weekday rule. 工作日 (Mon–Fri) leads because the tile is
 * the "工作日切换" kind; the chips below stay editable for one-off sets.
 */
const WEEKDAY_PRESETS: { labelKey: string; days: number[] }[] = [
  { labelKey: 'editor.weekdayPreset.workdays', days: DEFAULT_WEEKDAY_DAYS },
  { labelKey: 'editor.weekdayPreset.weekend', days: [0, 6] },
  { labelKey: 'editor.weekdayPreset.everyday', days: [0, 1, 2, 3, 4, 5, 6] },
];

/** sunrise / sunset choice, written to Rule.config.when. */
const SUN_WHENS: { value: SunWhen; labelKey: string }[] = [
  { value: 'sunrise', labelKey: 'editor.sun.sunrise' },
  { value: 'sunset', labelKey: 'editor.sun.sunset' },
];

/** rules.lock / rules.home / rules.lockHome */
const SCREEN_TARGETS: { value: ScreenTarget; labelKey: string }[] = [
  { value: 'lock', labelKey: 'rule.screen.lock' },
  { value: 'home', labelKey: 'rule.screen.home' },
  { value: 'both', labelKey: 'rule.screen.both' },
];

/**
 * Optional device-state methods the Android module may expose for the two
 * 使用当前… buttons:
 *
 *   getWifiName()       → the joined SSID (`WifiManager.connectionInfo.ssid`)
 *   getBluetoothName()  → the adapter name
 *                         (`BluetoothAdapter.getDefaultAdapter()?.name`)
 *
 * They are optional on purpose: `WallpaperModule.kt` is outside this change's
 * file scope, so a build without them keeps the buttons and reports that the
 * name could not be read instead of crashing the press handler or inventing a
 * value.
 */
type DeviceNameModule = {
  getWifiName?: () => Promise<unknown> | unknown;
  getBluetoothName?: () => Promise<unknown> | unknown;
};

const deviceModule = NativeModules.WallpaperModule as
  | DeviceNameModule
  | undefined;

/** The device's current Wi-Fi SSID / Bluetooth adapter name, or "" when unreadable. */
async function readDeviceName(kind: 'wifi' | 'bluetooth'): Promise<string> {
  if (Platform.OS !== 'android') return '';
  const read =
    kind === 'wifi' ? deviceModule?.getWifiName : deviceModule?.getBluetoothName;
  if (typeof read !== 'function') return '';
  try {
    const value = await read.call(deviceModule);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

/** Zero-padded two-digit clock part. */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function isTriggerType(value: unknown): value is TriggerType {
  return TRIGGER_TYPES.includes(value as TriggerType);
}

/** A selected day set equals a preset, in any order. */
function sameDays(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort((x, y) => x - y);
  const right = [...b].sort((x, y) => x - y);
  return left.every((day, index) => day === right[index]);
}

function asNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** DEFAULT_CONFIG.calendar = { days: [0, 6] } — the weekend preset. */
function normalizeDays(value: unknown): number[] {
  if (!Array.isArray(value)) return [0, 6];
  return value
    .map(entry => Number(entry))
    .filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
}

function targetFromRule(rule?: Rule): ScreenTarget {
  if (!rule) return 'both';
  const hasLock = rule.screens.lock.length > 0;
  const hasHome = rule.screens.home.length > 0;
  if (hasLock && !hasHome) return 'lock';
  if (hasHome && !hasLock) return 'home';
  return 'both';
}

/**
 * A parallax rule stores the surfaces it owns in `config.target`. Older rules
 * may predate that field, so fall back to the screens that actually hold photos.
 */
function parallaxTargetFromRule(rule?: Rule): ScreenTarget {
  const config = (rule?.config ?? {}) as Record<string, unknown>;
  if (
    config.target === 'lock' ||
    config.target === 'home' ||
    config.target === 'both'
  ) {
    return config.target;
  }
  return targetFromRule(rule);
}

/** A parallax rule owns its surfaces only once `config.target` was written. */
function hasParallaxTarget(rule?: Rule): boolean {
  const target = (rule?.config as Record<string, unknown> | undefined)?.target;
  return target === 'lock' || target === 'home' || target === 'both';
}

/** The parallax card says 正在使用 only while the rule owns its surfaces. */
function isParallaxInUse(rule?: Rule): boolean {
  return Boolean(
    rule &&
      rule.trigger === 'parallax' &&
      rule.active &&
      hasParallaxTarget(rule),
  );
}

/**
 * Write the segmented choice back into the pair of screen image lists.
 * `both` mirrors the non-empty side so the rule actually drives both screens.
 */
function screensForTarget(
  rule: Rule | undefined,
  target: ScreenTarget,
): Rule['screens'] {
  const lock = rule?.screens.lock ?? [];
  const home = rule?.screens.home ?? [];

  if (target === 'lock') return { lock: [...lock], home: [] };
  if (target === 'home') return { lock: [], home: [...home] };
  if (lock.length === 0 && home.length > 0)
    return { lock: [...home], home: [...home] };
  if (home.length === 0 && lock.length > 0)
    return { lock: [...lock], home: [...lock] };
  return { lock: [...lock], home: [...home] };
}

/** `HH:MM` normalised to a real clock the picker can show (every minute). */
function normalizeTime(value: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return '08:00';
  const hour = Math.min(23, Math.max(0, Number(match[1])));
  const minute = Math.min(59, Math.max(0, Number(match[2])));
  return `${pad2(hour)}:${pad2(minute)}`;
}

/* ------------------------------------------------------------ validation ---- */

/** The interval field is 5 digits wide; one minute is the shortest interval. */
const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 99999;

/**
 * A battery threshold the tick can ever cross: `0` would read "below 0 %",
 * which never happens, and 100 is the top of the `BatteryManager` range.
 */
const MIN_BATTERY_THRESHOLD = 1;
const MAX_BATTERY_THRESHOLD = 100;

/** The stepper's number + unit as the persisted `config.minutes`. */
function intervalMinutesFrom(value: string, unit: IntervalUnit): number {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return unit === 'hour' ? parsed * 60 : parsed;
}

/** 240 → `每 4 小时`, 90 → `每 90 分钟` — the wording the native log uses. */
function intervalText(minutes: number, t: TFunction): string {
  if (!Number.isFinite(minutes) || minutes < MIN_INTERVAL_MINUTES) {
    return t('editor.interval.empty');
  }
  if (minutes < 60) return t('editor.interval.minutes', { minutes });
  const hours = minutes / 60;
  const shown = Number.isInteger(hours)
    ? String(hours)
    : String(Math.round(hours * 100) / 100);
  return t('editor.interval.hours', { hours: shown });
}

/** The whole percent the battery trigger previews, matching `batteryDueLabel`. */
function batteryPercentValue(value: string): number {
  const parsed = Number(value);
  const threshold = Number.isFinite(parsed) ? parsed : 20;
  return Math.min(100, Math.max(0, Math.round(threshold)));
}

/** The level the battery latch releases at (`threshold + 5`, clamped to 100). */
function batteryResetLevel(value: string): number {
  const parsed = Number(value);
  const threshold = Number.isFinite(parsed)
    ? Math.min(
        MAX_BATTERY_THRESHOLD,
        Math.max(MIN_BATTERY_THRESHOLD, Math.round(parsed)),
      )
    : 20;
  return Math.min(MAX_BATTERY_THRESHOLD, threshold + BATTERY_RESET_MARGIN);
}

type FieldProps = {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
};

/**
 * A labelled section of the form: a 12 / 600 text3 label, its control 6pt
 * below, and the hint / error 12pt below the control. The whole section gets
 * the shared 16pt top margin, so sections can be reordered without changing
 * the rhythm.
 */
function Field({ label, hint, error, children }: FieldProps) {
  return (
    <View style={styles.field}>
      <View style={styles.fieldHead}>
        <Text style={styles.fieldLabel}>{label}</Text>
        {children}
      </View>
      {hint || error ? (
        <View style={styles.fieldMeta}>
          {hint ? <Text style={styles.fieldHint}>{hint}</Text> : null}
          {error ? <Text style={styles.fieldError}>{error}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

export type RuleEditorSheetProps = {
  visible: boolean;
  /** Editing an existing rule; omitted = create a new one. */
  rule?: Rule;
  onClose: () => void;
};

export function RuleEditorSheet({
  visible,
  rule,
  onClose,
}: RuleEditorSheetProps) {
  const insets = useSafeAreaInsets();
  const t = useT();
  const addRule = useStore(state => state.addRule);
  const updateRule = useStore(state => state.updateRule);
  const deleteRule = useStore(state => state.deleteRule);
  const nameRef = useRef<React.ComponentRef<typeof TextInput>>(null);

  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<TriggerType>('daily');
  /** `HH:MM`, written by the time field's platform picker. */
  const [at, setAt] = useState('08:00');
  const [intervalValue, setIntervalValue] = useState('4');
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('hour');
  const [days, setDays] = useState<number[]>([0, 6]);
  const [threshold, setThreshold] = useState('20');
  const [ssid, setSsid] = useState('');
  const [btName, setBtName] = useState('');
  const [sunWhen, setSunWhen] = useState<SunWhen>('sunrise');
  const [target, setTarget] = useState<ScreenTarget>('both');
  const [active, setActive] = useState(true);
  const [focused, setFocused] = useState<string | null>(null);
  /** Which 使用当前… button is waiting on the device, or null. */
  const [filling, setFilling] = useState<'wifi' | 'bluetooth' | null>(null);
  /** A time picker is open: the sheet body must not scroll underneath it. */
  const [wheelTouching, setWheelTouching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Validation for the trigger-specific field, shown under it. */
  const [configError, setConfigError] = useState<string | null>(null);
  /** Validation of the interval stepper, shown under its own field. */
  const [timeError, setTimeError] = useState<string | null>(null);

  /* ---------------------------------------------------------- sheet motion */
  // The Modal is mounted while the panel animates out, so unmounting really
  // happens after the motion instead of cutting it off.
  const [mounted, setMounted] = useState(visible);
  // 0 = fully open, panelHeight = translateY(100%), i.e. just offscreen
  const sheetY = useRef(new Animated.Value(FALLBACK_TRAVEL)).current;
  const scrimOpacity = useRef(new Animated.Value(0)).current;
  /** 'closed' | 'opening' | 'open' | 'closing' — gates drags and races. */
  const phase = useRef<'closed' | 'opening' | 'open' | 'closing'>('closed');
  /** bumped on every phase change so stale animation callbacks are ignored. */
  const generation = useRef(0);
  /** measured panel height = the 100% behind the CSS translateY(100%). */
  const panelHeight = useRef(0);
  /** first open: hold the motion until onLayout knows the real height. */
  const awaitingLayout = useRef(false);
  /** last drag offset, so a dismissed drag can scale its exit duration. */
  const dragOffset = useRef(0);
  const mountedRef = useRef(mounted);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const stopMotion = useCallback(() => {
    sheetY.stopAnimation();
    scrimOpacity.stopAnimation();
  }, [scrimOpacity, sheetY]);

  /** .sheet--in + .scrim--in: the panel rises while the scrim fades in. */
  const playOpen = useCallback(() => {
    const token = ++generation.current;
    awaitingLayout.current = false;
    dragOffset.current = 0;
    stopMotion();
    const travel = panelHeight.current || FALLBACK_TRAVEL;
    sheetY.setValue(travel);
    scrimOpacity.setValue(0);
    phase.current = 'opening';
    Animated.timing(scrimOpacity, {
      toValue: 1,
      duration: SCRIM_MS,
      easing: SCRIM_EASE,
      useNativeDriver: true,
    }).start();
    Animated.timing(sheetY, {
      toValue: 0,
      duration: PANEL_MS,
      easing: PANEL_EASE,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && token === generation.current) phase.current = 'open';
    });
  }, [scrimOpacity, sheetY, stopMotion]);

  /** The reverse: panel back down and scrim back out. `done` only on success. */
  const playClose = useCallback(
    (done?: () => void, duration: number = PANEL_MS) => {
      const token = ++generation.current;
      awaitingLayout.current = false;
      stopMotion();
      phase.current = 'closing';
      const travel = panelHeight.current || FALLBACK_TRAVEL;
      Animated.parallel([
        Animated.timing(sheetY, {
          toValue: travel,
          duration,
          easing: PANEL_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(scrimOpacity, {
          toValue: 0,
          duration: SCRIM_MS,
          easing: SCRIM_EASE,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (!finished || token !== generation.current) return;
        phase.current = 'closed';
        done?.();
      });
    },
    [scrimOpacity, sheetY, stopMotion],
  );

  /** 弹回去: the drag stayed under the dismissal threshold. */
  const snapBack = useCallback(() => {
    const token = ++generation.current;
    dragOffset.current = 0;
    stopMotion();
    phase.current = 'opening';
    Animated.parallel([
      Animated.timing(sheetY, {
        toValue: 0,
        duration: 220,
        easing: PANEL_EASE,
        useNativeDriver: true,
      }),
      Animated.timing(scrimOpacity, {
        toValue: 1,
        duration: 200,
        easing: SCRIM_EASE,
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (finished && token === generation.current) phase.current = 'open';
    });
  }, [scrimOpacity, sheetY, stopMotion]);

  /** Every close ends here: unmount after the motion, then tell the parent. */
  const finishClose = useCallback(() => {
    mountedRef.current = false;
    setMounted(false);
    onCloseRef.current();
  }, []);

  /** User-initiated close; safe to call twice (scrim tap + close button). */
  const requestClose = useCallback(() => {
    if (phase.current === 'closing' || phase.current === 'closed') return;
    playClose(finishClose);
  }, [finishClose, playClose]);

  /** A swipe past the threshold dismisses like the buttons, just shorter. */
  const dismissByDrag = useCallback(() => {
    if (phase.current === 'closing' || phase.current === 'closed') return;
    const travel = panelHeight.current || FALLBACK_TRAVEL;
    const remaining = 1 - Math.min(dragOffset.current, travel) / travel;
    playClose(finishClose, Math.max(160, Math.round(PANEL_MS * remaining)));
  }, [finishClose, playClose]);

  // visible → mount and play the opening; hidden → reverse, then drop it.
  useEffect(() => {
    if (visible) {
      if (!mountedRef.current) {
        mountedRef.current = true;
        setMounted(true);
      }
      if (panelHeight.current > 0) {
        playOpen();
        return;
      }
      // First open: park the panel below the screen and wait for onLayout to
      // hand playOpen() the exact height, so it always travels a full 100%.
      generation.current += 1;
      awaitingLayout.current = true;
      stopMotion();
      sheetY.setValue(FALLBACK_TRAVEL);
      scrimOpacity.setValue(0);
      phase.current = 'opening';
      return;
    }
    if (!mountedRef.current) return;
    playClose(() => {
      mountedRef.current = false;
      setMounted(false);
    });
  }, [visible, playClose, playOpen, scrimOpacity, sheetY, stopMotion]);

  const handlePanelLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { height } = event.nativeEvent.layout;
      if (height <= 0) return;
      panelHeight.current = height;
      if (awaitingLayout.current) {
        awaitingLayout.current = false;
        playOpen();
      }
    },
    [playOpen],
  );

  // The handle: a downward drag follows the finger, then either snaps back or
  // dismisses. Only a settled sheet is draggable — while a native animation is
  // running its value cannot be read from JS, so grabbing it would jump.
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => phase.current === 'open',
        onMoveShouldSetPanResponder: (_event, gesture) =>
          phase.current === 'open' && gesture.dy > 2,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          dragOffset.current = 0;
          stopMotion();
        },
        onPanResponderMove: (_event, gesture) => {
          const travel = panelHeight.current || FALLBACK_TRAVEL;
          const dy = Math.max(0, Math.min(gesture.dy, travel));
          dragOffset.current = dy;
          sheetY.setValue(dy);
          scrimOpacity.setValue(1 - 0.5 * (dy / travel));
        },
        onPanResponderRelease: (_event, gesture) => {
          // a plain tap on the handle moves nothing: leave the sheet alone
          if (dragOffset.current === 0 && gesture.dy <= 0) return;
          if (gesture.dy > DISMISS_DY || gesture.vy > DISMISS_VY) {
            dismissByDrag();
          } else {
            snapBack();
          }
        },
        onPanResponderTerminate: () => snapBack(),
      }),
    [dismissByDrag, scrimOpacity, sheetY, snapBack, stopMotion],
  );

  // every open starts from the rule in the store (or blank for a new rule)
  useEffect(() => {
    if (!visible) return;
    const config = (rule?.config ?? {}) as Record<string, unknown>;
    // `unlock` is a real trigger again and opens as its own form. Unknown kinds
    // still degrade to daily.
    const rawTrigger = rule?.trigger as string | undefined;
    const storedTrigger: TriggerType = isTriggerType(rawTrigger)
      ? rawTrigger
      : 'daily';
    setName(rule?.name ?? '');
    setTrigger(storedTrigger);
    setAt(normalizeTime(typeof config.at === 'string' ? config.at : '08:00'));
    // The interval is kept in `config.minutes`; show it in the unit that fits
    // it best (240 → 4 小时, 90 → 90 分钟) and convert on every unit switch.
    const storedMinutes = Math.min(
      MAX_INTERVAL_MINUTES,
      Math.max(
        MIN_INTERVAL_MINUTES,
        Math.round(asNumber(config.minutes, DEFAULT_INTERVAL_MINUTES)),
      ),
    );
    if (storedMinutes % 60 === 0) {
      setIntervalUnit('hour');
      setIntervalValue(String(storedMinutes / 60));
    } else {
      setIntervalUnit('minute');
      setIntervalValue(String(storedMinutes));
    }
    // `days` only means something for a weekday rule (a required day set).
    // 陀螺仪壁纸 has no weekday config any more, so it starts on the 工作日 preset
    // like the other kinds and never reads `config.days`.
    setDays(
      storedTrigger === 'weekday'
        ? normalizeDays(config.days)
        : [...DEFAULT_WEEKDAY_DAYS],
    );
    setThreshold(
      String(rule ? batteryThresholdFor(rule) : asNumber(config.threshold, 20)),
    );
    setSsid(typeof config.ssid === 'string' ? config.ssid : '');
    setBtName(typeof config.name === 'string' ? config.name : '');
    setSunWhen(config.when === 'sunset' ? 'sunset' : 'sunrise');
    setTarget(
      storedTrigger === 'parallax'
        ? parallaxTargetFromRule(rule)
        : targetFromRule(rule),
    );
    setActive(
      storedTrigger === 'parallax'
        ? Boolean(rule?.active && hasParallaxTarget(rule))
        : rule?.active ?? true,
    );
    setFocused(null);
    setFilling(null);
    setWheelTouching(false);
    setError(null);
    setConfigError(null);
    setTimeError(null);
  }, [visible, rule]);

  const toggleDay = (day: number) => {
    setConfigError(null);
    setDays(prev =>
      prev.includes(day) ? prev.filter(item => item !== day) : [...prev, day],
    );
  };

  /** 工作日 / 周末 / 每天: replace the whole day set at once. */
  const applyDayPreset = (presetDays: number[]) => {
    setConfigError(null);
    setDays([...presetDays]);
  };

  /** Switching kind keeps the shared fields but seeds the weekday chips. */
  const selectTrigger = (type: TriggerType) => {
    setTrigger(type);
    setConfigError(null);
    setTimeError(null);
    // a time field can disappear with the previous trigger, so drop its lock
    setWheelTouching(false);
    if (type === 'weekday' && days.length === 0) {
      setDays([...DEFAULT_WEEKDAY_DAYS]);
    }
    if (type === 'parallax') {
      // Enabling is implicit: a parallax rule only becomes live when the
      // detail page's 设为壁纸 bubble writes config.target.
      setActive(
        Boolean(
          rule &&
            rule.trigger === 'parallax' &&
            rule.active &&
            hasParallaxTarget(rule),
        ),
      );
      setTarget(
        rule?.trigger === 'parallax' ? parallaxTargetFromRule(rule) : 'both',
      );
    } else if (trigger === 'parallax') {
      // Leaving the parallax form restores the normal rule's own switch state.
      setActive(rule ? rule.active : true);
      setTarget(rule ? targetFromRule(rule) : 'both');
    }
  };

  /* ------------------------------------------------------------- interval */

  const intervalMinutes = intervalMinutesFrom(intervalValue, intervalUnit);
  const intervalHint =
    intervalMinutes > 0
      ? intervalUnit === 'hour'
        ? t('editor.hint.intervalStored', { minutes: intervalMinutes })
        : t('editor.hint.intervalMin')
      : t('editor.hint.intervalRequired');

  /** 分钟 ⇄ 小时: convert the number so "4 小时" and "240" stay the same rule. */
  const switchIntervalUnit = (next: IntervalUnit) => {
    if (next === intervalUnit) return;
    setTimeError(null);
    const minutes = intervalMinutes;
    if (next === 'hour') {
      setIntervalValue(String(Math.max(1, Math.round(minutes / 60))));
    } else {
      setIntervalValue(String(Math.max(1, minutes)));
    }
    setIntervalUnit(next);
  };

  /** The ± stepper; the middle field stays editable for a precise number. */
  const nudgeInterval = (delta: number) => {
    setTimeError(null);
    const parsed = Math.round(Number(intervalValue));
    const base =
      Number.isFinite(parsed) && parsed > 0 ? parsed : intervalUnit === 'hour' ? 1 : 5;
    setIntervalValue(String(Math.max(1, base + delta)));
  };

  /* ----------------------------------------------------- current SSID / BT */

  const fillCurrentName = useCallback(
    async (kind: 'wifi' | 'bluetooth') => {
      if (filling) return;
      setFilling(kind);
      setConfigError(null);
      const current = await readDeviceName(kind);
      setFilling(null);
      if (!current) {
        setConfigError(
          kind === 'wifi'
            ? t('editor.error.wifiUnreadable')
            : t('editor.error.bluetoothUnreadable'),
        );
        return;
      }
      if (kind === 'wifi') setSsid(current);
      else setBtName(current);
    },
    [filling, t],
  );

  /* -------------------------------------------------------------- pickers */

  const wheelUnlock = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Lock the sheet body's scroll while a time picker is up, so nothing scrolls
   * underneath the dialog. The timeout is the safety net for a close event the
   * platform may swallow.
   */
  const handleWheelInteraction = useCallback((touching: boolean) => {
    if (wheelUnlock.current) {
      clearTimeout(wheelUnlock.current);
      wheelUnlock.current = null;
    }
    setWheelTouching(touching);
    if (touching) {
      wheelUnlock.current = setTimeout(() => setWheelTouching(false), 3000);
    }
  }, []);

  useEffect(
    () => () => {
      if (wheelUnlock.current) clearTimeout(wheelUnlock.current);
    },
    [],
  );

  /* ------------------------------------------------------------------ save */

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('editor.error.nameRequired'));
      nameRef.current?.focus();
      return;
    }
    // One validation pass for the whole trigger config: what is saved must be
    // exactly what the native evaluator reads, so nothing here is silently
    // coerced into a value the user did not pick.
    setError(null);
    setConfigError(null);
    setTimeError(null);

    const config: Record<string, unknown> = {};
    if (trigger === 'daily') {
      config.at = normalizeTime(at);
    } else if (trigger === 'interval') {
      if (
        intervalMinutes < MIN_INTERVAL_MINUTES ||
        intervalMinutes > MAX_INTERVAL_MINUTES
      ) {
        setTimeError(
          t('editor.error.interval', {
            min: MIN_INTERVAL_MINUTES,
            max: MAX_INTERVAL_MINUTES,
          }),
        );
        return;
      }
      config.minutes = intervalMinutes;
    } else if (trigger === 'weekday') {
      if (days.length === 0) {
        setConfigError(t('editor.error.weekdayRequired'));
        return;
      }
      // native/rules.ts schedules weekday alarms from `at` + `days`
      config.at = normalizeTime(at);
      config.days = [...days].sort((left, right) => left - right);
    } else if (trigger === 'battery') {
      const parsed = Number(threshold);
      // 1…100 whole percent — the range the native tick evaluates. `0` would mean
      // "below 0 %", i.e. never, so it is rejected instead of being saved as a
      // rule that can never fire.
      if (
        !Number.isFinite(parsed) ||
        parsed < MIN_BATTERY_THRESHOLD ||
        parsed > MAX_BATTERY_THRESHOLD
      ) {
        setConfigError(
          t('editor.error.battery', {
            min: MIN_BATTERY_THRESHOLD,
            max: MAX_BATTERY_THRESHOLD,
          }),
        );
        return;
      }
      config.threshold = Math.round(parsed);
    } else if (trigger === 'wifi') {
      const network = ssid.trim();
      if (!network) {
        setConfigError(t('editor.error.wifiRequired'));
        return;
      }
      if (network.length > 32) {
        setConfigError(t('editor.error.wifiTooLong'));
        return;
      }
      config.ssid = network;
    } else if (trigger === 'bluetooth') {
      const device = btName.trim();
      if (!device) {
        setConfigError(t('editor.error.bluetoothRequired'));
        return;
      }
      if (device.length > 32) {
        setConfigError(t('editor.error.bluetoothTooLong'));
        return;
      }
      // `config.name` matches the WebView editor's bluetooth field.
      config.name = device;
    } else if (trigger === 'parallax') {
      // 陀螺仪壁纸 is event driven: no `at`, no `days`, no other clock config.
      // `config.target` is the surface choice the detail page's 设为壁纸 bubble
      // writes; keep it when the rule is edited here.
      config.target = target;
    } else if (trigger === 'sunrise') {
      config.when = sunWhen;
    }
    // screen fires on its own: its config stays an empty object

    const screens =
      trigger === 'parallax'
        ? {
            lock: [...(rule?.screens.lock ?? [])],
            home: [...(rule?.screens.home ?? [])],
          }
        : screensForTarget(rule, target);
    const nextTrigger = toRuleTrigger(trigger);

    let savedId: string;
    if (rule) {
      updateRule(rule.id, {
        name: trimmed,
        trigger: nextTrigger,
        config,
        screens,
        active,
      });
      savedId = rule.id;
    } else {
      savedId = addRule({
        name: trimmed,
        trigger: nextTrigger,
        config,
        screens,
        order: { lock: 'sequence', home: 'sequence' },
        active,
      }).id;
    }

    // The parallax wallpaper owns every surface it uses, so it wins over the
    // other rules; a normal rule saved active releases that ownership again.
    const state = useStore.getState();
    if (trigger === 'parallax' && active) {
      state.rules.forEach(item => {
        if (item.id !== savedId && item.active) {
          state.setRuleActive(item.id, false);
        }
      });
    } else if (trigger !== 'parallax' && active) {
      state.rules.forEach(item => {
        if (item.id !== savedId && item.trigger === 'parallax' && item.active) {
          state.setRuleActive(item.id, false);
        }
      });
    }
    // animate the panel out first; `onClose` fires when the motion ends
    requestClose();
  };

  /* ---------------------------------------------------------------- delete */

  /** 删除规则: confirm first, then hand the id to the store and slide away. */
  const confirmDelete = useCallback(() => {
    if (!rule) return;
    const label =
      name.trim() || rule.name.trim() || t('editor.delete.defaultName');
    Alert.alert(
      t('editor.delete.title'),
      t('editor.delete.message', { name: label }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'),
          style: 'destructive',
          onPress: () => {
            deleteRule(rule.id);
            requestClose();
          },
        },
      ],
    );
  }, [deleteRule, name, requestClose, rule, t]);

  /**
   * 下次触发 — one plain sentence for **every** trigger kind, previewed from the
   * values in this form before anything is saved.
   *
   * It deliberately mirrors the native `nextDue` log line (`sampleTrigger` in
   * RuleRunner.kt) and `nextDueLabel()` in src/store/ruleEngine.ts: the editor
   * must say what the background engine will really do — the battery latch with
   * its +5 % reset, the Wi-Fi connection rather than a clock, the solar event
   * rather than 06:30, and "not on a clock" for the broadcast triggers.
   */
  const dueText = ((): string => {
    switch (trigger) {
      case 'daily':
        return t('editor.next.daily', { time: at });
      case 'weekday': {
        if (days.length === 0) return t('editor.next.weekdayNone');
        const when =
          days.length === 7
            ? t('rule.everyDay')
            : `${t('rule.weekdayPrefix')}${[...days]
                .sort((left, right) => left - right)
                .map(day => t(`rule.weekdayShort.${day}`))
                .join(t('rule.weekdayJoin'))}`;
        return t('editor.next.weekday', { days: when, time: at });
      }
      case 'interval':
        if (intervalMinutes < MIN_INTERVAL_MINUTES) {
          return t('editor.next.intervalEmpty');
        }
        return t('editor.next.interval', {
          interval: intervalText(intervalMinutes, t),
        });
      case 'battery':
        return t('editor.next.battery', {
          interval: t('editor.next.batteryAt', {
            percent: batteryPercentValue(threshold),
          }),
          reset: batteryResetLevel(threshold),
        });
      case 'wifi': {
        const network = ssid.trim();
        return t('editor.next.wifi', {
          interval: network
            ? t('editor.next.wifiAt', { ssid: network })
            : t('editor.next.wifiAtGeneric'),
        });
      }
      case 'bluetooth': {
        const device = btName.trim();
        return device
          ? t('editor.next.bluetoothNamed', { name: device })
          : t('editor.next.bluetooth');
      }
      case 'sunrise':
        return t('editor.next.sunrise', {
          event:
            sunWhen === 'sunset'
              ? t('editor.sun.sunset')
              : t('editor.sun.sunrise'),
        });
      case 'parallax':
        return t('editor.next.parallax');
      case 'unlock':
        return t('editor.next.unlock');
      case 'screen':
        return t('editor.next.screenOff');
      default:
        return t('editor.next.screenOff');
    }
  })();

  const renderConfigFields = () => {
    if (trigger === 'daily') {
      return (
        <Field
          label={t('editor.field.time')}
          hint={t('editor.hint.dailyTime')}
          error={timeError ?? undefined}
        >
          <TimeWheel
            value={at}
            onChange={setAt}
            label={t('editor.trigger.daily')}
            onInteractionChange={handleWheelInteraction}
          />
        </Field>
      );
    }

    if (trigger === 'interval') {
      return (
        <Field
          label={t('editor.field.interval')}
          hint={intervalHint}
          error={timeError ?? undefined}
        >
          <View style={styles.intervalRow}>
            <View style={styles.stepper}>
              <Pressable
                style={({ pressed }) => [
                  styles.stepBtn,
                  pressed && styles.stepBtnPressed,
                ]}
                onPress={() => nudgeInterval(-1)}
                accessibilityRole="button"
                accessibilityLabel={t('editor.a11y.decreaseInterval')}
              >
                <Text style={styles.stepGlyph}>−</Text>
              </Pressable>
              <TextInput
                value={intervalValue}
                onChangeText={value => {
                  setIntervalValue(value.replace(/\D/g, '').slice(0, 5));
                  if (timeError) setTimeError(null);
                }}
                placeholder={intervalUnit === 'hour' ? '4' : '240'}
                placeholderTextColor={colors.text3}
                style={styles.stepInput}
                keyboardType="number-pad"
                maxLength={5}
                selectionColor={colors.accent}
                accessibilityLabel={t('editor.a11y.intervalValue')}
              />
              <Pressable
                style={({ pressed }) => [
                  styles.stepBtn,
                  pressed && styles.stepBtnPressed,
                ]}
                onPress={() => nudgeInterval(1)}
                accessibilityRole="button"
                accessibilityLabel={t('editor.a11y.increaseInterval')}
              >
                <Text style={styles.stepGlyph}>+</Text>
              </Pressable>
            </View>
            <View style={styles.unitSegmented}>
              {INTERVAL_UNITS.map(item => {
                const on = intervalUnit === item.value;
                return (
                  <Pressable
                    key={item.value}
                    style={[styles.unitSegment, on && styles.unitSegmentOn]}
                    onPress={() => switchIntervalUnit(item.value)}
                    accessibilityRole="button"
                    accessibilityLabel={t(item.labelKey)}
                    accessibilityState={{ selected: on }}
                  >
                    <Text style={[styles.unitText, on && styles.unitTextOn]}>
                      {t(item.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </Field>
      );
    }

    if (trigger === 'weekday') {
      // 工作日切换: presets + day chips + the clock time the switch happens at
      return (
        <>
          <Field
            label={t('editor.field.weekdayTime')}
            hint={t('editor.hint.weekdayTime')}
            error={timeError ?? undefined}
          >
            <TimeWheel
              value={at}
              onChange={setAt}
              label={t('editor.trigger.weekday')}
              onInteractionChange={handleWheelInteraction}
            />
          </Field>

          <Field
            label={t('editor.field.activeWeekdays')}
            error={configError ?? undefined}
          >
            <View style={styles.segmented}>
              {WEEKDAY_PRESETS.map(preset => {
                const on = sameDays(days, preset.days);
                return (
                  <Pressable
                    key={preset.labelKey}
                    style={[styles.segment, on && styles.segmentOn]}
                    onPress={() => applyDayPreset(preset.days)}
                    accessibilityRole="button"
                    accessibilityLabel={t(preset.labelKey)}
                    accessibilityState={{ selected: on }}
                  >
                    <Text
                      style={[styles.segmentText, on && styles.segmentTextOn]}
                    >
                      {t(preset.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.dayRow}>
              {WEEKDAY_ORDER.map(day => {
                const on = days.includes(day);
                return (
                  <Pressable
                    key={day}
                    style={({ pressed }) => [
                      styles.day,
                      on && styles.dayOn,
                      pressed && styles.pressed,
                    ]}
                    onPress={() => toggleDay(day)}
                    accessibilityRole="button"
                    accessibilityLabel={t('editor.a11y.weekday', {
                      day: t(`rule.weekdayShort.${day}`),
                    })}
                    accessibilityState={{ selected: on }}
                  >
                    <Text style={[styles.dayText, on && styles.dayTextOn]}>
                      {t(`rule.weekdayShort.${day}`)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Field>
        </>
      );
    }

    if (trigger === 'battery') {
      return (
        <Field
          label={t('editor.field.battery')}
          hint={t('editor.hint.battery', {
            reset: batteryResetLevel(threshold),
          })}
          error={configError ?? undefined}
        >
          <TextInput
            value={threshold}
            onChangeText={value => {
              setThreshold(value.replace(/\D/g, '').slice(0, 3));
              if (configError) setConfigError(null);
            }}
            placeholder="20"
            placeholderTextColor={colors.text3}
            style={[
              styles.input,
              focused === 'threshold' && styles.inputFocused,
            ]}
            onFocus={() => setFocused('threshold')}
            onBlur={() => setFocused(null)}
            keyboardType="number-pad"
            maxLength={3}
            selectionColor={colors.accent}
          />
        </Field>
      );
    }

    if (trigger === 'wifi') {
      return (
        <Field
          label={t('editor.field.wifi')}
          hint={t('editor.hint.wifi')}
          error={configError ?? undefined}
        >
          <TextInput
            value={ssid}
            onChangeText={value => {
              setSsid(value);
              if (configError) setConfigError(null);
            }}
            placeholder={t('editor.placeholder.wifi')}
            placeholderTextColor={colors.text3}
            style={[styles.input, focused === 'ssid' && styles.inputFocused]}
            onFocus={() => setFocused('ssid')}
            onBlur={() => setFocused(null)}
            maxLength={32}
            autoCapitalize="none"
            autoCorrect={false}
            selectionColor={colors.accent}
          />
          <Pressable
            style={({ pressed }) => [
              styles.fillBtn,
              pressed && styles.fillBtnPressed,
            ]}
            onPress={() => fillCurrentName('wifi')}
            disabled={filling !== null}
            accessibilityRole="button"
            accessibilityLabel={t('editor.button.useCurrentWifi')}
            accessibilityState={{ disabled: filling !== null }}
          >
            <Text style={styles.fillBtnText}>
              {filling === 'wifi'
                ? t('editor.button.reading')
                : t('editor.button.useCurrentWifi')}
            </Text>
          </Pressable>
        </Field>
      );
    }

    if (trigger === 'bluetooth') {
      return (
        <Field
          label={t('editor.field.bluetooth')}
          hint={t('editor.hint.bluetooth')}
          error={configError ?? undefined}
        >
          <TextInput
            value={btName}
            onChangeText={value => {
              setBtName(value);
              if (configError) setConfigError(null);
            }}
            placeholder={t('editor.placeholder.bluetooth')}
            placeholderTextColor={colors.text3}
            style={[styles.input, focused === 'btName' && styles.inputFocused]}
            onFocus={() => setFocused('btName')}
            onBlur={() => setFocused(null)}
            maxLength={32}
            autoCapitalize="none"
            autoCorrect={false}
            selectionColor={colors.accent}
          />
          <Pressable
            style={({ pressed }) => [
              styles.fillBtn,
              pressed && styles.fillBtnPressed,
            ]}
            onPress={() => fillCurrentName('bluetooth')}
            disabled={filling !== null}
            accessibilityRole="button"
            accessibilityLabel={t('editor.button.useCurrentBluetooth')}
            accessibilityState={{ disabled: filling !== null }}
          >
            <Text style={styles.fillBtnText}>
              {filling === 'bluetooth'
                ? t('editor.button.reading')
                : t('editor.button.useCurrentBluetooth')}
            </Text>
          </Pressable>
        </Field>
      );
    }

    if (trigger === 'sunrise') {
      return (
        <Field
          label={t('editor.field.sunEvent')}
          hint={t('editor.hint.sunrise', {
            event:
              sunWhen === 'sunset'
                ? t('editor.sun.sunset')
                : t('editor.sun.sunrise'),
          })}
        >
          <View style={styles.segmented}>
            {SUN_WHENS.map(item => {
              const on = sunWhen === item.value;
              return (
                <Pressable
                  key={item.value}
                  style={[styles.segment, on && styles.segmentOn]}
                  onPress={() => setSunWhen(item.value)}
                  accessibilityRole="button"
                  accessibilityLabel={t(item.labelKey)}
                  accessibilityState={{ selected: on }}
                >
                  <Text style={styles.segmentText}>
                    {t(item.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Field>
      );
    }

    if (trigger === 'parallax') {
      // 陀螺仪壁纸 has no time / weekday config: it applies the stack saved on the
      // 陀螺仪壁纸 page and keeps it. Deliberately no TimeWheel / day chips here.
      return <Text style={styles.desc}>{t('editor.hint.parallax')}</Text>;
    }

    // screen fires on its own; the reference shows no config for it
    return (
      <Text style={styles.desc}>{t('editor.hint.screen')}</Text>
    );
  };

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const parallaxStateKey = isParallaxInUse(rule)
    ? 'parallax.stateActive'
    : 'parallax.stateUnset';

  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={requestClose}
    >
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={requestClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.close')}
          />
        </Animated.View>

        <Animated.View
          style={[styles.sheet, { transform: [{ translateY: sheetY }] }]}
          onLayout={handlePanelLayout}
        >
          <View
            style={styles.handleArea}
            hitSlop={HANDLE_HIT_SLOP}
            {...panResponder.panHandlers}
          >
            <View style={styles.handle} />
          </View>

          <View style={styles.head}>
            <Text style={styles.title}>
              {rule ? t('editor.titleEdit') : t('editor.titleNew')}
            </Text>
            <Pressable
              style={({ pressed }) => [
                styles.close,
                pressed && styles.closePressed,
              ]}
              onPress={requestClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              hitSlop={4}
            >
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </Pressable>
          </View>

          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.body}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            nestedScrollEnabled
            scrollEnabled={!wheelTouching}
          >
            <Field label={t('editor.nameLabel')} error={error ?? undefined}>
              <TextInput
                ref={nameRef}
                value={name}
                onChangeText={value => {
                  setName(value);
                  if (error) setError(null);
                }}
                placeholder={t('editor.namePlaceholder')}
                placeholderTextColor={colors.text3}
                style={[
                  styles.input,
                  focused === 'name' && styles.inputFocused,
                ]}
                onFocus={() => setFocused('name')}
                onBlur={() => setFocused(null)}
                maxLength={40}
                autoCorrect={false}
                selectionColor={colors.accent}
              />
            </Field>

            <Field label={t('editor.triggerLabel')}>
              <View style={styles.triggerGrid}>
                {TRIGGERS.map(item => {
                  const on = trigger === item.type;
                  return (
                    <Pressable
                      key={item.type}
                      style={({ pressed }) => [
                        styles.triggerOption,
                        on && styles.triggerOptionOn,
                        pressed && styles.pressed,
                      ]}
                      onPress={() => selectTrigger(item.type)}
                      accessibilityRole="button"
                      accessibilityLabel={t(item.labelKey)}
                      accessibilityState={{ selected: on }}
                    >
                      <Icon
                        name={item.icon}
                        size={18}
                        color={on ? colors.accent : colors.text2}
                      />
                      <Text
                        style={[
                          styles.triggerLabel,
                          on && styles.triggerLabelOn,
                        ]}
                        numberOfLines={2}
                      >
                        {t(item.labelKey)}
                      </Text>
                      {item.type === 'parallax' ? (
                        <Text
                          style={[
                            styles.triggerState,
                            on && styles.triggerLabelOn,
                          ]}
                          numberOfLines={1}
                        >
                          {t(parallaxStateKey)}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                {/* pads the final row so the 3 columns keep their spacing */}
                {Array.from({ length: TRIGGER_SLOTS - TRIGGERS.length }).map(
                  (_, index) => (
                    <View
                      key={`trigger-slot-${index}`}
                      style={styles.triggerSpacer}
                    />
                  ),
                )}
              </View>
            </Field>

            {renderConfigFields()}

            {/* 下次触发 — live, plain-words description of the next fire */}
            <View style={styles.nextCard}>
              <Text style={styles.nextCardLabel}>{t('editor.nextLabel')}</Text>
              <Text style={styles.nextCardText}>{dueText}</Text>
            </View>

            {trigger === 'parallax' ? null : (
              <Field label={t('editor.screensLabel')}>
                <View style={styles.segmented}>
                  {SCREEN_TARGETS.map(item => {
                    const on = target === item.value;
                    return (
                      <Pressable
                        key={item.value}
                        style={[styles.segment, on && styles.segmentOn]}
                        onPress={() => setTarget(item.value)}
                        accessibilityRole="button"
                        accessibilityLabel={t(item.labelKey)}
                        accessibilityState={{ selected: on }}
                      >
                        <Text
                          style={[
                            styles.segmentText,
                            on && styles.segmentTextOn,
                          ]}
                        >
                          {t(item.labelKey)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </Field>
            )}

            {/* 陀螺仪壁纸 ignores the image lists: it applies the saved stack. */}
            {trigger === 'parallax' ? null : (
              <Text style={styles.desc}>{t('editor.hint.screens')}</Text>
            )}

            {trigger === 'parallax' ? (
              <View style={styles.group}>
                <View style={styles.row}>
                  <View style={styles.rowIcon}>
                    <Icon name="cellphone" size={22} color={colors.text} />
                  </View>
                  <View style={styles.surfaceCopy}>
                    <Text style={styles.surfaceLabel}>
                      {t(`parallax.target.${target}`)}
                    </Text>
                    <Text style={styles.surfaceState}>
                      {t(parallaxStateKey)}
                    </Text>
                  </View>
                </View>
              </View>
            ) : (
              <View style={styles.group}>
                <Pressable
                  style={({ pressed }) => [
                    styles.row,
                    pressed && styles.rowPressed,
                  ]}
                  onPress={() => setActive(value => !value)}
                  accessibilityRole="switch"
                  accessibilityLabel={t('editor.enableLabel')}
                  accessibilityState={{ checked: active }}
                >
                  <View style={styles.rowIcon}>
                    <Icon name="sparkles" size={22} color={colors.text} />
                  </View>
                  <Text style={styles.rowLabel}>{t('editor.enableLabel')}</Text>
                  <View style={[styles.switch, active && styles.switchOn]}>
                    <View style={[styles.knob, active && styles.knobOn]} />
                  </View>
                </Pressable>
              </View>
            )}

            {/* 删除规则 — editing only; removed from the DOM for a new rule */}
            {rule ? (
              <Pressable
                style={({ pressed }) => [
                  styles.deleteBtn,
                  pressed && styles.deletePressed,
                ]}
                onPress={confirmDelete}
                accessibilityRole="button"
                accessibilityLabel={t('editor.button.deleteRule')}
              >
                <Text style={styles.deleteText}>
                  {t('editor.button.deleteRule')}
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>

          <View style={[styles.foot, { paddingBottom: safeBottom + 8 }]}>
            <Pressable
              style={({ pressed }) => [
                styles.btn,
                styles.btnPrimary,
                pressed && styles.btnPressed,
              ]}
              onPress={handleSave}
              accessibilityRole="button"
              accessibilityLabel={t('common.save')}
            >
              <Text style={styles.btnText}>{t('common.save')}</Text>
            </Pressable>
          </View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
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

  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.22)',
    marginTop: 9,
    alignSelf: 'center',
  },
  // transparent grab area around the 4px handle; adds no height to the layout
  handleArea: {
    alignSelf: 'stretch',
    alignItems: 'center',
  },

  head: {
    paddingTop: 14,
    paddingHorizontal: GUTTER,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  close: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closePressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  closeGlyph: { transform: [{ rotate: '45deg' }] },

  bodyScroll: { flexShrink: 1 },
  body: {
    // the first section's own 16pt margin completes the 20pt gutter under the
    // head; everything below is one shared 20pt left / right gutter
    paddingTop: BODY_TOP_PAD,
    paddingHorizontal: GUTTER,
    paddingBottom: GUTTER + BODY_SAFE_BOTTOM,
  },

  /* .field --------------------------------------------------------------- */
  // every section starts 16pt below the previous one
  field: { marginTop: SECTION_GAP },
  // label and control are 6pt apart; the hint 12pt below the control
  fieldHead: { gap: 6 },
  fieldMeta: { marginTop: HINT_GAP, gap: 6 },
  fieldLabel: {
    color: colors.text3,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  fieldHint: { color: colors.text3, fontSize: 11 },
  fieldError: { color: DELETE_RED, fontSize: 11 },
  input: {
    height: CONTROL_HEIGHT,
    paddingHorizontal: 14,
    paddingVertical: 0,
    borderRadius: CONTROL_RADIUS,
    borderWidth: 1,
    borderColor: 'transparent',
    backgroundColor: colors.surface2,
    color: colors.text,
    fontSize: 15,
  },
  inputFocused: {
    borderColor: colors.accent,
    backgroundColor: colors.surface3,
  },

  /* 使用当前 Wi-Fi / 使用当前蓝牙 --------------------------------------- */
  // same width as the input above it (the field stretches its children), 46
  // high, radius 12, surface-2 — a secondary action, not a primary button
  fillBtn: {
    height: CONTROL_HEIGHT,
    borderRadius: CONTROL_RADIUS,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fillBtnPressed: { backgroundColor: colors.surface3 },
  fillBtnText: { color: colors.text2, fontSize: 13, fontWeight: '600' },

  /* .trigger-grid -------------------------------------------------------- */
  /**
   * 3 tiles per row, wrapped. `space-between` plus the padded final row keeps the
   * columns aligned without measuring the sheet width.
   */
  triggerGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    rowGap: 8,
  },
  triggerOption: {
    width: '31%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    paddingHorizontal: 2,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'transparent',
    backgroundColor: colors.surface2,
  },
  triggerSpacer: { width: '31%' },
  triggerOptionOn: {
    backgroundColor: 'rgba(255,0,104,0.16)',
    borderColor: colors.accent,
  },
  triggerLabel: {
    color: colors.text2,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    textAlign: 'center',
  },
  triggerLabelOn: { color: colors.accent },
  triggerState: {
    color: colors.text3,
    fontSize: 9,
    lineHeight: 11,
    fontWeight: '600',
    textAlign: 'center',
  },

  /* .day-row ------------------------------------------------------------- */
  dayRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  day: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayOn: { backgroundColor: colors.accent },
  dayText: { color: colors.text2, fontSize: 13, fontWeight: '700' },
  dayTextOn: { color: '#FFFFFF' },

  /* .segmented ----------------------------------------------------------- */
  segmented: {
    flexDirection: 'row',
    height: CONTROL_HEIGHT,
    padding: 3,
    gap: 3,
    borderRadius: CONTROL_RADIUS,
    backgroundColor: colors.surface2,
  },
  segment: {
    flex: 1,
    height: CONTROL_HEIGHT - 6,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentOn: { backgroundColor: colors.surface3 },
  segmentText: { color: colors.text2, fontSize: 13, fontWeight: '600' },
  segmentTextOn: { color: colors.text },

  pressed: { transform: [{ scale: 0.97 }] },

  // a plain-text section (unlock / screen config, the "add images" note) still
  // follows the same 16pt section rhythm as a Field
  desc: {
    marginTop: SECTION_GAP,
    color: colors.text2,
    fontSize: 12,
    lineHeight: 18,
  },

  /* interval stepper + 分钟 / 小时 --------------------------------------- */
  intervalRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  stepper: {
    flex: 1,
    height: CONTROL_HEIGHT,
    borderRadius: CONTROL_RADIUS,
    backgroundColor: colors.surface2,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
  },
  stepBtn: {
    width: CONTROL_HEIGHT,
    height: CONTROL_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnPressed: { backgroundColor: colors.surface3 },
  stepGlyph: {
    color: colors.text,
    fontSize: 20,
    fontWeight: '600',
    lineHeight: 24,
  },
  stepInput: {
    flex: 1,
    height: CONTROL_HEIGHT,
    paddingVertical: 0,
    color: colors.text,
    fontSize: 17,
    fontWeight: '600',
    textAlign: 'center',
  },
  unitSegmented: {
    flexDirection: 'row',
    height: CONTROL_HEIGHT,
    padding: 3,
    gap: 3,
    borderRadius: CONTROL_RADIUS,
    backgroundColor: colors.surface2,
  },
  unitSegment: {
    width: 44,
    height: CONTROL_HEIGHT - 6,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unitSegmentOn: { backgroundColor: colors.surface3 },
  unitText: { color: colors.text2, fontSize: 13, fontWeight: '600' },
  unitTextOn: { color: colors.text },

  /* 下次触发 -------------------------------------------------------------- */
  nextCard: {
    marginTop: SECTION_GAP,
    backgroundColor: NEXT_CARD_BG,
    borderRadius: CONTROL_RADIUS,
    padding: 12,
    gap: 4,
  },
  nextCardLabel: {
    color: colors.text3,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  nextCardText: { color: colors.text3, fontSize: 12, lineHeight: 18 },

  /* 删除规则 -------------------------------------------------------------- */
  // last row of the body: same 46 / 12 control rhythm as every other control
  deleteBtn: {
    marginTop: SECTION_GAP,
    height: CONTROL_HEIGHT,
    borderRadius: CONTROL_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deletePressed: { backgroundColor: 'rgba(255,93,93,0.10)' },
  deleteText: { color: DELETE_RED, fontSize: 15, fontWeight: '700' },

  /* .list-group / .list-row / .switch ------------------------------------ */
  group: {
    marginTop: SECTION_GAP,
    backgroundColor: colors.surface2,
    borderRadius: radius.lg,
    overflow: 'hidden',
  },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowPressed: { backgroundColor: 'rgba(255,255,255,0.04)' },
  rowIcon: {
    width: 21,
    height: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  surfaceCopy: { flex: 1, gap: 2 },
  surfaceLabel: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  surfaceState: { color: colors.text3, fontSize: 12, lineHeight: 16 },
  switch: {
    width: 44,
    height: 27,
    borderRadius: 999,
    backgroundColor: colors.surface3,
    flexShrink: 0,
  },
  switchOn: { backgroundColor: colors.accent },
  knob: {
    position: 'absolute',
    top: 3,
    left: 3,
    width: 21,
    height: 21,
    borderRadius: 10.5,
    backgroundColor: '#FFFFFF',
  },
  knobOn: { transform: [{ translateX: 17 }] },

  /* .sheet__foot / .btn --------------------------------------------------- */
  foot: {
    paddingTop: 12,
    paddingHorizontal: GUTTER,
    flexDirection: 'row',
    gap: 10,
  },
  btn: {
    flex: 1,
    height: CONTROL_HEIGHT,
    paddingHorizontal: GUTTER,
    borderRadius: CONTROL_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimary: { backgroundColor: colors.accent },
  btnPressed: { transform: [{ scale: 0.97 }] },
  btnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
});
