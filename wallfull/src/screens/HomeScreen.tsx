/**
 * Home — port of src/views/home.js plus the `.home` / `.showcase` /
 * `.current-card` rules from styles/screens.css.
 *
 * Pixel values are copied from the stylesheet:
 *
 *   .home                  flex column, no column gap: the TopBar is transparent
 *                          and the strip is FLUSH under it. The column's only
 *                          internal spacing is the current card's own 12px top
 *                          margin; padding-bottom keeps the card above the bar.
 *   .topbar                52 high, content row = tab bar width (screen − 34)
 *                          on the 17px inset — components/TopBar.tsx, which is
 *                          a transparent header (no shade, no gradient)
 *   .brand                 26 × 34, no horizontal padding (ink flush at 17)
 *                          .topbar .icon-btn 36 × 36 (the gear's tappable box
 *                          is 56 × 56 with hitSlop 20, its glyph ending at the
 *                          same 17px edge, no pressed surface)
 *   .showcase              flex 1 1 auto, min-height 0, flush under the header
 *   .showcase__track       no padding on the RN strip; 10px between slots
 *   .showcase__slide       flex 0 0 (screen − 34), height 100%, radius 18,
 *                          scale / opacity bloom: 0.95 / 0.72 at a neighbour,
 *                          1 / 1 under the crosshair, hanging 10px low until
 *                          it reaches the centre
 *   .current-strip         padding 0 17
 *   .current-card          132 high, padding 10, radius 20, gap 10, #1C1C22
 *                          surface: 0 12px 30px rgba(0,0,0,.35), never a border
 *   .current-card__thumbs  flex 1, gap 8
 *   .current-card__thumb   flex 1, radius 10
 *   .current-card__thumb-icon  15 badge at 5/5, radius 5, icon 9
 *   .current-card__actions width 30, gap 6, buttons 30 × 30, icon 15
 *
 * The slide box is the ONE value taken from the card below instead of the
 * stylesheet: `.showcase__slide` is 300 in the WebView, but the RN carousel
 * matches the `.current-card` surface (screen − 2 × 17), so the centred
 * wallpaper and the status card share the same left / right edges.
 *
 * Carousel geometry (the centred slide IS the current-status card)
 * ----------------------------------------------------------------
 * The strip is a snapping track: `snapToOffsets` lists every content offset at
 * which a slide is centred, i.e.
 *
 *     index * SLIDE_STEP - (screenWidth - SLIDE_W) / 2
 *
 * A slide is exactly `screenWidth − 2 × gutter` wide — the box the
 * `.current-card` below occupies, so the centred wallpaper and the status card
 * share the same left / right edges — and two neighbouring slots are separated
 * by `SLIDE_GAP` (10). One snap cell is therefore
 * `SLIDE_STEP = SLIDE_W + SLIDE_GAP` (with a 320pt card that is 320 + 10 = 330).
 * The shift is measured against the CARD width, not the cell, or every settle
 * would land off centre. `snapToInterval`, `snapToOffsets`, `getItemLayout` and
 * every anchor are all derived from SLIDE_STEP, so changing SLIDE_W or
 * SLIDE_GAP moves the whole grid together. (`snapToInterval` stays as a fallback
 * for an engine that prefers it; RN gives `snapToOffsets` priority when both
 * are set.)
 *
 * Damping is the platform default, exactly like the WebView. The reference
 * `.showcase` sets `scroll-snap-stop: normal` and overrides nothing else, so a
 * hard flick keeps its whole platform fling and carries the strip across
 * several cards. `decelerationRate="normal"`, `snapToInterval={SLIDE_STEP}` and
 * `snapToAlignment="center"`: no JS cap, no `disableIntervalMomentum` and no
 * custom deceleration curve — the snap only decides where the run ends, never
 * how far it may go.
 *
 * Two corrections run after the finger is gone. FlatList has no PanResponder
 * hook, so neither can shape the drag itself; both instead correct the content
 * offset once the platform has handed the gesture back:
 *
 *   overscroll  `bounces` stays ON (iOS), so a drag can pull the strip past the
 *               clamped ends of the tripled library. UIKit supplies the damped
 *               follow. When the finger lifts, `onScrollEndDrag` finds
 *               `contentOffset.x` outside `[0, limit]` and a core
 *               `Animated.spring` (never `Animated.decay`) drives the real
 *               content offset back to the clamped end, so the rubber band
 *               always returns to a resting, on-strip position. Out of range
 *               can only happen at those two absolute ends: everywhere between
 *               them is ordinary scrollable strip (the copies are identical).
 *
 *   tuck        `onMomentumScrollEnd` finds the landed offset within 24 px of a
 *               snap point and closes that last gap with `Animated.timing`
 *               (180 ms, `Easing.out(Easing.cubic)`) before the centre is
 *               committed. A native snap is not pixel-exact at every density,
 *               and the card must land under the crosshair, not near it. A
 *               landing already on the grid (the normal iOS case) skips it.
 *
 * Both corrections animate the REAL content offset through one JS-driven
 * `offsetDriver` value whose listener calls `scrollToOffset`; they never
 * re-render the list and are stopped by the next `onScrollBeginDrag` /
 * `onMomentumScrollBegin`, so a correction can never fight a live gesture.
 *
 * The strip holds the library `COPIES = 3` times and the list mounts in the
 * middle copy, so a centred slide always has a real neighbour peeking on BOTH
 * sides. At rest `commitRest()` rebases any landing in the first or third copy,
 * and any landing on the LAST slide of the middle copy (`2 × count − 1`): the
 * trigger is deliberately one slide before a copy boundary, not exactly at it,
 * so a full extra card of buffer never becomes a resting position next to an
 * empty copy edge. The shift is one copy width (or, when the platform rested at
 * a clamped content end, the target's own snap point), and it lives inside the
 * single function `onMomentumScrollEnd` (and a finished settle correction)
 * calls at rest: `scrollToOffset({animated:false})` plus the native-driven
 * value in the same tick, never animated (a whole copy of animation would
 * visibly rewind one full library). The strip is periodic, so the same
 * wallpapers land on the same screen pixels and every visible card keeps its
 * exact distance to the crosshair — the scale cannot flash.
 *
 * Performance contract
 * --------------------
 * A drag re-renders nothing. `onScroll` is an `Animated.event` with
 * `useNativeDriver: true`; the slide scale (1 → 0.95), opacity (1 → 0.72) and
 * lift (0 → 10px) are native interpolations of the ONE shared content-offset
 * `Animated.Value`, so the 60 fps work happens on the UI thread and only
 * `transform` / `opacity` are animated. The list is an `Animated.FlatList`
 * because VirtualizedList refuses a native-driven `onScroll` on a plain
 * FlatList; the animated wrapper forwards it correctly.
 *
 * The two settle corrections add one JS-driven `Animated.Value` (`offsetDriver`)
 * that maps to the content offset, not to a style: its listener calls
 * `scrollToOffset` frame by frame. It is an Animated node, never React state,
 * so it renders nothing; it holds still unless the platform has already ended a
 * gesture.
 *
 * Each slide's own anchor is `centreOffset(index)`, so its interpolation is
 * exact at every copy boundary (a modulo of the offset would alias the two
 * copies of a wallpaper that are visible across a boundary). The silent
 * recentre shifts the offset by exactly one copy and re-points the native
 * value in the same tick: the strip before and after the shift is pixel
 * identical, because it is the same wallpapers at the same screen positions.
 *
 * `renderItem` is a hoisted, dependency-stable callback that returns a
 * memoised `<Slide>`; a scroll changes no prop of any row, so no row re-renders
 * and no style object is rebuilt while the finger is down.
 *
 * Gesture contract
 * ----------------
 * Home is page 0 of the shared VerticalPager: the pager captures a clearly
 * vertical drag above this screen and slides the whole page 1:1, so a drag up
 * that is released past the threshold lands on Pools with the same finger
 * motion. The pager only claims once the finger has travelled past its own
 * 14px threshold — comfortably beyond a tap — so a press on the gear or on the
 * current card's round buttons is never turned into a page drag. The horizontal
 * strip keeps its own gesture — a sideways flick never matches the pager's
 * vertical claim, so it still scrubs the carousel. While the pager owns a
 * vertical drag it passes `isPagerDragging`, and the strip sets
 * `scrollEnabled={false}` until the finger is up.
 *
 * Taps are owned by the strip, not the pager: a touch that travels less than
 * `TAP_SLOP` (6px, under the platform's ~8dp touch slop) can never have
 * started either gesture, so it must be handled. Every slide has its own
 * dedicated press handler and the hit rect is the untransformed slide slot —
 * never the scaled / lifted `Animated.View` — so the bloom animation cannot
 * shrink the target under a finger. The strip also classifies the touch
 * itself: Android's RecyclerView intercepts the ACTION_DOWN that stops a
 * fling, so a tap that lands while the carousel is still gliding never
 * reaches the child Pressable; the strip still sees it. Both paths meet in
 * `openSlide` with the pressed slide's index: only the card that is the
 * active centre opens Preview, while a tap on a side (neighbour) card glides
 * that card to the centre instead. One physical tap reported by both paths is
 * de-duped there.
 *
 * The centre is committed at rest in `commitRest()` — never per scroll frame,
 * so scrubbing re-renders nothing. `activeIndex` is the only React state the
 * carousel writes, and it changes only when the strip comes to rest (after the
 * 180 ms tuck, when one was needed).
 *
 * Haptics: the carousel reuses the SAME vocabulary as a page transition —
 * `select()` from services/haptics — instead of a hand-rolled vibration. One
 * tick fires whenever a new card becomes the nearest to the crosshair, during
 * the drag, while a fling coasts, and while a settle correction moves the strip,
 * throttled to one per 45 ms so a fast scrub reads as a run of crisp ticks
 * instead of a buzz. The centred virtual slide is tracked from the scroll
 * offset in `virtualRef` (a ref, so no render), and `onMomentumScrollEnd` ticks
 * the landed card only if its crossing tick was throttled away — so a settle is
 * never a second buzz. A thumbnail tap calls
 * `tap()` before it applies the wallpaper, and both round buttons open with the
 * same `tap()` — the card's controls answer on the touch, the strip answers as
 * it moves. A tap that actually opens Preview (the centred slide) also fires
 * `tap()` BEFORE the navigation call, so the opening is felt on the glass even
 * while the preview screen is still mounting. A side-card tap only glides that
 * card to the centre and stays in the carousel's `select()` vocabulary.
 *
 * Buttons: 下一张 applies the NEXT wallpaper in the library and glides the
 * strip to it; 随机 picks at random from the whole library (not the active
 * album), applies it, then glides the strip to it. Both update the store
 * FIRST (`setCurrent(id, 'both')`) and only then start the native write, which
 * is never awaited, so the card answers on the touch and a slow / failing
 * bridge can never make a button look dead. Both act on PRESS-IN, not on
 * release: the VerticalPager claims a slightly-moving vertical drag in the
 * capture phase and a still-intercepting strip can terminate a press before
 * `onPress` runs, so `onPressIn` (delivered before either can claim the touch)
 * is the callback that actually fires. A per-press latch makes the follow-up
 * `onPress` of the same release (and an accessibility click, which has no
 * press-in) a no-op, so one tap still applies exactly once. The three
 * thumbnails are shortcuts too: tapping any one applies that thumbnail's
 * wallpaper to BOTH screens. Every write goes through
 * `applyWithSavedFraming()`, so it reproduces the framing the preview saved
 * rather than centre-covering the photo again.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  FlatList,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { Icon, type IconName } from '../components/Icon';
import ScalePressable from '../components/Pressable/ScalePressable';
import TopBar from '../components/TopBar';
import { applyWithSavedFraming } from '../native/wallpaper';
import { select, tap } from '../services/haptics';
import { activeRule, peekNext } from '../store/ruleEngine';
import { useStore, type Wallpaper } from '../store/state';
import { useT } from '../i18n';
import { colors, radius, space } from '../theme';
import type { RootStackParamList } from '../../App';

const { width: SCREEN_W } = Dimensions.get('window');

const GUTTER = space.gutter; // 17
/**
 * The centred slide is the current-status card: screen − 2 × gutter, the same
 * box `.current-card` below occupies. That leaves the gutter as a shoulder on
 * each side (the neighbours' peek), because the track has no horizontal padding
 * of its own.
 */
const SLIDE_W = SCREEN_W - GUTTER * 2;
/**
 * The gap between two slide slots. It is a separate token from SLIDE_W so the
 * card width (screen − 2 × gutter) and the spacing can be changed independently;
 * `SLIDE_STEP` below is the one value both the snap grid and the FlatList layout
 * read, so the two can never drift apart.
 */
const SLIDE_GAP = 10;
/** One snap cell — the slide plus the gap that follows it. */
const SLIDE_STEP = SLIDE_W + SLIDE_GAP;

/**
 * How far a centred slide sits back from the viewport edge:
 * `(screenWidth - SLIDE_W) / 2` = the gutter when the slide matches the current
 * card. Every content offset in this file is expressed against it, so
 * `centreOffset(index)` is exactly the offset that puts virtual slide `index`
 * under the crosshair.
 */
const SNAP_SHIFT = (SCREEN_W - SLIDE_W) / 2;

/** Content offset at which virtual slide `index` is under the viewport centre. */
const centreOffset = (index: number) => index * SLIDE_STEP - SNAP_SHIFT;

/** The (unclamped) virtual slide nearest to a content offset. */
const indexAtOffset = (offset: number) => Math.round((offset + SNAP_SHIFT) / SLIDE_STEP);

/** The strip holds the library three times (src/views/home.js `COPIES`). */
const COPIES = 3;

/**
 * Card ticks as cards cross the centre: at most one `select()` per 45 ms. A
 * fast scrub then reads as a run of crisp ticks, never as one continuous buzz.
 */
const HAPTIC_MIN_MS = 45;

/**
 * A settle is "on the grid" when it lands within this many px of a snap point.
 * Anything further is left where the platform stopped it (a real fling must not
 * be dragged sideways); anything closer is tucked onto the exact centre.
 */
const SNAP_TOLERANCE = 24;

/** How long the final tuck takes — a short cubic-out glide, not a jump. */
const SNAP_MS = 180;

/**
 * A press that travels less than this is a TAP, not a drag, and must open the
 * card. Six pixels is deliberately under the platform's ~8dp touch slop: a
 * touch that small can never have started a scroll of the strip or a page drag
 * of the VerticalPager, so nothing else may claim it.
 */
const TAP_SLOP = 6;

/**
 * The strip has two tap paths — the per-slide Pressable and the strip-level
 * fallback below (which still fires when the native scroller has intercepted a
 * fling) — so one physical tap can be seen twice. The first handler to open the
 * preview stamps this window and the second one stands down.
 */
const TAP_DEDUPE_MS = 320;

/**
 * The rubber-band return. A core spring (never `Animated.decay`, which would
 * coast forever without a target): slightly under-damped so the card arrives
 * with a whisper of overshoot, then settles inside half a pixel.
 */
const OVERSCROLL_SPRING = {
  stiffness: 190,
  damping: 24,
  mass: 0.9,
  restDisplacementThreshold: 0.5,
  restSpeedThreshold: 0.5,
} as const;

const CARD_H = 132;
/**
 * The column's ONE internal spacing. The root no longer uses a flex `gap`: the
 * strip is flush under the transparent header, and the current card keeps its
 * 12px of breathing room below the strip through its own top margin.
 */
const CARD_TOP_GAP = 12;
/**
 * `.home { padding-bottom: 92 }`. BOTTOM_OFFSET is the 12px of that reserve the
 * current card hangs back from: with `paddingBottom = BOTTOM_CLEARANCE +
 * insets.bottom − BOTTOM_OFFSET` the card's bottom edge lands exactly 12px
 * above the tab bar's 52px pill, i.e. the same clearance it had before the
 * column's 12px gap was removed. Moving the strip flush under the header must
 * not eat into that bottom spacing.
 */
const BOTTOM_CLEARANCE = 92;
const BOTTOM_OFFSET = 12;

/**
 * `.showcase__slide` corner. The reference uses --r-lg (16); the balance pass
 * pairs the full-width card with an 18px corner so the larger plate
 * does not read sharper than the 20px current card below it.
 */
const SLIDE_RADIUS = 18;
const THUMB_RADIUS = radius.sm; // 10
/**
 * `.current-card` corners: the last card rule in screens.css
 * (`.current-card, .tabbar__pill`) sets 20px, i.e. `radius.xl`. The wallpaper
 * slides above keep their own 18px (see SLIDE_RADIUS).
 */
const CARD_RADIUS = radius.xl; // 20
const BADGE_SIZE = 15;
const ACTION_SIZE = 30;

/**
 * The current card's surface, straight from the last `.current-card` rule in
 * screens.css (`background: #1C1C22`, 20px corners, `0 12px 30px rgba(0,0,0,.35)`,
 * no border): the outline is the shadow + the radius, nothing else.
 */
const CARD_SURFACE = {
  backgroundColor: colors.cardTop, // #1C1C22
  borderRadius: CARD_RADIUS,
  shadowColor: '#000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

/**
 * `.showcase__slide` scale at a full step away → a quieter neighbour. 0.95 on
 * the full-width card is what opens the visual seam between the centred slide
 * and the 17pt sliver each neighbour shows.
 */
const NEIGHBOUR_SCALE = 0.95;
/** `.showcase__slide::after` dimmed neighbour → the whole card at 0.72. */
const NEIGHBOUR_OPACITY = 0.72;
/**
 * A neighbour hangs this far below the crosshair line and rises to 0 as it
 * reaches the centre, on top of the scale / opacity bloom. Positive Y is down:
 * the centre card sits flush, the ones beside it drop away.
 */
const NEIGHBOUR_LIFT = 10;

const clamp = (value: number, min: number, max: number) =>
  value < min ? min : value > max ? max : value;

/** The scrollable range of the tripled strip. */
const maxOffset = (total: number) => Math.max(0, total * COPIES * SLIDE_STEP - SCREEN_W);

/** Virtual slide nearest to `offset`, clamped into the strip. */
const virtualAt = (offset: number, total: number) =>
  clamp(indexAtOffset(offset), 0, total * COPIES - 1);

/**
 * Home is page 0 of the VerticalPager inside the Home tab route, but it also
 * pushes stack screens (Preview, Settings), so its navigation prop is the root
 * stack's. It no longer navigates tabs: the pager owns Home ↔ Pools, and the
 * shell's bar drives that page.
 */
type Nav = NativeStackNavigationProp<RootStackParamList>;

/* ------------------------------------------------------------------ helpers */

/** Hoisted: FlatList must never see a fresh key function. */
const keyExtractor = (_item: Wallpaper, index: number) => String(index);

/**
 * Hoisted layout: the offset reported here is the SAME centred offset the
 * platform snaps to, so `initialScrollIndex` mounts the strip exactly on the
 * starting wallpaper. Every frame is shifted by the same `SNAP_SHIFT`, which
 * keeps the relative positions (and VirtualizedList's window) exact.
 */
const getItemLayout = (_data: ArrayLike<Wallpaper> | null | undefined, index: number) => ({
  length: SLIDE_STEP,
  offset: centreOffset(index),
  index,
});

/* -------------------------------------------------------------------- brand */

/**
 * The real logo geometry: 16 × 24, three white rounded rects + the accent tail.
 *
 * HEIGHT. The mark's ink fills its 16 × 24 box edge to edge, while the
 * MingCute gear glyph (`mingcute-settings-1-fill`) only fills the middle
 * ~20 of its 24px box — its path starts at y = 2.26 and ends just above
 * y = 22. So at the same nominal 24px the brand read 4px taller than the gear
 * beside it. Scaling the whole mark uniformly by 20 / 24 (13.33 × 20) makes
 * the two inks optically equal — the same 20px visual height, the 2 : 3 aspect
 * ratio untouched — and as a bonus lands both inks on the same baseline
 * (top ≈ 16px inside the 52px bar).
 */
const BRAND_MARK_W = 16;
const BRAND_MARK_H = 24;
/** The gear glyph's real ink height inside its 24px box. */
const GEAR_INK_H = 20;
const BRAND_SCALE = GEAR_INK_H / BRAND_MARK_H;

function BrandMark() {
  return (
    <Svg
      width={BRAND_MARK_W * BRAND_SCALE}
      height={BRAND_MARK_H * BRAND_SCALE}
      viewBox="0 0 16 24"
      fill="none"
    >
      <Rect width={16} height={5} rx={2} fill={colors.text} />
      <Rect y={10} width={16} height={5} rx={2} fill={colors.text} />
      <Rect width={5} height={24} rx={2} fill={colors.text} />
      <Rect x={7} y={19} width={9} height={5} rx={2} fill={colors.accent} />
    </Svg>
  );
}

/** The brand mark: the left slot of the shared TopBar, ink flush at the gutter. */
function BrandSlot() {
  return (
    <View style={styles.brand} accessibilityRole="image" accessibilityLabel="WallFlow">
      <BrandMark />
    </View>
  );
}

/**
 * The gear's touch box: a full 56 × 56, comfortably above the 48 × 48 minimum
 * touch target. The box ends on the header container's right edge — the same
 * 17px page gutter as the tab bar's plus — and the glyph is right-aligned
 * inside it, so the glyph's right edge sits exactly on that 17px vertical
 * instead of being inset by the box's centring slack. The branding slot on the
 * left is flush the same way.
 *
 * `hitSlop` 20 then widens the effective target to 96 × 96: the header's whole
 * right area (and a little past the box on every side) opens Settings, so the
 * gear never has to be hit precisely. The visual is unchanged by the slop.
 */
const GEAR_BOX = 56;
const GEAR_HIT_SLOP = 20;
/**
 * Press feedback for the gear: the scale spring ONLY. The header control never
 * paints a pressed surface — no ripple, no background wash, no opacity change —
 * so the button reads as a scale under the finger and nothing else.
 */
const GEAR_PRESSED_SCALE = 0.94;

/**
 * The gear: the right slot of the shared TopBar.
 *
 * NAVIGATE ON TOUCH-DOWN. The gear used to navigate from `onPress`, i.e. on
 * release, so the press plate sprang down and back up while the settings screen
 * never appeared whenever the release was lost. The shell's VerticalPager
 * claims a slightly-moving finger in the capture phase (14px of vertical
 * travel), and a carousel fling still intercepting touches can do the same:
 * Pressable is then terminated and `onPress` is never called, even though
 * `onPressIn` already ran and gave the user the press feedback. `onPressIn` is
 * delivered on touch-down, before any capture claim, so it is the one callback
 * that cannot be swallowed. The destination is opened there, unconditionally.
 *
 * `navigatedRef` makes the `onPress` that follows a normal release (and an
 * accessibility click, which has no press-in) a no-op for the same gesture:
 * each physical press opens Settings exactly once. The latch is cleared after
 * release so the next touch starts clean.
 */
function SettingsSlot({ onPress }: { onPress: () => void }) {
  const t = useT();
  /** This press already opened Settings on its press-in. */
  const navigatedRef = useRef(false);

  const handlePressIn = useCallback(() => {
    navigatedRef.current = true;
    onPress();
  }, [onPress]);

  const handlePress = useCallback(() => {
    // A normal tap already navigated on press-in; only an accessibility click
    // (onPress with no press-in) navigates here.
    if (navigatedRef.current) return;
    onPress();
  }, [onPress]);

  const handlePressOut = useCallback(() => {
    // Pressability fires onPressOut *before* onPress on a normal release, so
    // the latch is dropped on the next tick: this release's onPress still sees
    // it, the next touch (or a cancelled press, where no onPress arrives at
    // all) starts clean.
    setTimeout(() => {
      navigatedRef.current = false;
    }, 0);
  }, []);

  return (
    <ScalePressable
      style={styles.gear}
      pressedScale={GEAR_PRESSED_SCALE}
      hitSlop={GEAR_HIT_SLOP}
      onPressIn={handlePressIn}
      onPress={handlePress}
      onPressOut={handlePressOut}
      accessibilityRole="button"
      accessibilityLabel={t('home.settingsA11y')}
      accessibilityHint={t('home.settingsHint')}
    >
      <Icon name="settings" size={24} color={colors.text} />
    </ScalePressable>
  );
}

/**
 * The shared header (components/TopBar.tsx): brand mark on the left, settings
 * on the right. It owns the status-bar inset and is fully transparent (there is
 * no top ramp), so the screen below adds no top padding of its own. Memoised
 * because nothing in the header depends on the carousel, so a scroll commit
 * cannot reach it.
 */
const HomeTopBar = React.memo(function HomeTopBarView({
  onSettings,
}: {
  onSettings: () => void;
}) {
  return <TopBar left={<BrandSlot />} right={<SettingsSlot onPress={onSettings} />} />;
});

/* -------------------------------------------------------------------- slide */

type SlideProps = {
  item: Wallpaper;
  /** Virtual index of this slide in the tripled strip (0 … count × 3 − 1). */
  index: number;
  /** The one shared content offset of the strip (native driven). */
  scrollX: Animated.Value;
  /** Content offset at which this slide is centred (`centreOffset(index)`). */
  anchor: number;
  /** Dedicated per-slide tap handler: a centred card opens, a side card centres. */
  onPress: (index: number) => void;
};

/**
 * One wallpaper in the snapping strip.
 *
 * Memoised on `{ item, index, scrollX, anchor, onPress }`: none of those change
 * while the user drags, so a scroll re-renders nothing here. The interpolation
 * nodes are built once per slide from the shared `scrollX` node and run
 * entirely on the native driver.
 *
 * TAP TARGET. The Pressable is a SIBLING of the animated card, absolutely
 * covering the slide slot — never a child of the `Animated.View`. A Pressable
 * inside the transformed cell would have its hit rect scaled to 0.95 and
 * lifted 10px with the neighbour interpolation, so the part of a peeking card
 * that a user actually taps (the edge that hangs outside the scaled bounds)
 * would fall through and the card would look dead. Keeping the hit rect on the
 * untransformed slot means the whole visible slot is pressable at every scroll
 * position, and the animation can only ever move pixels, never the target.
 */
function SlideRow({ item, index, scrollX, anchor, onPress }: SlideProps) {
  const t = useT();
  // [i - SLIDE_STEP, i, i + SLIDE_STEP] around the offset that centres this
  // slide, with scale [0.95, 1, 0.95], opacity [0.72, 1, 0.72] and
  // translateY [10, 0, 10] (see animatedStyle).
  const inputRange = useMemo(
    () => [anchor - SLIDE_STEP, anchor, anchor + SLIDE_STEP],
    [anchor]
  );

  // Identity-stable style object, so the animated view is never remounted and
  // the nodes are reused for the whole session. Three straight-line native
  // interpolations off the ONE shared scroll value: no JS maths, no extra
  // Animated.Value per slide, and nothing to keep in sync as the strip moves.
  const animatedStyle = useMemo(
    () => ({
      opacity: scrollX.interpolate({
        inputRange,
        outputRange: [NEIGHBOUR_OPACITY, 1, NEIGHBOUR_OPACITY],
        extrapolate: 'clamp',
      }),
      transform: [
        {
          translateY: scrollX.interpolate({
            inputRange,
            outputRange: [NEIGHBOUR_LIFT, 0, NEIGHBOUR_LIFT],
            extrapolate: 'clamp',
          }),
        },
        {
          scale: scrollX.interpolate({
            inputRange,
            outputRange: [NEIGHBOUR_SCALE, 1, NEIGHBOUR_SCALE],
            extrapolate: 'clamp',
          }),
        },
      ],
    }),
    [inputRange, scrollX]
  );

  /*
   * The dedicated handler of THIS slide. It reports the virtual index, not the
   * wallpaper, because HomeScreen has to decide whether the pressed card is the
   * active (centred) one: only that card opens Preview, while a tap on a
   * peeking neighbour centres it instead. The dedupe and the active-index
   * comparison both live in `openSlide`, the one entry point shared with the
   * strip-level fallback.
   */
  const handlePress = useCallback(() => onPress(index), [index, onPress]);

  return (
    <View style={styles.slideSlot}>
      <Animated.View style={[styles.slide, animatedStyle]}>
        <Image source={{ uri: item.uri }} style={styles.slideImage} resizeMode="cover" />
      </Animated.View>

      <Pressable
        style={styles.slideHit}
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={t('home.applyWallpaperA11y', { title: item.title })}
      />
    </View>
  );
}

/** Memoised row: a scroll changes no prop, so the row is not re-rendered. */
const Slide = React.memo(SlideRow);

/* -------------------------------------------------------------- current card */

type Thumb = { key: string; wallpaper: Wallpaper; icon: IconName | null };

type CurrentCardProps = {
  thumbs: Thumb[];
  onNext: () => void;
  onShuffle: () => void;
  /** Every thumbnail is a shortcut: apply that wallpaper to BOTH screens. */
  onApply: (wallpaper: Wallpaper) => void;
};

/**
 * One of the current card's two round buttons.
 *
 * The action runs on PRESS-IN: the shell's VerticalPager captures a slightly
 * moving vertical drag above this screen and a still-gliding strip can
 * terminate a Pressable before its `onPress`, so a release-only handler could
 * silently swallow a tap. `onPressIn` is delivered on touch-down, before any
 * capture claim, so the wallpaper changes for every real tap. `firedRef`
 * absorbs the release's `onPress` (and leaves the fallback for an accessibility
 * click, which has no press-in) so one press still applies exactly once. The
 * latch is cleared on the next tick after release, so a cancelled press does
 * not keep the button armed.
 */
function CardActionButton({
  onPress,
  label,
  icon,
}: {
  onPress: () => void;
  label: string;
  icon: IconName;
}) {
  /** This press already ran the action on its press-in. */
  const firedRef = useRef(false);

  const handlePressIn = useCallback(() => {
    firedRef.current = true;
    tap();
    onPress();
  }, [onPress]);

  const handlePress = useCallback(() => {
    // A normal tap already acted on press-in; only an accessibility click
    // (onPress with no press-in) reaches here.
    if (firedRef.current) return;
    tap();
    onPress();
  }, [onPress]);

  const handlePressOut = useCallback(() => {
    // onPressOut fires before onPress on a normal release: drop the latch on
    // the next tick so this release's onPress still sees it, while the next
    // touch (or a cancelled press, where no onPress arrives) starts clean.
    setTimeout(() => {
      firedRef.current = false;
    }, 0);
  }, []);

  return (
    <ScalePressable
      style={styles.roundBtn}
      onPressIn={handlePressIn}
      onPress={handlePress}
      onPressOut={handlePressOut}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Icon name={icon} size={15} color={colors.bg} />
    </ScalePressable>
  );
}

/**
 * `.current-card` — the applied pair plus the next wallpaper in the library.
 * Memoised so a scroll commit that leaves the applied pair untouched does not
 * rebuild it.
 *
 * Every control fires the shared `tap()` from services/haptics on press, so
 * the card answers on the glass instead of after the state write: the three
 * thumbnails and both round buttons all speak the same haptic vocabulary.
 */
function CurrentCardView({
  thumbs,
  onNext,
  onShuffle,
  onApply,
}: CurrentCardProps) {
  const t = useT();
  return (
    <View style={styles.currentCard}>
      <View style={styles.thumbs}>
        {thumbs.map((thumb) => (
          <ScalePressable
            key={thumb.key}
            style={styles.thumb}
            pressedScale={0.97}
            onPress={() => {
              tap();
              onApply(thumb.wallpaper);
            }}
            accessibilityRole="button"
            accessibilityLabel={t('home.applyWallpaperA11y', {
              title: thumb.wallpaper.title,
            })}
          >
            <Image source={{ uri: thumb.wallpaper.uri }} style={styles.thumbImage} resizeMode="cover" />
            {thumb.icon ? (
              <View style={styles.badge}>
                <Icon name={thumb.icon} size={9} color={colors.text} />
              </View>
            ) : null}
          </ScalePressable>
        ))}
      </View>

      <View style={styles.actions}>
        <CardActionButton
          onPress={onNext}
          label={t('home.next')}
          icon="arrowRight"
        />
        <CardActionButton
          onPress={onShuffle}
          label={t('home.shuffle')}
          icon="shuffle"
        />
      </View>
    </View>
  );
}

/** Memoised: only a change to the applied pair rebuilds the card. */
const CurrentCard = React.memo(CurrentCardView);

/* -------------------------------------------------------------------- home */

type HomeScreenProps = {
  /**
   * True while the VerticalPager owns a vertical gesture. The horizontal
   * carousel then holds still, so the two gestures can never race; when the
   * pager is idle the strip scrolls normally.
   */
  isPagerDragging?: boolean;
};

export default function HomeScreen({ isPagerDragging = false }: HomeScreenProps) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<Nav>();
  const t = useT();

  /* Narrow selectors only: one array plus three primitives, so unrelated store
     writes (rules, pools, settings) never reach this screen. */
  const wallpapers = useStore((state) => state.wallpapers);
  const homeId = useStore((state) => state.homeWallpaperId);
  const lockId = useStore((state) => state.lockWallpaperId);
  /** The rule list decides what the "next" thumbnail previews. */
  const rules = useStore((state) => state.rules);
  const setCurrent = useStore((state) => state.setCurrent);

  const count = wallpapers.length;
  /** Last reachable content offset of the tripled strip. */
  const limit = maxOffset(count);

  /* A fresh mount starts on the applied wallpaper (reference `startIndex`). */
  const [startIndex] = useState(() => {
    const index = homeId ? wallpapers.findIndex((wallpaper) => wallpaper.id === homeId) : -1;
    return index >= 0 ? index : 0;
  });

  /** Virtual index the list is mounted on: the same wallpaper, middle copy. */
  const initialVirtualIndex = count > 0 ? count + Math.min(startIndex, count - 1) : 0;
  const initialOffset = clamp(centreOffset(initialVirtualIndex), 0, limit);

  /** Native-driven scroll position of the strip (contentOffset.x). */
  const [scrollX] = useState(() => new Animated.Value(initialOffset));

  /** The centre React knows about — committed at rest, once per gesture. */
  const [activeIndex, setActiveIndex] = useState(count > 0 ? startIndex % count : 0);

  const listRef = useRef<FlatList<Wallpaper>>(null);
  /**
   * JS-driven mirror of the content offset, used only by the two settle
   * corrections. A FlatList has no PanResponder hook and `scrollToOffset`'s
   * `animated` flag cannot express a spring or a cubic-out curve, so the curve
   * runs on this value and its listener forwards every frame to the real
   * scroller. It is attached to no style: moving it re-renders nothing.
   */
  const [offsetDriver] = useState(() => new Animated.Value(initialOffset));
  /** The correction currently in flight, so a new touch can stop it. */
  const offsetAnimationRef = useRef<ReturnType<typeof Animated.spring> | null>(null);
  /** Latest content offset, written by the (cheap) scroll listener. */
  const offsetRef = useRef(initialOffset);
  /**
   * Virtual index of the slide currently centred — derived from the scroll
   * offset on every frame and kept in a ref (no state, no render). A change
   * here is exactly "a new card crossed the centre", which is what fires the
   * tick.
   */
  const virtualRef = useRef(initialVirtualIndex);
  /**
   * Mirror of `activeIndex`. These callbacks are memoised for the whole
   * session, so they compare against a ref instead of a captured state value.
   */
  const activeRef = useRef(count > 0 ? startIndex % count : 0);
  /**
   * Timestamp of the last carousel tick. A ref, not state: the scroll listener
   * runs on every frame and must never schedule a render.
   */
  const lastTickRef = useRef(0);
  /**
   * Virtual slide whose tick was actually felt. Ref, not state: it only exists
   * so `onMomentumScrollEnd` can tell an already-felt landing from one whose
   * crossing tick the 45 ms throttle dropped.
   */
  const tickedVirtualRef = useRef(initialVirtualIndex);
  /**
   * Timestamp of the last card opened by a tap. One physical tap is offered to
   * the strip twice (the slide's Pressable and the strip-level fallback), so
   * the second report inside {@link TAP_DEDUPE_MS} is ignored instead of
   * pushing Preview twice.
   */
  const lastSlideTapAtRef = useRef(0);
  /**
   * Set from the moment a tap pushes Preview until this screen is focused
   * again. The stack keeps Home mounted (and visible under the push
   * transition), so the strip's two tap paths — or a fast second touch while
   * the transition is still running — must not be able to push a second
   * Preview on top. Cleared on focus, so the lock never outlives the visit.
   */
  const previewPendingRef = useRef(false);
  /**
   * The touch the strip is currently classifying as a possible tap. A ref, not
   * state: a touch must never re-render the carousel, and the value only needs
   * to survive from touch-down to touch-up.
   */
  const tapRef = useRef({ x: 0, y: 0, index: 0, armed: false });

  useFocusEffect(
    useCallback(() => {
      previewPendingRef.current = false;
    }, [])
  );

  const rootStyle = useMemo(
    () => ({
      // The shared TopBar owns the status-bar inset, so this screen adds none.
      // No top padding either: the strip starts on the header's last pixel.
      // The bottom reserve keeps the current card's bottom edge BOTTOM_OFFSET
      // (12px) above the tab bar's pill, independently of the strip's height.
      paddingBottom: BOTTOM_CLEARANCE + insets.bottom - BOTTOM_OFFSET,
    }),
    [insets.bottom]
  );

  /* ------------------------------------------------------------ navigation */

  /**
   * Opening the lightbox: a crisp tick on press, then navigate. The tick is
   * fired here (not in the tile) so every entry point — the current-card
   * strip and the preview tiles — feels identical.
   */
  const openPreview = useCallback(
    (wallpaper: Wallpaper) => {
      tap();
      navigation.navigate('Preview', { wallpaperId: wallpaper.id });
    },
    [navigation]
  );

  const openSettings = useCallback(() => navigation.navigate('Settings'), [navigation]);

  /* ---------------------------------------------------------------- derived */

  /** The library three times over — the strip never ends in either direction. */
  const slides = useMemo(() => {
    const list: Wallpaper[] = [];
    if (!count) return list;
    for (let copy = 0; copy < COPIES; copy += 1) {
      for (let index = 0; index < count; index += 1) {
        list.push(wallpapers[index]);
      }
    }
    return list;
  }, [count, wallpapers]);

  /**
   * Every content offset at which a slide is centred, one per virtual slide.
   * `centreOffset` grows monotonically, so clamping into the scrollable range
   * only folds the unreachable ends onto `0` / `limit`; consecutive duplicates
   * are dropped and the list can go straight to the native snap engine.
   */
  const snapOffsets = useMemo(() => {
    if (!count) return [] as number[];
    const offsets: number[] = [];
    let previous = Number.NaN;
    const total = count * COPIES;
    for (let index = 0; index < total; index += 1) {
      const offset = clamp(centreOffset(index), 0, limit);
      if (offset !== previous) {
        offsets.push(offset);
        previous = offset;
      }
    }
    return offsets;
  }, [count, limit]);

  /* --------------------------------------------------------------- scrolling */

  /**
   * One carousel tick — the SAME `select()` a page transition uses, not a bare
   * vibration. Throttled here to one per `HAPTIC_MIN_MS` (on top of the
   * service's own guard) so a fast scrub reads as a run of crisp ticks instead
   * of one continuous buzz. Returns whether the tick actually fired, so the
   * caller can remember which card it belongs to. A device without a vibrator
   * stays silent.
   */
  const tickCarousel = useCallback(() => {
    const now = Date.now();
    if (now - lastTickRef.current < HAPTIC_MIN_MS) return false;
    lastTickRef.current = now;
    select();
    return true;
  }, []);

  /**
   * One frame of the strip: record the offset (a ref write) and tick when a new
   * card becomes the nearest to the crosshair — during the drag, while a fling
   * coasts, and while a correction moves the strip. Never calls setState, so no
   * frame of a scroll can re-render anything.
   */
  const noteOffset = useCallback(
    (offset: number) => {
      offsetRef.current = offset;

      const nearest = virtualAt(offset, count);
      if (nearest !== virtualRef.current) {
        virtualRef.current = nearest;
        if (tickCarousel()) tickedVirtualRef.current = nearest;
      }
    },
    [count, tickCarousel]
  );

  /**
   * Native driven: the offset drives `scrollX` on the UI thread, while the JS
   * listener does the two cheap ref writes above. `activeIndex` is committed
   * later, at rest.
   */
  const onScroll = useMemo(
    () =>
      Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
        useNativeDriver: true,
        listener: (event: NativeSyntheticEvent<NativeScrollEvent>) =>
          noteOffset(event.nativeEvent.contentOffset.x),
      }),
    [noteOffset, scrollX]
  );

  /* ------------------------------------------------------ settle corrections */

  /** Drop a correction still in flight: a new gesture now owns the strip. */
  const stopOffsetAnimation = useCallback(() => {
    const running = offsetAnimationRef.current;
    if (!running) return;
    offsetAnimationRef.current = null;
    running.stop();
  }, []);

  /**
   * Drive the REAL content offset from `from` to `to`, one frame at a time.
   *
   * The final frame is written exactly, since the last animation frame can stop
   * a fraction of a pixel short. `finished === false` means a drag or a fling
   * took the strip back — nothing is committed then.
   */
  const runOffsetAnimation = useCallback(
    (
      from: number,
      to: number,
      build: (driver: Animated.Value) => ReturnType<typeof Animated.spring>,
      onDone?: () => void
    ) => {
      stopOffsetAnimation();
      offsetDriver.setValue(from);
      const animation = build(offsetDriver);
      offsetAnimationRef.current = animation;
      animation.start(({ finished }) => {
        if (offsetAnimationRef.current !== animation) return;
        offsetAnimationRef.current = null;
        if (!finished) return;
        listRef.current?.scrollToOffset({ offset: to, animated: false });
        scrollX.setValue(to);
        noteOffset(to);
        onDone?.();
      });
    },
    [noteOffset, offsetDriver, scrollX, stopOffsetAnimation]
  );

  /**
   * The JS side of a correction: every frame is pushed into the real scroller
   * and into the native-driven `scrollX` (a programmatic scroll need not emit
   * `onScroll` on every platform), then recorded like any other frame.
   */
  useEffect(() => {
    const id = offsetDriver.addListener(({ value }) => {
      listRef.current?.scrollToOffset({ offset: value, animated: false });
      scrollX.setValue(value);
      noteOffset(value);
    });
    return () => {
      offsetDriver.removeListener(id);
      stopOffsetAnimation();
    };
  }, [noteOffset, offsetDriver, scrollX, stopOffsetAnimation]);

  /**
   * Commit a strip at rest and rebase it away from the copy edges.
   *
   * This is the ONLY place the React-visible centre moves — one commit per
   * rest, never a per-frame render.
   *
   * A landing in the first or third copy, or on the last slide of the middle
   * copy, is moved to the corresponding slide one copy in. The strip is the
   * library repeated, so the rebase keeps the same wallpapers at the same
   * screen pixels. It is applied as one atomic pair — `scrollToOffset(...)`
   * plus the native-driven value in the same tick, since a programmatic scroll
   * need not emit `onScroll` — because animating that shift would visibly
   * rewind one full library and drag every card's scale through the
   * interpolation on the way.
   *
   * The destination is `centreOffset(target)` rather than `landing + one copy`:
   * on a normal grid landing the two are identical, while at a clamped content
   * end the latter would preserve the clamped, off-centre position (and its
   * unpainted edge) into the middle copy. Snapping to the target's own centre
   * leaves the carousel on its grid with real neighbours on both sides, so no
   * blank frame is ever parked at an end.
   */
  const commitRest = useCallback(
    (offset: number) => {
      if (!count) return;
      const landing = clamp(offset, 0, limit);
      const virtual = virtualAt(landing, count);
      const real = virtual % count;

      // The one React write of the whole carousel: commit the centred card.
      if (real !== activeRef.current) {
        activeRef.current = real;
        setActiveIndex(real);
      }

      // If the crossing tick for this card was swallowed by the 45 ms throttle,
      // the settle supplies it; otherwise the card was already felt as it
      // crossed.
      if (tickedVirtualRef.current !== virtual && tickCarousel()) {
        tickedVirtualRef.current = virtual;
      }

      // Keep the strip off both copy edges. The first copy and the third copy
      // always rebase; the LAST slide of the middle copy already rebases too,
      // because it is within one card of the third copy's edge. A one-item
      // library has no interior middle slide to be near, so it only moves the
      // two outer copies.
      const nearThirdEdge = count > 1 && virtual === count * 2 - 1;
      const target =
        virtual < count
          ? virtual + count
          : virtual >= count * 2 || nearThirdEdge
            ? virtual - count
            : virtual;

      virtualRef.current = virtual;
      offsetRef.current = landing;

      if (target === virtual) return;

      const shifted = centreOffset(target);
      virtualRef.current = target;
      offsetRef.current = shifted;
      // The tick (if any) belongs to the same physical card in its new copy:
      // re-point it so a momentum event echoed by the rebase cannot buzz twice.
      tickedVirtualRef.current = target;
      scrollX.setValue(shifted);
      listRef.current?.scrollToOffset({ offset: shifted, animated: false });
    },
    [count, limit, scrollX, tickCarousel]
  );

  /**
   * Rubber-band return: the drag ended with the strip past one of its clamped
   * ends (`bounces` lets iOS overscroll). UIKit supplied the damped follow
   * while the finger was down; this springs the real content offset back to
   * the near end, so the strip can never rest outside its own range. A core
   * `Animated.spring` — never `Animated.decay`, which has no target and would
   * coast.
   */
  const springOffsetBack = useCallback(
    (from: number, to: number) => {
      runOffsetAnimation(
        from,
        to,
        (driver) =>
          Animated.spring(driver, {
            toValue: to,
            ...OVERSCROLL_SPRING,
            useNativeDriver: false,
          }),
        () => commitRest(to)
      );
    },
    [commitRest, runOffsetAnimation]
  );

  /**
   * The last ≤24px of a settle: a short cubic-out tuck onto the exact snap
   * point, then the normal rest commit. The platform decides WHICH card; this
   * decides whether it ends up under the crosshair or a pixel beside it.
   */
  const tuckToSnap = useCallback(
    (from: number, to: number) => {
      runOffsetAnimation(
        from,
        to,
        (driver) =>
          Animated.timing(driver, {
            toValue: to,
            duration: SNAP_MS,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: false,
          }),
        () => commitRest(to)
      );
    },
    [commitRest, runOffsetAnimation]
  );

  /**
   * The strip has stopped. If the platform left it a hair off a snap point,
   * tuck it in first (180 ms) and commit only afterwards; otherwise commit at
   * once.
   *
   * There is no fling cap: the platform's own momentum decides how far a flick
   * travels, exactly like the WebView (default deceleration, no
   * `disableIntervalMomentum`), and the SLIDE_STEP snap grid only decides which
   * card centre it lands on.
   */
  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!count) return;
      const landing = clamp(event.nativeEvent.contentOffset.x, 0, limit);
      const virtual = virtualAt(landing, count);
      const snap = clamp(centreOffset(virtual), 0, limit);
      const gap = Math.abs(snap - landing);

      // Already on the grid (the usual iOS case): nothing to add.
      if (gap <= 0.5) {
        commitRest(landing);
        return;
      }

      // A card is clearly this one, only off by a few px: tuck it under the
      // crosshair instead of relying on the platform's snap precision.
      if (gap <= SNAP_TOLERANCE) {
        tuckToSnap(landing, snap);
        return;
      }

      // Further than the tolerance: the strip truly rested elsewhere (the
      // clamped end of a short strip, say). Never drag a real resting position
      // sideways; commit what the platform decided.
      commitRest(landing);
    },
    [commitRest, count, limit, tuckToSnap]
  );

  /**
   * The finger is gone. If it left the strip out of range, spring it back —
   * `bounces` lets iOS overscroll, but the return is ours so it lands exactly
   * on the clamped end instead of wherever the platform's bounce settles.
   * Android never reports an out-of-range offset, so this is a no-op there.
   */
  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!count) return;
      const offset = event.nativeEvent.contentOffset.x;
      const edge = clamp(offset, 0, limit);
      if (Math.abs(offset - edge) <= 0.5) return;
      springOffsetBack(offset, edge);
    },
    [count, limit, springOffsetBack]
  );

  /**
   * The list mounts at `initialScrollIndex`; align the native-driven value
   * with it for the very first frame. A cold start where the store hydrates a
   * render later would otherwise compute the offset one render early.
   */
  const syncedRef = useRef(false);
  useEffect(() => {
    if (count === 0) {
      // The list unmounted (library emptied): re-sync when it comes back.
      syncedRef.current = false;
      return;
    }
    if (syncedRef.current) return;
    syncedRef.current = true;
    const centre = initialVirtualIndex % count;
    virtualRef.current = initialVirtualIndex;
    offsetRef.current = initialOffset;
    activeRef.current = centre;
    tickedVirtualRef.current = initialVirtualIndex;
    scrollX.setValue(initialOffset);
    // Mount is not a centre change: no haptic on first paint.
    setActiveIndex(centre);
  }, [count, initialOffset, initialVirtualIndex, scrollX]);

  /* ------------------------------------------------------------- slide press */

  /**
   * Glide the strip to a VIRTUAL slide, clamped into the tripled library. This
   * is the side-card tap's motion: the pressed neighbour itself moves under the
   * crosshair, not "the same wallpaper in the current copy" — at a copy
   * boundary the latter can be a full copy away and would rewind the strip.
   * Setting `virtualRef` / `offsetRef` to the destination keeps the tap
   * classifier and the next commit honest while the native scroll runs; the
   * normal `commitRest` at the end settles `activeIndex` and re-centres the
   * copy exactly as for any other programmatic glide.
   */
  const scrollToVirtual = useCallback(
    (targetIndex: number) => {
      if (!count) return;
      const virtual = clamp(targetIndex, 0, count * COPIES - 1);
      const offset = clamp(centreOffset(virtual), 0, limit);
      // A programmatic glide is not a fling: nothing to cap, nothing to wait for.
      virtualRef.current = virtual;
      offsetRef.current = offset;
      listRef.current?.scrollToOffset({ offset, animated: true });
    },
    [count, limit]
  );

  /**
   * The one tap entry point of the carousel. Every tap — the slide's own
   * Pressable or the strip-level fallback below — arrives here with the pressed
   * slide's VIRTUAL index, and the comparison is always pressed index versus the
   * active (centred) index:
   *
   *   side card    its real index differs from `activeRef.current`, so it glides
   *                to the centre instead of opening Preview. A second tap, now
   *                on the centred card, opens.
   *   centre card  its real index matches the active index, so it opens Preview.
   *
   * `activeRef` is the committed centre at rest — the same value the tab bar
   * reads through `activeIndex` — so "the centred card" means the one the
   * carousel considers current, not merely the nearest pixel during a fling.
   * The timestamp guard absorbs the second report of the same physical tap and
   * is stamped for both outcomes, so one physical tap can only ever produce one
   * action (one glide or one preview). Opening also fires the shared `tap()`
   * haptic BEFORE navigating, and `previewPendingRef` rejects any further push
   * until Home is focused again — the transition must never stack two Previews.
   */
  const openSlide = useCallback(
    (index: number) => {
      const wallpaper = slides[index];
      if (!wallpaper) return;
      const now = Date.now();
      if (now - lastSlideTapAtRef.current < TAP_DEDUPE_MS) return;
      lastSlideTapAtRef.current = now;

      // The tripled strip repeats the library: the real index is the virtual
      // one modulo the library size. Only the card that is the active
      // (centred) one opens the preview; a tap on a side (neighbour) card
      // glides it to the centre instead. The virtual-index half also rejects a
      // copy of the same wallpaper (a one-item library) that is sitting beside
      // the centre, so "centred" really means the centred copy.
      const pressedReal = index % count;
      const active = pressedReal === activeRef.current && index === virtualRef.current;
      if (!active) {
        scrollToVirtual(index);
        return;
      }
      // One tap = one push. The guard is set before the haptic / navigation so
      // a second report of the same tap (the strip-level fallback) cannot slip
      // in while the native transition is in flight.
      if (previewPendingRef.current) return;
      previewPendingRef.current = true;
      tap();
      openPreview(wallpaper);
    },
    [count, openPreview, scrollToVirtual, slides]
  );

  /**
   * Touch-down on the strip: remember where the finger landed and which virtual
   * slide is under it. `offsetRef` is the latest content offset, so
   * `pageX + offsetRef` is the content coordinate of the touch and one snap
   * cell is `SLIDE_STEP` wide (the card width plus the 10px slot gap).
   */
  const handleStripTouchStart = useCallback(
    (event: GestureResponderEvent) => {
      // A finger on the strip takes any in-flight settle correction back.
      stopOffsetAnimation();
      const touch = tapRef.current;
      const { pageX, pageY, touches } = event.nativeEvent;
      if (!count || touches.length !== 1) {
        touch.armed = false;
        return;
      }
      const contentX = pageX + offsetRef.current;
      touch.x = pageX;
      touch.y = pageY;
      touch.index = clamp(Math.floor(contentX / SLIDE_STEP), 0, count * COPIES - 1);
      touch.armed = true;
    },
    [count, stopOffsetAnimation]
  );

  /**
   * Touch-up on the strip — the fallback that keeps a tap reliable even when
   * the child Pressable never fires.
   *
   * Android's RecyclerView intercepts the ACTION_DOWN that stops a fling, so a
   * tap on a card that is still gliding only stops the strip and is never
   * delivered to the Pressable inside it. The strip itself still sees the
   * touch, so the tap is classified here: less than {@link TAP_SLOP} px of
   * travel is a tap, and it is offered to `openSlide` with the slide index
   * under the finger — the same active-index test as the Pressable path, so a
   * side card still centres instead of opening.
   */
  const handleStripTouchEnd = useCallback(
    (event: GestureResponderEvent) => {
      const touch = tapRef.current;
      if (!touch.armed) return;
      touch.armed = false;
      const { pageX, pageY, touches } = event.nativeEvent;
      // only the last finger lifting ends the gesture
      if (touches.length > 0) return;
      if (Math.hypot(pageX - touch.x, pageY - touch.y) > TAP_SLOP) return;
      if (slides[touch.index]) openSlide(touch.index);
    },
    [openSlide, slides]
  );

  /** A cancelled touch (the pager / the scroller took it) is never a tap. */
  const handleStripTouchCancel = useCallback(() => {
    tapRef.current.armed = false;
  }, []);

  /** A real drag started: whatever the finger was on, it is not a tap now. */
  const handleScrollBeginDrag = useCallback(() => {
    tapRef.current.armed = false;
    stopOffsetAnimation();
  }, [stopOffsetAnimation]);

  /** Glide to `index` inside the copy the strip is already in — never across. */
  const scrollToWallpaper = useCallback(
    (index: number) => {
      if (!count) return;
      const real = Math.min(count - 1, Math.max(0, index));
      const copy = Math.min(COPIES - 1, Math.max(0, Math.floor(virtualRef.current / count)));
      scrollToVirtual(copy * count + real);
    },
    [count, scrollToVirtual]
  );

  /* ------------------------------------------------------------ wallpaper I/O */

  /**
   * Makes `target` the applied pair and writes it to the device through the
   * native bridge. The store is updated FIRST — synchronously, before the
   * bridge is even asked to write — so the card and the strip switch on the
   * touch itself and a slow (or never-resolving) native write can never block
   * or gate the button. `applyWithSavedFraming()` then reproduces the framing
   * the preview saved for this wallpaper (pan / pinch) instead of
   * centre-covering the photo again; the write is fire-and-forget, so a failed
   * one must not stop the app from showing the new pair. The native manual
   * write does not emit `WallflowWallpaperApplied`, so this `setCurrent` is
   * what keeps `homeWallpaperId` / `lockWallpaperId` in step with the pair
   * that was actually written to BOTH surfaces.
   */
  const applyWallpaper = useCallback(
    (target: Wallpaper) => {
      setCurrent(target.id, 'both');
      applyWithSavedFraming(target.id, target.uri, 'both').catch(() => {
        /* the bridge reports failure with `false`; never a rejection */
      });
    },
    [setCurrent]
  );

  /**
   * data-action="next-wallpaper" — the round arrow: apply the NEXT wallpaper in
   * the library and bring it under the crosshair. The index comes from the
   * applied wallpaper (`homeWallpaperId`), not from whatever the strip happens
   * to be centred on, so the button steps through the library in order; the
   * carousel then glides to the card it just applied. The card fires `tap()`
   * before calling this, so the press is felt on the touch, not after the write.
   */
  const stepNext = useCallback(() => {
    // getState() in a handler: one-shot read, not a subscription.
    const { wallpapers: library, homeWallpaperId } = useStore.getState();
    if (!library.length) return;
    const applied = homeWallpaperId
      ? library.findIndex((wallpaper) => wallpaper.id === homeWallpaperId)
      : -1;
    const current =
      applied >= 0 ? applied : virtualAt(offsetRef.current, library.length) % library.length;
    const next = (current + 1) % library.length;
    const target = library[next];
    if (!target) return;
    applyWallpaper(target);
    scrollToWallpaper(next);
  }, [applyWallpaper, scrollToWallpaper]);

  /**
   * data-action="rotate" — random means the whole library, never the active
   * album. It applies the pick and then glides the strip to it.
   */
  const shuffle = useCallback(() => {
    const { wallpapers: library, homeWallpaperId } = useStore.getState();
    const total = library.length;
    if (!total) return;
    const applied = homeWallpaperId
      ? library.findIndex((wallpaper) => wallpaper.id === homeWallpaperId)
      : -1;
    const current = applied >= 0 ? applied : virtualAt(offsetRef.current, total) % total;
    // With a single wallpaper there is nothing else to draw: re-apply it
    // instead of silently dropping the press.
    let index = current;
    if (total > 1) {
      while (index === current) index = Math.floor(Math.random() * total);
    }
    const target = library[index];
    if (!target) return;
    applyWallpaper(target);
    scrollToWallpaper(index);
  }, [applyWallpaper, scrollToWallpaper]);

  /* ---------------------------------------------------------------- derived */

  /** Index of the wallpaper the app has applied (`state.active.homeWallpaperId`). */
  const appliedIndex = useMemo(() => {
    if (!homeId) return -1;
    return wallpapers.findIndex((wallpaper) => wallpaper.id === homeId);
  }, [homeId, wallpapers]);

  /* Rebuilt only when the applied pair, the rules or the library change. */
  const baseIndex = appliedIndex >= 0 ? appliedIndex : activeIndex;
  const thumbs = useMemo<Thumb[]>(() => {
    const homeWallpaper = wallpapers[baseIndex] ?? wallpapers[0];
    if (!homeWallpaper) return [];

    const lockWallpaper =
      (lockId ? wallpapers.find((wallpaper) => wallpaper.id === lockId) : undefined) ??
      homeWallpaper;

    /*
     * The preview follows the engine, not just the strip. While a rule is
     * active, the next switch comes from that rule's own ordered list —
     * `peekNext()` reads the rotation cursor without advancing it, so the
     * thumbnail names the image the next fire will really apply (including a
     * write the native engine already did, which the scheduler mirrors into
     * this module's cursor). No runnable rule, or no live image left in its
     * home / lock lists, falls back to the next library image as before.
     */
    const known = (id: string) => wallpapers.some((wallpaper) => wallpaper.id === id);
    const rule = activeRule(rules);
    const peekedId = rule
      ? peekNext(rule, 'home', known) ?? peekNext(rule, 'lock', known)
      : null;
    const peeked = peekedId
      ? wallpapers.find((wallpaper) => wallpaper.id === peekedId)
      : undefined;
    const nextWallpaper =
      peeked ?? wallpapers[(baseIndex + 1) % wallpapers.length] ?? homeWallpaper;

    return [
      { key: 'home', wallpaper: homeWallpaper, icon: 'cellphone' },
      { key: 'lock', wallpaper: lockWallpaper, icon: 'lock' },
      { key: 'next', wallpaper: nextWallpaper, icon: null },
    ];
  }, [baseIndex, lockId, rules, wallpapers]);

  /* ------------------------------------------------------------- render item */

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<Wallpaper>) => (
      <Slide
        item={item}
        index={index}
        scrollX={scrollX}
        anchor={centreOffset(index)}
        onPress={openSlide}
      />
    ),
    [openSlide, scrollX]
  );

  if (!count) {
    return (
      <View style={[styles.root, rootStyle]}>
        <HomeTopBar onSettings={openSettings} />
        <View style={styles.empty}>
          <Icon name="image" size={28} color={colors.text3} />
          <Text style={styles.emptyTitle}>{t('home.emptyTitle')}</Text>
          <Text style={styles.emptyHint}>{t('home.emptyHint')}</Text>
        </View>
      </View>
    );
  }

  return (
    // Page 0 of the VerticalPager: the vertical drag belongs to the pager (it
    // captures above this screen), so Home itself paints no gesture wrapper.
    <View style={[styles.root, rootStyle]}>
      <HomeTopBar onSettings={openSettings} />

      <Animated.FlatList<Wallpaper>
        ref={listRef}
        style={styles.showcase}
        data={slides}
        horizontal
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        initialScrollIndex={initialVirtualIndex}
        // One snapping track on the SLIDE_STEP grid (the card width plus the
        // 10px slot gap), running on the platform's own fling:
        // `decelerationRate="normal"` is the default curve the WebView uses
        // too, there is no `disableIntervalMomentum` gate and no JS cap, so a
        // hard flick coasts across several cards and the snap only decides
        // which card centre it lands on. (`snapToOffsets` lists the same grid,
        // clamped; RN gives it priority over `snapToInterval`.)
        snapToInterval={SLIDE_STEP}
        snapToAlignment="center"
        snapToOffsets={snapOffsets}
        decelerationRate="normal"
        showsHorizontalScrollIndicator={false}
        // Android has no rubber band to give (its scroller never reports an
        // out-of-range offset), so the glow stays off there. iOS keeps
        // `bounces` on: that is what lets a drag pull past the ends, and the
        // JS spring in `onScrollEndDrag` supplies the damped return.
        overScrollMode="never"
        bounces
        contentContainerStyle={styles.track}
        // A finger landing on the strip takes it back immediately, even
        // before it moves: a correction in flight is cancelled, never fought.
        // The same touch is classified as a tap here (see handleStripTouchEnd),
        // which is what keeps a tap reliable while the strip is still gliding.
        onTouchStart={handleStripTouchStart}
        onTouchEnd={handleStripTouchEnd}
        onTouchCancel={handleStripTouchCancel}
        onScroll={onScroll}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={handleScrollEndDrag}
        onMomentumScrollBegin={stopOffsetAnimation}
        onMomentumScrollEnd={handleMomentumScrollEnd}
        scrollEventThrottle={16}
        windowSize={5}
        maxToRenderPerBatch={3}
        initialNumToRender={3}
        removeClippedSubviews={false}
        // While the pager owns a vertical drag the strip is frozen, so the two
        // gestures can never fight; at rest it scrolls normally.
        scrollEnabled={!isPagerDragging}
      />

      <CurrentCard
        thumbs={thumbs}
        onNext={stepNext}
        onShuffle={shuffle}
        onApply={applyWallpaper}
      />
    </View>
  );
}

/* ------------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  /* .home — no column gap: the strip starts on the header's last pixel. */
  root: {
    flex: 1,
    flexDirection: 'column',
    backgroundColor: colors.bg,
  },

  /* TopBar's left / right slots: .brand 26 × 34 and the gear's 56 × 56 touch
     box (hitSlop 20). Both boxes are flush with the container edges because the
     shared TopBar's 52pt row centres them vertically and its tab-bar-width
     container (screen − 2 × 17, space-between) puts them on the 17px insets.
     The brand has no horizontal padding, and the gear's glyph is aligned to the
     right of its box, so the visible ink — not just the invisible box — sits on
     both 17px verticals. */
  brand: {
    width: 26,
    height: 34,
    paddingVertical: 4,
    justifyContent: 'center',
  },
  gear: {
    width: GEAR_BOX,
    height: GEAR_BOX,
    borderRadius: GEAR_BOX / 2,
    alignItems: 'flex-end',
    justifyContent: 'center',
    // No surface of any state: the press is the ScalePressable spring alone.
    backgroundColor: 'transparent',
  },

  /* .showcase / .showcase__track — the slot gap is SLIDE_GAP, not track padding */
  showcase: { flex: 1, minHeight: 0 },
  track: {
    alignItems: 'stretch',
    height: '100%',
  },
  slideSlot: {
    width: SLIDE_W,
    height: '100%',
    // No horizontal padding: the slot gap is exactly SLIDE_GAP, and the 0.95
    // scale supplies the visual seam on top of it. Two hit rects therefore
    // never overlap, so a tap can only ever reach the card under the finger.
    marginRight: SLIDE_GAP,
  },
  slide: {
    flex: 1,
    borderRadius: SLIDE_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  slideImage: { width: SLIDE_W, height: '100%' },
  /**
   * The card's tap target: the slot rect, on top of the animated picture and
   * independent of its scale / lift. No hitSlop is used anywhere between the
   * strip and the card, so two slides can never overlap each other's touches.
   */
  slideHit: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: SLIDE_RADIUS,
  },

  /*
   * .current-card — the shared card surface: #1C1C22, 20px corners, one
   * `0 12px 30px rgba(0,0,0,.35)` shadow and elevation 12. No borderWidth, no
   * inner 1px View: the outline is the shadow + the radius only.
   *
   * It does not clip (`overflow: hidden` would swallow the iOS shadow); the
   * thumbnails clip themselves instead.
   *
   * `marginTop` is the column's only spacing: the strip above is flush under
   * the header, so this 12px is what keeps the card off the cards' bottom edge
   * while the outer padding keeps it above the tab bar.
   */
  currentCard: {
    ...CARD_SURFACE,
    height: CARD_H,
    marginHorizontal: GUTTER,
    marginTop: CARD_TOP_GAP,
    padding: 10,
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 10,
  },

  thumbs: { flex: 1, minWidth: 0, flexDirection: 'row', gap: 8 },
  thumb: {
    flex: 1,
    minWidth: 0,
    height: '100%',
    borderRadius: THUMB_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  thumbImage: { width: '100%', height: '100%' },

  /* .current-card__thumb-icon */
  badge: {
    position: 'absolute',
    top: 5,
    left: 5,
    width: BADGE_SIZE,
    height: BADGE_SIZE,
    borderRadius: 5,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* .current-card__actions — 30 wide, two 30 × 30 buttons at the bottom */
  actions: { width: ACTION_SIZE, justifyContent: 'flex-end', gap: 6 },
  roundBtn: {
    width: ACTION_SIZE,
    height: ACTION_SIZE,
    borderRadius: ACTION_SIZE / 2,
    backgroundColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* grid.emptyTitle / grid.emptyHint */
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 40,
  },
  emptyTitle: { fontSize: 15, fontWeight: '700', color: colors.text },
  emptyHint: { fontSize: 12, color: colors.text3, textAlign: 'center' },
});
