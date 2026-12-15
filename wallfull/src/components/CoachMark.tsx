/**
 * CoachMark — the spotlight overlay the first-run guide uses to point at one
 * control at a time, plus the shared `useCoach()` hook every screen registers
 * its target with.
 *
 * SHAPE
 *
 *   full-screen overlay (absolute fill, z 60)
 *     ┌ dim layer ────────────────────────────────┐
 *     │ rgba(0, 0, 0, 0.72) everywhere except a   │
 *     │ transparent, 14px-rounded hole at `rect`  │
 *     └───────────────────────────────────────────┘
 *     ┌ tooltip ──────────────────────────────────┐
 *     │ title 15/700 · text 13/--text-2           │
 *     │ [跳过]                          [下一步]  │
 *     └───────────────────────────────────────────┘
 *
 * THE HOLE IS ONE SVG PATH, NOT FOUR DIM BOXES. The dim is a single subpath
 * covering the whole window plus a second, rounded-rect subpath for the hole,
 * filled with `fillRule="evenodd"`: the second subpath is subtracted even where
 * it overlaps the first, so the hole is genuinely transparent — the screen shows
 * through it untouched — and the four corners of the hole stay rounded. Four
 * dim Views around the hole would leave the corner pixels either dimmed or
 * wrongly lit, and a transparent inner View would not survive the rounded
 * corners at all. react-native-svg is already a dependency (TopBar / the brand
 * mark / the scrims), so this costs no new native module.
 *
 * A hairline ring (white at 22%) traces the hole. On a #0B0B0D app the 72% dim
 * is subtle, and the ring is what makes the lit region read as a deliberate
 * spotlight instead of a rendering hole.
 *
 * THE TOOLTIP PICKS ITS SIDE. It sits `TOOLTIP_GAP` below the hole when the
 * space below the hole is the larger half of the window, and `TOOLTIP_GAP`
 * above it otherwise — so a mark on the carousel (upper half) gets its copy
 * underneath, and a mark on the bottom bar gets it on top, and neither ever
 * covers the thing it is pointing at. The tooltip grows away from the hole:
 * when it sits above, it is anchored by `bottom`, so its auto height can never
 * push it over the hole.
 *
 * THE OVERLAY IS MODAL. It claims the touch responder (`onStartShouldSetResponder`)
 * so the screen underneath is inert while a mark is up; the two buttons inside
 * the tooltip still answer because a Pressable deeper in the tree wins the
 * responder before this container is offered it.
 *
 * ENTRANCE — 180ms, native driver only: the dim fades 0 → 1, the tooltip fades
 * in and scales 0.94 → 1 (Easing.out(Easing.cubic)). One Animated.Value drives
 * both. The dim is faded as a whole layer, but the scale lives on the tooltip
 * alone: scaling the dim would pull its edges in during the first frames and
 * flash the app behind it.
 *
 * The component renders nothing while `rect` has no area (a caller that has not
 * measured its target yet), so a mark can never appear pointing at nothing.
 *
 * ---------------------------------------------------------------------------
 * THE SHARED STORE (`useCoach`)
 * ---------------------------------------------------------------------------
 *
 * A coach mark is a fact about the user, not about one screen: "the carousel
 * has been explained" stays true after Home is left. So the progress and the
 * on-screen mark live in ONE module-level store instead of in a screen:
 *
 *   keys      CoachKey — a closed union of every target the guide teaches; the
 *             copy for each lives in COACH_COPY, so a screen never writes text
 *   order     COACH_ORDER — the sequence a fresh install walks them in
 *   targets   key → window rect, published by the screen that owns the target
 *   done      the set of keys already shown, persisted under `wallflow:coach`
 *
 * A screen opts in with three lines:
 *
 *   const addRef = useRef<React.ComponentRef<typeof View>>(null);
 *   useCoach('rules.add', addRef);
 *   …
 *   <Pressable ref={addRef} … />
 *
 * `useCoach(key, target, active)` measures the target (or takes a rect
 * directly, for the shell's mirrored Home geometry) and publishes it while the
 * screen is focused and `active` is true; the shell renders the ONE CoachMark
 * for whichever key is first in COACH_ORDER among the published targets. So:
 *
 *   • the mark is drawn once, above the scrim and the tab bar, by App.tsx —
 *     a mark rendered inside a screen would be clipped by the VerticalPager and
 *     would sit below the shell's chrome;
 *   • two screens can never show two marks at once: the store picks a single
 *     winner, and 下一步 marks it done so the next key takes over;
 *   • 跳过 dismisses the whole guide (every key), not just the mark on screen,
 *     which is what the old single-shot guide did;
 *   • measurement keeps polling while a key is pending, because a target can
 *     appear late (a FlatList row that streams in, the Pools page sliding up
 *     from below) and can move (a list scrolling under a fixed header). A mark
 *     is only ever drawn from a fresh rect.
 *
 * NOTHING IS SHOWN BEFORE THE STORED PROGRESS HAS BEEN READ (`ready`), so a
 * returning user never sees a mark flash on launch.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
} from 'react-native';
import { NavigationContext } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Svg, { Path, Rect as SvgRect } from 'react-native-svg';

import ScalePressable from './Pressable/ScalePressable';
import { useT } from '../i18n';
import { colors, radius } from '../theme';

/**
 * The dim. 0.72 keeps the screen readable as context while every non-spotlight
 * control is clearly out of play (the reference WebView sheets use the same
 * weight).
 */
const DIM_COLOR = 'rgba(0, 0, 0, 0.72)';
/** The ring around the hole: white at 22%, 1.5px — an outline, never a border. */
const RING_COLOR = 'rgba(255, 255, 255, 0.22)';
const RING_WIDTH = 1.5;
/** The hole's corner radius — 14, the design language's control radius. */
const HOLE_RADIUS = 14;

/** The entrance: fade + scale, 180ms (the app's `timing.fast`). */
const ENTER_MS = 180;
/** The tooltip starts this much smaller than its resting scale. */
const ENTER_SCALE = 0.94;

/** Window gutter of the tooltip: it never touches a screen edge. */
const TOOLTIP_GUTTER = 20;
/** Distance between the hole and the tooltip. */
const TOOLTIP_GAP = 14;
/** Tooltip padding. */
const TOOLTIP_PAD = 16;
/** The one action plate of the tooltip (下一步): 36 high, 10 radius. */
const ACTION_H = 36;
const ACTION_PAD_X = 16;
const ACTION_RADIUS = radius.sm; // 10

/* ------------------------------------------------------------------ targets */

/**
 * Every control the guide can teach, in one closed union. The list is the whole
 * contract between the coach store and the app: a typo in a screen's key is a
 * TypeScript error, and a key with no copy cannot compile.
 */
export type CoachKey =
  | 'home.carousel'
  | 'home.card'
  | 'home.tabbar'
  | 'pools.new'
  | 'pools.allphotos'
  | 'photos.filter'
  | 'rules.add'
  | 'rules.switch'
  | 'settings.backup'
  | 'preview.apply';

/**
 * The order a fresh install walks the marks in. The shell's Home marks come
 * first (they are what a new user sees), then the album page, the library, the
 * rule list, settings and finally the preview. A key only ever competes with
 * the keys registered at the same moment, so the order matters most for the
 * three Home marks and the two album-page marks.
 */
export const COACH_ORDER: readonly CoachKey[] = [
  'home.carousel',
  'home.card',
  'home.tabbar',
  'pools.new',
  'pools.allphotos',
  'photos.filter',
  'rules.add',
  'rules.switch',
  'settings.backup',
  'preview.apply',
];

/**
 * The copy of one mark: one line of what it is, one of what it does. Only the
 * dictionary keys live here — `useCoachMark` resolves them with the live `t`,
 * so the marks follow the language switch like every other screen.
 */
const COACH_COPY_KEYS: Readonly<
  Record<CoachKey, { readonly titleKey: string; readonly textKey: string }>
> = {
  'home.carousel': {
    titleKey: 'coach.homeCarousel.title',
    textKey: 'coach.homeCarousel.text',
  },
  'home.card': {
    titleKey: 'coach.homeCard.title',
    textKey: 'coach.homeCard.text',
  },
  'home.tabbar': {
    titleKey: 'coach.homeTabbar.title',
    textKey: 'coach.homeTabbar.text',
  },
  'pools.new': {
    titleKey: 'coach.poolsNew.title',
    textKey: 'coach.poolsNew.text',
  },
  'pools.allphotos': {
    titleKey: 'coach.poolsAllPhotos.title',
    textKey: 'coach.poolsAllPhotos.text',
  },
  'photos.filter': {
    titleKey: 'coach.photosFilter.title',
    textKey: 'coach.photosFilter.text',
  },
  'rules.add': {
    titleKey: 'coach.rulesAdd.title',
    textKey: 'coach.rulesAdd.text',
  },
  'rules.switch': {
    titleKey: 'coach.rulesSwitch.title',
    textKey: 'coach.rulesSwitch.text',
  },
  'settings.backup': {
    titleKey: 'coach.settingsBackup.title',
    textKey: 'coach.settingsBackup.text',
  },
  'preview.apply': {
    titleKey: 'coach.previewApply.title',
    textKey: 'coach.previewApply.text',
  },
};

/* ------------------------------------------------------------- persistence */

/**
 * One key, two formats:
 *
 *   '["home.carousel","home.card",…]'  the current format — the set of keys
 *                                      already shown
 *   '0' | '1' | '2'                    the first-run guide's old numeric
 *                                      progress (0 = nothing, 1 = carousel,
 *                                      2 = both Home marks)
 *
 * The legacy form is read so an install that already finished the two-step
 * Home guide is not walked through it again; the new marks beyond Home are
 * still pending, which is the point of this pass.
 */
const STORAGE_KEY = 'wallflow:coach';

/** The three keys the legacy numeric progress covered, in step order. */
const HOME_KEYS: readonly CoachKey[] = ['home.carousel', 'home.card', 'home.tabbar'];

function isCoachKey(value: unknown): value is CoachKey {
  return typeof value === 'string' && COACH_ORDER.indexOf(value as CoachKey) >= 0;
}

/** Parse the stored progress; anything unreadable is a fresh install. */
function parseDone(raw: string | null): Set<CoachKey> {
  const done = new Set<CoachKey>();
  if (raw === null) return done;

  const text = raw.trim();
  if (!text.startsWith('[')) {
    const step = Number(text);
    if (!Number.isFinite(step)) return done;
    // 0 → none, 1 → carousel, 2 → the whole Home trio (the legacy "done")
    const count = Math.max(0, Math.min(HOME_KEYS.length, Math.trunc(step)));
    for (let index = 0; index < count; index += 1) done.add(HOME_KEYS[index]);
    return done;
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      parsed.forEach((value) => {
        if (isCoachKey(value)) done.add(value);
      });
    }
  } catch {
    /* a corrupted document is a fresh install */
  }
  return done;
}

/* ------------------------------------------------------------------- store */

/** One rect in window coordinates — the same space `useWindowDimensions` uses. */
export type CoachRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type CoachSnapshot = {
  /**
   * True once the stored progress has been read. A mark never appears before
   * this: a returning user must not see one flash while the disk is answering.
   */
  readonly ready: boolean;
  /** The keys already shown (or skipped). */
  readonly done: ReadonlySet<CoachKey>;
  /** The targets currently on screen, keyed by mark. */
  readonly targets: ReadonlyMap<CoachKey, CoachRect>;
};

const EMPTY_TARGETS: ReadonlyMap<CoachKey, CoachRect> = new Map();

let snapshot: CoachSnapshot = {
  ready: false,
  done: new Set<CoachKey>(),
  targets: EMPTY_TARGETS,
};
let loadStarted = false;
const listeners = new Set<() => void>();

const getSnapshot = (): CoachSnapshot => snapshot;

function publish(next: CoachSnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // The first subscriber starts the one disk read; a re-subscribe is a no-op.
  ensureLoaded();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Read the progress once. A failed read leaves every key pending rather than
 * swallowing the guide: storage being unavailable must not cost the user the
 * explanation of the app they just installed.
 */
function ensureLoaded(): void {
  if (loadStarted) return;
  loadStarted = true;
  AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      publish({ ready: true, done: parseDone(raw), targets: snapshot.targets });
    })
    .catch(() => {
      publish({ ready: true, done: snapshot.done, targets: snapshot.targets });
    });
}

function persistDone(done: ReadonlySet<CoachKey>): void {
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(done))).catch(() => {
    /* storage unavailable — the session still advances, the next launch repeats */
  });
}

function sameRect(a: CoachRect, b: CoachRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Publish / refresh one target. A rectangle that did not move is a no-op. */
function setTarget(key: CoachKey, rect: CoachRect): void {
  const previous = snapshot.targets.get(key);
  if (previous && sameRect(previous, rect)) return;
  const targets = new Map(snapshot.targets);
  targets.set(key, rect);
  publish({ ...snapshot, targets });
}

/** The target left the screen (blur, unmount, dismissed): stop pointing at it. */
function clearTarget(key: CoachKey): void {
  if (!snapshot.targets.has(key)) return;
  const targets = new Map(snapshot.targets);
  targets.delete(key);
  publish({ ...snapshot, targets });
}

/**
 * The mark on screen: the first key in COACH_ORDER that is still pending AND
 * has a live target. Everything else waits its turn — that is what makes the
 * guide a sequence rather than a pile of overlays.
 */
function pickKey(state: CoachSnapshot): CoachKey | null {
  if (!state.ready) return null;
  for (const key of COACH_ORDER) {
    if (state.done.has(key)) continue;
    if (state.targets.has(key)) return key;
  }
  return null;
}

/**
 * 下一步 — the mark on screen (`key`) is done; the next pending one takes over.
 * The key is passed in rather than derived again: the shell is looking at the
 * mark it pressed, and the store may already have moved on (a screen blurring
 * while the button is being tapped).
 */
export function advanceCoach(key: CoachKey): void {
  if (snapshot.done.has(key)) return;
  const done = new Set(snapshot.done);
  done.add(key);
  publish({ ...snapshot, done });
  persistDone(done);
}

/**
 * 跳过 — dismiss the WHOLE guide, exactly like the old single-shot version.
 * Every key is marked done in one write, so a user who does not want the tour
 * is never handed another mark on another screen.
 */
export function skipCoach(): void {
  const done = new Set<CoachKey>(COACH_ORDER);
  publish({ ...snapshot, done });
  persistDone(done);
}

/** The mark the shell should draw right now, or null. */
export type CoachMarkSpec = {
  readonly key: CoachKey;
  readonly rect: CoachRect;
  readonly title: string;
  readonly text: string;
};

/**
 * Read side for App.tsx: the single mark that is up, with its copy. Subscribing
 * here (not in every screen) is what keeps exactly one overlay in the tree.
 */
export function useCoachMark(): CoachMarkSpec | null {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const t = useT();
  return useMemo(() => {
    const key = pickKey(state);
    if (key === null) return null;
    const rect = state.targets.get(key);
    if (!rect) return null;
    const copy = COACH_COPY_KEYS[key];
    return { key, rect, title: t(copy.titleKey), text: t(copy.textKey) };
  }, [state, t]);
}

/* --------------------------------------------------------------- the hook */

/** How often a pending target is re-measured while its screen is focused. */
const MEASURE_POLL_MS = 500;

/**
 * The ref a screen holds for its target. React Native 0.89 types a host view
 * instance as `React.ComponentRef<typeof View>` (`ReactNativeElement`), which
 * is what carries `measureInWindow`; `RefObject<View>` is the function
 * component's own type and has no native methods.
 */
export type CoachViewRef = React.RefObject<React.ComponentRef<typeof View> | null>;

/** What a screen hands to `useCoach`: its element, or (for the shell) a rect. */
export type CoachTarget = CoachViewRef | CoachRect | null | undefined;

function isRectTarget(target: CoachTarget): target is CoachRect {
  return !!target && !('current' in target);
}

/**
 * A target only counts while it is wholly on screen. A row below the fold
 * (备份与恢复 on a fresh Settings page), the album page's disc while the pager
 * still shows Home, or a row scrolled half out of view are all measured — but a
 * hole clamped onto a sliver of the window would point at the wrong thing, so
 * those targets are dropped instead. The mark then simply waits for its target
 * to be reachable, which is exactly the moment it is worth showing.
 */
function isFullyOnScreen(rect: CoachRect): boolean {
  const { width, height } = Dimensions.get('window');
  return (
    rect.width >= 1 &&
    rect.height >= 1 &&
    rect.x >= -1 &&
    rect.y >= -1 &&
    rect.x + rect.width <= width + 1 &&
    rect.y + rect.height <= height + 1
  );
}

/**
 * Focus, without requiring a navigator. `useIsFocused()` throws outside a
 * navigation context, and the shell (which registers the Home marks) renders
 * the NavigationContainer, so it is outside every navigator. Reading the
 * context directly gives the same signal and degrades to "focused" for the
 * shell, which does its own gating through `active`.
 */
function useScreenFocus(): boolean {
  const navigation = React.useContext(NavigationContext);

  const subscribeFocus = useCallback(
    (onStoreChange: () => void) => {
      if (!navigation) return () => {};
      const unsubscribeFocus = navigation.addListener('focus', onStoreChange);
      const unsubscribeBlur = navigation.addListener('blur', onStoreChange);
      return () => {
        unsubscribeFocus();
        unsubscribeBlur();
      };
    },
    [navigation]
  );

  const focused = useCallback(() => navigation?.isFocused() ?? true, [navigation]);

  return useSyncExternalStore(subscribeFocus, focused, focused);
}

/**
 * Register a coach target. Call it unconditionally, next to the ref:
 *
 *   const addRef = useRef<React.ComponentRef<typeof View>>(null);
 *   useCoach('rules.add', addRef);
 *
 * `active` is the caller's own visibility gate (the pager page, an open sheet,
 * a hidden chrome bar); the hook ANDs it with the screen's focus. While the key
 * is pending and the gate is open, the target is measured on a short interval:
 * a FlatList row that streams in late, a page that slides up from below and a
 * list scrolling under a fixed header all move the target, and the hole must
 * always sit on the control it names.
 */
export function useCoach(key: CoachKey, target: CoachTarget, active = true): void {
  const focused = useScreenFocus();
  const done = useSyncExternalStore(
    subscribe,
    useCallback(() => snapshot.done.has(key), [key]),
    useCallback(() => snapshot.done.has(key), [key])
  );

  const enabled = active && focused && !done;
  const fixedRect = isRectTarget(target) ? target : null;

  useEffect(() => {
    if (!enabled) return;

    // The shell already knows the rect (it mirrors HomeScreen's column), so it
    // hands one over and there is nothing to measure.
    if (fixedRect) {
      if (isFullyOnScreen(fixedRect)) setTarget(key, fixedRect);
      else clearTarget(key);
      return () => clearTarget(key);
    }

    if (!target) return;

    const view = target as CoachViewRef;
    let cancelled = false;

    const measure = () => {
      const node = view.current;
      if (!node) return;
      node.measureInWindow((x: number, y: number, width: number, height: number) => {
        if (cancelled) return;
        const rect = { x, y, width, height };
        // Off screen (or mid-scroll) is not a target: drop it so the store
        // stops offering it and the mark cannot point at a stale box.
        if (!isFullyOnScreen(rect)) {
          clearTarget(key);
          return;
        }
        setTarget(key, rect);
      });
    };

    measure();
    const timer = setInterval(measure, MEASURE_POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTarget(key);
    };
  }, [enabled, fixedRect, key, target]);
}

/* ------------------------------------------------------------------ visuals */

export type CoachMarkProps = {
  /** The box to leave lit, in window coordinates (x / y from the window's top-left). */
  rect: CoachRect;
  /** One short line — what the spotlight is. */
  title: string;
  /** One or two short sentences — what the user can do with it. */
  text: string;
  /** The primary action's label. Defaults to 下一步. */
  stepLabel?: string;
  /** The dismiss action's label. Defaults to 跳过. */
  skipLabel?: string;
  /** Called by the primary action (下一步). */
  onNext: () => void;
  /** Called by the dismiss action (跳过). */
  onSkip: () => void;
};

const clamp = (value: number, min: number, max: number) =>
  value < min ? min : value > max ? max : value;

/**
 * The hole, clamped into the window. A rect that arrives partially offscreen
 * (a measurement taken while an animation was still running, say) is folded
 * onto the visible area instead of drawing outside the SVG's viewport.
 */
function clampHole(rect: CoachRect, width: number, height: number): CoachRect {
  const x1 = clamp(rect.x, 0, width);
  const y1 = clamp(rect.y, 0, height);
  const x2 = clamp(rect.x + rect.width, 0, width);
  const y2 = clamp(rect.y + rect.height, 0, height);
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

/**
 * The dim path: the whole window once, then the rounded hole, with even-odd
 * filling so the second subpath is punched out of the first. The hole's radius
 * folds down to half its shortest side, so a thin rect (the tab bar) rounds to
 * a capsule instead of overflowing its own geometry.
 */
function dimPath(hole: CoachRect, width: number, height: number): string {
  const r = holeRadius(hole);
  const { x, y, width: w, height: h } = hole;
  const right = x + w;
  const bottom = y + h;

  return [
    `M0 0H${width}V${height}H0Z`,
    `M${x + r} ${y}`,
    `H${right - r}`,
    `A${r} ${r} 0 0 1 ${right} ${y + r}`,
    `V${bottom - r}`,
    `A${r} ${r} 0 0 1 ${right - r} ${bottom}`,
    `H${x + r}`,
    `A${r} ${r} 0 0 1 ${x} ${bottom - r}`,
    `V${y + r}`,
    `A${r} ${r} 0 0 1 ${x + r} ${y}`,
    'Z',
  ].join(' ');
}

/** The hole's radius, folded to fit — shared by the path and the ring. */
function holeRadius(hole: CoachRect): number {
  return Math.max(0, Math.min(HOLE_RADIUS, hole.width / 2, hole.height / 2));
}

export function CoachMark({
  rect,
  title,
  text,
  stepLabel,
  skipLabel,
  onNext,
  onSkip,
}: CoachMarkProps) {
  const t = useT();
  const { width, height } = useWindowDimensions();
  /** Defaults: 下一步 / 跳过, in the language currently selected. */
  const resolvedStepLabel = stepLabel ?? t('onboarding.next');
  const resolvedSkipLabel = skipLabel ?? t('coach.skip');
  /** One value for the whole entrance: dim opacity, tooltip opacity, scale. */
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    progress.setValue(0);
    const entering = Animated.timing(progress, {
      toValue: 1,
      duration: ENTER_MS,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    entering.start();
    return () => entering.stop();
  }, [progress]);

  const hole = useMemo(() => clampHole(rect, width, height), [rect, width, height]);
  const path = useMemo(() => dimPath(hole, width, height), [hole, width, height]);
  const corner = holeRadius(hole);

  /**
   * Which side of the hole the tooltip goes on: the larger half of the window
   * wins, so the copy never covers the control it points at. Anchored by `top`
   * when it goes below and by `bottom` when it goes above, so the auto height
   * always grows away from the hole.
   */
  const below = height - (hole.y + hole.height) >= hole.y;
  const tooltipSide = below
    ? { top: hole.y + hole.height + TOOLTIP_GAP }
    : { bottom: height - hole.y + TOOLTIP_GAP };

  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [ENTER_SCALE, 1],
  });

  /**
   * The overlay is modal: it owns every touch that reaches it, so the dimmed
   * screen below stays inert. The tooltip's own buttons are deeper in the tree
   * and claim the responder first.
   */
  const claimTouch = useCallback((_event: GestureResponderEvent) => true, []);

  // A target with no area is not a target: dimming the whole screen to point at
  // nothing would only block the app. Every hook above has already run, so this
  // early exit is safe.
  if (hole.width < 1 || hole.height < 1) return null;

  return (
    <View
      style={styles.overlay}
      onStartShouldSetResponder={claimTouch}
      accessibilityViewIsModal
    >
      <Animated.View
        pointerEvents="none"
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[StyleSheet.absoluteFill, { opacity: progress }]}
      >
        <Svg width={width} height={height}>
          <Path d={path} fill={DIM_COLOR} fillRule="evenodd" />
          <SvgRect
            x={hole.x}
            y={hole.y}
            width={hole.width}
            height={hole.height}
            rx={corner}
            ry={corner}
            fill="none"
            stroke={RING_COLOR}
            strokeWidth={RING_WIDTH}
          />
        </Svg>
      </Animated.View>

      <Animated.View
        style={[
          styles.tooltip,
          tooltipSide,
          { opacity: progress, transform: [{ scale }] },
        ]}
      >
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.text}>{text}</Text>

        <View style={styles.actions}>
          <ScalePressable
            style={styles.skip}
            onPress={onSkip}
            pressedScale={0.96}
            haptic
            accessibilityRole="button"
            accessibilityLabel={resolvedSkipLabel}
            accessibilityHint={t('coach.skipHint')}
          >
            <Text style={styles.skipLabel}>{resolvedSkipLabel}</Text>
          </ScalePressable>

          <ScalePressable
            style={styles.next}
            onPress={onNext}
            pressedScale={0.96}
            haptic
            accessibilityRole="button"
            accessibilityLabel={resolvedStepLabel}
          >
            <Text style={styles.nextLabel}>{resolvedStepLabel}</Text>
          </ScalePressable>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  /* Above the bottom scrim (z 40) and the tab bar (z 50): the mark owns the screen. */
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 60,
  },

  /* The tooltip: the #1C1C22 card surface, 16px corners, with the soft
     0 12px 30px rgba(0,0,0,.35) shadow — no border. */
  tooltip: {
    position: 'absolute',
    left: TOOLTIP_GUTTER,
    right: TOOLTIP_GUTTER,
    padding: TOOLTIP_PAD,
    borderRadius: radius.lg, // 16
    backgroundColor: colors.cardTop,
    shadowColor: '#000000',
    shadowOpacity: 0.35,
    shadowRadius: 30,
    shadowOffset: { width: 0, height: 12 },
    elevation: 12,
  },
  title: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: 20,
  },
  text: {
    marginTop: 6,
    color: colors.text2,
    fontSize: 13,
    lineHeight: 19,
  },

  /* 跳过 on the left (a quiet text button), 下一步 on the right (the one accent
     plate): skip is always one tap away, never the accidental target. */
  actions: {
    marginTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  skip: {
    height: ACTION_H,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  skipLabel: {
    color: colors.text2,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
  },
  next: {
    height: ACTION_H,
    paddingHorizontal: ACTION_PAD_X,
    borderRadius: ACTION_RADIUS,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nextLabel: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 18,
  },
});

export default CoachMark;
