/**
 * SwipeScreen — reusable vertical swipe container: swipe anywhere, smoothly.
 *
 * The reference is the WebView's page gesture, in two places:
 *
 *   home.js   drag up   → translateY(min(dy · 0.45, -120)) + fade,
 *                          release past -80 → "wallflow:navigate" (up)
 *   pools.js  drag down → translateY(min(dy · 0.45,  120)),
 *                          release past  80 → "wallflow:navigate" (down)
 *
 * Both become one wrapper any screen can sit inside. The reference's maths is
 * kept — 0.45 resistance, 90 px cap, 80 px commit — and the whole page is
 * scaled down with the drag so it visibly recedes instead of only sliding:
 *
 *   claim      capture phase, |dy| > 6, |dy| > |dx| · 1.15 and the drag points
 *              at a direction this screen actually handles. The start-phase
 *              responder hooks always answer false, so a tap still reaches a
 *              Pressable.
 *   drag       translateY = clamp(dy · 0.45, ±90), scale 1 → 0.96 with it, and
 *              the screen holds its list (`onDragStateChange(true)`)
 *   release    |dy| > 80 → the content leaves in that direction (translateY
 *              ±120, opacity 0.4, 160 ms) and only then the callback runs, so
 *              the page change follows the motion instead of cutting to it
 *              (`onDragStateChange(false)` fires on release)
 *   otherwise  spring home: friction 9, tension 70
 *
 * Direction gating is what keeps a scrolling page usable. A screen that only
 * passes `onSwipeDown` never has its upward drags claimed, so the page scrolls
 * up normally; `canSwipeDown` then lets that screen say "not from here" while
 * its list is scrolled off the top (pools.js ignores the pull once
 * `root.scrollTop > 0`, so a downward drag there belongs to the list).
 *
 * Why capture: a drag that starts on a card hands the responder to the card's
 * Pressable on touch-down, before this wrapper sees a move event. Capture is
 * the only phase that still runs root → leaf and can take the gesture back,
 * which is what makes a pull that begins on any child work — including a pull
 * that begins on a vertical FlatList / ScrollView, whose native scroller would
 * otherwise own the move. The ratio test leaves horizontal gestures — the home
 * carousel, a sideways list — to the child that owns them.
 *
 * Why the touch-down guard (Android): a capture claim alone is not enough on
 * top of a native scroller. Android's ReactScrollView intercepts the drag once
 * the finger passes the platform's ~8 dp touch slop, and
 * NativeGestureUtil.notifyNativeGestureStarted() then tells JSTouchDispatcher
 * that a native child owns the gesture — from that point handleTouchEvent()
 * returns before dispatching anything to JS, so the claim arrives as a cancel
 * and the pull dies. ReactScrollView.onInterceptTouchEvent() returns false
 * while `scrollEnabled` is false, so the fix is to hand the list over one step
 * earlier: a touch-down that could become a pull (`onSwipeDown` + the screen's
 * `canSwipeDown`) freezes the scroller, and the first move that is clearly not
 * a downward pull gives it straight back. iOS keeps delivering touches to JS
 * while its scroll view pans, so there the claim alone is enough — and
 * freezing every touch-down there would make the first upward flick miss
 * UIScrollView's pan recogniser.
 *
 * Core Animated + PanResponder only: no reanimated, no gesture-handler.
 */
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  Platform,
  StyleSheet,
  View,
  type PanResponderGestureState,
} from 'react-native';

import { swipe } from '../services/haptics';

/* ------------------------------------------------------------------ tokens */

/**
 * A drag only counts as vertical once it clears this many points. It is
 * deliberately smaller than the platform's ~8 dp touch slop: the capture hook
 * has to see the pull before the native scroller under the finger does. (The
 * Android guard below removes the race entirely; this keeps the claim early
 * everywhere else.)
 */
const CLAIM_MIN_DY = 6;
/** …and only when it clearly dominates the horizontal delta. */
const CLAIM_RATIO = 1.15;
/**
 * How far a touch may travel before the guard decides it is not a downward
 * pull and hands the list back. Small, because every point spent here is a
 * point the list is frozen while the user is trying to scroll it.
 */
const UNARM_UP_DY = 4;
const UNARM_SIDE_DX = 12;
/** Hard cap of the rubber-band travel in either direction. */
const MAX_TRAVEL = 90;
/** Finger travel → content travel (the reference gesture uses 0.45). */
const DRAG_RESISTANCE = 0.45;
/** The page shrinks to this while it is being pulled away. */
const MIN_SCALE = 0.96;
/**
 * Finger travel (in points) that commits the swipe. pools.js / home.js both
 * navigate only past 80 px of finger movement, and content travel is damped to
 * 0.45 of that, so the threshold applies to the finger, not the translateY.
 */
const COMMIT_DISTANCE = 80;
/** Where the content travels on a committed swipe. */
const EXIT_TRAVEL = 120;
/** …and how far it fades while leaving. */
const EXIT_OPACITY = 0.4;
/** Short exit: 160 ms, then the callback fires. */
const EXIT_MS = 160;

/** Reference settle (home.js's 240ms curve), expressed as the core spring. */
const SPRING = { friction: 9, tension: 70, useNativeDriver: true } as const;

/**
 * See the header: only Android's native scroller has to be shut out before the
 * finger moves (it stops delivering touches to JS once it has intercepted).
 */
const TOUCH_DOWN_GUARD = Platform.OS === 'android';

/* ----------------------------------------------------------------- helpers */

/** Map raw finger travel to a clamped, damped content offset. */
function rubberBand(dy: number): number {
  return Math.max(
    -MAX_TRAVEL,
    Math.min(MAX_TRAVEL, dy * DRAG_RESISTANCE),
  );
}

/**
 * The one claim rule, shared by the capture and bubble phases: |dy| > 6,
 * |dy| > |dx| · 1.15, and the drag points at a direction the screen handles.
 * A horizontal carousel or list that starts sideways never matches, so it keeps
 * its gesture; an upward drag on a screen with no `onSwipeUp` (or a downward
 * one on a screen with no `onSwipeDown`) is left to the native scroller, which
 * is what lets a page scroll in the direction it has nowhere to swipe to.
 */
function claimsVerticalDrag(
  gesture: PanResponderGestureState,
  allowUp: boolean,
  allowDown: boolean,
): boolean {
  const dy = gesture.dy;
  const travel = Math.abs(dy);

  if (travel <= CLAIM_MIN_DY) return false;
  if (travel <= Math.abs(gesture.dx) * CLAIM_RATIO) return false;

  return dy < 0 ? allowUp : allowDown;
}

/**
 * Has the touch committed to something other than a downward pull? Used only
 * while the Android guard holds the list: a downward drag stays frozen until
 * it either claims (past 6 px) or is released, an upward one unfreezes as soon
 * as it is unambiguous, and a sideways one releases on the horizontal delta so
 * a left/right gesture (a carousel) is not held up.
 */
function isClearlyNotPull(gesture: PanResponderGestureState): boolean {
  if (gesture.dy <= -UNARM_UP_DY) return true;
  return (
    Math.abs(gesture.dx) > UNARM_SIDE_DX &&
    Math.abs(gesture.dx) > Math.abs(gesture.dy)
  );
}

/* ------------------------------------------------------------------ types */

export type SwipeScreenProps = {
  /** Fired after the content has left upward (release past 80px). */
  onSwipeUp?: () => void;
  /** Fired after the content has left downward (release past 80px). */
  onSwipeDown?: () => void;
  /**
   * Asked on every move that could claim a downward pull; return `false` to
   * leave the gesture to the screen's own scroller. Pools uses it to ignore the
   * pull while its grid is scrolled, exactly like pools.js's
   * `if (root.scrollTop > 0) return`. It is a function, not a boolean, so the
   * answer never goes stale behind a memoised screen and never forces a
   * re-render just to keep a prop current.
   */
  canSwipeDown?: () => boolean;
  /**
   * Fired when this wrapper takes the screen's scroller over: `true` on the
   * touch-down that could become a downward pull (the list has to be stopped
   * before the finger reaches the native touch slop, or the scroller eats the
   * pull), and again — as one continuous `true` — while the pull itself is
   * live; `false` when the touch is released, turns out not to be a pull, the
   * pull finishes, or the wrapper unmounts. A screen whose content scrolls
   * should hold `scrollEnabled={!holding}` while this is true.
   */
  onDragStateChange?: (active: boolean) => void;
  children?: React.ReactNode;
};

/* --------------------------------------------------------------- component */

export function SwipeScreen({
  onSwipeUp,
  onSwipeDown,
  canSwipeDown,
  onDragStateChange,
  children,
}: SwipeScreenProps) {
  /** Resting position is 0; a drag only ever sets a temporary offset. */
  const translateY = useRef(new Animated.Value(0)).current;
  /** 1 at rest, 0.4 while the page is on its way out after a swipe. */
  const opacity = useRef(new Animated.Value(1)).current;

  /** True while this wrapper owns the current touch sequence as a real pull. */
  const dragging = useRef(false);
  /** True while the screen's scroller is held away from the gesture. */
  const holding = useRef(false);
  /** True between a candidate touch-down and the first decided move. */
  const armed = useRef(false);
  /** False once unmounted, so a finishing exit never navigates a dead screen. */
  const mounted = useRef(true);

  /**
   * PanResponder zeroes `gestureState.dy` when it grants, so the movement that
   * won the claim would otherwise be lost: the finger travel that decides the
   * 80px commit has to include it. `claimedDy` is the dy at claim time and
   * `startDy` the same value promoted on grant.
   */
  const claimedDy = useRef(0);
  const startDy = useRef(0);

  /* PanResponder is built once; the callbacks are read through refs so a
     parent that passes inline handlers never makes the responder stale (and
     never rebuilds it mid-gesture). */
  const onSwipeUpRef = useRef(onSwipeUp);
  const onSwipeDownRef = useRef(onSwipeDown);
  const canSwipeDownRef = useRef(canSwipeDown);
  const onDragStateChangeRef = useRef(onDragStateChange);
  useEffect(() => {
    onSwipeUpRef.current = onSwipeUp;
    onSwipeDownRef.current = onSwipeDown;
    canSwipeDownRef.current = canSwipeDown;
    onDragStateChangeRef.current = onDragStateChange;
  }, [canSwipeDown, onDragStateChange, onSwipeDown, onSwipeUp]);

  /**
   * Tell the screen whether it should hold its list. One `true` per gesture,
   * one `false` when it ends, never a stream of them.
   */
  const setHold = useCallback((next: boolean) => {
    if (holding.current === next) return;
    holding.current = next;
    onDragStateChangeRef.current?.(next);
  }, []);

  /* Scale rides the translation: pull the full 90px and the page is at 0.96,
     so the two can never drift apart — including while the spring settles. */
  const scale = useMemo(
    () =>
      translateY.interpolate({
        inputRange: [-MAX_TRAVEL, 0, MAX_TRAVEL],
        outputRange: [MIN_SCALE, 1, MIN_SCALE],
        extrapolate: 'clamp',
      }),
    [translateY],
  );

  /** Back to rest: the reference settle (friction 9, tension 70). */
  const springHome = useCallback(() => {
    Animated.parallel([
      Animated.spring(translateY, { toValue: 0, ...SPRING }),
      Animated.spring(opacity, {
        toValue: 1,
        ...SPRING,
        overshootClamping: true,
      }),
    ]).start();
  }, [opacity, translateY]);

  /** Restore the rest pose without motion (after the callback has run). */
  const resetToRest = useCallback(() => {
    translateY.setValue(0);
    opacity.setValue(1);
  }, [opacity, translateY]);

  /**
   * The single exit of an owned drag. Past 80px of finger travel in a direction
   * this screen has a callback for, the content leaves in that direction first
   * and the navigation runs in the completion callback: the page change lands
   * on the far side of the motion instead of cutting to it. Anything shorter
   * springs home. `dy` is omitted on termination, so a cancelled gesture never
   * navigates.
   */
  const finishDrag = useCallback(
    (dy?: number) => {
      if (!dragging.current) return;
      dragging.current = false;
      armed.current = false;
      setHold(false);
      startDy.current = 0;

      if (dy === undefined || Math.abs(dy) <= COMMIT_DISTANCE) {
        springHome();
        return;
      }

      const direction = dy < 0 ? -1 : 1;
      const callback =
        direction < 0 ? onSwipeUpRef.current : onSwipeDownRef.current;
      if (!callback) {
        // Nothing lies in that direction (a downward pull on home): a spring
        // reads as "nowhere to go" instead of sliding the page off for nothing.
        springHome();
        return;
      }

      const easing = Easing.out(Easing.cubic);
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: direction * EXIT_TRAVEL,
          duration: EXIT_MS,
          easing,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: EXIT_OPACITY,
          duration: EXIT_MS,
          easing,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        // Cancel-led exits (unmount, or a new drag taking the values back)
        // must not navigate.
        if (!finished || !mounted.current) return;

        // The swipe has committed: tick before the callback swaps the page, so
        // the haptic belongs to the gesture that caused it.
        swipe();
        callback();

        // Tabs stay mounted behind the one that is focused now: rebuild the
        // rest pose so returning to this screen never shows the half-swiped
        // frame.
        resetToRest();
      });
    },
    [opacity, resetToRest, setHold, springHome, translateY],
  );

  /**
   * A touch-down that could become a downward pull freezes the screen's
   * scroller right away (Android only — see the header). A touch-down that
   * clearly cannot become one (no `onSwipeDown`, or the screen says the list is
   * scrolled) leaves everything alone, so the list keeps every gesture.
   */
  const armGuard = useCallback(() => {
    if (!TOUCH_DOWN_GUARD) return;
    if (onSwipeDownRef.current == null) return;
    if (!(canSwipeDownRef.current?.() ?? true)) return;

    armed.current = true;
    setHold(true);
  }, [setHold]);

  /** Undo `armGuard`: the touch was a tap, or a scroll in another direction. */
  const dropGuard = useCallback(() => {
    if (!armed.current) return;
    armed.current = false;
    if (!dragging.current) setHold(false);
  }, [setHold]);

  /**
   * Decide whether this move hands the pull to the wrapper. Direction gating
   * and `canSwipeDown` are evaluated here, before the responder is granted, so
   * a drag the screen does not want never freezes its list.
   */
  const claimDrag = useCallback(
    (gesture: PanResponderGestureState) => {
      const allowUp = onSwipeUpRef.current != null;
      const allowDown =
        onSwipeDownRef.current != null &&
        (canSwipeDownRef.current?.() ?? true);

      if (claimsVerticalDrag(gesture, allowUp, allowDown)) {
        claimedDy.current = gesture.dy;
        return true;
      }

      // The touch is not a pull: hand the list back the moment that is clear,
      // so an upward flick still scrolls (from the next move on).
      if (isClearlyNotPull(gesture)) dropGuard();
      return false;
    },
    [dropGuard],
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        /* Taps belong to the content: this wrapper never claims on touch-down,
           in either phase, so a Pressable under the finger starts its press. */
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,

        /* Capture phase — runs root → leaf before any child gets to answer.
           This is the hook that makes "swipe anywhere" true: the page is
           pulled from whichever card, chip or row the finger landed on, even
           though that child's Pressable is already the responder. It also runs
           before a vertical FlatList / ScrollView on the page, so a pull that
           starts on top of a scrolling list still moves the page: |dy| > 6
           wins the gesture away from the scroller. */
        onMoveShouldSetPanResponderCapture: (_event, gesture) =>
          claimDrag(gesture),

        /* Bubble phase — the same rule for touches whose target never claimed
           anything (plain Views, empty space). PanResponder only refreshes
           `gestureState` in the capture hook, and both run for the same event,
           so this reads the same (already updated) numbers. */
        onMoveShouldSetPanResponder: (_event, gesture) => claimDrag(gesture),

        onPanResponderGrant: () => {
          // Keep the movement that won the claim: PanResponder zeroes dy when
          // it grants, and the commit is decided on total finger travel.
          startDy.current = claimedDy.current;
          dragging.current = true;
          // Tell the screen first: it holds its list, so the list cannot
          // consume the moves this responder is about to receive.
          setHold(true);
          // A new drag interrupts whatever was still settling (a spring home,
          // or an exit that has not finished leaving).
          translateY.stopAnimation();
          opacity.stopAnimation();
          opacity.setValue(1);
        },

        onPanResponderMove: (_event, gesture) => {
          translateY.setValue(rubberBand(startDy.current + gesture.dy));
        },

        onPanResponderRelease: (_event, gesture) =>
          finishDrag(startDy.current + gesture.dy),

        onPanResponderTerminate: () => finishDrag(),

        // Once this wrapper owns a vertical drag, keep it until release.
        onPanResponderTerminationRequest: () => false,

        // Android: block the native scroller under the finger from taking the
        // pull back once the capture phase has handed it to this wrapper.
        onShouldBlockNativeResponder: () => true,
      }),
    [claimDrag, finishDrag, opacity, setHold, translateY],
  );

  // A screen can unmount mid-gesture or mid-exit: stop the native animations.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Never leave a screen's list frozen because the wrapper vanished
      // mid-pull.
      dragging.current = false;
      armed.current = false;
      setHold(false);
      translateY.stopAnimation();
      opacity.stopAnimation();
    };
  }, [opacity, setHold, translateY]);

  const contentStyle = useMemo(
    () => ({
      opacity,
      transform: [{ translateY }, { scale }],
    }),
    [opacity, scale, translateY],
  );

  return (
    <View
      style={styles.root}
      onTouchStart={armGuard}
      onTouchEnd={dropGuard}
      onTouchCancel={dropGuard}
      {...panResponder.panHandlers}
    >
      <Animated.View style={[styles.content, contentStyle]}>
        {children}
      </Animated.View>
    </View>
  );
}

export default SwipeScreen;

/* ----------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
});
