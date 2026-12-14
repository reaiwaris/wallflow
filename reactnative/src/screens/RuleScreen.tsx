/**
 * 规则详情 — port of src/views/rule-detail.js, one screen per rule id.
 *
 * Reference values (styles/tokens.css, base.css, components.css, screens.css):
 *
 *   .topbar            height 52, padding 0 17, gap 10, align center
 *   .icon-btn--back    36×36, margin-left -8, 22px glyph
 *   .topbar__title     22 / 700 / -0.3, single line, ellipsis
 *   .icon-btn          36×36 disc, 24px glyph, margin-right -6 (on every
 *                      icon-btn, so the back button pulls the title 6px left
 *                      too: the title's box starts at x = 49 on a 375 frame),
 *                      8% white background while pressed
 *   .screen--tight     gutter 17, gap 10, no tab bar on this stack screen;
 *                      `.device:not(.has-tabbar) .screen` bottoms it out at
 *                      safe-area + 28
 *   .rules-meta        11 / 600 / text-3, gap 6, padding 0 2, margin-top -4 —
 *                      removed here: the description moved onto the 启用规则 row
 *   .list-group        the shared card surface (linear-gradient #1b1b21 →
 *                      #131317, i.e. colors.cardTop here), radius 20, clipped
 *   .list-row          min-height 58, padding 0 14, gap 12, pressed 4% white
 *   .list-row__icon    21×21 box, 22px glyph
 *   .list-row__label   16 / 600 / -0.1
 *   .list-row__chevron 18×18, opacity .9
 *   .switch            44×27 on surface-4 (#3b3a42), knob 21 at 3/3 with a
 *                      0 1px 3px rgba(0,0,0,.4) shadow, travel 17 in 260ms
 *                      spring, accent when on
 *   .rule-section      var(--surface), radius 16, padding 4 14 14
 *   .rule-section__head  padding 14 2 12, space-between (no :active rule)
 *   .rule-section__title 20 / 700 / -0.3
 *   .rule-section__chevron 22px, rotated -90° while collapsed (here: the
 *                      shipped chevronRight goes 0° → 90°, same read)
 *   .rule-section__body  always visible (display:block), no gap; the air
 *                      below the order row is .rule-order's margin-bottom 10
 *   .rule-order        gap 6, margin 0 0 10; button flex 1, height 30,
 *                      radius 9, 12 / 600 text-3 → white on accent-soft
 *   .rule-section__thumbs  row, gap 8, padding-right 4, padding-bottom 4
 *   .rule-section__thumb   96×128 compact (flex 0 0 96px), radius 10,
 *                      surface-3, :active .97; expanded: 4 columns of
 *                      (usable − 24px)/4 at a 4:3 ratio, wrapping inside a
 *                      520px-tall scroller
 *   .rule-section__grip    22×22 at 4/4, radius 7, rgba(0,0,0,.45),
 *                          11px glyph, letter-spacing 1, touch-action none;
 *                          a 44×44 hitSlop makes it a real drag handle
 *   .rule-section__empty   12 / text-3, padding 6 2 14
 *   .fab               56×56, radius 16, right 17, bottom safe + 64 — the tab
 *                      bar's plus floated (src/components/FloatingAdd.tsx, the
 *                      component PoolsScreen shares): #1E1D22 surface, 0 12 30
 *                      rgba(0,0,0,.35), 28px text-2 add glyph, :active .92
 *   .sheet             #17171B, radius 24 24 0 0, max-height 84vh,
 *                      handle 38×4 rgba(255,255,255,.22), head 14 20 8,
 *                      title 16 / 700 / -0.2 (screens.css pins it), body
 *                      4 20 22, foot 12 20 safe+8, .btn 48 / 14 / 700
 *   .sheet .list-row   min-height 52, 14 / 600 label (menus use one scale)
 *   .picker-grid       3 columns, gap 8; .picker-tile radius 10, border 2
 *                      transparent → accent when chosen, inner image aspect
 *                      3 / 4.03, disabled .35; check badge 20px at 6/6
 *   .empty             54px disc, 15 / 700 title, 12 / 1.5 body
 *
 * The header is the shared <TopBar> (src/components/TopBar.tsx): it paints the
 * 52 + safe-top ramp and owns the status-bar inset, so this screen only supplies
 * the back / title / pencil slots. Every row height below is unchanged.
 *
 * The topbar title reads `ruleDisplayName(rule)` (store/ruleEngine.ts): it is
 * derived from trigger + config, and only a genuinely custom stored
 * `rule.name` overrides it. The 启用规则 row carries the CURRENT description on
 * a second line under its label (`ruleDescription(rule)`, derived live from
 * the config — 每 1 分钟切换, 连接「家」时切换, …), with the switch pinned to the
 * far right. That replaced the separate `.rules-meta` line above the card: the
 * same sentence in two consecutive places read as a duplicate, so the 11pt
 * meta row is gone and the description now lives on the row it belongs to.
 *
 * The 立即执行一次 row is gone: a rule only switches on its own trigger, so the
 * detail screen no longer offers a manual fire (and the toast layer that
 * existed only for its feedback went with it).
 *
 * 规则详情 collapses by *layout*, exactly like the source: `collapsed` is
 * true on load (chevron pointing right) and only swaps the thumb strip
 * between the compact one-row swipe and the wrapped four-up grid. The body
 * itself is never hidden (`.rule-section .rule-section__body` is forced
 * visible at the end of screens.css).
 *
 * The reference's WebView drag uses pointer events and direct style writes.
 * Here the grip owns a PanResponder: one transform-only Animated.Value pair
 * per thumb plays both roles — the lifted thumb follows the finger on
 * translateX/translateY (no animated width/height/top/left), and every
 * neighbour runs an Animated.spring (friction 9, tension 80, native driver)
 * on that same pair, one grid slot over, when the dragged item would take its
 * place, so the reorder reads as one insertion gesture. Release zeroes the
 * pair, clears the grabbed slot and only then hands the commit to
 * `moveRuleImage`; the committed order and the resting layout then agree on
 * the next frame.
 *
 * Every section renders *its own* ordered list (`rule.screens.lock` /
 * `rule.screens.home`). The grip drag is the only reorder interaction and it
 * commits through `moveRuleImage(ruleId, screen, …)` with that section's
 * screen, so a reorder can only move items inside its own list — the other
 * section keeps its order (and the rule engine keeps its own cursor for it).
 *
 * 长按选择 — a second per-thumb gesture, on the thumbnail BODY only. A 450ms
 * hold without movement selects the thumb instead of opening the preview, and
 * the thumb shows a round accent check. While a selection exists, the floating
 * add button is replaced at the same height by a 56-high action bar as wide as
 * the screen cards (screen − 34): 已选 N · 移除 · 取消. 移除 commits the
 * remaining ids of that screen through `setRuleScreens`, so the store stays the
 * source of truth, and clears the selection. A tap on empty space (the scroll
 * background or the screen around the cards) clears the selection as well.
 *
 * The grip is a dedicated drag handle, layered *over* the body Pressable rather
 * than nested inside it: its 44×44 hot area — the 22×22 glyph plus hitSlop
 * biased into the thumb, because slop that spilled past the thumb's corner is
 * clipped by the thumb's own bounds — is never a body press, so the handle can
 * never start a selection. The grip's PanResponder claims the touch on start —
 * a swipe that begins on it must never scroll the strip — but it only arms the
 * drag once the finger has passed 8px. The body's long press is a timer of its
 * own (started on press-in, cancelled by 8px of movement, by press-out and by
 * the drag arming) instead of Pressability's `delayLongPress`, which only drops
 * a hold after 10px: a press can select only when it is genuinely still, and a
 * drag can never leave a selection behind — whichever happens first wins.
 *
 * Sharing one pair (instead of a follow pair plus a separate shift pair) is
 * what makes consecutive drags work. Swapping the Animated.Value objects
 * inside the view's `transform` between gestures changes the shape of the
 * animated style, so RN builds a fresh AnimatedProps/style node on every grab
 * and drop: the view's native animated connection is torn down and restored
 * (with `restoreDefaultValues`) while the next gesture is already writing
 * offsets. The first grab worked; the second one followed a view whose native
 * node had just been rebuilt — it looked frozen or jumped a slot. One stable
 * pair keeps a single animated node per thumb for its whole life.
 *
 * Why this file is shaped the way it is (the build felt janky):
 *   • Narrow store selectors (`rule` by id, `wallpapers`, stable actions), and
 *     every derived array is memoised; a drag never rebuilds the screen state.
 *   • The compact strip is a horizontal ScrollView and the expanded one a
 *     wrapping vertical ScrollView, both over the same flat list of memoised
 *     ThumbItem components keyed by wallpaper id, so a reorder moves one card
 *     and repaints exactly the neighbours that slide aside.
 *   • The picker is a 3-column FlatList with getItemLayout, windowSize 5,
 *     maxToRenderPerBatch 3 and removeClippedSubviews off; every tile is a
 *     memo component and the renderItem callback is stable.
 *   • All animations (switch knob, section chevron, sheet rise/scrim, thumb
 *     follow + insertion spring) are transform/opacity only and run with
 *     useNativeDriver: true. No LayoutAnimation, no reanimated,
 *     no gesture-handler.
 */
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Animated,
  Easing,
  FlatList,
  Image,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type ListRenderItemInfo,
  type ViewStyle,
} from 'react-native';
import {
  useNavigation,
  useRoute,
  type RouteProp,
} from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';

import { Icon } from '../components/Icon';
import { FloatingAdd } from '../components/FloatingAdd';
import ScalePressable from '../components/Pressable/ScalePressable';
import { RuleEditorSheet } from '../components/RuleEditorSheet';
import { TopBar } from '../components/TopBar';
import { success as successHaptic, tap } from '../services/haptics';
import {
  localizedRuleDescription,
  localizedRuleName,
  useT,
} from '../i18n';
import { resolveParallaxUris } from '../native/parallax';
import {
  applyWallpaperDetailed,
  setParallaxWallpaper,
} from '../native/wallpaper';
import { ruleDefaultName, ruleDisplayName } from '../store/ruleEngine';
import {
  useStore,
  type PlayMode,
  type Rule,
  type Screen,
  type Wallpaper,
} from '../store/state';
import { colors, radius, space } from '../theme';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

const GUTTER = space.gutter;

/** .rule-section — `padding: 4px 14px 14px`, so the strip is 28px narrower. */
const SECTION_PAD_X = 14;

/** .rule-section__thumb — compact: 96×128, radius 10, gap 8. */
const THUMB_W = 96;
const THUMB_H = 128;
const THUMB_RADIUS = radius.sm;
const THUMB_GAP = 8;

/**
 * Movement, in px, that settles the intent of both thumb gestures:
 *   • on the grip, the press arms the drag once the finger passes it (below it
 *     the touch is still just a press, and a grip press only ever drags);
 *   • on the body, the long-press timer is cancelled once the finger passes it,
 *     so a hold selects only while it is genuinely still.
 */
const DRAG_THRESHOLD = 8;

/**
 * Hold that selects a thumb — 450ms from press-in, measured only while the
 * finger stays within `DRAG_THRESHOLD`. The grip never selects (it is the drag
 * handle), so the two gestures can no longer be confused.
 */
const LONG_PRESS_MS = 450;

/** .rule-section__grip — 22×22, radius 7, inset 4 from the thumb's corner. */
const GRIP_SIZE = 22;
const GRIP_INSET = 4;

/**
 * 44×44 hot area for the grip, via hitSlop. Symmetric (44 − 22) / 2 = 11px
 * would spill 7px past the thumb's right/bottom edge, and a touch outside a
 * parent's bounds never reaches a child — the slop would be clipped back to a
 * 33×33 box. Biasing it toward the thumb's interior keeps the whole 44×44
 * reachable, flush with the corner, with the glyph still drawn at 4/4.
 */
const GRIP_HIT = 44;
const GRIP_SLOP = {
  top: GRIP_HIT - GRIP_SIZE - GRIP_INSET,
  left: GRIP_HIT - GRIP_SIZE - GRIP_INSET,
  right: GRIP_INSET,
  bottom: GRIP_INSET,
} as const;

/**
 * Expanded: four columns of `(usable − 3·gap) / 4` at a 4:3 ratio, wrapping
 * inside the 520px-tall scroller. `usable` is the screen minus the 17px screen
 * gutter on both sides and the 14px section padding on both sides.
 */
const EXPANDED_COLUMNS = 4;
const EXPANDED_ASPECT = 4 / 3;
const EXPANDED_MAX_H = 520;
const EXPANDED_GAP_TOTAL = THUMB_GAP * (EXPANDED_COLUMNS - 1);

/** .switch — 44×27 with a 21px knob at 3/3 and 17px of travel. */
const SWITCH_W = 44;
const SWITCH_H = 27;
const SWITCH_KNOB = 21;
const SWITCH_INSET = 3;
const SWITCH_TRAVEL = SWITCH_W - SWITCH_KNOB - SWITCH_INSET * 2;

/** .rule-order__btn */
const ORDER_H = 30;
const ORDER_RADIUS = 9;

/**
 * Neighbour glide: `Animated.spring` with the source's friction/tension
 * (no duration/easing), so a shifted thumb settles instead of jumping.
 */
const SHIFT_SPRING = { friction: 9, tension: 80 } as const;
/** Section chevron / sheet easing — cubic-bezier(.22, 1, .36, 1). */
const SHIFT_EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** .switch::after / .rule-section__chevron transitions. */
const KNOB_MS = 260;
const KNOB_EASE = Easing.bezier(0.34, 1.32, 0.64, 1);
const CHEVRON_MS = 280;

/** .sheet — it rises 40px while the scrim fades in. */
const SHEET_RISE_MS = 380;
const SHEET_FADE_MS = 260;
const SHEET_OFFSET = 40;
const SHEET_EASE = Easing.bezier(0.22, 1, 0.36, 1);
const SCRIM_EASE = Easing.bezier(0.16, 1, 0.3, 1);
const SHEET_BG = '#17171B';
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;

/** PICKER: .sheet__body max-height: min(60dvh, 520px) without a dvh unit. */
const PICKER_MAX_H = 520;
const PICKER_GAP = 8;
/** .sheet__body padding 4 20 22; 3 columns inside those gutters. */
const SHEET_PAD_X = 20;
const PICKER_COLUMNS = 3;
/** .picker-tile img aspect-ratio: 3 / 4.03, plus the tile's 2px border. */
const TILE_ASPECT = 403 / 300;
const TILE_BORDER = 2;

/* .fab — the floating add button is the tab bar's plus, floating. Its geometry
   (56 × 56, radius 16, #1E1D22, the 0 12 30 rgba(0,0,0,.35) shadow, the 28px
   text-2 add glyph and the .92 press) lives in the shared
   src/components/FloatingAdd.tsx, which PoolsScreen renders too, and that
   component owns the position: right 17, bottom = insets.bottom + 64. */

/**
 * The selection bar takes the FAB's slot, not a layer above it: same bottom
 * (FloatingAdd's default 64), 56 high, radius 16, #1E1D22 and the same shadow,
 * but as wide as a screen card — screen − 34 (the 17px gutter on each side).
 */
const FAB_BOTTOM = 64;
const FAB_SIZE = 56;
/** The parallax 设为壁纸 action: full-width, 48 high, accent. */
const PARALLAX_ACTION_H = 48;
/** 陀螺仪预览 eye: 12px above the action button the rule now shows. */
const PARALLAX_EYE_BOTTOM = FAB_BOTTOM + PARALLAX_ACTION_H + 12;
const PARALLAX_EYE_ICON = 26;
/** The apply status floats 12px above the eye button. */
const PARALLAX_STATUS_BOTTOM = PARALLAX_EYE_BOTTOM + FAB_SIZE + 12;
const SELECT_BAR_H = 56;
const SELECT_BAR_RADIUS = radius.lg;
const SELECT_BAR_SURFACE = '#1E1D22';
const SELECT_BAR_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

/** `.device:not(.has-tabbar) .screen` — safe-area + 28, nothing else. */
const SCROLL_BOTTOM = 28;

const NO_SCREENS: Screen[] = [];

const SCREENS: Screen[] = ['lock', 'home'];

/** i18n keys — resolved with the live `t` at render time. */
const SECTION_TITLE_KEY: Record<Screen, string> = {
  lock: 'rule.screen.lock',
  home: 'rule.screen.home',
};

/** rules.orderSeq / rules.orderRandom / rules.orderShuffle */
const ORDER_MODES: { mode: PlayMode; labelKey: string }[] = [
  { mode: 'sequence', labelKey: 'rule.order.sequence' },
  { mode: 'random', labelKey: 'rule.order.random' },
  { mode: 'shuffle', labelKey: 'rule.order.shuffle' },
];

/** rules.screenLock / rules.screenHome / rules.lockHome */
const SCREEN_CHOICES: {
  value: 'lock' | 'home' | 'both';
  labelKey: string;
}[] = [
  { value: 'lock', labelKey: 'rule.screen.lock' },
  { value: 'home', labelKey: 'rule.screen.home' },
  { value: 'both', labelKey: 'rule.screen.both' },
];

/**
 * MingCute "pencil", the glyph the reference topbar uses (icon("pencil")).
 * `.icon-btn svg` is 24px, but the edit button mirrors `.icon-btn--back svg`
 * here: the pencil is drawn at 22px inside its 36×36 disc so it reads the same
 * size as the back chevron next to it.
 * `Icon.tsx` registers no pencil and is outside this task's file, so the exact
 * path from src/icons-mingcute.js is inlined here on the same 24px box.
 */
const PENCIL_PATH =
  'm17.827 13.241l-7.173 7.174l-.241.205c-.349.253-.748.364-1.174.381H4.006c-.574-.033-.977-.437-1.01-1.011v-5.232a2 2 0 0 1 .099-.619c.1-.307.27-.56.487-.795l7.174-7.174Zm1.414-1.414L12.17 4.756l1.726-1.726c.353-.323.76-.537 1.243-.578c.604-.052 1.145.176 1.585.578l4.243 4.242c.646.707.794 1.742.231 2.552l-.231.277Z';

/**
 * MingCute "bolt" — `.list-row__icon` on the 启用规则 row in rule-detail.js
 * (`icon("bolt")`). Same reason as the pencil: the asset is not registered in
 * Icon.tsx, so the path from src/icons-mingcute.js is inlined.
 */
const BOLT_PATH =
  'M14.29 9H20c.869.046 1.289.943.768 1.64l-10 12c-.684.737-1.81.263-1.763-.741L9.711 15H4c-.869-.046-1.289-.943-.768-1.64l10-12c.684-.736 1.811-.262 1.763.742Z';

function Glyph({
  d,
  size = 24,
  color = colors.text,
}: {
  d: string;
  size?: number;
  color?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d={d} fill={color} />
    </Svg>
  );
}

function PencilGlyph({ size = 24, color }: { size?: number; color?: string }) {
  return <Glyph d={PENCIL_PATH} size={size} color={color} />;
}

function BoltGlyph({ size = 22, color }: { size?: number; color?: string }) {
  return <Glyph d={BOLT_PATH} size={size} color={color} />;
}

/* --------------------------------------------------------------- helpers */

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** A parallax rule owns its surfaces only after config.target was written. */
function hasParallaxTarget(rule: Rule): boolean {
  const target = (rule.config as Record<string, unknown> | undefined)?.target;
  return target === 'lock' || target === 'home' || target === 'both';
}

/**
 * The one photo list a parallax rule shows and applies. The native engine reads
 * `resolveParallaxUris`, which prefers the lock list and falls back to home, so
 * the single card edits exactly that list — an empty new rule edits `lock`.
 */
function parallaxScreenOf(rule: Rule): Screen {
  return rule.screens.lock.length > 0 || rule.screens.home.length === 0
    ? 'lock'
    : 'home';
}

function isParallaxTrigger(rule: Rule): boolean {
  return rule.trigger === 'parallax';
}

type GlobalWithParallaxGuard = typeof globalThis & {
  __wallflowParallaxGuard?: boolean;
};

/**
 * Keep parallax ownership consistent everywhere, including flows that live
 * outside this screen (a normal wallpaper from the preview, a rule toggled on
 * the rules tab). The store has no dedicated "who owns the surfaces" field, so
 * this listener derives it from rule activation plus the current wallpaper ids:
 *
 *   • a normal rule turning on (or a normal wallpaper landing on the current
 *     surfaces) releases any active parallax rule;
 *   • a parallax rule turning on turns every other active rule off.
 *
 * The listener runs once per JS runtime and never fires during the hydration
 * pass, where both the rule array and the wallpaper ids change together.
 */
function installParallaxOwnershipGuard(): void {
  const holder = globalThis as GlobalWithParallaxGuard;
  if (holder.__wallflowParallaxGuard) return;
  holder.__wallflowParallaxGuard = true;

  let previousRules = useStore.getState().rules;
  let previousLock = useStore.getState().lockWallpaperId;
  let previousHome = useStore.getState().homeWallpaperId;

  useStore.subscribe(state => {
    const currentRules = state.rules;
    const priorRules = previousRules;
    const rulesChanged = currentRules !== priorRules;
    previousRules = currentRules;
    const surfacesChanged =
      state.lockWallpaperId !== previousLock ||
      state.homeWallpaperId !== previousHome;
    previousLock = state.lockWallpaperId;
    previousHome = state.homeWallpaperId;

    // A parallax rule with no recorded target cannot own any surface: retire
    // the stale `active` flag before it can suppress normal rules.
    const orphanParallax = currentRules.filter(
      rule =>
        isParallaxTrigger(rule) && rule.active && !hasParallaxTarget(rule),
    );
    if (orphanParallax.length > 0) {
      const { setRuleActive } = useStore.getState();
      orphanParallax.forEach(rule => setRuleActive(rule.id, false));
    }

    const activeParallax = currentRules.filter(
      rule =>
        isParallaxTrigger(rule) && rule.active && hasParallaxTarget(rule),
    );
    if (activeParallax.length === 0) return;

    // A normal wallpaper written to the current surfaces takes them back.
    if (surfacesChanged && !rulesChanged) {
      const { setRuleActive } = useStore.getState();
      activeParallax.forEach(rule => setRuleActive(rule.id, false));
      return;
    }

    const previousNormal = new Set(
      priorRules
        .filter(rule => !isParallaxTrigger(rule) && rule.active)
        .map(rule => rule.id),
    );
    const normalBecameActive = currentRules.some(
      rule =>
        !isParallaxTrigger(rule) && rule.active && !previousNormal.has(rule.id),
    );
    if (normalBecameActive) {
      const { setRuleActive } = useStore.getState();
      activeParallax.forEach(rule => setRuleActive(rule.id, false));
      return;
    }

    const previousParallax = new Set(
      priorRules
        .filter(rule => isParallaxTrigger(rule) && rule.active)
        .map(rule => rule.id),
    );
    const parallaxBecameActive = activeParallax.some(
      rule => !previousParallax.has(rule.id),
    );
    if (parallaxBecameActive) {
      const { setRuleActive } = useStore.getState();
      currentRules.forEach(rule => {
        if (!isParallaxTrigger(rule) && rule.active) {
          setRuleActive(rule.id, false);
        }
      });
    }
  });
}

installParallaxOwnershipGuard();

/*
 * The live rule wording (weekday labels, interval unit, Wi-Fi / Bluetooth
 * names) used to be hard-coded Chinese here. It now lives in src/i18n/index.ts
 * (`localizedRuleDescription`, `localizedRuleName`) so the same text follows the
 * selected language everywhere: this screen and the rules list.
 */

/* ----------------------------------------------------------- small parts */

/** .switch — the knob travels on translateX only, native driver. */
const SwitchTrack = memo(function SwitchTrackView({
  value,
  disabled,
}: {
  value: boolean;
  disabled: boolean;
}) {
  const progress = useRef(new Animated.Value(value ? 1 : 0)).current;

  useEffect(() => {
    const animation = Animated.timing(progress, {
      toValue: value ? 1 : 0,
      duration: KNOB_MS,
      easing: KNOB_EASE,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [progress, value]);

  const translateX = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, SWITCH_TRAVEL],
      }),
    [progress],
  );

  return (
    <View
      style={[
        styles.switchTrack,
        value ? styles.switchTrackOn : null,
        disabled ? styles.switchDisabled : null,
      ]}
    >
      <Animated.View
        style={[styles.switchKnob, { transform: [{ translateX }] }]}
      />
    </View>
  );
});

/** .rule-section__chevron — 0° (compact) → 90° (expanded), transform only. */
const SectionChevron = memo(function SectionChevronView({
  expanded,
}: {
  expanded: boolean;
}) {
  const progress = useRef(new Animated.Value(expanded ? 1 : 0)).current;

  useEffect(() => {
    const animation = Animated.timing(progress, {
      toValue: expanded ? 1 : 0,
      duration: CHEVRON_MS,
      easing: SHIFT_EASE,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [expanded, progress]);

  const style = useMemo(
    () => ({
      transform: [
        {
          rotate: progress.interpolate({
            inputRange: [0, 1],
            outputRange: ['0deg', '90deg'],
          }),
        },
      ],
    }),
    [progress],
  );

  return (
    <Animated.View style={style}>
      <Icon name="chevronRight" size={22} color={colors.text} />
    </Animated.View>
  );
});

/* ------------------------------------------------------------------ thumb */

type ThumbItemProps = {
  wallpaper: Wallpaper;
  screen: Screen;
  index: number;
  count: number;
  /** Compact 96×128 thumb, or the narrower 4-up grid cell when expanded. */
  width: number;
  height: number;
  /** One column / row of travel: the slot size plus the 8px gap. */
  stepX: number;
  stepY: number;
  /** 1 while the strip is the single compact row, 4 for the expanded grid. */
  columns: number;
  /** This thumb is the one under the finger. */
  lifted: boolean;
  /** Any thumb of this screen is being dragged right now. */
  dragging: boolean;
  /** This thumb is part of the current selection (round check overlay). */
  selected: boolean;
  /** Where a neighbour slides while the dragged item would take its slot. */
  shiftX: number;
  shiftY: number;
  /** Tap: open the preview, or toggle the selection while one is active. */
  onTap: (screen: Screen, wallpaperId: string) => void;
  /** Long press without movement: add / remove this thumb from the selection. */
  onLongPress: (screen: Screen, wallpaperId: string) => void;
  onDragStart: (screen: Screen, index: number) => void;
  onDragMove: (screen: Screen, to: number) => void;
  onDragEnd: (screen: Screen, from: number, to: number) => void;
};

/**
 * Which slot the finger is over, given the dragged item's starting slot and
 * the translation since the grab. The compact row works in one axis; the grid
 * snaps to the nearest cell centre and then clamps to the list, because the
 * last row may be short.
 */
function slotForDrag(
  index: number,
  count: number,
  columns: number,
  stepX: number,
  stepY: number,
  dx: number,
  dy: number,
): number {
  if (count <= 1) return 0;
  if (columns <= 1) {
    return clamp(index + Math.round(dx / stepX), 0, count - 1);
  }
  const column = Math.round((index % columns) + dx / stepX);
  const row = Math.round(Math.floor(index / columns) + dy / stepY);
  const clampedColumn = clamp(column, 0, columns - 1);
  const clampedRow = Math.max(0, row);
  return clamp(clampedRow * columns + clampedColumn, 0, count - 1);
}

/**
 * One thumbnail plus its grip.
 *
 * The grip is a sibling of the body Pressable, painted above it: that keeps the
 * grip's enlarged hot area out of the body's press entirely (a press on the
 * handle can never select the thumb) while still claiming the touch on start.
 * The grip owns the PanResponder: a plain swipe anywhere else is left to the
 * strip so the row/grid keeps scrolling, exactly like the source. The
 * responder is built once and every callback reads the committed geometry
 * (`geometry`) and the grabbed slot (`fromSlot`) from refs, so a reorder
 * between two gestures can never be replayed with the index this item had
 * when the responder was created.
 */
const ThumbItem = memo(function ThumbItemView({
  wallpaper,
  screen,
  index,
  count,
  width,
  height,
  stepX,
  stepY,
  columns,
  lifted,
  dragging,
  selected,
  shiftX,
  shiftY,
  onTap,
  onLongPress,
  onDragStart,
  onDragMove,
  onDragEnd,
}: ThumbItemProps) {
  const t = useT();
  // One transform-only offset pair per thumb, shared by both roles: the
  // lifted thumb rides it under the finger, and a neighbour springs it to the
  // free slot. Keeping one pair (rather than a follow pair and a separate
  // shift pair) keeps the view's animated style — and its native node —
  // identical on every grab, which is what makes the second and every later
  // drag behave exactly like the first.
  const offsetX = useRef(new Animated.Value(0)).current;
  const offsetY = useRef(new Animated.Value(0)).current;
  // 1 at rest, 1.04 while lifted: an Animated.Value (not a static transform
  // entry) so the transform keeps the same animated nodes in both roles and
  // the native transform config never has to be rebuilt.
  const liftScale = useRef(new Animated.Value(1)).current;

  /**
   * Geometry the next gesture must use, refreshed after every commit. It is
   * written in a layout effect, not during render: a drop reorders the list,
   * and a drag must never be applied against the index this item had in a
   * render that was thrown away.
   */
  const geometry = useRef({
    screen,
    index,
    count,
    columns,
    stepX,
    stepY,
    onDragStart,
    onDragMove,
    onDragEnd,
  });

  useLayoutEffect(() => {
    geometry.current = {
      screen,
      index,
      count,
      columns,
      stepX,
      stepY,
      onDragStart,
      onDragMove,
      onDragEnd,
    };
  }, [
    columns,
    count,
    index,
    onDragEnd,
    onDragMove,
    onDragStart,
    screen,
    stepX,
    stepY,
  ]);

  /**
   * Slot grabbed by the gesture in flight, -1 while the thumb is at rest. The
   * commit is derived from this capture, never from the current props.
   */
  const fromSlot = useRef(-1);

  /** This grip press has crossed the movement threshold and become a drag. */
  const armed = useRef(false);
  /**
   * The body's long press already fired for the press in flight, so the release
   * is the end of that selection and not a tap (it must not open the preview).
   * Consumed by `handlePress`, reset on the next press-in.
   */
  const longPressed = useRef(false);

  /**
   * The thumbnail body's long-press timer. It is ours rather than Pressability's
   * `delayLongPress` because a hold has to be dropped by the same 8px of
   * movement that arms a drag, while Pressability only cancels after 10px.
   * `onLongPress` is read through a ref because the timer outlives the render
   * that started it, and the grip's responder (built once) may clear it too.
   */
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressRef = useRef(onLongPress);
  /** Page position of the body press — the origin of that 8px test. */
  const pressOrigin = useRef<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    longPressRef.current = onLongPress;
  }, [onLongPress]);

  const clearLongPress = useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  /** Body press-in: the 450ms hold starts here, only on the body. */
  const handleBodyPressIn = useCallback(
    (event: GestureResponderEvent) => {
      longPressed.current = false;
      clearLongPress();
      const { pageX, pageY } = event.nativeEvent;
      pressOrigin.current = { x: pageX, y: pageY };
      longPressTimer.current = setTimeout(() => {
        longPressTimer.current = null;
        longPressed.current = true;
        // selectThumb() owns the haptic tick
        longPressRef.current(screen, wallpaper.id);
      }, LONG_PRESS_MS);
    },
    [clearLongPress, screen, wallpaper.id],
  );

  /**
   * Body movement: past the drag threshold the finger is swiping the strip, not
   * holding the thumb, so the pending selection is dropped. Pressability would
   * only do that at 10px, and only for movement it sees as the responder.
   */
  const handleBodyPressMove = useCallback(
    (event: GestureResponderEvent) => {
      const origin = pressOrigin.current;
      if (!origin || !longPressTimer.current) return;
      const { pageX, pageY } = event.nativeEvent;
      if (
        Math.abs(pageX - origin.x) > DRAG_THRESHOLD ||
        Math.abs(pageY - origin.y) > DRAG_THRESHOLD
      ) {
        clearLongPress();
      }
    },
    [clearLongPress],
  );

  const handleBodyPressOut = useCallback(() => {
    clearLongPress();
    pressOrigin.current = null;
  }, [clearLongPress]);

  useEffect(
    () => () => {
      if (longPressTimer.current) clearTimeout(longPressTimer.current);
    },
    [],
  );

  /** Stop whatever animates the pair, then put every value back at rest. */
  const resetTransforms = useCallback(() => {
    // stop before zeroing: a spring still in flight would write its target
    // back over the reset and the next gesture would start from an offset
    offsetX.stopAnimation();
    offsetY.stopAnimation();
    liftScale.stopAnimation();
    offsetX.setValue(0);
    offsetY.setValue(0);
    liftScale.setValue(1);
  }, [liftScale, offsetX, offsetY]);

  // While a drag is live the neighbours spring to their insertion slot; the
  // lifted thumb and the resting state are reset before the next frame is
  // painted (a plain effect would flash one frame a slot off).
  useLayoutEffect(() => {
    if (!dragging) {
      resetTransforms();
      fromSlot.current = -1;
      return;
    }
    if (lifted) {
      // the finger owns the pair now; a spring left over from this thumb's
      // previous neighbour role has to let go before the first move event
      offsetX.stopAnimation();
      offsetY.stopAnimation();
      liftScale.setValue(1.04);
      return;
    }
    const x = Animated.spring(offsetX, {
      toValue: shiftX,
      ...SHIFT_SPRING,
      useNativeDriver: true,
    });
    const y = Animated.spring(offsetY, {
      toValue: shiftY,
      ...SHIFT_SPRING,
      useNativeDriver: true,
    });
    x.start();
    y.start();
    return () => {
      x.stop();
      y.stop();
    };
  }, [
    dragging,
    lifted,
    liftScale,
    offsetX,
    offsetY,
    resetTransforms,
    shiftX,
    shiftY,
  ]);

  /**
   * Drop: derive the destination from the slot grabbed on grant, clear the
   * grabbed slot and zero every transform — and only then hand the commit to
   * the screen (which calls `moveRuleImage`). Resetting first means the thumb
   * is already at rest when the reordered list paints, instead of keeping the
   * finger offset for one frame.
   */
  function dropDrag(dx: number, dy: number) {
    const current = geometry.current;
    const from = fromSlot.current;
    // a terminate without a grant (or a repeated release) has nothing to do
    if (from < 0) return;
    const to = slotForDrag(
      from,
      current.count,
      current.columns,
      current.stepX,
      current.stepY,
      dx,
      dy,
    );
    fromSlot.current = -1;
    resetTransforms();
    tap();
    current.onDragEnd(current.screen, from, to);
  }

  /** Release / terminate: a press just clears, an armed drag commits. */
  function finishGesture(dx: number, dy: number) {
    clearLongPress();
    if (!armed.current || fromSlot.current < 0) {
      fromSlot.current = -1;
      resetTransforms();
      return;
    }
    armed.current = false;
    dropDrag(dx, dy);
  }

  const pan = useState(() =>
    PanResponder.create({
      // The grip claims the touch on start so a swipe that begins on it can
      // never scroll the strip — and so the body's press (and its 450ms
      // selection) never sees a handle touch at all.
      onStartShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        armed.current = false;
        // no slot is grabbed until the drag arms; never start from an offset
        fromSlot.current = -1;
        resetTransforms();
        // a drag never lets a still-pending body hold select mid-gesture
        clearLongPress();
      },
      onPanResponderMove: (_event, gesture) => {
        const current = geometry.current;
        if (!armed.current) {
          if (
            Math.abs(gesture.dx) <= DRAG_THRESHOLD &&
            Math.abs(gesture.dy) <= DRAG_THRESHOLD
          ) {
            return;
          }
          // movement wins: the drag starts and any hold is dropped with it
          armed.current = true;
          clearLongPress();
          fromSlot.current = current.index;
          tap();
          current.onDragStart(current.screen, current.index);
        }
        const from = fromSlot.current;
        if (from < 0) return;
        offsetX.setValue(gesture.dx);
        offsetY.setValue(gesture.dy);
        current.onDragMove(
          current.screen,
          slotForDrag(
            from,
            current.count,
            current.columns,
            current.stepX,
            current.stepY,
            gesture.dx,
            gesture.dy,
          ),
        );
      },
      onPanResponderRelease: (_event, gesture) =>
        finishGesture(gesture.dx, gesture.dy),
      onPanResponderTerminate: (_event, gesture) =>
        finishGesture(gesture.dx, gesture.dy),
    }),
  )[0];

  const handlePress = useCallback(() => {
    // the release that ends a selection is not a tap on the thumb
    if (longPressed.current) {
      longPressed.current = false;
      return;
    }
    onTap(screen, wallpaper.id);
  }, [onTap, screen, wallpaper.id]);

  return (
    <Animated.View
      style={[
        styles.thumbItem,
        { width, height },
        lifted && styles.thumbItemLifted,
        {
          transform: [
            { translateX: offsetX },
            { translateY: offsetY },
            // the scale entry is present in both roles (1 vs 1.04) so the
            // transform's animated nodes never change shape between gestures
            { scale: liftScale },
          ],
        },
      ]}
    >
      {/* 长按选择 owns the body: the 450ms hold is ours, so a hold that slides
          more than 8px never selects and a release after a selection is not a
          tap. The grip below is deliberately NOT inside this Pressable. */}
      <ScalePressable
        style={[styles.thumb, { width, height }]}
        pressedScale={0.97}
        onPress={handlePress}
        onPressIn={handleBodyPressIn}
        onPressMove={handleBodyPressMove}
        onPressOut={handleBodyPressOut}
        accessibilityRole="button"
        accessibilityLabel={wallpaper.title}
        accessibilityState={{ selected }}
      >
        <Image
          source={{ uri: wallpaper.uri }}
          style={styles.thumbImage}
          resizeMode="cover"
        />
        {/* 长按选择 — the round check that marks a selected thumb */}
        {selected ? (
          <View style={styles.thumbCheck} pointerEvents="none">
            <Icon name="check" size={14} color="#FFFFFF" />
          </View>
        ) : null}
      </ScalePressable>

      {/* 拖动排序 — the dedicated drag handle: a sibling layer over the thumb
          body, so its 44×44 hot area (22×22 glyph + hitSlop) can never begin a
          press and the strip can still be swiped everywhere else. */}
      <View
        style={styles.grip}
        hitSlop={GRIP_SLOP}
        {...pan.panHandlers}
        accessibilityRole="button"
        accessibilityLabel={t('rule.dragA11y')}
        accessibilityHint={t('rule.dragHint')}
      >
        <Text style={styles.gripText}>⋮⋮</Text>
      </View>

      {/* 1-based position in *this* screen's order — same number, same pair */}
      <View style={styles.thumbIndex} pointerEvents="none">
        <Text style={styles.thumbIndexText}>{index + 1}</Text>
      </View>
    </Animated.View>
  );
});

/* ------------------------------------------------------------ picker tile */

type PickerTileProps = {
  wallpaper: Wallpaper;
  size: ViewStyle;
  used: boolean;
  chosen: boolean;
  onToggle: (wallpaperId: string) => void;
};

const PickerTile = memo(function PickerTileView({
  wallpaper,
  size,
  used,
  chosen,
  onToggle,
}: PickerTileProps) {
  const handlePress = useCallback(
    () => onToggle(wallpaper.id),
    [onToggle, wallpaper.id],
  );

  return (
    <Pressable
      style={[
        styles.pickerTile,
        size,
        chosen ? styles.pickerTileOn : null,
        used ? styles.pickerTileUsed : null,
      ]}
      disabled={used}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={wallpaper.title}
      accessibilityState={{ selected: chosen, disabled: used }}
    >
      <Image
        source={{ uri: wallpaper.uri }}
        style={styles.pickerImage}
        resizeMode="cover"
      />
      {chosen ? (
        <View style={styles.pickerCheck}>
          <Icon name="check" size={12} color="#FFFFFF" />
        </View>
      ) : null}
    </Pressable>
  );
});

/* ------------------------------------------------------------- add sheet */

type AddSheetProps = {
  visible: boolean;
  step: 'screen' | 'library';
  wallpapers: Wallpaper[];
  usedIds: ReadonlySet<string>;
  chosen: readonly string[];
  onChooseScreen: (choice: 'lock' | 'home' | 'both') => void;
  onToggleTile: (wallpaperId: string) => void;
  onClose: () => void;
  onConfirm: () => void;
};

/**
 * 1) pick the screen, 2) pick images, 3) append them to that screen.
 * Mirrors openScreenPicker() + openLibraryPicker() from rule-detail.js: the
 * second sheet opens after the first one closes, so the rise replays on step.
 */
const AddImagesSheet = memo(function AddImagesSheetView({
  visible,
  step,
  wallpapers,
  usedIds,
  chosen,
  onChooseScreen,
  onToggleTile,
  onClose,
  onConfirm,
}: AddSheetProps) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  /** .sheet__body max-height: min(60dvh, 520px), so the sheet never clips. */
  const listMaxHeight = Math.min(PICKER_MAX_H, Math.round(height * 0.6));
  const rise = useRef(new Animated.Value(SHEET_OFFSET)).current;
  const scrim = useRef(new Animated.Value(0)).current;
  // the sheet stays mounted until its slide-out finishes (closeSheet in the
  // source keeps the node for 420ms before removing it), so the step it was
  // showing has to survive the parent flipping `visible` to false
  const [rendered, setRendered] = useState(visible);
  const mounted = useRef(visible);
  const shownStepRef = useRef(step);
  if (visible) shownStepRef.current = step;
  const shownStep = visible ? step : shownStepRef.current;

  // Reset before the frame is painted, so switching from 添加图片 to 选择壁纸
  // never flashes at its resting place; the rise itself starts after mount, so
  // the native node is attached before the driver animation begins.
  useLayoutEffect(() => {
    if (!visible) return;
    mounted.current = true;
    setRendered(true);
    rise.setValue(SHEET_OFFSET);
    scrim.setValue(0);
  }, [rise, scrim, step, visible]);

  useEffect(() => {
    if (visible) {
      const up = Animated.timing(rise, {
        toValue: 0,
        duration: SHEET_RISE_MS,
        easing: SHEET_EASE,
        useNativeDriver: true,
      });
      const fade = Animated.timing(scrim, {
        toValue: 1,
        duration: SHEET_FADE_MS,
        easing: SCRIM_EASE,
        useNativeDriver: true,
      });
      up.start();
      fade.start();
      return () => {
        up.stop();
        fade.stop();
      };
    }

    // closing: slide back down, fade the scrim out, then unmount the Modal
    if (!mounted.current) return;
    const down = Animated.timing(rise, {
      toValue: SHEET_OFFSET,
      duration: SHEET_RISE_MS,
      easing: SHEET_EASE,
      useNativeDriver: true,
    });
    const fade = Animated.timing(scrim, {
      toValue: 0,
      duration: SHEET_FADE_MS,
      easing: SCRIM_EASE,
      useNativeDriver: true,
    });
    down.start(({ finished }) => {
      if (!finished) return;
      mounted.current = false;
      setRendered(false);
    });
    fade.start();
    return () => {
      down.stop();
      fade.stop();
    };
  }, [rise, scrim, step, visible]);

  // images already in this screen sit at the end and cannot be picked again
  const ordered = useMemo(() => {
    const fresh: Wallpaper[] = [];
    const used: Wallpaper[] = [];
    wallpapers.forEach(wallpaper =>
      (usedIds.has(wallpaper.id) ? used : fresh).push(wallpaper),
    );
    return [...fresh, ...used];
  }, [usedIds, wallpapers]);

  const chosenSet = useMemo(() => new Set(chosen), [chosen]);

  /** (width - sheet gutters - 2 column gaps) / 3, one 3/4.03 tile each. */
  const tileWidth = Math.floor(
    (width - SHEET_PAD_X * 2 - PICKER_GAP * 2) / PICKER_COLUMNS,
  );
  /**
   * The tile is its 2px border plus the image, and only the image carries the
   * 3 / 4.03 aspect-ratio (`box-sizing: border-box` on the CSS tile).
   */
  const tileHeight =
    TILE_BORDER * 2 +
    Math.round((tileWidth - TILE_BORDER * 2) * TILE_ASPECT);
  const tileSize = useMemo<ViewStyle>(
    () => ({ width: tileWidth, height: tileHeight }),
    [tileHeight, tileWidth],
  );
  const listStyle = useMemo(
    () => [styles.pickerList, { maxHeight: listMaxHeight }],
    [listMaxHeight],
  );

  const renderTile = useCallback(
    ({ item }: ListRenderItemInfo<Wallpaper>) => (
      <PickerTile
        wallpaper={item}
        size={tileSize}
        used={usedIds.has(item.id)}
        chosen={chosenSet.has(item.id)}
        onToggle={onToggleTile}
      />
    ),
    [chosenSet, onToggleTile, tileSize, usedIds],
  );

  const keyExtractor = useCallback((item: Wallpaper) => item.id, []);

  const getItemLayout = useCallback(
    (_data: ArrayLike<Wallpaper> | null | undefined, index: number) => ({
      length: tileHeight + PICKER_GAP,
      offset: Math.floor(index / PICKER_COLUMNS) * (tileHeight + PICKER_GAP),
      index,
    }),
    [tileHeight],
  );

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);

  return (
    <Modal
      visible={rendered}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.modalRoot}>
        <Animated.View style={[styles.scrim, { opacity: scrim }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.close')}
          />
        </Animated.View>

        <Animated.View
          style={[styles.sheet, { transform: [{ translateY: rise }] }]}
        >
          <View style={styles.handle} />

          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>
              {shownStep === 'library'
                ? t('rule.pickTitleLibrary')
                : t('rule.pickTitleAdd')}
            </Text>
            <Pressable
              style={({ pressed }) => [
                styles.sheetClose,
                pressed && styles.iconPressed,
              ]}
              onPress={onClose}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
            >
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </Pressable>
          </View>

          {shownStep === 'screen' ? (
            <View style={styles.sheetBody}>
              <View style={styles.sheetGroup}>
                {SCREEN_CHOICES.map((choice, index) => (
                  <Pressable
                    key={choice.value}
                    style={({ pressed }) => [
                      styles.sheetRow,
                      pressed && styles.rowPressed,
                    ]}
                    onPress={() => onChooseScreen(choice.value)}
                    accessibilityRole="button"
                    accessibilityLabel={t(choice.labelKey)}
                  >
                    {/* `.list-row + .list-row::before` — 1px, inset 14 */}
                    {index > 0 ? (
                      <View style={styles.rowDivider} pointerEvents="none" />
                    ) : null}
                    <Text style={styles.sheetRowLabel}>{t(choice.labelKey)}</Text>
                    <View style={styles.rowChevron}>
                      <Icon name="chevronRight" size={18} color={colors.text} />
                    </View>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : (
            <>
              <FlatList
                data={ordered}
                renderItem={renderTile}
                keyExtractor={keyExtractor}
                getItemLayout={getItemLayout}
                numColumns={PICKER_COLUMNS}
                windowSize={5}
                maxToRenderPerBatch={3}
                initialNumToRender={12}
                removeClippedSubviews={false}
                style={listStyle}
                contentContainerStyle={styles.pickerContent}
                columnWrapperStyle={styles.pickerRow}
                showsVerticalScrollIndicator={false}
                overScrollMode="never"
                keyboardShouldPersistTaps="handled"
              />
              <View
                style={[styles.sheetFoot, { paddingBottom: safeBottom + 8 }]}
              >
                <ScalePressable
                  style={styles.btnPrimary}
                  onPress={onConfirm}
                  pressedScale={0.97}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.save')}
                >
                  <Text style={styles.btnText}>{t('common.save')}</Text>
                </ScalePressable>
              </View>
            </>
          )}
        </Animated.View>
      </View>
    </Modal>
  );
});

/* ------------------------------------------------------------------ screen */

type PickerState =
  | null
  | { step: 'screen' }
  | { step: 'library'; screens: Screen[] };

type DragState = { screen: Screen; from: number; to: number };

/**
 * 长按选择 is per screen: the action bar edits exactly the list the selected
 * thumbs live in, so a selection never mixes 锁屏 and 主屏.
 */
type SelectionState = { screen: Screen; ids: string[] };

export default function RuleScreen() {
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const route = useRoute<RouteProp<RootStackParamList, 'Rule'>>();
  const { ruleId } = route.params;
  const t = useT();

  // narrow selectors: the rule object itself, the library, and stable actions
  const rule = useStore(state => state.rules.find(item => item.id === ruleId));
  const wallpapers = useStore(state => state.wallpapers);
  const setRuleActive = useStore(state => state.setRuleActive);
  const setRuleOrderAction = useStore(state => state.setRuleOrder);
  const moveRuleImage = useStore(state => state.moveRuleImage);
  const addRuleImages = useStore(state => state.addRuleImages);
  const setRuleScreens = useStore(state => state.setRuleScreens);
  const activateParallaxRule = useStore(state => state.activateParallaxRule);

  /**
   * The WebView keeps both group states in the view (`collapsed = { lock:
   * true, home: true }`) and only swaps the thumb layout on toggle: the body
   * itself is always visible.
   */
  const [collapsed, setCollapsed] = useState<Record<Screen, boolean>>({
    lock: true,
    home: true,
  });
  const [drag, setDrag] = useState<DragState | null>(null);
  const [editorVisible, setEditorVisible] = useState(false);
  const [picker, setPicker] = useState<PickerState>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  /** 长按选择 — which thumbs the bottom action bar is pointing at. */
  const [selection, setSelection] = useState<SelectionState | null>(null);
  /** A parallax wallpaper write is in flight. */
  const [applyingParallax, setApplyingParallax] = useState(false);
  /** i18n key of the last parallax apply result, shown above the eye. */
  const [parallaxStatus, setParallaxStatus] = useState<string | null>(null);

  /**
   * The editor's close motion has to finish even when 删除规则 just removed the
   * rule: the empty fallback below does not render <RuleEditorSheet>, so
   * swapping to it while the panel is still sliding away would unmount the
   * sheet mid-animation. Keeping the last snapshot makes the screen render one
   * more frame of the deleted rule behind the closing scrim, and `closeEditor`
   * leaves the stack once the motion is over.
   */
  const lastRule = useRef<Rule | undefined>(rule);
  if (rule) lastRule.current = rule;
  const shownRule = rule ?? (editorVisible ? lastRule.current : undefined);

  const pickerScreens =
    picker?.step === 'library' ? picker.screens : NO_SCREENS;

  /** rule.screens ids resolved to wallpapers, in the stored order. */
  const itemsByScreen = useMemo(() => {
    const byId = new Map(
      wallpapers.map(wallpaper => [wallpaper.id, wallpaper] as const),
    );
    const resolve = (ids: string[]): Wallpaper[] => {
      const out: Wallpaper[] = [];
      ids.forEach(id => {
        const wallpaper = byId.get(id);
        if (wallpaper) out.push(wallpaper);
      });
      return out;
    };
    if (!shownRule) return { lock: [] as Wallpaper[], home: [] as Wallpaper[] };
    return {
      lock: resolve(shownRule.screens.lock),
      home: resolve(shownRule.screens.home),
    };
  }, [shownRule, wallpapers]);

  /** Ids already in the screens the picker is filling (they render inert). */
  const usedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!shownRule) return ids;
    pickerScreens.forEach(screen => {
      shownRule.screens[screen].forEach(id => ids.add(id));
    });
    return ids;
  }, [pickerScreens, shownRule]);

  /* ------------------------------------------------------------- actions */

  const toggleSection = useCallback((screen: Screen) => {
    setCollapsed(prev => ({ ...prev, [screen]: !prev[screen] }));
  }, []);

  const setOrderForScreen = useCallback(
    (screen: Screen, mode: PlayMode) => {
      setRuleOrderAction(ruleId, screen, mode);
    },
    [ruleId, setRuleOrderAction],
  );

  const handleDragStart = useCallback((screen: Screen, index: number) => {
    setDrag({ screen, from: index, to: index });
  }, []);

  const handleDragMove = useCallback((screen: Screen, to: number) => {
    setDrag(prev =>
      prev && prev.screen === screen && prev.to !== to ? { ...prev, to } : prev,
    );
  }, []);

  const handleDragEnd = useCallback(
    (screen: Screen, from: number, to: number) => {
      // commit first with the indices captured on grab, then drop the drag
      // state: both land in the same batch, so the screen repaints once — the
      // new order with every transform already back at 0
      if (from !== to) moveRuleImage(ruleId, screen, from, to);
      setDrag(null);
    },
    [moveRuleImage, ruleId],
  );

  const toggleActive = useCallback(() => {
    // read the fresh rule so the handler never has to be rebuilt
    const state = useStore.getState();
    const current = state.rules.find(item => item.id === ruleId);
    if (!current) return;
    const hasImages =
      current.screens.lock.length > 0 || current.screens.home.length > 0;
    if (!hasImages) return;
    const nextActive = !current.active;

    /*
     * The native RuleRunner.applyParallax binds whatever stack is stored in
     * files/parallax — it does not read the rule's own ids. Mirror the rule's
     * photos into that stack before the store change pushes the rule, so
     * enabling a parallax rule actually shows the pictures chosen for it
     * instead of failing with "no parallax photos stored" (or reusing the
     * unrelated stack from the standalone 陀螺仪壁纸 page).
     */
    if (nextActive && current.trigger === 'parallax') {
      const uris = resolveParallaxUris(current, state.wallpapers);
      if (uris.length > 0) void setParallaxWallpaper(uris);
      // Parallax owns the surface: no other rule may stay active.
      state.rules.forEach(rule => {
        if (rule.id !== ruleId && rule.active) {
          state.setRuleActive(rule.id, false);
        }
      });
    } else if (nextActive) {
      // A normal rule being enabled releases any parallax ownership.
      state.rules.forEach(rule => {
        if (
          rule.id !== ruleId &&
          isParallaxTrigger(rule) &&
          rule.active
        ) {
          state.setRuleActive(rule.id, false);
        }
      });
    }

    setRuleActive(ruleId, nextActive);
  }, [ruleId, setRuleActive]);

  /**
   * 设为壁纸 — apply the rule's stack immediately.
   *
   * `setParallaxWallpaper` stores the layers and attempts the direct bind; its
   * `ok` is the live-bind verdict. When the system refuses that bind, the page
   * never navigates to system settings: it writes the first photo as a normal
   * lock + home wallpaper so the change is visible at once, then says the
   * animated effect still needs one system confirmation. Either successful
   * write makes this rule the owner (other active rules are switched off).
   */
  const applyParallax = useCallback(async () => {
    if (applyingParallax) return;
    const state = useStore.getState();
    const current = state.rules.find(item => item.id === ruleId);
    if (!current || current.trigger !== 'parallax') return;

    const uris = resolveParallaxUris(current, state.wallpapers);
    if (uris.length === 0) return;

    tap();
    setSelection(null);
    setApplyingParallax(true);
    setParallaxStatus(null);
    try {
      // 1. Store the layers and try the direct live-wallpaper bind first —
      //    binding a live wallpaper is only reliable BEFORE a static bitmap
      //    overwrites the manager, so the static write must stay a fallback.
      const result = await setParallaxWallpaper(uris);

      if (result.ok && !result.needsPick) {
        successHaptic();
        activateParallaxRule(ruleId);
        setParallaxStatus('parallax.statusApplied');
        return;
      }

      // 2. Direct bind refused / unavailable: write the first photo as a still
      //    lock + home wallpaper so the user sees a change at once.
      let fallback = await applyWallpaperDetailed(uris[0], 'both');
      if (!fallback.ok) fallback = await applyWallpaperDetailed(uris[0], 'lock');
      if (!fallback.ok) fallback = await applyWallpaperDetailed(uris[0], 'home');

      if (!fallback.ok) {
        setParallaxStatus('parallax.statusFailed');
        return;
      }
      successHaptic();
      activateParallaxRule(ruleId);
      setParallaxStatus('parallax.statusNeedsConfirm');
    } finally {
      setApplyingParallax(false);
    }
  }, [activateParallaxRule, applyingParallax, ruleId]);

  const openPreview = useCallback(
    (wallpaperId: string) => navigation.navigate('Preview', { wallpaperId }),
    [navigation],
  );

  const openParallaxPreview = useCallback(
    () => navigation.navigate('ParallaxPreview', { ruleId }),
    [navigation, ruleId],
  );

  /**
   * Long press adds the thumb (the reference only re-syncs, it never untoggles
   * a thumb that is already selected). Dropping the last id ends the selection.
   */
  const selectThumb = useCallback((screen: Screen, wallpaperId: string) => {
    setSelection(prev => {
      if (!prev || prev.screen !== screen) {
        return { screen, ids: [wallpaperId] };
      }
      if (prev.ids.includes(wallpaperId)) return prev;
      return { screen, ids: [...prev.ids, wallpaperId] };
    });
    tap();
  }, []);

  /** Tap toggles while selecting; dropping the last id hides the action bar. */
  const toggleSelected = useCallback((screen: Screen, wallpaperId: string) => {
    setSelection(prev => {
      if (!prev || prev.screen !== screen) {
        return { screen, ids: [wallpaperId] };
      }
      if (!prev.ids.includes(wallpaperId)) {
        return { screen, ids: [...prev.ids, wallpaperId] };
      }
      const ids = prev.ids.filter(id => id !== wallpaperId);
      return ids.length ? { screen, ids } : null;
    });
    tap();
  }, []);

  /**
   * A tap opens the preview as before, but while selecting it toggles the
   * thumb instead: leaving the screen (or opening the editor) from under the
   * action bar would be the surprising read.
   */
  const handleThumbTap = useCallback(
    (screen: Screen, wallpaperId: string) => {
      if (selection) {
        toggleSelected(screen, wallpaperId);
        return;
      }
      openPreview(wallpaperId);
    },
    [openPreview, selection, toggleSelected],
  );

  const handleThumbLongPress = useCallback(
    (screen: Screen, wallpaperId: string) => {
      selectThumb(screen, wallpaperId);
    },
    [selectThumb],
  );

  const clearSelection = useCallback(() => setSelection(null), []);

  /**
   * 移除: keep every id of that screen that was not selected and commit the
   * shortened list through `setRuleScreens` (the store stays the source of
   * truth). The selection always clears, whether the rule still resolves or
   * not, so the bar cannot linger over a deleted rule.
   */
  const removeSelected = useCallback(() => {
    if (!selection) return;
    const current = useStore.getState().rules.find(item => item.id === ruleId);
    setSelection(null);
    if (!current) return;
    const drop = new Set(selection.ids);
    setRuleScreens(
      ruleId,
      selection.screen,
      current.screens[selection.screen].filter(id => !drop.has(id)),
    );
    tap();
  }, [ruleId, selection, setRuleScreens]);

  const openEditor = useCallback(() => {
    setSelection(null);
    setEditorVisible(true);
  }, []);

  /**
   * The editor's `onClose` fires once its slide-out has finished. If the rule
   * was deleted from inside the sheet (`RuleEditorSheet`'s 删除规则), there is
   * nothing left for this screen to show: leave the stack instead of falling
   * into the "还没有规则" fallback, which is only meant for a rule id that no
   * longer resolves (a stale deep link).
   */
  const closeEditor = useCallback(() => {
    setEditorVisible(false);
    const stillThere = useStore
      .getState()
      .rules.some(item => item.id === ruleId);
    if (!stillThere) navigation.goBack();
  }, [navigation, ruleId]);

  /* picker steps: screen → library → append */

  const openAdd = useCallback(() => {
    setSelection(null);
    setChosen([]);
    setPicker({ step: 'screen' });
  }, []);

  /** The photo strip's add tile uploads straight into that screen's list. */
  const openAddForScreen = useCallback((screen: Screen) => {
    setSelection(null);
    setChosen([]);
    setPicker({ step: 'library', screens: [screen] });
  }, []);

  const chooseScreen = useCallback((choice: 'lock' | 'home' | 'both') => {
    setChosen([]);
    setPicker({
      step: 'library',
      screens: choice === 'both' ? ['lock', 'home'] : [choice],
    });
  }, []);

  const closePicker = useCallback(() => {
    setPicker(null);
    setChosen([]);
  }, []);

  const toggleTile = useCallback((wallpaperId: string) => {
    setChosen(prev =>
      prev.includes(wallpaperId)
        ? prev.filter(id => id !== wallpaperId)
        : [...prev, wallpaperId],
    );
  }, []);

  const confirmPicks = useCallback(() => {
    if (picker?.step === 'library' && chosen.length) {
      picker.screens.forEach(screen => addRuleImages(ruleId, screen, chosen));
    }
    setPicker(null);
    setChosen([]);
  }, [addRuleImages, chosen, picker, ruleId]);

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);

  const contentStyle = useMemo(
    () => [
      styles.content,
      {
        paddingBottom:
          safeBottom +
          (shownRule?.trigger === 'parallax'
            ? PARALLAX_STATUS_BOTTOM + 16
            : SCROLL_BOTTOM),
      },
    ],
    [safeBottom, shownRule?.trigger],
  );

  /* ------------------------------------------------------------- fallback */

  if (!shownRule) {
    return (
      <View style={styles.root}>
        <TopBar
          left={
            <Pressable
              style={({ pressed }) => [
                styles.iconBtn,
                styles.backBtn,
                pressed && styles.iconPressed,
              ]}
              onPress={() => navigation.goBack()}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.back')}
            >
              <Icon name="chevronLeft" size={22} color={colors.text} />
            </Pressable>
          }
          center={
            <Text style={styles.topbarTitle} numberOfLines={1}>
              {t('rules.title')}
            </Text>
          }
        />

        <View style={styles.empty}>
          <View style={styles.emptyIcon}>
            <Icon name="sparkles" size={24} color={colors.text3} />
          </View>
          <Text style={styles.emptyTitle}>{t('rules.emptyTitle')}</Text>
          <Text style={styles.emptyText}>{t('rules.emptyHint')}</Text>
        </View>
      </View>
    );
  }

  /* ---------------------------------------------------------------- render */

  const canEnable = itemsByScreen.lock.length + itemsByScreen.home.length > 0;
  const isParallax = shownRule.trigger === 'parallax';
  /** A parallax rule shows/sets ONE stack; every other rule keeps lock + home. */
  const parallaxScreen = isParallax ? parallaxScreenOf(shownRule) : null;
  const sections: Screen[] = parallaxScreen ? [parallaxScreen] : SCREENS;
  /**
   * Expanded grid: usable width = screen − 2·17 gutter − 2·14 section padding;
   * four equal cells share it after the three 8px gaps. Flooring keeps the row
   * from overflowing by a subpixel and forced-wrapping into three columns.
   */
  const sectionInnerWidth = Math.max(
    0,
    windowWidth - GUTTER * 2 - SECTION_PAD_X * 2,
  );
  const wideThumbWidth = Math.max(
    1,
    Math.floor(
      (sectionInnerWidth - EXPANDED_GAP_TOTAL) / EXPANDED_COLUMNS,
    ),
  );
  /** `height = width * 4 / 3`, rounded so the 8px row gap lands on a pixel. */
  const wideThumbHeight = Math.round(wideThumbWidth * EXPANDED_ASPECT);

  return (
    <Pressable
      style={styles.root}
      // 清空选择 — a tap that no card or control claimed lands here and drops
      // the selection. While nothing is selected the root is not a press
      // target at all, so normal scrolling and taps are untouched.
      onPress={clearSelection}
      disabled={selection === null}
      accessible={false}
    >
      {/* .topbar.topbar--back — shared <TopBar>: back · rule name · edit pencil */}
      <TopBar
        left={
          <Pressable
            style={({ pressed }) => [
              styles.iconBtn,
              styles.backBtn,
              pressed && styles.iconPressed,
            ]}
            onPress={() => navigation.goBack()}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('common.back')}
          >
            <Icon name="chevronLeft" size={22} color={colors.text} />
          </Pressable>
        }
        center={
          <Text style={styles.topbarTitle} numberOfLines={1}>
            {isParallax &&
            ruleDisplayName(shownRule) === ruleDefaultName(shownRule)
              ? t('rule.name.parallax')
              : localizedRuleName(shownRule, t)}
          </Text>
        }
        right={
          <Pressable
            style={({ pressed }) => [
              styles.iconBtn,
              pressed && styles.iconPressed,
            ]}
            onPress={openEditor}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('rules.editA11y')}
          >
            {/* same 22pt glyph in the same 36×36 disc as the back chevron */}
            <PencilGlyph size={22} color={colors.text} />
          </Pressable>
        }
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={contentStyle}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
      >
        {/* enable rule — description on a second line, switch at the far right;
            disabled while both screens are empty. The description used to sit
            in a separate `.rules-meta` line above this card; it moved onto the
            row itself, so that line is gone instead of repeating it.

            A 陀螺仪壁纸 rule has no switch or on/off card at all: 设为壁纸 is
            the only way to make it live, so nothing above the photo card
            mentions 已启用 / 未启用. */}
        {isParallax ? null : (
          <View style={[styles.group, styles.enableGroup]}>
            <Pressable
              style={({ pressed }) => [
                styles.listRow,
                pressed && canEnable && styles.rowPressed,
              ]}
              disabled={!canEnable}
              onPress={toggleActive}
              accessibilityRole="switch"
              accessibilityLabel={t('rule.enableRuleA11y', {
                desc: localizedRuleDescription(shownRule, t),
              })}
              accessibilityState={{
                checked: shownRule.active,
                disabled: !canEnable,
              }}
            >
              <View style={styles.rowIcon}>
                <BoltGlyph color={colors.text} />
              </View>
              <View style={styles.enableCopy}>
                <Text style={styles.listRowLabel}>{t('rule.enableRule')}</Text>
                {/* derived live from the config: 每 1 分钟切换, 连接「家」时切换 … */}
                <Text style={styles.enableDesc} numberOfLines={2}>
                  {localizedRuleDescription(shownRule, t)}
                </Text>
              </View>
              <SwitchTrack value={shownRule.active} disabled={!canEnable} />
            </Pressable>
          </View>
        )}

        {/* 锁屏 / 主屏 — a normal rule gets both sections; a 陀螺仪壁纸 rule
            gets ONE card labelled 锁屏 + 主屏 holding its single photo strip
            (and its one upload area), because Android paints a live wallpaper
            on both surfaces. */}
        {sections.map(screen => {
          const items = itemsByScreen[screen];
          // compact (one row, swipe) is the source's initial state
          const compact = collapsed[screen];
          const thumbW = compact ? THUMB_W : wideThumbWidth;
          const thumbH = compact ? THUMB_H : wideThumbHeight;
          const columns = compact ? 1 : EXPANDED_COLUMNS;
          const stepX = thumbW + THUMB_GAP;
          const stepY = thumbH + THUMB_GAP;
          const mode = shownRule.order[screen] ?? 'sequence';
          const dragging = drag !== null && drag.screen === screen;

          /** Pixel origin of a slot: `columns` cells per row, gap included. */
          const slotX = (slot: number): number =>
            columns > 1 ? (slot % columns) * stepX : slot * stepX;
          const slotY = (slot: number): number =>
            columns > 1 ? Math.floor(slot / columns) * stepY : 0;

          /**
           * Neighbours step aside by exactly one slot, like the source. In the
           * wrapped grid that is a 2D vector, and it may jump a row (e.g. the
           * first thumb of the next row slides up to the row's last column),
           * which is what makes the insertion read as one continuous move.
           */
          const shiftFor = (index: number): { x: number; y: number } => {
            if (!dragging || !drag || index === drag.from) {
              return { x: 0, y: 0 };
            }
            if (drag.from < drag.to && index > drag.from && index <= drag.to) {
              return {
                x: slotX(index - 1) - slotX(index),
                y: slotY(index - 1) - slotY(index),
              };
            }
            if (drag.from > drag.to && index >= drag.to && index < drag.from) {
              return {
                x: slotX(index + 1) - slotX(index),
                y: slotY(index + 1) - slotY(index),
              };
            }
            return { x: 0, y: 0 };
          };

          const renderThumb = (wallpaper: Wallpaper, index: number) => {
            const shift = shiftFor(index);
            return (
              <ThumbItem
                key={wallpaper.id}
                wallpaper={wallpaper}
                screen={screen}
                index={index}
                count={items.length}
                width={thumbW}
                height={thumbH}
                stepX={stepX}
                stepY={stepY}
                columns={columns}
                lifted={dragging && drag.from === index}
                dragging={dragging}
                selected={
                  selection !== null &&
                  selection.screen === screen &&
                  selection.ids.includes(wallpaper.id)
                }
                shiftX={shift.x}
                shiftY={shift.y}
                onTap={handleThumbTap}
                onLongPress={handleThumbLongPress}
                onDragStart={handleDragStart}
                onDragMove={handleDragMove}
                onDragEnd={handleDragEnd}
              />
            );
          };

          // 陀螺仪壁纸 keeps the photo strip as its upload area: a trailing
          // add tile (or the empty strip itself) opens the library picker for
          // this screen, since the bottom slot is now the 设为壁纸 action.
          const addTile = isParallax ? (
            <Pressable
              key={`parallax-add-${screen}`}
              style={({ pressed }) => [
                styles.parallaxAddTile,
                { width: thumbW, height: thumbH },
                pressed && styles.pressed,
              ]}
              onPress={() => openAddForScreen(screen)}
              accessibilityRole="button"
              accessibilityLabel={t('rule.addImages')}
            >
              <Icon name="add" size={24} color={colors.text2} />
            </Pressable>
          ) : null;

          return (
            <View key={screen} style={styles.section}>
              <Pressable
                style={styles.sectionHead}
                onPress={() => toggleSection(screen)}
                accessibilityRole="button"
                accessibilityLabel={`${
                  isParallax ? t('rule.screen.both') : t(SECTION_TITLE_KEY[screen])
                }, ${compact ? t('rule.layout.single') : t('rule.layout.grid')}`}
                accessibilityState={{ expanded: !compact }}
              >
                <Text style={styles.sectionTitle}>
                  {isParallax
                    ? t('rule.screen.both')
                    : t(SECTION_TITLE_KEY[screen])}
                </Text>
                <SectionChevron expanded={!compact} />
              </Pressable>

              <View style={styles.sectionBody}>
                {/* .rule-order */}
                <View style={styles.order}>
                  {ORDER_MODES.map(item => {
                    const on = mode === item.mode;
                    return (
                      <Pressable
                        key={item.mode}
                        style={[styles.orderBtn, on && styles.orderBtnOn]}
                        onPress={() => setOrderForScreen(screen, item.mode)}
                        accessibilityRole="button"
                        accessibilityLabel={t(item.labelKey)}
                        accessibilityState={{ selected: on }}
                      >
                        <Text
                          style={[styles.orderText, on && styles.orderTextOn]}
                        >
                          {t(item.labelKey)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {items.length ? (
                  compact ? (
                    <ScrollView
                      horizontal
                      scrollEnabled={!dragging}
                      showsHorizontalScrollIndicator={false}
                      overScrollMode="never"
                      style={styles.thumbsScroll}
                      contentContainerStyle={styles.thumbs}
                    >
                      {items.map(renderThumb)}
                      {addTile}
                    </ScrollView>
                  ) : (
                    <ScrollView
                      scrollEnabled={!dragging}
                      showsVerticalScrollIndicator={false}
                      overScrollMode="never"
                      style={styles.thumbsScrollExpanded}
                      contentContainerStyle={styles.thumbsExpanded}
                    >
                      {items.map(renderThumb)}
                      {addTile}
                    </ScrollView>
                  )
                ) : isParallax ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.parallaxEmptyAdd,
                      pressed && styles.rowPressed,
                    ]}
                    onPress={() => openAddForScreen(screen)}
                    accessibilityRole="button"
                    accessibilityLabel={t('rule.addImages')}
                  >
                    <Icon name="add" size={22} color={colors.text2} />
                    <Text style={styles.parallaxEmptyAddText}>
                      {t('rule.addImages')}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={styles.sectionEmpty}>{t('rule.sectionEmpty')}</Text>
                )}
              </View>
            </View>
          );
        })}
      </ScrollView>

      {/* 长按选择 — the bar takes the FAB's slot while a selection exists: same
          bottom, 56 high, radius 16 and #1E1D22, but as wide as a card
          (screen − 34). Its own responder keeps taps on the bar's surface from
          bubbling to the screen's clear-selection press. */}
      {/* The last apply result: a refused live bind still set the first photo
          as a still wallpaper, so the line explains the one remaining system
          confirmation instead of showing 已启用 / 未启用. */}
      {isParallax && parallaxStatus ? (
        <View
          pointerEvents="none"
          style={[
            styles.parallaxStatus,
            { bottom: insets.bottom + PARALLAX_STATUS_BOTTOM },
          ]}
        >
          <Text
            style={styles.parallaxStatusText}
            accessibilityLiveRegion="polite"
            numberOfLines={3}
          >
            {t(parallaxStatus)}
          </Text>
        </View>
      ) : null}

      {/* 陀螺仪预览 — only a parallax rule has a live-wallpaper preview to see.
          Same 56×56 / radius 16 / #1E1D22 / shadow as the FAB, 12px above the
          full-width 设为壁纸 action. */}
      {isParallax ? (
        <ScalePressable
          style={[styles.parallaxEye, { bottom: insets.bottom + PARALLAX_EYE_BOTTOM }]}
          onPress={openParallaxPreview}
          pressedScale={0.92}
          haptic
          accessibilityRole="button"
          accessibilityLabel={t('parallaxPreview.openA11y')}
        >
          <Icon name="eye" size={PARALLAX_EYE_ICON} color={colors.text} />
        </ScalePressable>
      ) : null}

      {selection ? (
        <View
          style={[
            styles.selectBar,
            {
              width: windowWidth - GUTTER * 2,
              bottom: insets.bottom + FAB_BOTTOM,
            },
          ]}
          onStartShouldSetResponder={() => true}
        >
          <Text style={styles.selectCount}>
            {t('rule.selectedCount', { count: selection.ids.length })}
          </Text>
          <Pressable
            style={({ pressed }) => [
              styles.selectBtn,
              pressed && styles.selectBtnPressed,
            ]}
            onPress={removeSelected}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('rule.removeSelectedA11y')}
          >
            <Text style={[styles.selectBtnText, styles.selectRemove]}>
              {t('rule.removeSelected')}
            </Text>
          </Pressable>
          <Pressable
            style={({ pressed }) => [
              styles.selectBtn,
              pressed && styles.selectBtnPressed,
            ]}
            onPress={clearSelection}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('rule.cancelSelectionA11y')}
          >
            <Text style={styles.selectBtnText}>
              {t('rule.cancelSelection')}
            </Text>
          </Pressable>
        </View>
      ) : isParallax ? (
        /* The parallax rule's bottom slot: full width (screen − 34), 48 high,
           accent — the FAB is replaced by the 设为壁纸 action. */
        <Pressable
          style={({ pressed }) => [
            styles.parallaxAction,
            { bottom: insets.bottom + FAB_BOTTOM },
            (!canEnable || applyingParallax) && styles.parallaxActionDisabled,
            pressed &&
              canEnable &&
              !applyingParallax &&
              styles.parallaxActionPressed,
          ]}
          disabled={!canEnable || applyingParallax}
          onPress={() => {
            void applyParallax();
          }}
          accessibilityRole="button"
          accessibilityLabel={t('parallax.applyWallpaper')}
          accessibilityState={{ disabled: !canEnable || applyingParallax }}
        >
          <Text style={styles.parallaxActionText}>
            {applyingParallax
              ? t('parallax.applying')
              : t('parallax.applyWallpaper')}
          </Text>
        </Pressable>
      ) : (
        /* .fab — append images to this rule; the tab bar's plus, floated */
        <FloatingAdd
          onPress={openAdd}
          accessibilityLabel={t('rule.addImages')}
        />
      )}

      <AddImagesSheet
        visible={picker !== null}
        step={picker?.step ?? 'screen'}
        wallpapers={wallpapers}
        usedIds={usedIds}
        chosen={chosen}
        onChooseScreen={chooseScreen}
        onToggleTile={toggleTile}
        onClose={closePicker}
        onConfirm={confirmPicks}
      />

      {/* the sheet keeps the rule's last snapshot: after 删除规则 it still has
          to finish its close motion even though the rule is gone */}
      <RuleEditorSheet
        visible={editorVisible}
        rule={shownRule}
        onClose={closeEditor}
      />
    </Pressable>
  );
}

/* ----------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar / .topbar--back ---------------------------------------------- */
  /**
   * `.icon-btn { margin-right: -6px }` applies to the back button as well, so
   * the title starts 6px earlier than the button box would suggest
   * (measured x = 49 on a 375 frame, not 55). The row itself — height 52,
   * gutter 17, gap 10, the status-bar inset — belongs to <TopBar>.
   */
  iconBtn: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** .icon-btn--back { margin-left: -8px } */
  backBtn: { marginLeft: -8 },
  iconPressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  topbarTitle: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
  },

  /* .screen--tight ------------------------------------------------------- */
  scroll: { flex: 1 },
  /** Gutter 17 and a 10px gap, with a 4px top inset under the topbar. */
  content: { paddingTop: 4, paddingHorizontal: GUTTER, gap: 10 },

  /* .list-group / .list-row ---------------------------------------------- */
  /** `.list-group` wears the shared card surface (gradient top) and 20px. */
  group: {
    backgroundColor: colors.cardTop,
    borderRadius: radius.xl,
    overflow: 'hidden',
  },
  enableGroup: { marginBottom: 4 },
  listRow: {
    minHeight: 58,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  /** `.list-row + .list-row::before` — 1px, inset to the label's left edge. */
  rowDivider: {
    position: 'absolute',
    top: 0,
    left: 14,
    right: 0,
    height: 1,
    backgroundColor: colors.line,
  },
  rowPressed: { backgroundColor: 'rgba(255,255,255,0.04)' },
  pressed: { transform: [{ scale: 0.97 }] },
  rowIcon: {
    width: 21,
    height: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 启用规则: label on line one, the live description on line two. */
  enableCopy: { flex: 1, gap: 2 },
  listRowLabel: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  /** `每 1 分钟切换` — derived from the rule's config, never stored. */
  enableDesc: { color: colors.text3, fontSize: 12, lineHeight: 16 },
  rowChevron: { width: 18, height: 18, opacity: 0.9 },

  /* .switch -------------------------------------------------------------- */
  /** `.switch { background: var(--surface-4) }` — #3b3a42, one step above 3. */
  switchTrack: {
    width: SWITCH_W,
    height: SWITCH_H,
    borderRadius: 999,
    backgroundColor: '#3B3A42',
    flexShrink: 0,
  },
  switchTrackOn: { backgroundColor: colors.accent },
  switchDisabled: { opacity: 0.4 },
  switchKnob: {
    position: 'absolute',
    top: SWITCH_INSET,
    left: SWITCH_INSET,
    width: SWITCH_KNOB,
    height: SWITCH_KNOB,
    borderRadius: SWITCH_KNOB / 2,
    backgroundColor: '#FFFFFF',
    shadowColor: '#000000',
    shadowOpacity: 0.4,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },

  /* .rule-section -------------------------------------------------------- */
  section: {
    backgroundColor: colors.surface2,
    borderRadius: radius.lg,
    paddingTop: 4,
    paddingHorizontal: SECTION_PAD_X,
    paddingBottom: 14,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 14,
    paddingBottom: 12,
    paddingHorizontal: 2,
  },
  sectionTitle: {
    color: colors.text,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  /** `.rule-section__body` stays display:block, so it has no gap at all. */
  sectionBody: {},

  /* .rule-order ---------------------------------------------------------- */
  order: { flexDirection: 'row', gap: 6, marginBottom: 10 },
  orderBtn: {
    flex: 1,
    height: ORDER_H,
    borderRadius: ORDER_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  orderBtnOn: { backgroundColor: 'rgba(255,0,104,0.18)' },
  orderText: { color: colors.text3, fontSize: 12, fontWeight: '600' },
  orderTextOn: { color: '#FFFFFF' },

  /* .rule-section__thumbs ------------------------------------------------ */
  thumbsScroll: { flexGrow: 0 },
  /** compact: one row, swipe sideways; padding 0 4 4 0. */
  thumbs: {
    flexDirection: 'row',
    gap: THUMB_GAP,
    paddingRight: 4,
    paddingBottom: 4,
  },
  /** expanded: four columns wrapping inside a 520px scroller. */
  thumbsScrollExpanded: { flexGrow: 0, maxHeight: EXPANDED_MAX_H },
  /**
   * No horizontal padding here: the four measured cells plus their three gaps
   * already fill the row exactly, and a 4px inset would force-wrap column four.
   */
  thumbsExpanded: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: THUMB_GAP,
    paddingRight: 0,
    paddingBottom: 4,
  },
  thumbItem: {},
  thumbItemLifted: {
    zIndex: 10,
    elevation: 12,
    shadowColor: '#000000',
    shadowOpacity: 0.5,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 12 },
  },
  thumb: {
    borderRadius: THUMB_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface3,
  },
  thumbImage: { width: '100%', height: '100%' },
  /**
   * 长按选择 — the round check that marks a selected thumb, the same 24px
   * accent disc PoolScreen's selected tiles wear. Top-right keeps it clear of
   * the grip (bottom-right) and the order badge (bottom-left).
   */
  thumbCheck: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 拖动排序 — the grip, 22×22 at the thumb's bottom-right corner (4/4) with the
   * reference's radius 7 and rgba(0,0,0,.45) wash. It is a sibling of the body
   * Pressable and layered above it; GRIP_SLOP gives it the 44×44 hot area.
   */
  grip: {
    position: 'absolute',
    right: GRIP_INSET,
    bottom: GRIP_INSET,
    width: GRIP_SIZE,
    height: GRIP_SIZE,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  gripText: {
    color: '#FFFFFF',
    fontSize: 11,
    lineHeight: 15,
    letterSpacing: 1,
  },
  /** Order badge: the same 1-based number on lock and home is the pair. */
  thumbIndex: {
    position: 'absolute',
    left: 4,
    bottom: 4,
    minWidth: 22,
    height: 22,
    paddingHorizontal: 5,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  thumbIndexText: { color: '#FFFFFF', fontSize: 11, fontWeight: '700' },
  sectionEmpty: {
    color: colors.text3,
    fontSize: 12,
    paddingTop: 6,
    paddingBottom: 14,
    paddingHorizontal: 2,
  },
  /** The parallax strip's trailing upload tile, same size as a thumb. */
  parallaxAddTile: {
    borderRadius: THUMB_RADIUS,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line,
    backgroundColor: colors.surface3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** An empty parallax strip is itself the upload area. */
  parallaxEmptyAdd: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: radius.sm,
    backgroundColor: colors.surface3,
  },
  parallaxEmptyAddText: {
    color: colors.text2,
    fontSize: 13,
    fontWeight: '600',
  },

  /* .fab — not styled here: <FloatingAdd> (src/components/FloatingAdd.tsx)
     carries the disc and its position, and PoolsScreen renders the same one. */

  /* 设为壁纸 — full width (screen − 34), 48 high, accent; replaces the FAB. */
  parallaxAction: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    height: PARALLAX_ACTION_H,
    borderRadius: radius.lg,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    ...SELECT_BAR_SHADOW,
  },
  parallaxActionDisabled: { opacity: 0.45 },
  parallaxActionPressed: { transform: [{ scale: 0.98 }] },
  parallaxActionText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },

  /* 设为壁纸 status — one line above the eye, explaining the remaining
     system confirmation after a refused live bind. */
  parallaxStatus: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 999,
    backgroundColor: 'rgba(30,29,34,0.96)',
    alignItems: 'center',
    zIndex: 5,
  },
  parallaxStatusText: {
    color: colors.text2,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
    textAlign: 'center',
  },

  /* 陀螺仪预览 — the FAB's disc, floated 12px above the action, eye only. */
  parallaxEye: {
    position: 'absolute',
    right: GUTTER,
    width: FAB_SIZE,
    height: FAB_SIZE,
    borderRadius: radius.lg,
    backgroundColor: '#1E1D22',
    alignItems: 'center',
    justifyContent: 'center',
    ...SELECT_BAR_SHADOW,
  },

  /* 长按选择 action bar — the FAB's slot, widened to a card ----------------- */
  selectBar: {
    position: 'absolute',
    left: GUTTER,
    height: SELECT_BAR_H,
    borderRadius: SELECT_BAR_RADIUS,
    backgroundColor: SELECT_BAR_SURFACE,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 10,
    ...SELECT_BAR_SHADOW,
  },
  selectCount: {
    flex: 1,
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  selectBtn: {
    height: 36,
    minWidth: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectBtnPressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  selectBtnText: { color: colors.text2, fontSize: 14, fontWeight: '600' },
  selectRemove: { color: colors.accent },

  /* .empty --------------------------------------------------------------- */
  empty: {
    paddingTop: 46,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 8,
  },
  emptyIcon: {
    width: 54,
    height: 54,
    borderRadius: 27,
    marginBottom: 4,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  emptyText: {
    maxWidth: 240,
    color: colors.text2,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },

  /* .sheet --------------------------------------------------------------- */
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    maxHeight: '84%',
    backgroundColor: SHEET_BG,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.55,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 18 },
    elevation: 24,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.22)',
    marginTop: 9,
    alignSelf: 'center',
  },
  sheetHead: {
    paddingTop: 14,
    paddingHorizontal: SHEET_PAD_X,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetTitle: {
    flexShrink: 1,
    color: colors.text,
    // `.sheet__title { font-size: 16px !important }` (screens.css)
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  sheetClose: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeGlyph: { transform: [{ rotate: '45deg' }] },
  sheetBody: {
    paddingTop: 4,
    paddingHorizontal: SHEET_PAD_X,
    paddingBottom: 22,
    gap: 14,
  },
  /** `.sheet .list-row { min-height: 52px }` — a menu packs its rows tighter. */
  sheetRow: {
    minHeight: 52,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  /** `.sheet .list-row__label { font-size: 14px !important }`. */
  sheetRowLabel: {
    flex: 1,
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  sheetGroup: {
    backgroundColor: colors.cardTop,
    borderRadius: radius.xl,
    overflow: 'hidden',
  },
  sheetFoot: {
    paddingTop: 12,
    paddingHorizontal: SHEET_PAD_X,
    flexDirection: 'row',
    gap: 10,
  },

  /* .picker-grid / .picker-tile ------------------------------------------ */
  pickerList: { flexShrink: 1 },
  pickerContent: {
    paddingTop: 4,
    paddingHorizontal: SHEET_PAD_X,
    paddingBottom: 22,
    gap: PICKER_GAP,
  },
  pickerRow: { gap: PICKER_GAP },
  pickerTile: {
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.surface3,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  pickerTileOn: { borderColor: colors.accent },
  /** `.picker-tile[disabled] { opacity: .35; filter: grayscale(.6) }` */
  pickerTileUsed: { opacity: 0.35 },
  pickerImage: { width: '100%', height: '100%' },
  pickerCheck: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* .btn ----------------------------------------------------------------- */
  btnPrimary: {
    flex: 1,
    height: 48,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  /** `.sheet .btn { font-size: 14px !important }`; `.btn` stays 48 / 700. */
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
});
