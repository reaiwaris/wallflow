/**
 * Shades — the header gradient and the bottom page scrim, ported from the
 * WebView chrome:
 *
 *   .topbar         styles/screens.css
 *                   position sticky, height var(--topbar-h) = 52px,
 *                   background: linear-gradient(180deg,
 *                     #0a0a0a 0%, rgba(10, 10, 10, 0) 100%)
 *   .shade--bottom  styles/base.css
 *                   bottom 0, left / right 0,
 *                   height calc(72px + var(--safe-bottom)),
 *                   z-index 40, pointer-events none,
 *                   background: linear-gradient(180deg,
 *                     rgba(10, 10, 10, 0) 5.56%, #0a0a0a 94.44%)
 *   .device.is-immersive .shade { display: none }
 *
 * THE TOP EDGE IS A HEADER, NOT A SCRIM. In the WebView that ramp belongs to
 * the 52px top bar alone — it is not a full-screen overlay. So its native
 * counterpart is a transparent header View of exactly 52 + safe-top (the bar
 * plus the status bar it starts under), with the ramp painted inside it by an
 * absolute-fill react-native-svg LinearGradient (react-native-svg is already a
 * dependency, no extra native module). The View itself has no background:
 * only the gradient darkens anything, and its solid end starts at y = 0.
 *
 * Both pieces are absolutely positioned and `pointerEvents="none"`, so
 * scrolled content — and every tap — passes straight through. The shell mounts
 * them once, above the navigator so screens scroll under them, and renders the
 * bar after them:
 *
 *   navigator (screens)   z 0
 *   HeaderShade           z 30
 *   BottomShade           z 40   (above screens, below the bar at z 50)
 *
 * `visible` mirrors `.device.is-immersive .shade { display: none }`: the
 * wallpaper preview is a lightbox, so the shell hides both gradients there.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

/** .topbar { height: var(--topbar-h) } — 52px of bar below the status bar. */
const HEADER_HEIGHT = 52;
/** .shade--bottom { height: calc(72px + var(--safe-bottom)) }. */
const BOTTOM_HEIGHT = 72;
/** .shade z-index; the header keeps the top shade's slot. */
const HEADER_Z = 30;
/** .shade--bottom z-index — above the header, below the bar (z 50). */
const BOTTOM_Z = 40;
/** --bg-ink: #0a0a0a, the colour content dissolves into. */
const SHADE_COLOR = '#0A0A0A';

/** Gradient ids: one instance of each lives in the shell, so they are unique. */
const HEADER_GRADIENT_ID = 'wallflowHeaderGradient';
const BOTTOM_GRADIENT_ID = 'wallflowShadeBottom';

export type ShadesProps = {
  /** False on immersive screens (the wallpaper preview); mirrors is-immersive. */
  visible?: boolean;
};

/**
 * The top edge: the header's own gradient. A transparent View of
 * 52 + safe-top — never a full-screen scrim — so whatever scrolls beneath it
 * is shaded for exactly as far as the top bar reaches.
 *
 * The ramp runs #0a0a0a at the very top edge to rgba(10,10,10,0) at the
 * bottom, i.e. the CSS `linear-gradient(180deg, #0a0a0a 0%,
 * rgba(10,10,10,0) 100%)`.
 */
export function HeaderShade({ visible = true }: ShadesProps) {
  const insets = useSafeAreaInsets();

  if (!visible) return null;

  return (
    <View
      pointerEvents="none"
      style={[styles.header, { height: HEADER_HEIGHT + insets.top }]}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg
        style={StyleSheet.absoluteFill}
        width="100%"
        height="100%"
        preserveAspectRatio="none"
        pointerEvents="none"
      >
        <Defs>
          <LinearGradient id={HEADER_GRADIENT_ID} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0%" stopColor={SHADE_COLOR} stopOpacity={1} />
            <Stop offset="100%" stopColor={SHADE_COLOR} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${HEADER_GRADIENT_ID})`} />
      </Svg>
    </View>
  );
}

/**
 * The bottom edge: transparent until 5.56% of 72 + safe-bottom, solid #0a0a0a
 * from 94.44% — the Figma Frame 27 ramp from base.css. z-index 40 keeps it
 * above the header gradient and the screens, and below the tab bar (z 50).
 */
export function BottomShade({ visible = true }: ShadesProps) {
  const insets = useSafeAreaInsets();

  if (!visible) return null;

  return (
    <View
      pointerEvents="none"
      style={[styles.bottom, { height: BOTTOM_HEIGHT + insets.bottom }]}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg
        style={StyleSheet.absoluteFill}
        width="100%"
        height="100%"
        preserveAspectRatio="none"
        pointerEvents="none"
      >
        <Defs>
          <LinearGradient id={BOTTOM_GRADIENT_ID} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="5.56%" stopColor={SHADE_COLOR} stopOpacity={0} />
            <Stop offset="94.44%" stopColor={SHADE_COLOR} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${BOTTOM_GRADIENT_ID})`} />
      </Svg>
    </View>
  );
}

/**
 * Both edges in the CSS stacking order. Convenience for a single mount point;
 * the shell mounts the two parts explicitly so the bar's place in the order
 * stays visible in App.tsx.
 */
export function Shades({ visible = true }: ShadesProps) {
  if (!visible) return null;

  return (
    <>
      <HeaderShade />
      <BottomShade />
    </>
  );
}

const styles = StyleSheet.create({
  /* The header View: no background of its own — only the gradient paints. */
  header: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: HEADER_Z,
    backgroundColor: 'transparent',
  },
  /* The bottom scrim: pinned to the gesture edge, above the screens. */
  bottom: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: BOTTOM_Z,
    backgroundColor: 'transparent',
  },
});

export default Shades;
