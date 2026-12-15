/**
 * TopBar — the per-page header, ported from the WebView `.topbar`:
 *
 *   .topbar   styles/screens.css
 *             height: var(--topbar-h) = 52px
 *
 * The header is a TRANSPARENT View of exactly 52 + insets.top: it paints no
 * shade, no gradient and no background of any kind. The page behind it shows
 * straight through, so the carousel on Home can sit flush against the header's
 * bottom edge without a dark band between them, and the status-bar band above
 * the 52px row belongs entirely to the screen underneath. (The old SVG ramp —
 * a 180deg #0a0a0a → transparent LinearGradient filling the bar — has been
 * removed; there is no top shade anywhere in the app now.) The content row is
 * exactly 52 high, so the header keeps the reference rhythm whether or not the
 * status bar is present.
 *
 *   <View>                      height 52 + insets.top, transparent
 *     <View>                    ONE container: height 52, width screen − 34
 *       <View>                  row: space-between — left / centre / right
 *
 * The header lays out ONE container whose width is the screen minus the 17px
 * gutter at each edge — the tab bar's content box — and the row inside it is
 * `space-between`. The brand therefore starts on the same 17px vertical as the
 * tab bar's pill and the last icon button ends on the same 17px vertical as its
 * plus. No slot may carry a horizontal margin or padding of its own: a slot
 * must have its ink/content flush with its own box so the two edges above are
 * the visible edges too.
 *
 * `left`, `center` and `right` are plain React nodes, so a screen can put a
 * back button, a title and an action in the same header without this
 * component knowing anything about navigation or icon sets. The middle slot
 * is the flexible one and left-aligns its content by default: the reference
 * topbar puts the 22/700 title immediately after the back button, not in the
 * middle of the device (see `.topbar--back` in PoolScreen / SettingsScreen).
 *
 * The old global HeaderShade is no longer mounted by the shell (App.tsx keeps
 * only the bottom scrim), and this transparent header replaces its per-page
 * ramp: nothing in the app paints a top shade any more.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { space } from '../theme';

/** .topbar { height: var(--topbar-h) } — the bar below the status bar. */
const BAR_HEIGHT = 52;
/** .topbar padding: 0 17 — the page gutter, shared with the tab bar. */
const GUTTER = space.gutter;

export type TopBarProps = {
  /** Leading slot: back button / brand mark. */
  left?: React.ReactNode;
  /** Flexible middle slot: the page title. */
  center?: React.ReactNode;
  /** Trailing slot: one or two icon buttons. */
  right?: React.ReactNode;
};

/**
 * The header. The View has no background and no overlay: everything under it
 * is simply the page, starting at y = 52 + insets.top.
 */
export function TopBar({ left, center, right }: TopBarProps) {
  const insets = useSafeAreaInsets();

  return (
    <View
      accessibilityRole="header"
      style={[styles.bar, { height: BAR_HEIGHT + insets.top, paddingTop: insets.top }]}
    >
      {/*
       * ONE container, exactly the tab bar's content width: the 17px margin on
       * either side puts its edges on the same two verticals as the tab bar's
       * pill and plus. Inside it the row is `space-between`, so the first and
       * last slot sit on those edges and neither ever needs a negative margin.
       */}
      <View style={styles.container}>
        <View style={styles.row}>
          {left != null ? <View style={styles.left}>{left}</View> : null}
          {center != null ? <View style={styles.center}>{center}</View> : null}
          {right != null ? <View style={styles.right}>{right}</View> : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'relative',
    // No shade: the page behind the header is what the user sees.
    backgroundColor: 'transparent',
    // same stacking slot as the old shell HeaderShade, below the bottom scrim
    zIndex: 30,
  },
  container: {
    flex: 1,
    height: BAR_HEIGHT,
    // The bar's column stretches this child, so the margin alone produces the
    // tab bar's content box (screen − 34) with its edges on the 17px gutter.
    marginHorizontal: GUTTER,
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  left: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  center: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  right: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});

export default TopBar;
