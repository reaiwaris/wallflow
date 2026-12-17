/**
 * VerticalPager — Home (page 0) and Pools (page 1) as ONE physical page.
 *
 * The tab bar used to render two separate screens: home.js and pools.js were
 * stacked in a bottom-tab navigator, so a switch always cut from one mounted
 * page to the other. This component hosts both screens in a single page that
 * slides vertically, exactly like the WebView's "home → pools" drag:
 *
 *   structure   both pages are mounted all the time, stacked in a two-screen
 *               tall track, each exactly one screen high. The track rides a
 *               single `Animated.Value` translateY that rests at 0 (Home) or
 *               -height (Pools).
 *
 *   drag        a PanResponder in the CAPTURE phase (root → leaf, before any
 *               child Pressable or native scroller) claims a vertical drag —
 *               but only once the finger has actually travelled far enough to
 *               be a drag. Taps are never claimed: the claim threshold sits
 *               above the platform's ~8dp touch slop and above Home's 6px tap
 *               slop, so a thumb that rolls a few points while landing still
 *               finishes its Pressable press. Once claimed it writes
 *               `translateY` from the finger delta:
 *               value = clamp(start + resisted(dy), -height, 0). The first few
 *               pixels of travel meet a slight resistance (small drags move the
 *               page less than the finger); past that the page follows 1:1.
 *
 *   release     past 25% of the screen height, or with velocity past 0.5 in
 *               the drag's direction, the pager commits to the other page:
 *               220ms, Easing.out(Easing.cubic), native driver. Anything else
 *               settles back to the current page with the same 220ms cubic-out
 *               timing. Both transitions use Animated.timing on the native
 *               driver, never a spring.
 *               A terminated drag (a modal or a navigation took the touch)
 *               never commits but still settles back to the committed page,
 *               and every per-gesture ref plus the pages' scroll hold is
 *               released on the way out — a release can never leave the track
 *               parked between pages with the wrong page inert.
 *
 *   haptics     the commit is felt, not just seen. `swipe()` (services/
 *               haptics) fires once, at the moment the page is decided and
 *               before the glide starts — for a released drag and for a tab-bar
 *               tap alike, because both go through `commitPage`. While the
 *               drag is live, crossing 30% of the page height — the boundary
 *               past which releasing would commit — ticks `select()` once, so
 *               the page reads as "armed"; the latch clears again only below
 *               the 25% commit distance and two ticks are always at least
 *               120ms apart.
 *
 * Both pages keep their own scrolling. Vertical drags are only claimed in the
 * direction that can actually change the page (up on Home, down on Pools), and
 * the Pools grid keeps a downward drag for itself until it reaches the top
 * (the `pageOneScrollRef` hand-off below). While the pager holds a gesture it
 * reports `onDragStateChange(true)` and the pages pass that down as
 * `isPagerDragging` to their FlatLists, which set `scrollEnabled={false}` for
 * as long as the finger is down. When the pager is idle the lists scroll
 * normally.
 *
 * The shell's tab bar is outside this component's subtree, so the current page
 * is mirrored in the tiny module-level store at the top of this file. The bar
 * reads it with `usePagerPage()` for its highlight, and its Home / Pools taps
 * call `goToPagerPage()` so a tab press is the SAME 220ms translateY animation
 * as a completed swipe — never a jump. Only `Rules` is still a real tab route;
 * both `Home` and `Pools` are pages of this pager.
 *
 * Android note (why the touch-down guard exists). A native ScrollView
 * intercepts the drag once the finger passes the platform's ~8dp touch slop,
 * and from then on JSTouchDispatcher stops delivering touches to JS, so a
 * capture claim that arrives at 8px would be too late. `ReactScrollView`
 * returns false from onInterceptTouchEvent while `scrollEnabled` is false, so
 * a touch-down on the Pools page that could become a downward page drag holds
 * the list one step early (armed guard). The first move that clearly belongs
 * to the list (an upward drag, or a sideways one) hands it straight back.
 * Home has no vertical scroller — its carousel is horizontal — so it needs no
 * guard.
 *
 * Core Animated + PanResponder only: no reanimated, no gesture-handler.
 */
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
  PanResponder,
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
  type PanResponderGestureState,
} from 'react-native';

import { select, swipe } from '../services/haptics';
import { colors } from '../theme';

/* ------------------------------------------------------------------ store */

/** Page 0 is Home, page 1 is Pools. */
export type PagerPage = 0 | 1;

/**
 * The shell's tab bar lives outside the navigator (and therefore outside this
 * component), so the page it should highlight cannot be a component prop. This
 * module-level store is the same one-directional hand-off PreviewScreen uses
 * for the immersive flag: this component writes the page, App.tsx reads it
 * with `usePagerPage()` through useSyncExternalStore.
 */
let currentPage: PagerPage = 0;
const pageListeners = new Set<() => void>();

function emitPage(page: PagerPage): void {
  if (page === currentPage) return;
  currentPage = page;
  pageListeners.forEach((listener) => listener());
}

function subscribePage(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => {
    pageListeners.delete(listener);
  };
}

const getPage = (): PagerPage => currentPage;

/** Read side — App.tsx paints the tab bar from this. */
export function usePagerPage(): PagerPage {
  return useSyncExternalStore(subscribePage, getPage, getPage);
}

/** The mounted pager, if the Home tab has ever been visited. */
type PagerHandle = { goTo: (page: PagerPage) => void };

let mountedPager: PagerHandle | null = null;

/**
 * Write side — the tab bar's Home / Pools taps. The mounted pager animates its
 * translateY to the page (no jump); if the Home tab was never visited the page
 * is only remembered, so the first mount lands there directly.
 */
export function goToPagerPage(page: PagerPage): void {
  if (mountedPager) {
    mountedPager.goTo(page);
    return;
  }
  emitPage(page);
}

/* ----------------------------------------------------------------- tokens */

/** Commit when the drag travelled past a quarter of the screen. */
const COMMIT_DISTANCE_RATIO = 0.25;
/** …or when the release velocity passes 0.5 in the drag's direction. */
const COMMIT_VELOCITY = 0.5;
/** The committed glide and the return-to-rest: 220ms, cubic-out. */
const SETTLE_MS = 220;
/** The curve every page motion settles on (commit and spring-back alike). */
const SETTLE_EASE = Easing.out(Easing.cubic);

/**
 * A small drag meets a slight resistance: the first {@link RESIST_DISTANCE}
 * pixels of finger travel move the page at {@link RESIST_FACTOR} of that
 * distance, so a hesitant touch nibbles at the page instead of yanking it.
 * Beyond the band the page follows the finger 1:1 again; the two pieces meet
 * so there is no jump at the boundary.
 */
const RESIST_DISTANCE = 28;
const RESIST_FACTOR = 0.6;

/** Finger travel → page travel, with the small-drag resistance band applied. */
function resistedDy(dy: number): number {
  const distance = Math.abs(dy);
  const travel =
    distance <= RESIST_DISTANCE
      ? distance * RESIST_FACTOR
      : RESIST_DISTANCE * RESIST_FACTOR + (distance - RESIST_DISTANCE);
  return dy < 0 ? -travel : travel;
}

/**
 * The drag "arms" once the page has slid 30% of the screen away from the page
 * it is committed to. That is past the 25% commit distance, i.e. the release
 * would now change the page — the one boundary in the gesture worth feeling.
 */
const ARM_RATIO = 0.3;
/**
 * …and it re-arms only once the page has fallen back inside the no-commit
 * zone, so a finger held on the boundary ticks once instead of tapping away.
 */
const ARM_REARM_RATIO = COMMIT_DISTANCE_RATIO;
/**
 * At most one arm tick per 120ms: longer than a frame, so a jitter around 30%
 * cannot fire a stream of ticks (the service has its own 12ms guard; this is
 * the gesture-level one).
 */
const ARM_THROTTLE_MS = 120;

/**
 * A drag becomes a page drag only after the finger has clearly left tap
 * territory. 14 points is deliberately above the platform's ~8dp touch slop
 * (and above Home's 6px `TAP_SLOP`): a tap whose thumb rolls while it lands is
 * still a tap, so the Pressable under it keeps the responder and its onPress
 * fires. The claim used to happen at 8, i.e. at the very edge of touch slop,
 * which let ordinary taps on the gear and the card's round buttons be stolen by
 * the pager — the intermittent "dead button". The claim is evaluated in the
 * capture phase so a real drag still starts before a child scroller can take
 * it; the movement that won the claim is kept in `claimedDyRef`, so raising the
 * threshold delays the start by a few points without losing any travel.
 */
const CLAIM_MIN_DY = 14;
/** …and only when the vertical delta clearly dominates the horizontal one. */
const CLAIM_RATIO = 1.15;
/** Below this the page's own scroller keeps the touch (see the header). */
const UNARM_UP_DY = 4;
const UNARM_SIDE_DX = 12;

/**
 * Only Android's native scroller has to be held before the finger moves (it
 * stops delivering touches to JS once it has intercepted). iOS keeps
 * delivering moves to the capture phase, so there the claim alone is enough —
 * and holding every Pools touch-down would make the first upward flick miss
 * the list's own scroll.
 */
const TOUCH_DOWN_GUARD = Platform.OS === 'android';

/* --------------------------------------------------------------- component */

export type VerticalPagerProps = {
  /**
   * Exactly two pages: Home first (page 0), Pools second (page 1). Both are
   * mounted for the whole session; neither is ever replaced.
   */
  children?: React.ReactNode;
  /**
   * Fired when the pager starts holding the screen's scrollers and again when
   * it lets go. Pages should set `scrollEnabled={!dragging}` from this.
   */
  onDragStateChange?: (dragging: boolean) => void;
  /**
   * Latest vertical scroll offset of the Pools grid (page 1). While it is off
   * the top, a downward drag belongs to the list, not to the pager. A shared
   * ref rather than a prop value, so a scroll frame never re-renders anything.
   */
  pageOneScrollRef?: { current: number };
};

export function VerticalPager({
  children,
  onDragStateChange,
  pageOneScrollRef,
}: VerticalPagerProps) {
  const { height } = useWindowDimensions();

  /** Committed page — drives which page is interactive / visible to a11y. */
  const [page, setPage] = useState<PagerPage>(currentPage);

  /** The ONE shared translateY: 0 at Home, -height at Pools. */
  const translateY = useRef(new Animated.Value(-currentPage * height)).current;

  /** Latest height, read by the gesture callbacks without re-creating them. */
  const heightRef = useRef(height);
  /** Committed page, mirror of `page` for the memoised callbacks. */
  const pageRef = useRef<PagerPage>(currentPage);
  /** True while this pager owns the current gesture. */
  const draggingRef = useRef(false);
  /** True between an Android touch-down and the first decided move. */
  const armedRef = useRef(false);
  /** True while the pages' scrollers are held away from the gesture. */
  const holdingRef = useRef(false);
  /** translateY at the moment the gesture was granted. */
  const startYRef = useRef(-currentPage * height);
  /** dy that won the claim (PanResponder zeroes dy when it grants). */
  const claimedDyRef = useRef(0);
  const startDyRef = useRef(0);
  /** Latest translateY, for a gesture that interrupts a running animation. */
  const valueRef = useRef(-currentPage * height);

  /** True once this gesture has already fired its "armed" tick. */
  const armTickRef = useRef(false);
  /**
   * When the last arm tick fired — a ref outside the gesture so the throttle
   * also covers two drags in quick succession, not just one.
   */
  const lastArmTickAtRef = useRef(0);

  const onDragStateChangeRef = useRef(onDragStateChange);
  const pageOneScrollRefLive = useRef(pageOneScrollRef);
  useEffect(() => {
    onDragStateChangeRef.current = onDragStateChange;
    pageOneScrollRefLive.current = pageOneScrollRef;
  }, [onDragStateChange, pageOneScrollRef]);

  /**
   * Tell the pages whether their scrollers are available. One change per
   * gesture, never a stream: the pages re-render twice, at hold and release.
   */
  const setHold = useCallback((next: boolean) => {
    if (holdingRef.current === next) return;
    holdingRef.current = next;
    onDragStateChangeRef.current?.(next);
  }, []);

  /**
   * The drag's "armed" boundary, evaluated from the frame that was written to
   * `translateY`. `progress` is how much of the screen the page has slid away
   * from the page it is committed to — the same measure the release threshold
   * uses, which is what makes 30% "the release would commit now" (the finger
   * itself has travelled a little further over the small-drag resistance band).
   *
   * One `select()` per crossing: `armTickRef` latches on the tick and only
   * clears once the page is back inside the no-commit zone, and the 120ms floor
   * keeps a fast back-and-forth (or a second swipe right after the first) from
   * turning into a buzz. A device without a vibrator stays silent.
   */
  const tickArm = useCallback((progress: number) => {
    if (progress >= ARM_RATIO) {
      if (armTickRef.current) return;
      const now = Date.now();
      if (now - lastArmTickAtRef.current < ARM_THROTTLE_MS) return;
      lastArmTickAtRef.current = now;
      armTickRef.current = true;
      select();
      return;
    }
    if (progress < ARM_REARM_RATIO) armTickRef.current = false;
  }, []);

  /**
   * Commit a page and glide there. Every visible page change — a completed
   * swipe and a tab-bar tap alike — is the same 220ms cubic translateY.
   */
  const commitPage = useCallback(
    (next: PagerPage) => {
      // The page change itself is the one event that gets `swipe()`, and it
      // gets it before the glide starts, so the buzz and the motion are the
      // same beat: a drag released past the threshold and a tab-bar tap are
      // indistinguishable here, which is the point. Asking for the page that
      // is already showing is not a page change (the bar filters it; an import
      // that ends on the page already there does not), so it stays silent
      // rather than claiming motion the eye cannot see.
      if (next !== pageRef.current) swipe();

      pageRef.current = next;
      setPage(next);
      emitPage(next);

      Animated.timing(translateY, {
        toValue: -next * heightRef.current,
        duration: SETTLE_MS,
        easing: SETTLE_EASE,
        useNativeDriver: true,
        // The glide must never queue InteractionManager work: the touching
        // finger, both pages' lists and the shell's tab bar stay interactive
        // for the whole 220ms slide.
        isInteraction: false,
      }).start();
    },
    [translateY]
  );

  /** External entry point (tab bar): always the animated glide. */
  const goTo = useCallback(
    (next: PagerPage) => {
      // A tab tap can land while a settle-back is still running: stop it so
      // the two animations never fight over the one value.
      translateY.stopAnimation();
      commitPage(next);
    },
    [commitPage, translateY]
  );

  /**
   * Return to the committed page after a drag that did not commit. The same
   * 220ms cubic-out curve as a commit, so a rejected drag settles with the
   * same weight instead of bouncing like a spring.
   */
  const settleBack = useCallback(() => {
    Animated.timing(translateY, {
      toValue: -pageRef.current * heightRef.current,
      duration: SETTLE_MS,
      easing: SETTLE_EASE,
      useNativeDriver: true,
      isInteraction: false,
    }).start();
  }, [translateY]);

  /**
   * The single exit of an owned drag. `gesture` is omitted when the gesture
   * was terminated (a navigation or a modal took the touch, say), which never
   * commits.
   *
   * This is also the full release path: every per-gesture ref is cleared and
   * the pages' scroll hold is dropped before the settle starts, whether or not
   * the pager ever owned the drag (the Android touch-down guard can be up on a
   * tap). A terminated drag always settles the track back to the committed
   * page — never leaves it parked between pages, where one page would be
   * visible but inert — and the function is idempotent, so a release followed
   * by a late terminate cannot fight over the value.
   */
  const finishDrag = useCallback(
    (gesture?: PanResponderGestureState) => {
      const wasDragging = draggingRef.current;

      // Release the gesture first, always. The commit / settle below decides
      // where the page lands; nothing about the next touch may depend on this
      // one still being "live".
      draggingRef.current = false;
      armedRef.current = false;
      armTickRef.current = false;
      const dy = wasDragging && gesture ? startDyRef.current + gesture.dy : 0;
      const vy = wasDragging && gesture ? gesture.vy : 0;
      claimedDyRef.current = 0;
      startDyRef.current = 0;
      setHold(false);

      // Only the Android guard was up: the touch was a tap or a scroll and the
      // page never moved, so there is nothing to settle.
      if (!wasDragging) return;

      const current = pageRef.current;
      const direction = dy < 0 ? 1 : -1;
      const targetNumber = current + direction;
      const target: PagerPage | null =
        targetNumber === 0 || targetNumber === 1 ? (targetNumber as PagerPage) : null;

      // The page only moves in the direction the drag points. Release past a
      // quarter of the screen, or with a matching flick, commits; otherwise
      // the page settles home on the same 220ms cubic-out curve.
      const passedDistance = Math.abs(dy) > heightRef.current * COMMIT_DISTANCE_RATIO;
      const passedVelocity =
        direction > 0 ? vy < -COMMIT_VELOCITY : vy > COMMIT_VELOCITY;

      if (target !== null && (passedDistance || passedVelocity)) {
        commitPage(target);
        return;
      }
      settleBack();
    },
    [commitPage, setHold, settleBack]
  );

  /**
   * Android touch-down guard: hold the Pools grid one step before its native
   * scroller can intercept the drag. Only when a downward page drag is
   * possible — the page is Pools and the grid is still at the top; otherwise
   * the list is left alone.
   */
  const armGuard = useCallback(() => {
    if (!TOUCH_DOWN_GUARD) return;
    if (draggingRef.current || armedRef.current) return;
    if (pageRef.current !== 1) return;
    if ((pageOneScrollRefLive.current?.current ?? 0) > 0.5) return;
    armedRef.current = true;
    setHold(true);
  }, [setHold]);

  /** Undo the guard when the touch is a tap or a scroll in another direction. */
  const dropGuard = useCallback(() => {
    if (!armedRef.current) return;
    armedRef.current = false;
    if (!draggingRef.current) setHold(false);
  }, [setHold]);

  /**
   * Would this drag change the page? Only the direction with a page beyond it
   * is the pager's, and on Pools a downward drag belongs to the grid until it
   * reaches the top.
   */
  const claimDrag = useCallback(
    (gesture: PanResponderGestureState) => {
      // One finger only: a two-finger gesture is never a page drag, and
      // claiming it would cancel whatever else the fingers are doing.
      if (gesture.numberActiveTouches > 1) return false;

      const dy = gesture.dy;
      const travel = Math.abs(dy);
      // Never claim a tap: below the threshold the touch belongs to the
      // Pressable under it, so its onPress still fires.
      if (travel <= CLAIM_MIN_DY) return false;
      if (travel <= Math.abs(gesture.dx) * CLAIM_RATIO) return false;

      const current = pageRef.current;
      const atTop = (pageOneScrollRefLive.current?.current ?? 0) <= 0.5;
      const mine = current === 0 ? dy < 0 : dy > 0 && atTop;
      if (!mine) {
        // Hand a touch that is clearly the list's back immediately, so an
        // upward flick on Pools still scrolls from the next move on.
        const notMine =
          (current === 1 && dy <= -UNARM_UP_DY) ||
          (Math.abs(gesture.dx) > UNARM_SIDE_DX &&
            Math.abs(gesture.dx) > Math.abs(gesture.dy));
        if (notMine) dropGuard();
        return false;
      }

      claimedDyRef.current = dy;
      return true;
    },
    [dropGuard]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        /* Taps belong to the content: never claim on touch-down. */
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,

        /* Capture phase — root → leaf before any child Pressable or native
           scroller sees the move. This is what makes the drag start on a
           wallpaper card, a grid cell or the header and still move the page. */
        onMoveShouldSetPanResponderCapture: (_event, gesture) => claimDrag(gesture),
        /* Bubble phase — same rule for touches over plain views. */
        onMoveShouldSetPanResponder: (_event, gesture) => claimDrag(gesture),

        onPanResponderGrant: () => {
          // Keep the movement that won the claim: PanResponder zeroes dy on
          // grant, and following the finger needs the delta from the
          // finger-down (the small-drag resistance is applied on top).
          armedRef.current = false;
          // A new drag arms from scratch; the throttle window survives it.
          armTickRef.current = false;
          draggingRef.current = true;
          startDyRef.current = claimedDyRef.current;
          setHold(true);
          // A new touch interrupts whatever was settling: freeze the value at
          // its current frame so the page does not jump.
          translateY.stopAnimation();
          startYRef.current = valueRef.current;
        },

        onPanResponderMove: (_event, gesture) => {
          const limit = heightRef.current;
          const raw =
            startYRef.current + resistedDy(startDyRef.current + gesture.dy);
          const next = raw > 0 ? 0 : raw < -limit ? -limit : raw;
          valueRef.current = next;
          // Direct write: the page follows the finger (with the small-drag
          // resistance band), and the release decision uses the raw finger
          // travel in finishDrag.
          translateY.setValue(next);
          // How far the page has slid away from the page it is committed to,
          // as a fraction of the screen: the "armed" tick lives on that number.
          tickArm(Math.abs(next + pageRef.current * limit) / limit);
        },

        onPanResponderRelease: (_event, gesture) => finishDrag(gesture),
        onPanResponderTerminate: () => finishDrag(),

        // Once the pager owns a vertical drag it keeps it until release.
        onPanResponderTerminationRequest: () => false,
        // Android: keep the native scroller under the finger from taking it
        // back after the capture phase has handed it over.
        onShouldBlockNativeResponder: () => true,
      }),
    [claimDrag, finishDrag, setHold, tickArm, translateY]
  );

  // Mirror the native value into JS so a gesture that interrupts a running
  // glide starts from the frame that is actually on screen.
  useEffect(() => {
    const id = translateY.addListener(({ value }) => {
      valueRef.current = value;
    });
    return () => translateY.removeListener(id);
  }, [translateY]);

  // A rotation / window resize re-seats the pager on its committed page.
  useEffect(() => {
    heightRef.current = height;
    if (draggingRef.current) return;
    const rest = -pageRef.current * height;
    valueRef.current = rest;
    translateY.setValue(rest);
  }, [height, translateY]);

  /**
   * The touch-end that would have released a drag can be lost entirely when
   * the app leaves the foreground mid-gesture (the system pulls down a
   * notification shade, a call arrives, the screen locks). Without this the
   * pager would keep `dragging` / the scroll hold forever: the track parked
   * between pages and the page under the finger inert until something else
   * re-seated it. Backgrounding is the one moment that guarantees the gesture
   * is over, so settle there exactly like a terminate.
   */
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') return;
      if (!draggingRef.current && !armedRef.current && !holdingRef.current) return;
      finishDrag();
    });
    return () => subscription.remove();
  }, [finishDrag]);

  // Expose the tab-bar entry point; never leave a page's list frozen on unmount.
  useEffect(() => {
    const handle: PagerHandle = { goTo };
    mountedPager = handle;
    return () => {
      if (mountedPager === handle) mountedPager = null;
      // Never leave the pager half-owned or a page's list frozen.
      draggingRef.current = false;
      armedRef.current = false;
      armTickRef.current = false;
      claimedDyRef.current = 0;
      startDyRef.current = 0;
      setHold(false);
      translateY.stopAnimation();
    };
  }, [goTo, setHold, translateY]);

  const pages = React.Children.toArray(children).slice(0, 2);

  return (
    <View
      style={styles.root}
      onTouchStart={armGuard}
      onTouchEnd={dropGuard}
      onTouchCancel={dropGuard}
      {...panResponder.panHandlers}
    >
      <Animated.View
        style={[
          styles.track,
          { height: height * 2, transform: [{ translateY }] },
        ]}
      >
        {pages.map((child, index) => {
          const pageIndex: PagerPage = index === 1 ? 1 : 0;
          const active = pageIndex === page;
          return (
            <View
              key={index}
              style={[styles.page, { height }]}
              pointerEvents={active ? 'auto' : 'none'}
              accessibilityElementsHidden={!active}
              importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
            >
              {child}
            </View>
          );
        })}
      </Animated.View>
    </View>
  );
}

export default VerticalPager;

/* ----------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: {
    flex: 1,
    // The track is two screens tall: the page that is leaving must be clipped
    // to the viewport instead of painting over the shell.
    overflow: 'hidden',
    backgroundColor: colors.bg,
  },
  track: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  page: {
    width: '100%',
  },
});
