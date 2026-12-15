import type { PlayMode, Rule, RuleFireState, Screen } from './state';

/**
 * Pure rotation and trigger-gate logic, ported from the WebView build's
 * `rotateRule` but reworked so both wallpaper surfaces rotate on their own.
 *
 * What a rule rotates
 * -------------------
 * A rule owns one ordered list per screen (`rule.screens.lock` /
 * `rule.screens.home`) and one mode per screen (`rule.order.lock` /
 * `rule.order.home`). The two screens do **not** share a list:
 *
 *   • `sequence` — the lock list and the home list walk one shared step, so
 *     the i-th fire applies `lock[i]` **and** `home[i]`. Aligning the two
 *     ordered lists is how the user decides which lock image is paired with
 *     which home image.
 *   • `random` / `shuffle` — each screen picks from its own list
 *     independently, on its own cursor / shuffle bag.
 *
 * Each screen still records its own cursor (`${ruleId}:${screen}`); a sequence
 * additionally records the paired step (`${ruleId}:sequence`) so a pair can
 * never drift apart when the two lists are not the same length.
 *
 * Rotation never ends
 * -------------------
 * Every mode wraps: `sequence` advances with `next = (index + 1) % size`
 * ([advanceCursor]) and `shuffle` deals a fresh bag as soon as the current one
 * runs empty. A list of N images therefore keeps cycling 1…N forever — the last
 * image is followed by the first one, also after an app restart, because the
 * cursor is persisted as an index of the list and is never left at `size`.
 * This is the JS mirror of `RuleScheduler.sequenceIndexAfter()` in
 * `android/app/src/main/java/com/wallflow/RuleScheduler.kt`: the tick path and
 * the native runner make the same step, so the UI preview (`peekNext`) and a
 * foreground rotation agree.
 *
 * Pick vs. commit
 * ---------------
 * `nextForRule()` resolves what *would* be applied without touching the
 * cursors. `commitRulePick()` records it. The scheduler only calls the commit
 * after every native write succeeded, so a failed apply retries the same pair
 * instead of silently skipping an image.
 *
 * The module is deliberately free of React / AsyncStorage / native imports: it
 * can be unit tested and reused by the background payload builder.
 */

/** Wallpapers chosen / slots used for each of the two surfaces. */
export type ScreenPair<T> = { lock: T; home: T };

type Cursors = Record<string, number>;
type Bags = Record<string, string[]>;

/**
 * Rotation tolerance: an `interval` rule fires only after its **full**
 * interval has elapsed (`now - lastFireAt >= minutes`), never earlier. The
 * constant is kept (1.0 = no early fire) because `services/scheduler.ts`
 * multiplies by it; the native `RuleRunner.INTERVAL_TOLERANCE` mirrors it.
 */
export const INTERVAL_TOLERANCE = 1;

/** Mirrors `DEFAULT_INTERVAL_MINUTES` in native/rules.ts and RuleEditorSheet. */
export const DEFAULT_INTERVAL_MINUTES = 240;

/** Fallback wall-clock time for daily / weekday triggers. */
const DEFAULT_CLOCK = '08:00';

/**
 * The trigger kinds the editor can produce. `store/state.ts` types
 * `Rule.trigger` with the scheduled kinds; `parallax` (gyroscope wallpaper) and
 * `unlock` (ACTION_USER_PRESENT) are the two event-driven ones, read through
 * [triggerOf].
 */
export type RuleTrigger =
  | 'daily'
  | 'interval'
  | 'screen'
  | 'weekday'
  | 'battery'
  | 'wifi'
  | 'parallax'
  | 'sunrise'
  | 'unlock';

/**
 * How a trigger is evaluated — the one classification the native scheduler and
 * the background payload builder share:
 *
 *   clock          AlarmManager / the 15 s service tick owns it (interval,
 *                  daily, weekday),
 *   solar          a clock-like time computed from the local sunrise / sunset,
 *   device-poll    the service tick samples device state (battery, wifi),
 *   screen-off     the ACTION_SCREEN_OFF broadcast (the `screen` trigger),
 *   event          no time at all: the app's rule push applies parallax, and
 *                  the ACTION_USER_PRESENT broadcast applies `unlock`.
 */
export type TriggerBinding =
  | 'clock'
  | 'solar'
  | 'device-poll'
  | 'screen-off'
  | 'event';

/** The nine known triggers, for validation / editor parity. */
const RULE_TRIGGERS: readonly RuleTrigger[] = [
  'daily',
  'interval',
  'screen',
  'weekday',
  'battery',
  'wifi',
  'parallax',
  'sunrise',
  'unlock',
];

/**
 * A stored trigger value → a known trigger (unknown values degrade to interval).
 *
 * `unlock` (每次解锁切换) stays its own trigger: the native receiver applies it
 * on ACTION_USER_PRESENT, so it must never be folded into `parallax`.
 */
export function asRuleTrigger(value: unknown): RuleTrigger {
  return typeof value === 'string' &&
    (RULE_TRIGGERS as readonly string[]).includes(value)
    ? (value as RuleTrigger)
    : 'interval';
}

/** The rule's trigger as the eight-kind union (the store's type predates two). */
export function triggerOf(rule: Rule): RuleTrigger {
  return asRuleTrigger(rule.trigger);
}

/** The shared trigger classification; see [TriggerBinding]. */
export function triggerBinding(trigger: string): TriggerBinding {
  switch (trigger) {
    case 'sunrise':
      return 'solar';
    case 'battery':
    case 'wifi':
      return 'device-poll';
    case 'screen':
      return 'screen-off';
    case 'unlock':
      // ACTION_USER_PRESENT — the native ScreenOnReceiver / RuleRunner applies it,
      // exactly like `screen` fires on ACTION_SCREEN_OFF.
      return 'event';
    case 'parallax':
      // 光栅壁纸 has no clock and no weekday config any more: the app's rule
      // push applies it and the engine keeps it applied.
      return 'event';
    default:
      return 'clock';
  }
}

/** True for the broadcast-driven trigger (the screen-off receiver). */
export function isBroadcastTrigger(trigger: string): boolean {
  return triggerBinding(trigger) === 'screen-off';
}

/** True for the triggers the background service samples from device state. */
export function isDevicePolledTrigger(trigger: string): boolean {
  return triggerBinding(trigger) === 'device-poll';
}

/** True for the triggers that compute a wall-clock fire time. */
export function isClockTrigger(trigger: string): boolean {
  const binding = triggerBinding(trigger);
  return binding === 'clock' || binding === 'solar';
}

/* -------------------------------------------------------------- solar times */

/** A latitude / longitude pair, east positive — the same convention Android uses. */
export type Coordinates = { latitude: number; longitude: number };

/** Which of the two solar events a `sunrise` rule follows (`config.when`). */
export type SunEvent = 'sunrise' | 'sunset';

/**
 * Fixed local times used when the app has no coordinates: 06:30 for sunrise,
 * 18:30 for sunset. The native scheduler uses the same pair and logs the
 * fallback, so both halves of the engine agree.
 */
export const SOLAR_FALLBACK_MINUTES: Record<SunEvent, number> = {
  sunrise: 6 * 60 + 30,
  sunset: 18 * 60 + 30,
};

const RADIANS = Math.PI / 180;

/** The rule's solar event (`config.when`), sunrise by default. */
export function sunEventOf(rule: Rule): SunEvent {
  const config = (rule.config ?? {}) as Record<string, unknown>;
  return config.when === 'sunset' ? 'sunset' : 'sunrise';
}

/** Day of the year, 1-based, computed on UTC dates so DST cannot skew it. */
function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getFullYear(), 0, 1);
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((day - start) / 86_400_000) + 1;
}

/**
 * Local minutes-of-day of the sunrise / sunset on [date], or null when the sun
 * does not cross the horizon that day (polar day / night).
 *
 * NOAA's solar-position approximation: fractional year → equation of time and
 * declination → hour angle → UTC event time, then the device's UTC offset for
 * that date turns it into local wall-clock minutes. `longitude` is east
 * positive (120 for Shanghai, -74 for New York).
 */
export function solarMinutesAt(
  date: Date,
  event: SunEvent,
  coordinates: Coordinates
): number | null {
  const { latitude, longitude } = coordinates;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;

  const gamma = ((2 * Math.PI) / 365) * (dayOfYear(date) - 1);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const latRad = latitude * RADIANS;
  // cos(hour angle) for the official 90.833° zenith (refraction + solar disc).
  const cosHa =
    Math.cos(90.833 * RADIANS) / (Math.cos(latRad) * Math.cos(decl)) -
    Math.tan(latRad) * Math.tan(decl);
  if (!Number.isFinite(cosHa) || cosHa < -1 || cosHa > 1) return null;

  const ha = Math.acos(cosHa) / RADIANS;
  const utcMinutes =
    event === 'sunrise'
      ? 720 - 4 * (longitude + ha) - eqTime
      : 720 - 4 * (longitude - ha) - eqTime;
  // `getTimezoneOffset()` is UTC − local, so negate it for local = UTC + offset.
  const offsetMinutes = -date.getTimezoneOffset();
  return Math.round((((utcMinutes + offsetMinutes) % 1440) + 1440) % 1440);
}

/**
 * The next local sunrise / sunset **strictly after** [from].
 *
 * Uses [coordinates] when present, the fixed 06:30 / 18:30 fallback otherwise
 * (and for a polar day / night, where no event exists). `rules.ts` logs that
 * fallback when it builds the native payload; the native scheduler logs it as
 * well when it recomputes the time.
 */
export function nextSolarFireAt(
  rule: Rule,
  from: Date,
  coordinates: Coordinates | null
): number {
  const event = sunEventOf(rule);

  for (let offset = 0; offset < 3; offset += 1) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset);
    const minutes = coordinates
      ? solarMinutesAt(day, event, coordinates)
      : SOLAR_FALLBACK_MINUTES[event];
    if (minutes === null) continue;
    const at = new Date(
      day.getFullYear(),
      day.getMonth(),
      day.getDate(),
      0,
      minutes,
      0,
      0
    ).getTime();
    if (at > from.getTime()) return at;
  }

  // No event the next three days (polar) — the fixed fallback is the last resort.
  const fallback = SOLAR_FALLBACK_MINUTES[event];
  const day = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, fallback);
  return day.getTime() > from.getTime() ? day.getTime() : day.getTime() + 86_400_000;
}

const SCREENS: Screen[] = ['lock', 'home'];

const cursors: Cursors = {};
const bags: Bags = {};
/** Last successfully applied id per screen, so a pick never repeats itself. */
const lastApplied: ScreenPair<string | null> = { lock: null, home: null };

function screenKey(ruleId: string, screen: Screen): string {
  return `${ruleId}:${screen}`;
}

function sequenceKey(ruleId: string): string {
  return `${ruleId}:sequence`;
}

/** Stored cursor, or -1 for "nothing applied yet" (the next step is index 0). */
function cursorFor(key: string): number {
  const value = cursors[key];
  return Number.isInteger(value) ? value : -1;
}

/**
 * One step forward in a fixed-size rotation: `next = (index + 1) % size`.
 *
 * This is the whole "the rotation must wrap to the first image" rule, shared by
 * the UI preview (`peekNext`) and the foreground tick (`nextForRule`) so the two
 * can never disagree, and mirrored by `RuleScheduler.sequenceIndexAfter()` on
 * the native side. The modulo is not optional:
 *
 *   • a list of `size` images keeps cycling 1…size forever — after the last
 *     image comes the first one, also across an app restart (the caller persists
 *     the returned index as the cursor),
 *   • `-1` ("nothing applied yet") starts at index 0,
 *   • a cursor that is not a valid index any more is read as the last position,
 *     so the step lands on 0 instead of indexing outside the list. That is the
 *     state an older build could leave behind (`size` as an "ended" marker) or a
 *     list that shrank produces; it must never stop the rotation.
 *
 * Returns -1 for an empty list (there is nothing to rotate).
 */
export function advanceCursor(cursor: number, size: number): number {
  if (!Number.isInteger(size) || size <= 0) return -1;
  if (!Number.isInteger(cursor) || cursor < -1) return 0;
  const index = cursor >= size ? size - 1 : cursor;
  return (index + 1) % size;
}

/** Live, de-duplicated ids of one screen, optionally filtered to known images. */
function cleanIds(
  ids: unknown,
  isKnown?: (id: string) => boolean
): string[] {
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  ids.forEach((entry) => {
    const id = typeof entry === 'string' ? entry : '';
    if (!id || out.includes(id)) return;
    if (isKnown && !isKnown(id)) return;
    out.push(id);
  });
  return out;
}

/**
 * A rule's resolved rotation target: the screens it drives, each screen's
 * ordered list and mode, and how many paired sequence steps exist.
 */
export type RulePlan = {
  /** Screens the rule drives, in priority order (lock first, like the preview). */
  screens: Screen[];
  /**
   * The screen the background scheduler hands to Android. Its receiver takes a
   * single ordered list, so it rotates this list for the whole target.
   */
  primary: Screen;
  /** Wallpaper ids of the primary screen, in the user's order. */
  ids: string[];
  /** The primary screen's ordering mode. */
  mode: PlayMode;
  /** Ordered ids per screen (only the driven screens are non-empty). */
  lists: ScreenPair<string[]>;
  /** Ordering mode per screen. */
  modes: ScreenPair<PlayMode>;
  /** Screens walking a paired `sequence` step. */
  sequenceScreens: Screen[];
  /** Length of the paired walk (longest sequence list; 0 when unused). */
  sequenceLength: number;
};

/** Resolve a rule's per-screen lists/modes without advancing any cursor. */
export function planForRule(
  rule: Rule,
  isKnown?: (id: string) => boolean
): RulePlan | null {
  const lists: ScreenPair<string[]> = {
    lock: cleanIds(rule.screens?.lock, isKnown),
    home: cleanIds(rule.screens?.home, isKnown),
  };
  const screens = SCREENS.filter((screen) => lists[screen].length > 0);
  if (screens.length === 0) return null;

  const modes: ScreenPair<PlayMode> = {
    lock: rule.order?.lock ?? 'sequence',
    home: rule.order?.home ?? 'sequence',
  };
  const sequenceScreens = screens.filter(
    (screen) => modes[screen] === 'sequence'
  );
  const sequenceLength = sequenceScreens.reduce(
    (longest, screen) => Math.max(longest, lists[screen].length),
    0
  );
  const primary = screens[0];

  return {
    screens,
    primary,
    ids: lists[primary],
    mode: modes[primary],
    lists,
    modes,
    sequenceScreens,
    sequenceLength,
  };
}

/**
 * One resolved rotation: which image each driven screen should show.
 *
 * It is a *proposal* — `commitRulePick()` is what moves the cursors, and only
 * after the caller managed to write the images.
 */
export type RulePick = {
  ruleId: string;
  /** Driven screens, lock first. */
  screens: Screen[];
  /** Chosen wallpaper id per screen (null for a screen the rule does not drive). */
  ids: ScreenPair<string | null>;
  /** Index of the chosen id inside that screen's list (-1 when not driven). */
  indexes: ScreenPair<number>;
  /** Shuffle bag left after this pick, or null when the mode keeps no bag. */
  bags: ScreenPair<string[] | null>;
  /** Paired sequence step, or -1 when no screen walks a sequence. */
  sequenceStep: number;
};

/** A fresh Fisher-Yates copy; avoids the biased `.sort(() => random)` shuffle. */
function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

/**
 * The paired `sequence` step the next fire would use, **without** advancing the
 * cursor. `-1` when [plan] walks no sequence at all.
 *
 * Shared by `nextForRule()` and `peekNext()` so the "next" preview of the home
 * card is exactly the step the scheduler will take: a pair that would repaint
 * every sequence screen with the same image is skipped, and a one-image list
 * never vetoes a step by itself.
 */
function nextSequenceStep(ruleId: string, plan: RulePlan): number {
  const length = plan.sequenceLength;
  if (plan.sequenceScreens.length === 0 || length <= 0) return -1;

  // The wrap happens in exactly one place: the first candidate is
  // `(cursor + 1) % length` ([advanceCursor]), so the preview and the tick agree
  // about which image follows the last one, and an ended / shrunken cursor
  // starts the round again instead of stopping it.
  const first = advanceCursor(cursorFor(sequenceKey(ruleId)), length);
  for (let offset = 0; offset < length; offset += 1) {
    const step = (first + offset) % length;
    const moves = plan.sequenceScreens.some((screen) => {
      const list = plan.lists[screen];
      return list.length > 1 && list[step % list.length] !== lastApplied[screen];
    });
    if (moves) return step;
  }
  return first;
}

/**
 * Next wallpaper for a rule, **without** advancing its cursor.
 *
 * `isKnown` drops ids that no longer resolve to a wallpaper (deleted imports),
 * so a stale entry can never wedge a rule forever: the pick is always made from
 * ids the caller can actually apply. Finish with `commitRulePick(pick)`.
 */
export function nextForRule(
  rule: Rule,
  isKnown?: (id: string) => boolean
): RulePick | null {
  // A 光栅壁纸 rule has no still-image rotation at all: it applies the live
  // wallpaper engine itself (the native push, `WallpaperModule.syncRules` /
  // `RuleRunner.applyParallax`). Returning a pick here would let a foreground
  // "run now" overwrite that engine with one of the rule's still images, so the
  // rotation reports "nothing to pick" instead.
  if (triggerOf(rule) === 'parallax') return null;

  const plan = planForRule(rule, isKnown);
  if (!plan) return null;

  const ids: ScreenPair<string | null> = { lock: null, home: null };
  const indexes: ScreenPair<number> = { lock: -1, home: -1 };
  const nextBags: ScreenPair<string[] | null> = { lock: null, home: null };
  let sequenceStep = -1;

  /* Paired sequence: one step index drives every sequence screen. */
  const pairedStep = nextSequenceStep(rule.id, plan);
  if (pairedStep >= 0) {
    sequenceStep = pairedStep;
    plan.sequenceScreens.forEach((screen) => {
      const list = plan.lists[screen];
      const index = pairedStep % list.length;
      ids[screen] = list[index];
      indexes[screen] = index;
    });
  }

  /* Independent screens: random / shuffle pick from their own list. */
  plan.screens.forEach((screen) => {
    if (ids[screen]) return;

    const list = plan.lists[screen];
    const mode = plan.modes[screen];
    const key = screenKey(rule.id, screen);

    if (mode === 'shuffle') {
      const known = new Set(list);
      let bag = (bags[key] ?? []).filter((id) => known.has(id));
      if (bag.length === 0) {
        // new round: every image once, never starting with the previous one
        const fresh = list.filter((id) => id !== lastApplied[screen]);
        bag = shuffled(fresh.length ? fresh : list);
      }
      const id = bag[0] ?? list[0];
      const rest = bag.slice(1);
      ids[screen] = id;
      indexes[screen] = list.indexOf(id);
      nextBags[screen] = rest;
      return;
    }

    // random: any image of this screen's own list except the one it shows now
    const pool =
      list.length > 1 ? list.filter((id) => id !== lastApplied[screen]) : list;
    const usable = pool.length ? pool : list;
    const id = usable[Math.floor(Math.random() * usable.length)] ?? list[0];
    ids[screen] = id;
    indexes[screen] = list.indexOf(id);
  });

  // A plan is only returned when every driven screen resolved to an image.
  if (plan.screens.some((screen) => !ids[screen])) return null;

  return {
    ruleId: rule.id,
    screens: plan.screens,
    ids,
    indexes,
    bags: nextBags,
    sequenceStep,
  };
}

/**
 * The image [rule] will apply to [screen] on its next fire, **without** moving
 * any cursor — the "next" preview of the home card.
 *
 *   • `sequence` — exact: the same paired step `nextForRule()` would take,
 *     computed from the cursor by [nextSequenceStep].
 *   • `shuffle`  — exact while the current bag still has a head (that head is
 *     what the next deal takes); a new round has not been shuffled yet, so the
 *     first id that is not the one on screen is the honest approximation.
 *   • `random`   — cannot be known before the roll. The rule's **ordered list**
 *     answers it with "the image after the one on screen", which is stable
 *     across renders (a fresh random every render would make the thumbnail
 *     flicker) and still keeps the preview inside the rule's own set.
 *
 * Returns null when [screen] is not driven by the rule, the list is empty, or
 * every id is gone — the caller then falls back to the library order.
 *
 * `isKnown` drops ids that no longer resolve to a live wallpaper, exactly like
 * `nextForRule()`.
 */
export function peekNext(
  rule: Rule,
  screen: Screen,
  isKnown?: (id: string) => boolean
): string | null {
  // 光栅壁纸 has no "next image": it keeps the live-wallpaper engine applied.
  if (triggerOf(rule) === 'parallax') return null;

  const plan = planForRule(rule, isKnown);
  if (!plan) return null;

  const list = plan.lists[screen];
  if (list.length === 0) return null;

  if (plan.sequenceScreens.includes(screen)) {
    const step = nextSequenceStep(rule.id, plan);
    return list[(step >= 0 ? step : 0) % list.length] ?? null;
  }

  if (plan.modes[screen] === 'shuffle') {
    const key = screenKey(rule.id, screen);
    const known = new Set(list);
    const bag = (bags[key] ?? []).filter((id) => known.has(id));
    if (bag.length > 0) return bag[0] ?? null;
    const fresh = list.filter((id) => id !== lastApplied[screen]);
    return (fresh.length > 0 ? fresh : list)[0] ?? null;
  }

  // random: show the ordered list's successor of the image on screen. The
  // successor wraps like every other rotation, so a rule sitting on its last
  // image previews the first one instead of nothing.
  const current = lastApplied[screen];
  if (current) {
    const index = list.indexOf(current);
    if (index >= 0 && list.length > 1) {
      return list[advanceCursor(index, list.length)] ?? null;
    }
  }
  return list.find((id) => id !== current) ?? list[0] ?? null;
}

/**
 * Record that a pick was applied successfully. Idempotent: committing the same
 * pick twice leaves the cursors exactly where one commit put them.
 */
export function commitRulePick(pick: RulePick): void {
  if (pick.sequenceStep >= 0) {
    cursors[sequenceKey(pick.ruleId)] = pick.sequenceStep;
  }

  pick.screens.forEach((screen) => {
    const id = pick.ids[screen];
    if (!id) return;

    const index = pick.indexes[screen];
    if (index >= 0) cursors[screenKey(pick.ruleId, screen)] = index;
    lastApplied[screen] = id;

    const bag = pick.bags[screen];
    if (bag) bags[screenKey(pick.ruleId, screen)] = bag;
  });
}

/**
 * Align the in-memory rotation with an image that was applied **outside** this
 * module — a native rule fire reported by `WallflowWallpaperApplied`.
 *
 * The native runner keeps its own cursor and has already moved past [imageId];
 * without this the JS cursors would still point at the previous turn, so
 * `peekNext()` would present the image that just applied as "next" and the next
 * foreground pick could repeat it. Recording the applied image here makes both
 * halves of the engine agree again.
 *
 * Idempotent: applying the same image twice leaves the cursors where one call
 * put them.
 */
export function noteApplied(rule: Rule, screen: Screen, imageId: string): void {
  if (!imageId) return;

  lastApplied[screen] = imageId;

  const list = rule.screens?.[screen] ?? [];
  const index = list.indexOf(imageId);
  if (index < 0) return;
  cursors[screenKey(rule.id, screen)] = index;

  // A paired sequence shares one step across its screens; rebuild it from the
  // applied index so the next pick starts behind the image that is on screen.
  const plan = planForRule(rule);
  if (
    plan &&
    plan.sequenceScreens.includes(screen) &&
    plan.sequenceLength > 0
  ) {
    cursors[sequenceKey(rule.id)] = index % plan.sequenceLength;
  }
}

/** A rule may only run when at least one of the screens it targets has images. */
export function isRunnable(rule: Rule): boolean {
  if (!rule.active) return false;
  const lock = rule.screens?.lock?.length ?? 0;
  const home = rule.screens?.home?.length ?? 0;
  return lock > 0 || home > 0;
}

/** The first enabled rule that can actually run. */
export function activeRule(rules: Rule[]): Rule | null {
  return rules.find(isRunnable) ?? null;
}

/* ------------------------------------------------------------------ firing */

/** Interval length of an interval rule, in minutes. */
export function intervalMinutesFor(rule: Rule): number {
  const config = rule.config as Record<string, unknown> | undefined;
  const parsed = Number(config?.minutes ?? DEFAULT_INTERVAL_MINUTES);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed)
    : DEFAULT_INTERVAL_MINUTES;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Wall-clock time a daily / weekday rule aims at, normalised to `HH:MM`. */
function clockOf(rule: Rule): string {
  const config = rule.config as Record<string, unknown> | undefined;
  const raw = typeof config?.at === 'string' ? config.at.trim() : '';
  return /^\d{1,2}:\d{2}$/.test(raw) ? raw : DEFAULT_CLOCK;
}

/** `YYYY-MM-DD` of a local date. */
function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The daily slot a rule fires into, e.g. `2026-12-11@08:00`.
 *
 * A daily / weekday / sunrise rule consumes exactly one slot per day, so the
 * slot key is what makes "already fired today" detectable across restarts.
 * Daily / weekday use the rule's own clock time (`date@HH:MM`, exactly what
 * `RuleRunner.slotKeyFor` builds); sunrise uses the event
 * (`date@sunrise` / `date@sunset`) because its wall-clock time moves through the
 * year. `parallax` (光栅壁纸) deliberately has **no slot**: it is event driven
 * (app start / wallpaper change) and is not scheduled on a clock at all. Other
 * trigger kinds have no slot and return null.
 */
export function fireSlotFor(rule: Rule, now: Date): string | null {
  const trigger = triggerOf(rule);
  if (trigger === 'sunrise') return `${dayKey(now)}@${sunEventOf(rule)}`;
  if (trigger !== 'daily' && trigger !== 'weekday') {
    return null;
  }
  return `${dayKey(now)}@${clockOf(rule)}`;
}

/** The weekdays a weekday rule is limited to (`Date.getDay()`, Sunday = 0). */
export function selectedWeekdays(rule: Rule): number[] {
  const config = (rule.config ?? {}) as Record<string, unknown>;
  if (!Array.isArray(config.days)) return [];
  const days = config.days
    .map(entry => Number(entry))
    .filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
  return Array.from(new Set(days));
}

/** True when a weekday rule may fire on [date]; no day set means "every day". */
export function isSelectedWeekday(rule: Rule, date: Date): boolean {
  const days = selectedWeekdays(rule);
  return days.length === 0 || days.includes(date.getDay());
}

/**
 * Trigger gate. Rejects:
 *   • an interval rule while `now - lastFireAt` is below its full interval
 *     (`now - lastFireAt >= minutes`, no early fire),
 *   • a daily / weekday / sunrise rule that already fired into the
 *     current slot (`date@HH:MM` / `date@sunrise|sunset`), and
 *   • a weekday rule on a day the user did not select.
 *
 * `parallax` (光栅壁纸) has no clock, no weekday set and no slot: it is event
 * driven, so this gate always lets it through (the native push applies it
 * directly, see `WallpaperModule.syncRules` / `RuleRunner.applyParallax`).
 *
 * Broadcast triggers (`screen`) and device polls (`battery` / `wifi`) have no
 * clock gate here: the receiver applies the former and the native service tick
 * latches the latter, so this returns true for them.
 *
 * `lastFireAt` comes from the persisted store (`ruleFires`), so the gate also
 * holds across an app restart.
 */
export function canFire(
  rule: Rule,
  last: RuleFireState | null | undefined,
  now: number = Date.now()
): boolean {
  const trigger = triggerOf(rule);
  const at = new Date(now);

  // "Same as daily, but only on the selected weekdays."
  if (trigger === 'weekday' && !isSelectedWeekday(rule, at)) {
    return false;
  }

  const slot = fireSlotFor(rule, at);
  if (slot) return !last || last.lastSlot !== slot;

  if (trigger === 'interval') {
    const interval = intervalMinutesFor(rule) * 60_000;
    return !last || now - last.lastFireAt >= interval;
  }

  // screen / battery / wifi: evaluated by their own path, not the gate.
  return true;
}

/* --------------------------------------------------------- display name */

/**
 * Auto-generated rule names the app has written into `rule.name` over time:
 *
 *   • `ruleDisplayName()`'s own output (每 30 分钟切换, 每天 08:00 切换, …),
 *   • RuleScreen's old `triggerDescription()` (每4小时轮换壁纸, 每次亮屏时切换, …),
 *   • the WebView build's `trigger.descRandom` string (每小时轮换壁纸).
 *
 * A stored name that matches one of these is a *default* the app computed when
 * the rule was created, not a choice the user made, so it must never override
 * the derived name — that is the bug where a 1-minute rule kept saying
 * "每小时轮换壁纸". Any other non-empty string is a custom name and wins.
 */
const AUTO_NAME_PATTERNS: readonly RegExp[] = [
  // 每 30 分钟切换 / 每30分钟轮换壁纸 / 每分钟切换
  /^每\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十]+)?\s*分钟(?:切换壁纸|切换|轮换壁纸)$/,
  // 每 4 小时切换 / 每四小时轮换壁纸 / 每小时轮换壁纸
  /^每\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十]+)?\s*小时(?:切换壁纸|切换|轮换壁纸)$/,
  // 每天 08:00 切换 / 每天8:00轮换壁纸
  /^每天\s*\d{1,2}:\d{2}\s*(?:切换壁纸|切换|轮换壁纸)$/,
  // 工作日 08:00 切换
  /^工作日\s*\d{1,2}:\d{2}\s*(?:切换壁纸|切换|轮换壁纸)$/,
  // 每周 08:00 切换 / the old 每周按计划轮换壁纸
  /^每周\s*\d{1,2}:\d{2}\s*(?:切换壁纸|切换|轮换壁纸)$/,
  /^每周按计划轮换壁纸$/,
  // 每次亮屏切换 / 每次亮屏时切换, and the 每次解锁… names (the unlock trigger
  // still exists, so both generated names may go stale when the trigger changes)
  /^每次亮屏(?:时)?切换(?:壁纸)?$/,
  /^每次解锁(?:时)?切换(?:壁纸)?$/,
  // 电量低于 20% 时切换 / 电量低于 20%
  /^电量低于\s*\d+\s*%\s*(?:时)?(?:切换)?$/,
  // 连接 Wi-Fi 时切换 / 连接「家」时
  /^连接\s*(?:「[^」]*」|Wi-?Fi)\s*时(?:切换)?$/,
  // 日出切换 / 日落切换 / 日出/日落切换
  /^(?:日出|日落)(?:\s*\/\s*(?:日出|日落))?切换$/,
  // 光栅壁纸切换 08:00
  /^光栅壁纸切换\s*\d{1,2}:\d{2}$/,
];

/** True when the app itself generated this name (so it may go stale). */
function isAutoRuleName(name: string): boolean {
  const trimmed = name.trim();
  return AUTO_NAME_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** `HH:MM`, zero-padded — what the daily / weekday names show. */
function clockLabel(rule: Rule): string {
  const [hours, minutes] = clockOf(rule).split(':');
  return `${pad(Number(hours))}:${pad(Number(minutes))}`;
}

/* --------------------------------------------------------- trigger due text */

/**
 * Battery latch hysteresis, mirroring `RuleScheduler.BATTERY_RESET_MARGIN`:
 * once a battery rule fired below its threshold, it is re-armed only after the
 * level climbs **more than** this many percent above it. Without the margin a
 * level hovering at the threshold would fire again on every service tick.
 */
export const BATTERY_RESET_MARGIN = 5;

/** A percent clamped to the whole 0…100 the native tick evaluates. */
function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** `Rule.config.threshold` as the whole percent the native tick evaluates. */
export function batteryThresholdFor(rule: Rule): number {
  const config = rule.config as Record<string, unknown> | undefined;
  const parsed = Number(config?.threshold ?? 20);
  return Number.isFinite(parsed) ? clampPercent(parsed) : 20;
}

/** The level at which the battery latch releases (`threshold + 5`). */
export function batteryResetLevelFor(rule: Rule): number {
  return clampPercent(batteryThresholdFor(rule) + BATTERY_RESET_MARGIN);
}

/** `Rule.config.ssid` of a wifi rule, trimmed; "" means "any Wi-Fi". */
export function wifiSsidFor(rule: Rule): string {
  const config = rule.config as Record<string, unknown> | undefined;
  return typeof config?.ssid === 'string' ? config.ssid.trim() : '';
}

/**
 * The diagnostics label of a battery trigger's next due — `低于 N% 时`, the
 * exact wording the rule editor previews for the `下次可触发` row. The trigger
 * has no clock time of its own: it fires on the first service-tick sample that
 * sees the level below the threshold, then stays latched until the level is
 * [BATTERY_RESET_MARGIN] above it.
 */
export function batteryDueLabel(threshold: unknown): string {
  const parsed = Number(threshold ?? 20);
  return `低于 ${Number.isFinite(parsed) ? clampPercent(parsed) : 20}% 时`;
}

/**
 * The diagnostics label of a wifi trigger's next due — `连接「SSID」时`. With
 * no SSID configured the rule watches any network, so the label degrades to
 * `连接 Wi-Fi 时` instead of inventing a name.
 */
export function wifiDueLabel(ssid: unknown): string {
  const name = typeof ssid === 'string' ? ssid.trim() : '';
  return name ? `连接「${name}」时` : '连接 Wi-Fi 时';
}

/**
 * The `下次可触发` text of a rule, for the diagnostics surface and the editor
 * preview:
 *
 *   battery  低于 20% 时            (the latch, not a clock time)
 *   wifi     连接「家」时            (the connection, not a clock time)
 *   sunrise  日出 06:42             (the real local solar time)
 *   daily    每天 08:00 / weekday 工作日 08:00
 *   unlock   每次解锁时              (the ACTION_USER_PRESENT broadcast)
 *   parallax 启用即生效              (no clock at all: event driven)
 *
 * Interval / screen have no label: their due time is either relative to the
 * last fire or an event, and the caller owns that wording. Returns "" so a
 * caller can simply skip an empty row instead of having to know the kinds.
 */
export function nextDueLabel(
  rule: Rule,
  now: Date,
  coordinates: Coordinates | null
): string {
  switch (triggerOf(rule)) {
    case 'battery':
      return batteryDueLabel(batteryThresholdFor(rule));
    case 'wifi':
      return wifiDueLabel(wifiSsidFor(rule));
    case 'sunrise': {
      const at = new Date(nextSolarFireAt(rule, now, coordinates));
      const event = sunEventOf(rule) === 'sunset' ? '日落' : '日出';
      return `${event} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    }
    case 'daily':
      return `每天 ${clockLabel(rule)}`;
    case 'weekday':
      return `工作日 ${clockLabel(rule)}`;
    case 'unlock':
      return '每次解锁时';
    case 'parallax':
      return '启用即生效';
    default:
      return '';
  }
}

/**
 * The name a rule's trigger + config imply, ignoring whatever is stored:
 *
 *   interval  → 每 30 分钟切换 / 每 4 小时切换 (unit follows the value)
 *   daily     → 每天 08:00 切换
 *   weekday   → 工作日 08:00 切换
 *   screen    → 每次亮屏切换
 *   unlock    → 每次解锁切换
 *   parallax  → 光栅壁纸 (no clock: it applies the engine itself)
 *   battery   → 电量低于 20% 时切换
 *   wifi      → 连接 Wi-Fi 时切换
 *   sunrise   → 日出切换 / 日落切换 (config.when)
 *
 * Pure: no store and no clock. The trigger is read as a string because the
 * editor also writes `parallax` / `sunrise`, which the persisted Rule union
 * may predate in older payloads.
 */
export function ruleDefaultName(rule: Rule): string {
  const trigger = rule.trigger as string;
  switch (trigger) {
    case 'interval': {
      const minutes = intervalMinutesFor(rule);
      if (minutes < 60) return `每 ${minutes} 分钟切换`;
      const hours = minutes / 60;
      const shown = Number.isInteger(hours)
        ? String(hours)
        : String(Math.round(hours * 100) / 100);
      return `每 ${shown} 小时切换`;
    }
    case 'daily':
      return `每天 ${clockLabel(rule)} 切换`;
    case 'weekday':
      return `工作日 ${clockLabel(rule)} 切换`;
    case 'screen':
      return '每次亮屏切换';
    case 'unlock':
      return '每次解锁切换';
    case 'parallax':
      // No "切换 08:00" any more: a 光栅壁纸 rule has no time config.
      return '光栅壁纸';
    case 'battery':
      return `电量低于 ${batteryThresholdFor(rule)}% 时切换`;
    case 'wifi':
      return '连接 Wi-Fi 时切换';
    case 'sunrise': {
      const config = rule.config as Record<string, unknown> | undefined;
      return config?.when === 'sunset' ? '日落切换' : '日出切换';
    }
    default:
      // Unknown future trigger: keep a custom name if there is one.
      return rule.name?.trim() || '自动切换壁纸';
  }
}

/**
 * What the rule list, the hero and the detail title show for one rule.
 *
 * The stored `rule.name` is the user-editable override, honoured whenever it is
 * really a choice. A name the app generated itself (AUTO_NAME_PATTERNS) is
 * stale by definition once the config changes, and a blank name has nothing to
 * show, so both fall back to `ruleDefaultName(rule)`.
 */
export function ruleDisplayName(rule: Rule): string {
  const derived = ruleDefaultName(rule);
  const stored = typeof rule.name === 'string' ? rule.name.trim() : '';
  if (!stored || stored === derived) return derived;
  return isAutoRuleName(stored) ? derived : stored;
}

/** Test hook: forget every cursor, shuffle bag and last-applied image. */
export function resetRotation(): void {
  Object.keys(cursors).forEach((id) => delete cursors[id]);
  Object.keys(bags).forEach((id) => delete bags[id]);
  lastApplied.lock = null;
  lastApplied.home = null;
}
