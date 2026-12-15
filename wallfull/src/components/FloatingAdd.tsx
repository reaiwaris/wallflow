/**
 * FloatingAdd — the tab bar's plus, floated over a screen instead of sitting in
 * the bar. RuleScreen and PoolScreen both render this one component, so their
 * floating buttons cannot drift apart.
 *
 * The tokens are `.tabbar__plus` from App.tsx, copied verbatim:
 *
 *   width / height  56 × 56
 *   border-radius   16            (--r-lg, the same radius as the pill)
 *   background      #1E1D22       (TABBAR_SURFACE)
 *   box-shadow      0 12px 30px rgba(0, 0, 0, .35)
 *                   → shadowColor #000000 / shadowOpacity .35 /
 *                     shadowRadius 30 / shadowOffset { 0, 12 } + elevation 12
 *   glyph           28px add in --text-2 (#9A9AA3)
 *   :active         transform: scale(0.92)
 *
 * No border and no inset highlight, exactly like the bar's disc, so the two
 * read as the same object whenever the bar is on screen — the plus in the bar
 * and the one floating above it are the same 56px surface at the same radius.
 *
 * Position: right 17 (the shell gutter) and bottom = insets.bottom +
 * bottomOffset, which chooses how low the disc sits:
 *
 *   64 (default) — tucked against the tab bar pill: the bar paints
 *     insets.bottom + 16 of bottom padding under its 52-high pill, so the
 *     pill's top edge sits at insets.bottom + 68 and this button starts 4px
 *     inside it. RuleScreen uses this.
 *   24 — PoolScreen's album page, which has no tab bar: low, just above the
 *     system bar and nothing else.
 *
 * Only the press spring and the haptic tick come from ScalePressable (no
 * reanimated / gesture-handler), and the wrapper is a plain absolute view, so
 * the button adds no layout work to the screen it floats over.
 */
import React from 'react';
import { StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from './Icon';
import ScalePressable from './Pressable/ScalePressable';
import { colors, space } from '../theme';

/** .tabbar__plus geometry. */
const SIZE = 56;
const RADIUS = 16;
/** #1E1D22 — TABBAR_SURFACE in App.tsx. */
const SURFACE = '#1E1D22';
/** .tabbar__plus svg — 28 × 28. */
const ICON_SIZE = 28;
/** :active → transform: scale(0.92), the same press the bar's plus has. */
const PRESSED_SCALE = 0.92;
/** `right: 17px` — the shell gutter. */
const RIGHT = space.gutter;

/**
 * Default distance from the safe-area edge to the button's bottom edge. The tab
 * bar occupies insets.bottom + 16 (padding) + 52 (pill) = insets.bottom + 68,
 * so 64 leaves the button's bottom 4px inside the pill's top edge.
 */
const DEFAULT_BOTTOM = 64;

/**
 * PoolScreen's album page has no tab bar, so its plus sits low: 24px clear of
 * the system bar. Exported so that screen does not carry a bare 24.
 */
export const FLOATING_ADD_LOW_BOTTOM = 24;

/** `box-shadow: 0 12px 30px rgba(0, 0, 0, .35)` + Android's elevation 12. */
const SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

export type FloatingAddProps = {
  onPress: () => void;
  /** Defaults to 添加, the label the shell's plus uses. */
  accessibilityLabel?: string;
  /**
   * Distance from the safe-area edge to the button's bottom edge. Defaults to
   * 64 (4px inside the tab bar pill); pass FLOATING_ADD_LOW_BOTTOM (24) on a
   * screen without the bar.
   */
  bottomOffset?: number;
};

export function FloatingAdd({
  onPress,
  accessibilityLabel = '添加',
  bottomOffset = DEFAULT_BOTTOM,
}: FloatingAddProps) {
  const insets = useSafeAreaInsets();

  return (
    <ScalePressable
      style={[styles.fab, { bottom: insets.bottom + bottomOffset }]}
      onPress={onPress}
      pressedScale={PRESSED_SCALE}
      haptic
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
    >
      <Icon name="add" size={ICON_SIZE} color={colors.text2} />
    </ScalePressable>
  );
}

export default FloatingAdd;

const styles = StyleSheet.create({
  fab: {
    position: 'absolute',
    right: RIGHT,
    width: SIZE,
    height: SIZE,
    borderRadius: RADIUS,
    backgroundColor: SURFACE,
    alignItems: 'center',
    justifyContent: 'center',
    ...SHADOW,
  },
});
