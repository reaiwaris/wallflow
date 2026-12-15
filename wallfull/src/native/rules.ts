import { NativeModules, Platform } from 'react-native';

import {
  isRunnable,
  nextSolarFireAt,
  planForRule,
  triggerOf,
  type Coordinates,
  type RuleTrigger,
} from '../store/ruleEngine';
import {
  useStore,
  type PlayMode,
  type Rule,
  type Wallpaper,
} from '../store/state';
import { readSavedFraming, type WallpaperFraming } from './wallpaper';

/**
 * JS half of the Android background scheduler.
 *
 * The foreground scheduler can only advance a rule while the app is alive, so
 * every active rule is also handed to the native `WallpaperModule.syncRules`
 * bridge. Android persists the plan in SharedPreferences and an AlarmManager
 * alarm fires `RuleAlarmReceiver`, which rotates the images on its own — even
 * with the app killed.
 *
 * The payload is the whole rule set, not a diff: `syncRules` cancels any rule
 * that is missing from it, which is how deleting or disabling a rule stops its
 * alarm.
 *
 * The payload deliberately carries **no rotation state**: the cursor, the
 * shuffle bag and the id that was applied last are the native runner's, kept in
 * `wallflow_rotation` SharedPreferences keyed by rule id + screen. A sync only
 * rewrites the id list and the timing; the native side re-aligns its cursor with
 * the new list (continuing after the image it applied last, clamping otherwise)
 * and never resets it. That is what keeps the next switch after a force-stop —
 * or after the cancel + re-add every app start performs — on the next image
 * instead of back at the first one.
 */

type RuleModule = {
  syncRules?: (json: string) => Promise<boolean>;
  cancelRule?: (ruleId: string) => Promise<boolean>;
  hasExactAlarmPermission?: () => Promise<boolean>;
  /**
   * `WallflowService` start / stop. Optional on purpose: a module that predates
   * the keeper must not crash the scheduler, and every call site guards before
   * touching them.
   */
  startService?: () => Promise<unknown>;
  stopService?: () => Promise<unknown>;
  /** Android 12+'s `AlarmManager.canScheduleExactAlarms()`. */
  canScheduleExactAlarms?: () => Promise<boolean>;
  /**
   * Debug peek at what AlarmManager really has armed:
   * `[{ id, at, interval, lastAppliedId }]` (epoch millis / millis / an image
   * id). Optional like the rest — a module that predates the method simply has
   * no native answer.
   */
  getScheduledRules?: () => Promise<unknown>;
  /**
   * The background engine's in-process ring buffer, newest first. Optional:
   * the Automation self-check screen must render even when the installed APK
   * predates the debug method.
   */
  getRuleLog?: () => Promise<unknown> | unknown;
  /**
   * Arms a one-off test alarm [seconds] from now. Optional like every other
   * diagnostic surface — a missing method makes the screen say so instead of
   * crashing the press handler.
   */
  scheduleTestAlarm?: (seconds: number) => Promise<unknown> | unknown;
  /**
   * Whether `WallflowService` is currently running. Optional: a module without
   * it leaves the 服务 row at 未知 instead of guessing from the rule set.
   */
  isServiceRunning?: () => Promise<unknown> | unknown;
};

/**
 * One rule exactly as `RuleScheduler` / `RuleAlarmReceiver` persist it. `ids`
 * keeps the user's rotation order; `uris` and `framings` are keyed by id so the
 * receiver can decode and frame each image the way the preview showed it.
 *
 * `config` is the rule's own trigger config (`threshold`, `ssid`, `when`, …).
 * The native trigger evaluation needs it — a battery rule without its threshold
 * or a Wi-Fi rule without its SSID can never fire — and `syncRules` persists the
 * whole entry as the rule's JSON payload, so it is carried per rule rather than
 * as a separate settings object.
 */
export type BackgroundRule = {
  id: string;
  /**
   * Epoch millis of the first fire. 0 for broadcast / polled rules: they have no
   * AlarmManager occurrence (the receiver or the service tick evaluates them).
   */
  triggerAt: number;
  intervalMinutes: number;
  mode: PlayMode;
  target: 'lock' | 'home' | 'both';
  ids: string[];
  uris: Record<string, string>;
  /** Rule-level fallback; the preview actually saves framing per wallpaper. */
  framing: WallpaperFraming;
  framings: Record<string, WallpaperFraming>;
  trigger: RuleTrigger;
  /** The rule's own trigger config (`threshold` / `ssid` / `when` / `minutes`). */
  config: Record<string, unknown>;
  /** Wall-clock time for daily / weekday rules. */
  at?: string;
  /** `Date.getDay()` values (Sunday = 0) for weekday rules. */
  days?: number[];
  /**
   * Local coordinates copied from the app settings, used by a `sunrise` rule to
   * compute the real sunrise / sunset. Absent when the user never set them, in
   * which case both the JS and the native side fall back to 06:30 / 18:30 and
   * log that fallback.
   */
  latitude?: number;
  longitude?: number;
};

const native = NativeModules.WallpaperModule as RuleModule | undefined;

const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;
/** Mirrors the default in services/scheduler.ts and RuleEditorSheet. */
const DEFAULT_INTERVAL_MINUTES = 240;
const DEFAULT_CLOCK = '08:00';
const UNTOUCHED: WallpaperFraming = { scale: 1, x: 0, y: 0 };

/**
 * The log tag the native half uses (`Log.i("WallflowRule", …)`). Every line this
 * module writes uses it too, so `adb logcat -s WallflowRule` shows the JS push
 * and the native arming side by side — which is the whole point: "the automation
 * only works while the app is open" is almost always a push that never happened.
 */
const TAG = 'WallflowRule';

/**
 * A rule trigger as the diagnostics surface can see it — all eight kinds the
 * editor produces. `store/state.ts` still types `Rule.trigger` as the original
 * six, so `unlock` / `sunrise` are added here.
 *
 * The trailing `(string & {})` is deliberate: `DiagnosticsScreen` (out of scope
 * for this change) builds `Record<ScheduledTrigger, string>` with the labels it
 * knows, so a closed union with `sunrise` added would stop that file from
 * compiling. The intersection keeps the known literals visible while letting
 * the record stay a plain lookup; [asTrigger] still validates the value
 * against the eight real triggers at runtime.
 */
export type ScheduledTrigger =
  | Rule['trigger']
  | (string & {});

/**
 * One rule as it is scheduled: `at` is the epoch-millis fire time of the next
 * alarm (0 for an event-driven rule, which has no alarm) and `interval` its
 * repeat interval in millis. Mirrors `RuleScheduler.ScheduledRule`.
 *
 * `name` / `trigger` are presentation-only additions joined from the JS store
 * (or accepted from a native payload that happens to carry them), so the
 * Automation self-check screen can show "规则名 · 触发类型" instead of a raw id.
 * They are optional on purpose: an older native payload simply does not have
 * them, and the screen renders 未知 for that row.
 */
export type ScheduledRule = {
  id: string;
  at: number;
  interval: number;
  name?: string;
  trigger?: ScheduledTrigger;
  /**
   * The image id the native runner applied last for this rule — i.e. what is on
   * the wallpaper right now, and the image the rotation continues *after*.
   *
   * It is owned by the native side (`RuleScheduler` keeps it next to the
   * per-screen rotation cursor in SharedPreferences) and is only *read* here so
   * the Automation screen can show what is shown now. It is never part of a
   * `syncRules` push: a sync that overwrote the cursor is exactly the bug that
   * sent the rotation back to the first image after a force-stop.
   *
   * Optional on purpose: a native build that predates the field simply does not
   * answer it, and the row renders as unknown.
   */
  lastAppliedId?: string;
};

/**
 * What the last `syncRules` push did. It is the JS-side answer to "did my rules
 * actually reach Android?" and the fallback for [readScheduledRules] when the
 * native module has no `getScheduledRules` debug method.
 */
export type ScheduleSnapshot = {
  /** The rules the last push handed to AlarmManager. */
  rules: ScheduledRule[];
  /** Whether the native module accepted the last payload. */
  ok: boolean;
  /** Why the last push failed, or null when it succeeded. */
  error: string | null;
  /** When the snapshot was taken (epoch millis, 0 before the first push). */
  at: number;
};

let snapshot: ScheduleSnapshot = { rules: [], ok: false, error: null, at: 0 };

/** The last push's outcome — read by the Logs screen through the scheduler. */
export function readScheduleSnapshot(): ScheduleSnapshot {
  return snapshot;
}

/** The wall-clock time of the soonest armed alarm, or 0 when none is armed. */
function soonestFireAt(rules: readonly ScheduledRule[]): number {
  return rules.reduce(
    (soonest, rule) => (rule.at > 0 && (soonest === 0 || rule.at < soonest) ? rule.at : soonest),
    0
  );
}

/** One readable line per push: `scheduled N rules, next at …`. */
function logSchedule(rules: readonly ScheduledRule[], error: string | null): void {
  const next = soonestFireAt(rules);
  const when = next > 0 ? new Date(next).toISOString() : 'none';
  if (error) {
    console.log(`[${TAG}] scheduled ${rules.length} rules, next at ${when} (push failed: ${error})`);
    return;
  }
  console.log(`[${TAG}] scheduled ${rules.length} rules, next at ${when}`);
}

/** `BackgroundRule[]` → the flat `{id, at, interval}` view the UI shows. */
function toScheduled(
  rules: readonly BackgroundRule[],
  known?: readonly Rule[]
): ScheduledRule[] {
  const byId = new Map((known ?? []).map(rule => [rule.id, rule] as const));
  return rules.map(rule => {
    const source = byId.get(rule.id);
    const scheduled: ScheduledRule = {
      id: rule.id,
      at: rule.triggerAt,
      interval: rule.intervalMinutes * MINUTE_MS,
    };
    const name = source?.name?.trim();
    if (name) scheduled.name = name;
    const trigger = source?.trigger ?? rule.trigger;
    if (trigger) scheduled.trigger = trigger;
    return scheduled;
  });
}

/** The trigger kinds `Rule` supports — used to validate native payloads. */
const TRIGGERS: readonly ScheduledTrigger[] = [
  'daily',
  'interval',
  'screen',
  'battery',
  'weekday',
  'wifi',
  'unlock',
  'sunrise',
  // 光栅壁纸 is event driven, not scheduled, but a native scheduled-rule report
  // that includes one must still be recognised instead of losing its trigger.
  'parallax',
];

/** A native payload's `trigger` field → a known trigger, or undefined. */
function asTrigger(value: unknown): ScheduledTrigger | undefined {
  return typeof value === 'string' && (TRIGGERS as readonly string[]).includes(value)
    ? (value as ScheduledTrigger)
    : undefined;
}

/**
 * The uri persisted for the background receiver.
 *
 * Bundled demo wallpapers are not real files: a release build resolves them to
 * a drawable resource name, other builds to `asset:/...` or
 * `file:///android_asset/...`, and a dev build to Metro's
 * `http://localhost:8081/assets/...`. `WallpaperModule` and
 * `RuleAlarmReceiver` both load every one of those (the http asset is
 * downloaded by the native loader), so the uri is passed through unchanged.
 * In particular a dev-server URL must never be filtered out here — only a
 * missing / blank uri is unusable.
 */
function persistableUri(uri: unknown): string {
  return typeof uri === 'string' ? uri.trim() : '';
}

function asMinutes(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : fallback;
}

function asClock(value: unknown): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return DEFAULT_CLOCK;
  const hour = Math.min(23, Math.max(0, Number(match[1])));
  const minute = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function asDays(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const days = value
    .map(entry => Number(entry))
    .filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
  return Array.from(new Set(days));
}

/** The next local `HH:MM` strictly after [from]. */
function nextClockTime(at: string, from: Date): number {
  const [hour, minute] = at.split(':').map(Number);
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime();
}

/** The next selected weekday (`Date.getDay()`, Sunday = 0) at `HH:MM`. */
function nextWeekdayTime(at: string, days: number[], from: Date): number {
  const selected = days.length ? days : [0, 1, 2, 3, 4, 5, 6];
  const candidate = new Date(nextClockTime(at, from));
  for (let step = 0; step < 8; step += 1) {
    if (selected.includes(candidate.getDay())) return candidate.getTime();
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

type Timing = {
  triggerAt: number;
  intervalMinutes: number;
  at?: string;
  days?: number[];
};

/** Logged once when a sunrise rule has to use the 06:30 / 18:30 fallback. */
let solarFallbackLogged = false;

/** A latitude / longitude value from settings, or null when it is not a number. */
function asCoordinate(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The coordinates the app settings carry, or null.
 *
 * `Settings` (store/state.ts, out of scope) has no typed location fields yet,
 * so they are read defensively — a rule may carry them from an import or from a
 * build that stores them. With no coordinates a sunrise rule still works, on the
 * fixed 06:30 / 18:30 fallback, and both halves of the engine log that.
 */
function settingsCoordinates(settings: unknown): Coordinates | null {
  if (typeof settings !== 'object' || settings === null) return null;
  const source = settings as Record<string, unknown>;
  const latitude = asCoordinate(source.latitude ?? source.lat);
  const longitude = asCoordinate(source.longitude ?? source.lng ?? source.lon);
  if (latitude === null || longitude === null) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

/**
 * What each trigger kind hands the native scheduler.
 *
 *   interval      the interval itself,
 *   daily         the next `HH:MM`,
 *   weekday       the next `HH:MM` on a selected weekday,
 *   sunrise       the next computed sunrise / sunset (a real alarm time),
 *   screen/unlock no time at all — a broadcast receiver applies them, so 0 / 0
 *                 is persisted and the native side arms no alarm,
 *   battery/wifi  no alarm either: the 15 s service tick samples device state
 *                 and latches once per event (threshold crossing / connection).
 *
 * Every kind now reaches the native side, which is why `trigger` and `config`
 * are part of the payload: a rule the receiver or the tick can never see would
 * silently never fire.
 */
function timingFor(rule: Rule, now: Date, coordinates: Coordinates | null): Timing {
  const trigger = triggerOf(rule);
  const config = (rule.config ?? {}) as Record<string, unknown>;

  switch (trigger) {
    case 'interval': {
      const minutes = asMinutes(config.minutes, DEFAULT_INTERVAL_MINUTES);
      return {
        triggerAt: now.getTime() + minutes * MINUTE_MS,
        intervalMinutes: minutes,
      };
    }
    case 'daily': {
      const at = asClock(config.at);
      return {
        triggerAt: nextClockTime(at, now),
        intervalMinutes: MINUTES_PER_DAY,
        at,
      };
    }
    case 'weekday': {
      const at = asClock(config.at);
      const days = asDays(config.days);
      return {
        triggerAt: nextWeekdayTime(at, days, now),
        intervalMinutes: MINUTES_PER_DAY,
        at,
        days: days.length ? days : undefined,
      };
    }
    case 'sunrise': {
      if (!coordinates && !solarFallbackLogged) {
        solarFallbackLogged = true;
        console.log(
          `[${TAG}] sunrise: no latitude/longitude in settings, using the 06:30 / 18:30 fallback`
        );
      }
      return {
        triggerAt: nextSolarFireAt(rule, now, coordinates),
        intervalMinutes: MINUTES_PER_DAY,
      };
    }
    case 'screen':
    case 'parallax':
    case 'battery':
    case 'wifi':
      // Arm nothing: the broadcast receiver / service tick owns the occurrence.
      // 0 / 0 is persisted, which is what makes the native report say
      // "event driven" instead of inventing a fire time.
      return { triggerAt: 0, intervalMinutes: 0 };
    default:
      // An unknown kind cannot be evaluated anywhere: do not persist it.
      return { triggerAt: 0, intervalMinutes: 0 };
  }
}

async function buildBackgroundRule(
  rule: Rule,
  wallpapers: Wallpaper[],
  now: Date,
  coordinates: Coordinates | null
): Promise<BackgroundRule | null> {
  if (!isRunnable(rule)) return null;

  const plan = planForRule(rule);
  if (!plan) return null;

  const timing = timingFor(rule, now, coordinates);
  if (!timing) return null;

  /*
   * Android's receiver rotates one ordered id list for the whole target, so it
   * gets the rule's primary screen list/mode. The foreground engine pairs
   * lock[i] with home[i] itself (see store/ruleEngine.ts); the native payload
   * format is unchanged, which keeps RuleScheduler / RuleAlarmReceiver — and
   * every alarm already persisted on a device — readable.
   */
  const primary = plan.primary;
  const ordered = plan.lists[primary];

  // Keep the user's order, but drop ids whose wallpaper or uri is gone.
  const known = new Map(wallpapers.map(wallpaper => [wallpaper.id, wallpaper]));
  const ids: string[] = [];
  const uris: Record<string, string> = {};
  ordered.forEach(id => {
    const wallpaper = known.get(id);
    if (!wallpaper || ids.includes(id)) return;
    const uri = persistableUri(wallpaper.uri);
    if (!uri) return;
    ids.push(id);
    uris[id] = uri;
  });
  if (ids.length === 0) return null;

  // The preview saves framing per wallpaper, so send each image's own framing
  // rather than a single rule-wide value.
  const framings: Record<string, WallpaperFraming> = {};
  await Promise.all(
    ids.map(async id => {
      const framing = await readSavedFraming(id);
      if (framing) framings[id] = framing;
    })
  );

  const target = plan.screens.length === 2 ? 'both' : plan.screens[0];
  return {
    id: rule.id,
    triggerAt: timing.triggerAt,
    intervalMinutes: timing.intervalMinutes,
    mode: plan.modes[primary],
    target,
    ids,
    uris,
    framing: framings[ids[0]] ?? UNTOUCHED,
    framings,
    trigger: triggerOf(rule),
    // The native trigger evaluation reads threshold / ssid / when from here.
    config: (rule.config ?? {}) as Record<string, unknown>,
    ...(timing.at ? { at: timing.at } : {}),
    ...(timing.days ? { days: timing.days } : {}),
    ...(coordinates
      ? { latitude: coordinates.latitude, longitude: coordinates.longitude }
      : {}),
  };
}

/**
 * Push every active rule to Android's AlarmManager. Safe to call often: the
 * native side keeps an already scheduled rule's next fire time when its timing
 * did not change, so a wallpaper edit does not postpone the alarm.
 *
 * It is also safe to call with an empty / partial set around an app start: the
 * background rotation cursor is native state that this push never carries and
 * never resets, so a push that arrives before the store rehydrates cannot send
 * the next switch back to the first image.
 *
 * This is the *only* way a rule reaches AlarmManager, so it logs what it pushed
 * (`[WallflowRule] scheduled N rules, next at …`) on every call — success,
 * empty payload and failure alike. The native `syncRules` logs the same summary
 * after arming, so comparing the two lines tells "JS never pushed" apart from
 * "the native side did not arm".
 *
 * Resolves `false` on iOS / when the native module is missing; background
 * scheduling is best-effort and must never break the UI.
 */
export async function syncBackgroundRules(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = native;
  if (!bridge || typeof bridge.syncRules !== 'function') {
    snapshot = {
      rules: [],
      ok: false,
      error: 'native module has no syncRules',
      at: Date.now(),
    };
    logSchedule([], 'native module has no syncRules');
    return false;
  }

  try {
    const state = useStore.getState();
    const now = new Date();
    // Sunrise rules need the user's coordinates; they live in the app settings.
    const coordinates = settingsCoordinates(state.settings);
    const built = await Promise.all(
      state.rules.map(rule => buildBackgroundRule(rule, state.wallpapers, now, coordinates))
    );
    const payload = built.filter(
      (rule): rule is BackgroundRule => rule !== null
    );
    // Flat view of the exact same payload, kept before the bridge call so a
    // rejection still leaves the UI able to say what it *tried* to schedule.
    const scheduled = toScheduled(payload, state.rules);
    await bridge.syncRules(JSON.stringify(payload));
    snapshot = { rules: scheduled, ok: true, error: null, at: Date.now() };
    logSchedule(scheduled, null);
    return true;
  } catch (error) {
    const reason = failureText(error);
    snapshot = { rules: [], ok: false, error: reason, at: Date.now() };
    logSchedule([], reason);
    return false;
  }
}

/**
 * What Android currently has armed — the debug surface behind the Automation
 * self-check screen.
 *
 * Resolves `[{ id, at, interval }]`:
 *  - `id` — the rule id,
 *  - `at` — epoch millis of the next alarm (0 when the rule is event driven),
 *  - `interval` — its repeat interval in millis.
 *
 * Uses the native `getScheduledRules` when the module exposes it, and otherwise
 * falls back to the plan this module built and pushed (the same fire times, so a
 * module without the debug method still shows something truthful). The result is
 * joined with the live store, so each entry also carries the rule's `name` and
 * `trigger` where the id is still known. Always resolves; never rejects.
 */
export async function getScheduledRules(): Promise<ScheduledRule[]> {
  const report = await readScheduledRules();
  const byId = new Map(useStore.getState().rules.map(rule => [rule.id, rule] as const));
  return report.rules.map(rule => {
    if (rule.name && rule.trigger) return rule;
    const source = byId.get(rule.id);
    if (!source) return rule;
    return {
      ...rule,
      ...(rule.name ? {} : { name: source.name }),
      ...(rule.trigger ? {} : { trigger: source.trigger }),
    };
  });
}

/** [getScheduledRules] plus where the answer came from, for the log line. */
export type ScheduledRulesReport = {
  rules: ScheduledRule[];
  /** `native` when AlarmManager was asked, `plan` when JS answered itself. */
  source: 'native' | 'plan';
  /** Why the native answer was unavailable / unusable, or null. */
  error: string | null;
};

export async function readScheduledRules(): Promise<ScheduledRulesReport> {
  if (Platform.OS !== 'android') return { rules: [], source: 'plan', error: null };

  const bridge = native;
  if (typeof bridge?.getScheduledRules === 'function') {
    try {
      const nativeRules = normalizeScheduled(await bridge.getScheduledRules());
      if (nativeRules !== null) {
        return { rules: nativeRules, source: 'native', error: null };
      }
      return {
        rules: await planScheduledRules(),
        source: 'plan',
        error: 'getScheduledRules returned an unexpected payload',
      };
    } catch (error) {
      return {
        rules: await planScheduledRules(),
        source: 'plan',
        error: failureText(error),
      };
    }
  }

  // No native debug method: the plan JS pushed is the best available answer.
  const rules = snapshot.ok ? snapshot.rules : await planScheduledRules();
  return { rules, source: 'plan', error: snapshot.error };
}

/** The rules this module would push right now, in the `{id, at, interval}` shape. */
async function planScheduledRules(): Promise<ScheduledRule[]> {
  try {
    const state = useStore.getState();
    const now = new Date();
    // Sunrise rules need the user's coordinates; they live in the app settings.
    const coordinates = settingsCoordinates(state.settings);
    const built = await Promise.all(
      state.rules.map(rule => buildBackgroundRule(rule, state.wallpapers, now, coordinates))
    );
    return toScheduled(
      built.filter((rule): rule is BackgroundRule => rule !== null),
      state.rules
    );
  } catch {
    return [];
  }
}

/**
 * Whatever `getScheduledRules` answered → `ScheduledRule[]`, or null when the
 * payload is not the documented array.
 *
 * A module that cannot put an array on the bridge (React Native would only
 * accept a `WritableArray`) may answer a JSON string instead — `RuleScheduler`
 * ships `scheduledRulesJson()` for exactly that shape — so a string is parsed
 * before it is rejected. Anything else degrades to the JS plan, never throws.
 */
function normalizeScheduled(payload: unknown): ScheduledRule[] | null {
  let value = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value)) return null;

  const rules: ScheduledRule[] = [];
  value.forEach((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return;
    const record = entry as {
      id?: unknown;
      at?: unknown;
      interval?: unknown;
      nextAt?: unknown;
      intervalMinutes?: unknown;
      name?: unknown;
      trigger?: unknown;
      lastAppliedId?: unknown;
    };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id) return;
    // `WallpaperModule.getScheduledRules` ships both the millis-shaped
    // `at` / `interval` aliases and the human-shaped `nextAt` /
    // `intervalMinutes`; accept either so an older payload still parses.
    const at = Number(record.at ?? record.nextAt);
    const interval =
      record.interval !== undefined
        ? Number(record.interval)
        : Number(record.intervalMinutes) * MINUTE_MS;
    const scheduled: ScheduledRule = {
      id,
      at: Number.isFinite(at) && at > 0 ? at : 0,
      interval: Number.isFinite(interval) && interval > 0 ? interval : 0,
    };
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (name) scheduled.name = name;
    const trigger = asTrigger(record.trigger);
    if (trigger) scheduled.trigger = trigger;
    // The image the native runner applied last. Read-only: it is the native
    // side's rotation state and is never pushed back (see ScheduledRule).
    const lastAppliedId =
      typeof record.lastAppliedId === 'string' ? record.lastAppliedId.trim() : '';
    if (lastAppliedId) scheduled.lastAppliedId = lastAppliedId;
    rules.push(scheduled);
  });
  return rules;
}

/** The most useful one-line description of a thrown value. */
function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.trim() || error.name || 'unknown error';
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'unknown error';
}

/* ---------------------------------------------------- automation self-check */

/** How many lines the native ring buffer keeps (`RuleRunner`'s contract). */
const RULE_LOG_LIMIT = 50;

/**
 * One native `getRuleLog` answer, normalised.
 *
 * The Kotlin contract is `getRuleLog(): Promise<Array<string>>` (newest first),
 * but a module that wraps the array in `{ lines: [...] }` or hands back the JSON
 * form is accepted too. Returns null for a payload that is not a log at all.
 */
function normalizeRuleLog(payload: unknown): string[] | null {
  let value = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }

  let list: unknown[];
  if (Array.isArray(value)) {
    list = value;
  } else if (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { lines?: unknown }).lines)
  ) {
    list = (value as { lines: unknown[] }).lines;
  } else {
    return null;
  }

  return list
    .filter((line): line is string => typeof line === 'string')
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

/**
 * Where the last attempt lines came from, and why they are missing when they
 * are. `source: 'none'` is the honest "no native method / bridge error" answer
 * the Automation self-check screen renders as 未知.
 */
export type RuleLogReport = {
  /** Transcript order — oldest first, newest last — at most the requested limit. */
  lines: string[];
  source: 'native' | 'none';
  /** Why the native log is unavailable, or null when it answered. */
  error: string | null;
};

/**
 * The last [limit] attempt lines the background engine logged while no React
 * Native runtime was alive, in transcript order (newest last).
 *
 * A scheduled fire runs in `RuleRunner` with no JS runtime, so it can never
 * reach the in-memory scheduler log; the engine keeps a ring buffer and
 * `WallpaperModule.getRuleLog` exposes its tail. The buffer is newest last, so
 * this takes `slice(-limit)` — the *last* N lines, not the first N. Every
 * optional method is guarded: on iOS, on an APK that predates the method, and
 * on any bridge error this resolves a report with `source: 'none'` instead of
 * rejecting.
 */
export async function getRuleLog(limit: number = 20): Promise<RuleLogReport> {
  const requested = Math.trunc(limit);
  const max = Number.isFinite(requested)
    ? Math.max(0, Math.min(requested, RULE_LOG_LIMIT))
    : 20;

  if (Platform.OS !== 'android') {
    return { lines: [], source: 'none', error: '当前平台不支持原生日志' };
  }

  const bridge = native;
  if (typeof bridge?.getRuleLog !== 'function') {
    return { lines: [], source: 'none', error: '原生模块没有 getRuleLog' };
  }

  try {
    const lines = normalizeRuleLog(await bridge.getRuleLog());
    if (lines === null) {
      return { lines: [], source: 'none', error: 'getRuleLog 返回了无法识别的数据' };
    }
    // `RuleRunner` keeps the transcript oldest → newest; the page asks for the
    // last 20 lines, so the tail is the correct slice.
    return {
      lines: max === 0 ? [] : lines.slice(-max),
      source: 'native',
      error: null,
    };
  } catch (error) {
    return { lines: [], source: 'none', error: failureText(error) };
  }
}

/** The outcome of pressing 20 秒后测试触发. */
export type TestAlarmResult = {
  /** True when the native module accepted the alarm. */
  ok: boolean;
  /** Seconds actually requested (clamped to 1…3600), or the requested value. */
  seconds: number;
  /** The bridge failure reason when `ok` is false. */
  error: string | null;
};

/**
 * Arm a one-off test alarm [seconds] from now through the native
 * `scheduleTestAlarm(seconds)` method.
 *
 * Deliberately does not fake a schedule in JS when the method is missing: the
 * point of the test is to prove the native alarm path works, so a module that
 * cannot arm one reports the failure and the screen says 未知. Never rejects.
 */
export async function scheduleTestAlarm(seconds: number): Promise<TestAlarmResult> {
  const requested = Number(seconds);
  const delay = Number.isFinite(requested)
    ? Math.min(3600, Math.max(1, Math.round(requested)))
    : 20;

  if (Platform.OS !== 'android') {
    return { ok: false, seconds: delay, error: '当前平台不支持测试闹钟' };
  }

  const bridge = native;
  if (typeof bridge?.scheduleTestAlarm !== 'function') {
    return { ok: false, seconds: delay, error: '原生模块没有 scheduleTestAlarm' };
  }

  try {
    const accepted = await bridge.scheduleTestAlarm(delay);
    if (accepted === false) {
      return {
        ok: false,
        seconds: delay,
        error: '原生模块拒绝（可能没有启用的定时规则）',
      };
    }
    return { ok: true, seconds: delay, error: null };
  } catch (error) {
    return { ok: false, seconds: delay, error: failureText(error) };
  }
}

/** A bridge value → a boolean, or null when it carries no honest answer. */
function asRunning(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === 'running' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === 'stopped' || normalized === 'no') return false;
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    const running = (value as { running?: unknown }).running;
    if (typeof running === 'boolean') return running;
  }
  return null;
}

/**
 * Whether `WallflowService` is currently running.
 *
 * Resolves `true` / `false` when the native module exposes
 * `isServiceRunning()`, and `null` (the screen's 未知) on iOS, on an APK that
 * predates the method, or on any bridge error. Never rejects.
 */
export async function isServiceRunning(): Promise<boolean | null> {
  if (Platform.OS !== 'android') return null;

  const bridge = native;
  if (typeof bridge?.isServiceRunning !== 'function') return null;

  try {
    return asRunning(await bridge.isServiceRunning());
  } catch {
    return null;
  }
}

/** Cancel one rule's alarm (deleting a rule calls this through the resync). */
export async function cancelBackgroundRule(ruleId: string): Promise<boolean> {
  if (Platform.OS !== 'android' || !ruleId) return false;
  const bridge = native;
  if (!bridge || typeof bridge.cancelRule !== 'function') return false;

  try {
    return await bridge.cancelRule(ruleId);
  } catch {
    return false;
  }
}

/** Whether Android will honour exact alarms right now. */
export async function hasExactAlarmPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = native;
  if (!bridge || typeof bridge.hasExactAlarmPermission !== 'function') return false;

  try {
    return await bridge.hasExactAlarmPermission();
  } catch {
    return false;
  }
}

/**
 * The exact-alarm grant Android 12+ exposes as
 * `AlarmManager.canScheduleExactAlarms()`.
 *
 * The Kotlin module's `hasExactAlarmPermission` reads that same value, so it is
 * the fallback for a module that only ships the older method name. Resolves
 * `false` on iOS, when neither method exists, or when the native call throws:
 * the 唤醒精度 row must render either way, so this never rejects.
 */
export async function getExactAlarmState(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = native;
  if (!bridge) return false;

  try {
    if (typeof bridge.canScheduleExactAlarms === 'function') {
      return await bridge.canScheduleExactAlarms();
    }
    if (typeof bridge.hasExactAlarmPermission === 'function') {
      return await bridge.hasExactAlarmPermission();
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Start Android's `WallflowService` — the foreground keeper that keeps the app
 * process (and therefore the AlarmManager schedule) alive after the task is
 * swiped away.
 *
 * `syncRules` also starts it natively; this explicit call is what lets the app
 * ask for it while it is in the foreground, where Android permits a foreground
 * service to be started. Best-effort, like the rest of this module: resolves
 * `false` on iOS, when the bridge predates the keeper, or when the call throws.
 */
export async function startBackgroundService(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = native;
  if (typeof bridge?.startService !== 'function') return false;

  try {
    await bridge.startService();
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop `WallflowService` once no rule is active any more. Same guards and the
 * same best-effort contract as [startBackgroundService].
 */
export async function stopBackgroundService(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = native;
  if (typeof bridge?.stopService !== 'function') return false;

  try {
    await bridge.stopService();
    return true;
  } catch {
    return false;
  }
}
