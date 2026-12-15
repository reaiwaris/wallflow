/**
 * ScalePressable — the silky tap target used across WallFlow.
 *
 * Press feedback is the scale spring and nothing else:
 *
 *   press-in   Animated.spring to `pressedScale` (default 0.94),
 *              friction 8, tension 90
 *   release    the same spring back to 1
 *   haptic     optional `tap()` tick on press-in (services/haptics)
 *
 * There is deliberately no background, ripple or opacity change while the
 * finger is down: unlike the WebView's `.btn:active` / `.list-row:active`
 * tints, a pressed tint flashes the surface on device, so the native build
 * dropped it and keeps the surface visually stable.
 *
 * The scale lives on the Pressable itself (via
 * `Animated.createAnimatedComponent`) instead of a wrapper View, so flex,
 * absolute positioning, hitSlop, accessibility and every static style keep
 * working exactly like they did on the plain Pressable.
 *
 * `pressedStyle` is still accepted so existing call sites keep compiling, but
 * it is intentionally ignored — in particular its background / opacity values
 * never reach the view. Remove the prop when the call site is touched.
 *
 * RESET GUARANTEE. The scale may never stay at `pressedScale` after the finger
 * is gone — a stuck 0.94 plate reads as a dead control. The release is taken
 * from every path RN can report it on:
 *
 *   • `onPressOut` — a normal release AND a responder termination. Pressable
 *     (Pressability) owns the responder, and both `onResponderTerminate` and an
 *     accepted `onResponderTerminationRequest` end in the same `onPressOut`, so
 *     a parent capture claim (the VerticalPager) or a scroll stealing the
 *     gesture cannot leave the plate pressed;
 *   • a watchdog — if even that callback is lost (a JS pause, a native modal
 *     swallowing the touch sequence), the press times out and springs back;
 *   • unmount / `disabled` turning true mid-press.
 *
 * The reset itself is idempotent, so the normal release, a terminate and the
 * watchdog can all arrive without fighting over the value.
 *
 * Also exported: FadeUpView, the mount animation shared by the pools / rules /
 * settings lists — opacity 0 → 1 with translateY 8 → 0 over 240ms, the same
 * 240ms curve the WebView uses for its list transforms.
 *
 * Core Animated only: no reanimated, no worklets, nothing that can fail while
 * the bridge is still starting up.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import {
  Animated,
  Easing,
  Pressable,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { tap } from '../../services/haptics';

/** .round-btn:active / .btn:active / .trigger:active — transform: scale(0.94). */
export const PRESSED_SCALE = 0.94;

/** 240ms — the settle time the WebView gestures use (views/home.js, pools.js). */
const ENTER_MS = 240;

/** translateY the lists start from before fading up into place. */
const ENTER_OFFSET = 8;

/**
 * How long a press may stay visually pressed without ever seeing a release.
 * Every normal press ends in `onPressOut` (RN's Pressability reports a responder
 * termination — a parent's capture claim, a scroller stealing the gesture, a
 * modal — through that same callback). The watchdog is the last line of defence:
 * if the release itself is lost, the plate springs back on its own instead of
 * looking stuck forever. Five seconds is far beyond any real tap and shorter
 * than a user would wait before deciding the control is dead.
 */
const PRESS_FALLBACK_MS = 5000;

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

type ScalePressableProps = Omit<PressableProps, 'style'> & {
  /**
   * Layout / surface styles. Kept static on purpose: the animated transform is
   * appended after it, so a transform here would be overwritten.
   */
  style?: StyleProp<ViewStyle>;
  /**
   * @deprecated No longer applied. Press feedback is the scale spring only, so
   * background / opacity tints would flash the surface. Kept in the signature
   * purely for source compatibility with existing call sites.
   */
  pressedStyle?: StyleProp<ViewStyle>;
  /** Scale at the bottom of the press. Defaults to 0.94. */
  pressedScale?: number;
  /** Fire the shared `tap()` haptic when the press starts. */
  haptic?: boolean;
};

export function ScalePressable({
  style,
  // Accepted for compatibility only — never applied. See the @deprecated note.
  pressedStyle: _pressedStyle,
  pressedScale = PRESSED_SCALE,
  haptic = false,
  onPressIn,
  onPressOut,
  disabled,
  children,
  ...rest
}: ScalePressableProps) {
  const scale = useRef(new Animated.Value(1)).current;
  // A ref, not state: pressing must not re-render (a re-render is the only way
  // a background / opacity flash could sneak back in).
  const pressedRef = useRef(false);
  /** Watchdog for a press whose release never arrives. */
  const fallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const springTo = useCallback(
    (toValue: number) => {
      Animated.spring(scale, {
        toValue,
        friction: 8,
        tension: 90,
        useNativeDriver: true,
      }).start();
    },
    [scale]
  );

  const clearFallback = useCallback(() => {
    if (fallbackRef.current !== null) {
      clearTimeout(fallbackRef.current);
      fallbackRef.current = null;
    }
  }, []);

  /**
   * The ONE way out of the pressed state. `onPressOut` calls it on a release
   * AND on a responder termination (Pressability maps both to `onPressOut`),
   * the watchdog calls it if neither arrives, and the effects below call it on
   * unmount or when the control is disabled mid-press. Idempotent: a second
   * call is a no-op, so the normal release and a late terminate cannot fight.
   */
  const release = useCallback(() => {
    clearFallback();
    if (!pressedRef.current) return;
    pressedRef.current = false;
    // Drop a press-in spring still travelling: the release must always win.
    scale.stopAnimation();
    springTo(1);
  }, [clearFallback, scale, springTo]);

  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      if (!disabled) {
        pressedRef.current = true;
        // Re-arm, so a quick second press never inherits the previous timer.
        clearFallback();
        fallbackRef.current = setTimeout(release, PRESS_FALLBACK_MS);
        springTo(pressedScale);
        if (haptic) tap();
      }
      onPressIn?.(event);
    },
    [clearFallback, disabled, haptic, onPressIn, pressedScale, release, springTo]
  );

  const handlePressOut = useCallback(
    (event: GestureResponderEvent) => {
      release();
      onPressOut?.(event);
    },
    [onPressOut, release]
  );

  // A screen can unmount mid-press: never leave a timer or a running spring.
  useEffect(
    () => () => {
      clearFallback();
      scale.stopAnimation();
    },
    [clearFallback, scale]
  );

  // A control can be disabled mid-press (a busy flag flipping): drop the press.
  useEffect(() => {
    if (disabled) release();
  }, [disabled, release]);

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[style, { transform: [{ scale }] }]}
    >
      {children}
    </AnimatedPressable>
  );
}

type FadeUpViewProps = {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /** How far below its resting place the content starts. Defaults to 8. */
  distance?: number;
  /** Defaults to 240ms. */
  duration?: number;
};

/**
 * Fade + rise on mount: opacity 0 → 1, translateY 8 → 0, 240ms ease-out.
 * Runs once; a store update re-renders the same instance without replaying it.
 */
export function FadeUpView({
  children,
  style,
  distance = ENTER_OFFSET,
  duration = ENTER_MS,
}: FadeUpViewProps) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [duration, progress]);

  return (
    <Animated.View
      style={[
        style,
        {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [distance, 0],
              }),
            },
          ],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

export default ScalePressable;
