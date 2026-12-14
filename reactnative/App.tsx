/**
 * WallFlow — React Native (Android).
 *
 * Shell ported from src/main.js buildShell() + styles/base.css:
 *
 *   .tabbar        absolute, bottom 0, row, gap 10, padding 20 17 with a
 *                  safe-bottom + 16 bottom (the bar floats 16px above the
 *                  gesture edge instead of hugging it)
 *   .tabbar__pill  flex 1, 56 tall, radius 16, surface #1C1C22, padding 0 26,
 *                  space-between
 *   .tab           44×40, radius 12, center, 28px glyph — album / grid /
 *                  rules — white when current, #9A9AA3 when not,
 *                  :active scale 0.92
 *   .tabbar__plus  56×56, radius 16, same surface, add glyph 28
 *   .topbar        52px header; each screen paints its own ramp with the
 *                  shared TopBar component (src/components/TopBar.tsx)
 *   .shade--bottom bottom scrim (see BottomShade in src/components/Shades.tsx)
 *
 * Neither tab bar surface carries the CSS `0 1px 0 rgba(255,255,255,.05) inset`
 * highlight any more: a 1px child View can only be clipped by
 * `overflow: 'hidden'`, and on the RN pill that turns the highlight into a
 * straight line cutting across both 16px rounded top corners. The drop shadow
 * is unchanged.
 *
 * The WebView's 4×4 accent .tab__dot under the current tab is deliberately
 * gone: the bar is cleaner without it.
 *
 * The bar's CSS gradient is flattened to the solid design surface (#1C1C22,
 * the card top token): the bar keeps the exact Figma colour. The chrome's
 * top ramp is no longer a shell-wide overlay — it belongs to each page's
 * TopBar (52 + safe-top, painted with react-native-svg) — so the shell only
 * keeps the bottom scrim from src/components/Shades.tsx.
 *
 * Press feedback goes through ScalePressable (native-driver spring to 0.92 +
 * a 10ms Vibration tick) instead of a snapped :active transform. A tap does
 * exactly one thing: that spring and the tick. There is no opacity change, no
 * pressed background and no glyph pop, so the tab reacts in the same frame as
 * the touch.
 *
 * Page transitions (the native stack has no custom interpolator) are a tiny
 * JS wrapper around each screen:
 *
 *   detail screens  fade     140ms
 *   modal screen    rise     180ms, translateY 12 → 0 while fading in
 *   tab switches    slide    240ms, translateY 24 → 0 + opacity 0.6 → 1 on
 *                            every focus (Rules only — Home and Pools are the
 *                            two pages of one VerticalPager and slide between
 *                            each other; see below)
 *
 * Home ↔ Pools is not a screen swap any more. `Tabs` renders the VerticalPager
 * as the Home route: both screens are mounted, stacked one screen apart, and a
 * captured vertical PanResponder drives ONE translateY 0 ↔ -height so the tab
 * change reads as a single physical page sliding. The shell's tab bar drives
 * the same animation through `goToPagerPage()`, so a tab tap never cuts — and
 * the commit's `swipe()` tick lives inside the pager, so a tap is felt and seen
 * as one event.
 *
 * Only opacity / translateY are animated, always on the native driver, so a
 * push never touches the JS thread after mount.
 *
 * Layout contract for the chrome (the reason the bar lives here and not in
 * the tab navigator):
 *
 *   navigator (screens)  ←  <BottomShade />  ←  <TabBar />
 *                        ←  <AddSheet modal />
 *
 * Each screen owns its 52px top ramp through <TopBar />, so there is no
 * full-width shade pinned to the top of the shell any more. The bottom scrim
 * is still rendered once in the shell, above every screen, so content
 * dissolves into it. The bar is rendered after the scrim so it keeps its full
 * surface and its shadow over it. The tab bar still hides on detail screens,
 * exactly like `.device:not(.has-tabbar) .tabbar` in the WebView.
 *
 * THE PREVIEW IS IMMERSIVE. While PreviewScreen is focused it publishes that
 * through the module-level store defined in PreviewScreen.tsx (focus effect
 * sets it, blur clears it) and the shell reads it with
 * usePreviewImmersive(): `<BottomShade visible={!immersive}>` and
 * `showTabBar = activeTab !== null && !immersive`. So the lightbox is
 * edge-to-edge — no bottom scrim, no tab bar, and no top ramp (the shell never
 * paints one; this screen mounts no TopBar) — without the preview having to
 * reach into the shell's render tree. The same flag also wins the frame where
 * a push / pop is still running and the route name has not flipped yet.
 * Routing stays in React Navigation: the shell watches the focused route
 * through a container ref, and a tab press navigates into the nested
 * `Tabs` navigator (or, for Home / Pools, asks the pager already inside it to
 * slide to its other page — the route stays `Home` either way).
 *
 * THE FLOATING "+" IS CONTEXT AWARE. It is one button in the shell, but what
 * it adds is what the current tab is about:
 *
 *   首页    open the system picker immediately — import to the library, no sheet
 *   专辑    the shared <AddSheet />: 从相册导入 / 新建专辑
 *   规则    <RuleEditorSheet /> with no rule: the new-rule editor, directly
 *
 * Both sheets are mounted here, once, and only one can be up at a time (the
 * shell gates the coach marks on that). The rules page has no top-right "+" of
 * its own any more: the bar's plus is the one add control, so 全部停用 is the
 * only action left in that header.
 *
 * FIRST RUN. A fresh install opens on <OnboardingScreen /> — the five-page
 * guide in src/screens/OnboardingScreen.tsx (导入 / 专辑 / 规则 / 动态壁纸 / 权限)
 * — instead of the tab shell. The shell reads `wallflow:onboarded` from
 * AsyncStorage once, at startup, and picks the stack's initial route from it,
 * so the guide never flashes for a returning user; 开始使用 writes the flag and
 * replaces the guide with the tabs, so it is shown exactly once.
 *
 * COACH MARKS. Once the guide is done, the app keeps teaching the controls one
 * at a time, each exactly once. The marks and their progress live in the shared
 * store in src/components/CoachMark.tsx (`useCoach` / `useCoachMark`); every
 * screen publishes the rect of its own target while it is on screen, and this
 * shell renders the ONE <CoachMark /> for whichever target comes first in
 * COACH_ORDER. On Home the shell registers three marks itself — the carousel,
 * the current card and the bottom bar — because it draws the bar (so it knows
 * exactly where the pill is) and can mirror HomeScreen's column geometry for
 * the two Home boxes, which keeps HomeScreen completely unaware of the guide.
 * The plus marks point at the bar's real 56 × 56 button: `pools.new` while the
 * album page is showing (its "+" opens the AddSheet) and `rules.add` while the
 * rules page is showing (its "+" opens the rule editor). Both are measured from
 * the button itself with `measureInWindow`, so the spotlight hole lands on it
 * instead of on a mirrored box. The marks are rendered last (z 60, above the
 * scrim and the bar) and only for a target that is really on screen.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Easing,
  StatusBar,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewStyle,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  NavigationContainer,
  DefaultTheme,
  createNavigationContainerRef,
  useIsFocused,
  type NavigatorScreenParams,
} from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import {
  createNativeStackNavigator,
  type NativeStackNavigationProp,
} from '@react-navigation/native-stack';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

import HomeScreen from './src/screens/HomeScreen';
import OnboardingScreen from './src/screens/OnboardingScreen';
import PoolsScreen from './src/screens/PoolsScreen';
import VerticalPager, {
  goToPagerPage,
  usePagerPage,
  type PagerPage,
} from './src/components/VerticalPager';
import PoolScreen from './src/screens/PoolScreen';
import AllPhotosScreen from './src/screens/AllPhotosScreen';
import PreviewScreen, { usePreviewImmersive } from './src/screens/PreviewScreen';
import RulesScreen from './src/screens/RulesScreen';
import RuleScreen from './src/screens/RuleScreen';
import LogsScreen from './src/screens/LogsScreen';
import SettingsScreen from './src/screens/SettingsScreen';
import ParallaxScreen from './src/screens/ParallaxScreen';
import PermissionsScreen from './src/screens/PermissionsScreen';
import DiagnosticsScreen from './src/screens/DiagnosticsScreen';
import LegalScreen from './src/screens/LegalScreen';
import { AddSheet } from './src/components/AddSheet';
import { RuleEditorSheet } from './src/components/RuleEditorSheet';
import { BottomShade } from './src/components/Shades';
import CoachMark, {
  advanceCoach,
  skipCoach,
  useCoach,
  useCoachMark,
  type CoachRect,
  type CoachViewRef,
} from './src/components/CoachMark';
import { Icon, type IconName } from './src/components/Icon';
import ScalePressable from './src/components/Pressable/ScalePressable';
import { importImages } from './src/services/importer';
import { startScheduler } from './src/services/scheduler';
import { useStore } from './src/store/state';
import { useT } from './src/i18n';
import { colors, space } from './src/theme';

/**
 * The bar shows three tabs, but the navigator only has two routes: `Home`
 * hosts the VerticalPager (Home page 0 + Pools page 1 in ONE screen), so
 * `Pools` is a page of that route, not a screen of its own. The tab bar still
 * lists it and drives the pager through `goToPagerPage()`.
 */
export type TabParamList = {
  Home: undefined;
  Rules: undefined;
};

export type RootStackParamList = {
  /** The five-page first-run guide; only the initial route on a fresh install. */
  Onboarding: undefined;
  Tabs: NavigatorScreenParams<TabParamList> | undefined;
  Pool: { poolId: string };
  /** 全部照片 — the whole library wall, opened from the album list's disc. */
  AllPhotos: undefined;
  Preview: { wallpaperId: string };
  Rule: { ruleId: string };
  Logs: undefined;
  Settings: undefined;
  /** 光栅壁纸 — the gyroscope parallax live wallpaper picker. */
  Parallax: undefined;
  /** Dedicated permissions page, reached from the 权限配置 row (not a sheet). */
  Permissions: undefined;
  /** 自动化自检 — the in-app automation diagnostics page. */
  Diagnostics: undefined;
  Legal: { id: 'privacy' | 'terms' | 'manual' };
};

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tab = createBottomTabNavigator<TabParamList>();

/** Used to select tabs / navigate from the shell tab bar. */
const navigationRef = createNavigationContainerRef<RootStackParamList>();

const navTheme = {
  ...DefaultTheme,
  colors: {
    ...DefaultTheme.colors,
    background: colors.bg,
    card: colors.cardTop,
    text: colors.text,
    border: 'transparent',
  },
};

/* ------------------------------------------------------------------ tokens */

/** .tabbar__pill / .tabbar__plus surface (#1C1C22 — the card-top token). */
const TABBAR_SURFACE = '#1E1D22';
/** .tabbar__pill / .tabbar__plus { border-radius: var(--r-lg) } — 16px. */
const TABBAR_RADIUS = 16;
/**
 * `box-shadow: 0 12px 30px rgba(0, 0, 0, .35)` on both tab bar surfaces, i.e.
 * shadowColor #000 / opacity .35 / radius 30 / offset {0, 12} plus Android's
 * elevation 12. Neither surface has a border, and the CSS inset highlight is
 * gone (see the header), so nothing draws inside the rounded corners.
 */
const TABBAR_SHADOW: ViewStyle = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
};

/** .tab[aria-current="page"] → --text (#fff). */
const ICON_ACTIVE = '#FFFFFF';
/** .tab → --text-2 (#9A9AA3). */
const ICON_INACTIVE = '#9A9AA3';

/** .tabbar gap; not a --gap token (that one is 12). */
const TABBAR_GAP = 10;
/** .tabbar padding-top. */
const TABBAR_PAD_TOP = 20;
/** .tabbar bottom padding, above the safe-area inset. */
const TABBAR_PAD_BOTTOM = 16;
/** .tabbar__pill / .tabbar__plus height. */
const PILL_HEIGHT = 52;
const PLUS_SIZE = 56;
/** .tabbar__pill padding: 0 26px. */
const PILL_PAD_X = 26;
/** .tab — 44×40, radius 12. */
const TAB_W = 44;
const TAB_H = 40;
const TAB_RADIUS = 12;
/**
 * Extra touch area around .tab. The glyph itself stays 44×40, but a tap never
 * has to land on it: 12px of slop widens the target to 68×64 (the pill clips
 * it to 68×56 vertically), comfortably above the 56×56 minimum.
 */
const TAB_HIT_SLOP = 12;
/** .tab svg / .tabbar__plus svg — 28×28. */
const ICON_SIZE = 28;
/** :active → transform: scale(0.92) on the tabs and the add button. */
const PRESSED_SCALE = 0.92;

/** Detail screens: a short cross-fade, not a full-screen slide. */
const DETAIL_FADE_MS = 140;
/** Modal screen (the preview lightbox): fade + a 12px rise. */
const MODAL_RISE_MS = 180;
/** translateY the modal page starts from. */
const MODAL_RISE_PX = 12;
/** --ease-out, the curve the WebView uses for its list / sheet motion. */
const TRANSITION_EASE = Easing.bezier(0.22, 1, 0.36, 1);

/**
 * Tab switch (Rules, and a push back into the tab shell): a real slide, not a
 * cut.
 *
 * bottom-tabs only offers `animation: 'none' | 'fade' | 'shift'`, so the 24px
 * rise cannot be a native screen option — the Rules tab screen is wrapped in
 * <TabSlide /> instead, which replays the enter motion on every focus. The
 * Home route renders the pager, whose two pages slide between each other.
 */
const TAB_SLIDE_MS = 240;
/** The incoming page starts this far below its resting position. */
const TAB_SLIDE_PX = 24;
/** …at this opacity, so the swap reads as motion rather than a jump. */
const TAB_SLIDE_OPACITY = 0.6;
/** The curve the reference gesture settle uses (home.js / pools.js, 240ms). */
const TAB_SLIDE_EASE = Easing.out(Easing.cubic);

const TAB_ROUTES = ['Home', 'Pools', 'Rules'] as const;
type TabName = (typeof TAB_ROUTES)[number];

const TAB_META: Record<
  TabName,
  { icon: IconName; labelKey: string; addLabelKey: string }
> = {
  Home: { icon: 'album', labelKey: 'tabs.home', addLabelKey: 'tabs.importPhotos' },
  Pools: { icon: 'grid', labelKey: 'tabs.pools', addLabelKey: 'tabs.add' },
  Rules: { icon: 'rules', labelKey: 'tabs.rules', addLabelKey: 'tabs.newRule' },
};

/* -------------------------------------------------------------- transitions */

type TransitionVariant = 'fade' | 'rise';

type PageComponent = React.ComponentType<{}>;

/**
 * Mount animation for a stack screen. The navigator itself is configured with
 * `animation: 'none'`, so this is the whole transition: opacity 0 → 1 (and,
 * for the modal variant, translateY 12 → 0). Native driver only — no
 * reanimated, no worklets, nothing that can fail while the bridge boots.
 */
function PageTransition({
  variant,
  children,
}: {
  variant: TransitionVariant;
  children: React.ReactNode;
}) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const entering = Animated.timing(progress, {
      toValue: 1,
      duration: variant === 'rise' ? MODAL_RISE_MS : DETAIL_FADE_MS,
      easing: TRANSITION_EASE,
      useNativeDriver: true,
    });
    entering.start();
    return () => entering.stop();
  }, [progress, variant]);

  return (
    <Animated.View
      style={[
        styles.page,
        {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [variant === 'rise' ? MODAL_RISE_PX : 0, 0],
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

/**
 * Wraps a screen in its transition. Defined at module scope (and called at
 * module scope below) so the component identity is stable: a re-render of the
 * shell never remounts the current screen.
 */
function withPageTransition(Screen: PageComponent, variant: TransitionVariant): PageComponent {
  function Page() {
    return (
      <PageTransition variant={variant}>
        <Screen />
      </PageTransition>
    );
  }
  return Page;
}

/* Detail screens: the 140ms fade. */
const PoolPage = withPageTransition(PoolScreen, 'fade');
const AllPhotosPage = withPageTransition(AllPhotosScreen, 'fade');
const RulePage = withPageTransition(RuleScreen, 'fade');
const LogsPage = withPageTransition(LogsScreen, 'fade');
const SettingsPage = withPageTransition(SettingsScreen, 'fade');
const ParallaxPage = withPageTransition(ParallaxScreen, 'fade');
const PermissionsPage = withPageTransition(PermissionsScreen, 'fade');
const DiagnosticsPage = withPageTransition(DiagnosticsScreen, 'fade');
const LegalPage = withPageTransition(LegalScreen, 'fade');
/* The immersive preview is the lightbox screen: 180ms fade + 12px rise. */
const PreviewPage = withPageTransition(PreviewScreen, 'rise');

/* ------------------------------------------------------- tab transition */

/**
 * The enter half of a tab switch: the page starts 24px below its resting place
 * at 60% opacity and settles to translateY 0 / opacity 1 over 240ms
 * (Easing.out(Easing.cubic)).
 *
 * Why a focus-driven wrapper instead of a navigator option: bottom-tabs can
 * only cross-fade (`animation: 'fade'`) or nudge sideways (`'shift'`), neither
 * of which yields this vertical slide. Tab screens stay mounted once visited,
 * so the motion has to replay on every focus, not just on mount — which is
 * what `useIsFocused` gives us.
 *
 * Only Rules uses this wrapper now. Home ↔ Pools is the VerticalPager's own
 * 260ms translateY glide (the pages are two halves of one screen, so there is
 * no separate outgoing / incoming page to chain).
 */
function TabSlide({ children }: { children: React.ReactNode }) {
  const isFocused = useIsFocused();
  const progress = useRef(new Animated.Value(0)).current;
  /** True once the current focus has already played its enter animation. */
  const entered = useRef(false);

  useEffect(() => {
    if (!isFocused) {
      // Park the page at the entering pose while it is hidden, so the next
      // focus starts the slide from its first frame instead of snapping.
      entered.current = false;
      progress.setValue(0);
      return;
    }
    if (entered.current) return;
    entered.current = true;
    progress.setValue(0);
    const entering = Animated.timing(progress, {
      toValue: 1,
      duration: TAB_SLIDE_MS,
      easing: TAB_SLIDE_EASE,
      useNativeDriver: true,
    });
    entering.start();
    return () => entering.stop();
  }, [isFocused, progress]);

  return (
    <Animated.View
      style={[
        styles.page,
        {
          opacity: progress.interpolate({
            inputRange: [0, 1],
            outputRange: [TAB_SLIDE_OPACITY, 1],
          }),
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [TAB_SLIDE_PX, 0],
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

/**
 * Wraps a tab screen in the slide. Module scope, like withPageTransition, so
 * the component identity is stable and a shell re-render never remounts it.
 */
function withTabSlide(Screen: PageComponent): PageComponent {
  function Page() {
    return (
      <TabSlide>
        <Screen />
      </TabSlide>
    );
  }
  return Page;
}

/* Home and Pools are the two pages of one <VerticalPager />, not two tab
   screens (see Tabs below). Rules is still a tab route and keeps the enter
   motion, so a switch to / from it feels like the rest of the app. */
const RulesTab = withTabSlide(RulesScreen);

/* ---------------------------------------------------------------- tab bar */

type TabButtonProps = {
  name: TabName;
  /** Localized tab label; a prop so the memoised tab re-renders on a language change. */
  label: string;
  focused: boolean;
  /** Stable across renders so the memoised tabs stay put. */
  onSelect: (name: TabName) => void;
};

/**
 * One .tab. Memoised on primitives: switching tabs only re-renders the tab
 * that gained focus and the one that lost it.
 *
 * The tab itself never animates on focus — only the press does, through the
 * shared ScalePressable (0.92 spring + 10ms tick). No opacity, no pressed
 * background, no glyph pop: the tap is over before the eye can catch a
 * transition. `hitSlop` makes the 44×40 glyph forgiving without changing it.
 */
function TabButtonView({ name, label, focused, onSelect }: TabButtonProps) {
  const meta = TAB_META[name];
  const handlePress = useCallback(() => onSelect(name), [name, onSelect]);

  return (
    <ScalePressable
      style={styles.tab}
      onPress={handlePress}
      hitSlop={TAB_HIT_SLOP}
      pressedScale={PRESSED_SCALE}
      haptic
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: focused }}
    >
      <Icon name={meta.icon} size={ICON_SIZE} color={focused ? ICON_ACTIVE : ICON_INACTIVE} />
    </ScalePressable>
  );
}

const TabButton = React.memo(TabButtonView);

type TabBarProps = {
  activeTab: TabName | null;
  onSelect: (name: TabName) => void;
  onAdd: () => void;
  /**
   * Handles to the two boxes the coach marks point at. The bar is drawn here,
   * so it publishes its real geometry instead of mirroring it: `barRef` is the
   * pill + plus row (the guide's 底部导航 hole) and `plusRef` the add button
   * itself — the target of the album page's 新建专辑 mark and of the rules
   * page's 新建规则 mark. Both are measured with `measureInWindow` by the
   * shared coach store (see src/components/CoachMark.tsx); `plusRef` wraps the
   * 56 × 56 pressable in a box of exactly that size, so the hole lands on the
   * button and not on a padded container.
   */
  barRef?: CoachViewRef;
  plusRef?: CoachViewRef;
};

/**
 * Custom bar — no background of its own, it floats over the screens. Rendered
 * by the shell (after <BottomShade />), not by the tab navigator, so the scrim
 * can sit above the screens while the bar still sits above the scrim.
 */
function TabBar({ activeTab, onSelect, onAdd, barRef, plusRef }: TabBarProps) {
  const insets = useSafeAreaInsets();
  const t = useT();
  /** The plus does something different per tab, so its label says what. */
  const addLabel = activeTab ? t(TAB_META[activeTab].addLabelKey) : t('tabs.add');

  const handleSelect = useCallback(
    (name: TabName) => {
      // Never re-navigate the tab that is already showing: that is the only
      // thing that would make a tap feel like it did any work.
      if (name === activeTab) return;
      onSelect(name);
    },
    [activeTab, onSelect]
  );

  return (
    <View
      style={[styles.tabbar, { paddingBottom: insets.bottom + TABBAR_PAD_BOTTOM }]}
    >
      {/* The pill + plus row: exactly the 56-high band the 底部导航 mark lights,
          and the measure target for it (the row has no surface of its own). */}
      <View ref={barRef} collapsable={false} style={styles.barRow}>
        <View style={styles.pill} accessibilityRole="tablist">
          {TAB_ROUTES.map((name) => (
            <TabButton
              key={name}
              name={name}
              label={t(TAB_META[name].labelKey)}
              focused={name === activeTab}
              onSelect={handleSelect}
            />
          ))}
        </View>

        {/* The plus keeps its 56 × 56 box; the wrapper exists only so the coach
            store has something to measure (ScalePressable is not a forwardRef)
            and is sized to the button so the hole lands exactly on it. */}
        <View ref={plusRef} collapsable={false} style={styles.plusAnchor}>
          <ScalePressable
            style={styles.plus}
            onPress={onAdd}
            pressedScale={PRESSED_SCALE}
            haptic
            accessibilityRole="button"
            accessibilityLabel={addLabel}
          >
            <Icon name="add" size={ICON_SIZE} color={ICON_INACTIVE} />
          </ScalePressable>
        </View>
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------- tabs */

/**
 * The Home route renders the VerticalPager: Home and Pools are its two pages,
 * both mounted, and the shell's tab bar animates between them through
 * `goToPagerPage()` instead of navigating. Rules stays a normal tab screen
 * with the 240ms enter slide. The bar itself is drawn by the shell, so the
 * navigator renders no tab bar (`animation: 'none'` keeps the platform from
 * cutting in with its own cross-fade).
 */
const renderNoTabBar = () => null;

function Tabs() {
  /**
   * True while the pager holds the pages' scrollers. It changes twice per
   * gesture (hold / release), so the pages re-render twice, not per frame.
   */
  const [pagerDragging, setPagerDragging] = useState(false);
  /**
   * Latest scroll offset of the Pools grid, shared by reference between the
   * pager and the screen: the grid writes it on scroll, the pager reads it to
   * decide whether a downward drag is the grid's or the page's.
   */
  const poolsScroll = useRef(0);

  return (
    <Tab.Navigator
      tabBar={renderNoTabBar}
      screenOptions={{ headerShown: false, animation: 'none' }}
    >
      <Tab.Screen name="Home">
        {() => (
          <TabSlide>
            <VerticalPager
              onDragStateChange={setPagerDragging}
              pageOneScrollRef={poolsScroll}
            >
              <HomeScreen isPagerDragging={pagerDragging} />
              <PoolsScreen
                isPagerDragging={pagerDragging}
                pagerScrollRef={poolsScroll}
              />
            </VerticalPager>
          </TabSlide>
        )}
      </Tab.Screen>
      <Tab.Screen name="Rules" component={RulesTab} />
    </Tab.Navigator>
  );
}

/* ------------------------------------------------- first run + coach marks */

/**
 * `wallflow:onboarded` — '1' once 开始使用 has been pressed. The shell reads it
 * before the navigator mounts, so the guide is either the first screen of the
 * install or is never in the tree at all.
 */
const ONBOARDED_KEY = 'wallflow:onboarded';

/**
 * The Home screen's column, mirrored for the carousel coach mark's rect. It is
 * deliberately the same set of numbers as src/screens/HomeScreen.tsx (TopBar 52,
 * `.home` gap 12, `.current-card` 132, the 92 − 12 bottom clearance): the shell
 * cannot measure inside a screen, and a mark that pointed at the wrong band
 * would be worse than no mark at all.
 */
const HOME_TOPBAR_H = 52;
const HOME_GAP = 12;
const HOME_CARD_H = 132;
/** `.home { padding-bottom: 92 }` minus the 12px the card hangs above it. */
const HOME_BOTTOM_CLEARANCE = 92 - 12;
/**
 * Never light a strip thinner than this, whatever the window height says. The
 * mark's width is not a token: the centred carousel slide is the current-status
 * card itself (screen − 34, the two 17px gutters), so it is derived from the
 * window exactly like the card below it.
 */
const CAROUSEL_MIN_H = 160;

/**
 * The box the carousel mark lights, in window coordinates.
 *
 * The strip is the screen's one `flex: 1` child, so its own box is exactly what
 * is left between the header and the current card:
 *
 *   top     safe-top + TopBar (52) + the column's 12px gap
 *   bottom  window − (bottom clearance + safe-bottom) − card (132) − 12px gap
 *
 * Horizontally it is the centred slide — the current card's width, screen − 34,
 * on the 17px gutters — so the spotlight sits under the crosshair the carousel
 * snaps to and lines up with the status card below it.
 */
function carouselCoachRect(
  width: number,
  height: number,
  safeTop: number,
  safeBottom: number
): CoachRect {
  const top = safeTop + HOME_TOPBAR_H + HOME_GAP;
  const bottom =
    height - (HOME_BOTTOM_CLEARANCE + safeBottom) - HOME_CARD_H - HOME_GAP;
  const slideWidth = width - space.gutter * 2;
  return {
    x: (width - slideWidth) / 2,
    y: top,
    width: slideWidth,
    height: Math.max(CAROUSEL_MIN_H, bottom - top),
  };
}

/**
 * The box the second Home mark lights: `.current-card` itself. It is the last
 * child of the `.home` column, so its box is the bottom clearance up from the
 * safe edge, 132 tall, on the 17px gutter — the same numbers HomeScreen lays
 * out (see its CARD_H / BOTTOM_CLEARANCE / BOTTOM_OFFSET tokens).
 */
function currentCardCoachRect(
  width: number,
  height: number,
  safeBottom: number
): CoachRect {
  return {
    x: space.gutter,
    y: height - (HOME_BOTTOM_CLEARANCE + safeBottom) - HOME_CARD_H,
    width: width - space.gutter * 2,
    height: HOME_CARD_H,
  };
}

/* ------------------------------------------------------------------- shell */

type ShellProps = {
  /** True on a fresh install: the navigator opens on the guide, not the tabs. */
  firstRun: boolean;
};

function Shell({ firstRun }: ShellProps) {
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  const [activeRoute, setActiveRoute] = useState<string>('Home');
  /** The AddSheet (专辑's "+"): 从相册导入 / 新建专辑. */
  const [addOpen, setAddOpen] = useState(false);
  /** The new-rule editor (规则's "+"): RuleEditorSheet with no rule. */
  const [ruleEditorOpen, setRuleEditorOpen] = useState(false);
  const createPool = useStore((state) => state.createPool);
  /** The page the pager is showing — it owns Home ↔ Pools, not the navigator. */
  const pagerPage = usePagerPage();
  /**
   * True once the navigator has reported a route at least once. The coach marks
   * wait for it: `activeRoute` starts as 'Home' so the very first frames of a
   * fresh install would otherwise light the carousel on top of the guide.
   */
  const [routeKnown, setRouteKnown] = useState(false);
  /**
   * Handles to the bar's two coach targets. The bar is drawn by this file, so
   * its boxes are measured rather than mirrored (see the coach section below).
   */
  const tabBarRef = useRef<React.ComponentRef<typeof View>>(null);
  const tabPlusRef = useRef<React.ComponentRef<typeof View>>(null);
  /**
   * The system picker is native and modal. While it is up, another tap on the
   * bar's "+" must not queue a second launch, so 首页's direct import holds
   * this for the whole trip.
   */
  const importingRef = useRef(false);

  /** The focused route, including nested tab routes (Home / Pools / Rules). */
  const syncRoute = useCallback(() => {
    const route = navigationRef.getCurrentRoute();
    if (!route) return;
    setRouteKnown(true);
    // A bare 'Tabs' means the nested tab state is not available yet; keep the
    // last known tab instead of hiding the bar on startup.
    const name: string = route.name;
    if (name !== 'Tabs') setActiveRoute(name);
  }, []);

  /**
   * The bar lists three tabs but the navigator has two routes. Home and Pools
   * are the two pages of one VerticalPager, so a tap is handed to the mounted
   * pager — `goToPagerPage()` — which commits the page and glides: one 260ms
   * translateY, the same commit a released drag runs, and the one place the
   * commit's `swipe()` tick is fired. Nothing below navigates to a "Pools"
   * route, because there is none: a screen change (or a remount of the Home
   * route) would re-seat the pager on the target page and cut the motion the
   * haptic belongs to. The Home route is brought forward first only when the
   * tap arrives from Rules, so the glide plays on a visible pager instead of
   * behind the Rules tab; when Home is already the current tab that navigate is
   * a no-op.
   *
   * Rules stays a real tab route and keeps its own enter slide.
   */
  const selectTab = useCallback((name: TabName) => {
    if (!navigationRef.isReady()) return;

    if (name === 'Rules') {
      setActiveRoute('Rules');
      navigationRef.navigate('Tabs', { screen: 'Rules' });
      return;
    }

    // The page the tap means: Home is page 0, Pools is page 1 of the pager.
    const page: PagerPage = name === 'Pools' ? 1 : 0;

    setActiveRoute('Home');
    navigationRef.navigate('Tabs', { screen: 'Home' });
    goToPagerPage(page);
  }, []);

  /** The AddSheet's own dismissal. */
  const closeAdd = useCallback(() => setAddOpen(false), []);
  /** The new-rule editor's dismissal (called once its close motion ends). */
  const closeRuleEditor = useCallback(() => setRuleEditorOpen(false), []);

  const handleCreatePool = useCallback(
    (name: string) => {
      const pool = createPool(name);
      if (navigationRef.isReady()) {
        navigationRef.navigate('Pool', { poolId: pool.id });
      }
    },
    [createPool]
  );

  /** Web import lands on #/library; here the library showcase is pager page 0. */
  const handleImported = useCallback(() => {
    if (navigationRef.isReady()) {
      goToPagerPage(0);
      setActiveRoute('Home');
      navigationRef.navigate('Tabs', { screen: 'Home' });
    }
  }, []);

  /**
   * The bar's highlight. `Home` is the tab route that hosts BOTH pager pages,
   * so on that route the pager's committed page decides whether Home or Pools
   * is current. Detail screens (Pool, Preview, …) have no tab at all.
   */
  const activeTab: TabName | null =
    activeRoute === 'Home'
      ? pagerPage === 1
        ? 'Pools'
        : 'Home'
      : activeRoute === 'Rules'
        ? 'Rules'
        : null;

  /**
   * 首页's "+" imports straight from the system gallery: no sheet, because the
   * library is exactly where the photos are going. The picker's assets become
   * wallpaper records and join 首页's carousel (services/importer), which is
   * the same write the AddSheet's 从相册导入 row performs — just without a menu
   * standing in front of a system dialog the user is about to see anyway.
   *
   * A dismissed picker is silent (the user changed their mind); a failed one
   * is only logged, because there is nothing on Home to report it on and the
   * add sheet's status line would need a sheet we deliberately skipped.
   */
  const importFromHome = useCallback(async () => {
    if (importingRef.current) return;
    importingRef.current = true;
    try {
      const result = await importImages('');
      if (result.cancelled) return;
      if (result.imported > 0) handleImported();
    } catch (error) {
      console.warn('[wallflow] import failed', error);
    } finally {
      importingRef.current = false;
    }
  }, [handleImported]);

  /**
   * The bottom bar's "+" does what the current tab means by adding something:
   *
   *   首页    open the system picker immediately (import to the library)
   *   专辑    the AddSheet: 从相册导入 / 新建专辑
   *   规则    the new-rule editor, directly (RuleEditorSheet with no rule)
   *
   * The button is one physical control, so the behaviour is decided here rather
   * than duplicated in each screen; the bar only exists on the three tabs, so
   * `activeTab` is never null when this runs.
   */
  const handleAdd = useCallback(async () => {
    if (activeTab === 'Home') {
      await importFromHome();
      return;
    }
    if (activeTab === 'Rules') {
      setRuleEditorOpen(true);
      return;
    }
    if (activeTab === 'Pools') setAddOpen(true);
  }, [activeTab, importFromHome]);

  /**
   * Android hardware back on the Pools page returns to Home, exactly as it
   * walked back from the old Pools tab. Pools is not a route any more, so the
   * navigator cannot do this itself — but the pager can play the same 260ms
   * glide. Only while the tab shell is the focused route: a detail screen on
   * top keeps its own back, and an open sheet is a Modal with its own handler.
   */
  useEffect(() => {
    if (activeRoute !== 'Home' || pagerPage !== 1) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goToPagerPage(0);
      return true;
    });
    return () => subscription.remove();
  }, [activeRoute, pagerPage]);
  /**
   * The preview is a lightbox: it publishes "immersive" from its focus effect
   * (see the store in src/screens/PreviewScreen.tsx) so the shell drops the
   * bottom scrim and the bar for as long as the preview is focused, whatever
   * the route state says. Cleared again on blur.
   */
  const immersive = usePreviewImmersive();
  /** .device:not(.has-tabbar): the bar only exists on the three tab screens. */
  const showTabBar = activeTab !== null && !immersive;

  /* --------------------------------------------------------- coach marks */

  /**
   * The three Home marks' boxes, in window coordinates. Derived from the window
   * and the safe area, so a resize or an inset change re-derives them instead
   * of leaving a stale hole. The bar's own marks are measured instead (refs
   * above): the pill row and the plus are real views, and the store measures
   * them with `measureInWindow`.
   */
  const carouselRect = useMemo(
    () => carouselCoachRect(windowWidth, windowHeight, insets.top, insets.bottom),
    [insets.bottom, insets.top, windowHeight, windowWidth]
  );
  const currentCardRect = useMemo(
    () => currentCardCoachRect(windowWidth, windowHeight, insets.bottom),
    [insets.bottom, windowHeight, windowWidth]
  );

  /**
   * Any shell-owned sheet covers the bar while it is up, so no mark may point
   * through it. Both sheets close before the next render, so this is one flag.
   */
  const sheetOpen = addOpen || ruleEditorOpen;

  /**
   * The guide runs one mark at a time and only while its target is really on
   * screen, so every registration below carries its own visibility gate:
   *
   *   Home marks   the Home page of the pager is the current tab, no sheet
   *   bottom bar   the bar is drawn at all (it hides on detail screens and on
   *                the preview lightbox) and no sheet covers it
   *   pools.new    the album page (pager page 1) is the current tab
   *   rules.add    the rules tab is the current tab
   *
   * `pools.new` and `rules.add` both point at the SAME plus button — it is one
   * control whose job changes with the tab — and both are measured from that
   * real 56 × 56 view (`tabPlusRef`), never from a mirrored rect, so the hole
   * lands on the button the copy tells the user to tap.
   *
   * `useCoach` ANDs each of those with the store's own progress: a mark already
   * shown, or the whole guide skipped, never registers again.
   */
  const homeVisible =
    routeKnown && activeTab === 'Home' && showTabBar && !sheetOpen;
  const poolsVisible =
    routeKnown && activeTab === 'Pools' && showTabBar && !sheetOpen;
  const rulesVisible =
    routeKnown && activeTab === 'Rules' && showTabBar && !sheetOpen;

  useCoach('home.carousel', carouselRect, homeVisible);
  useCoach('home.card', currentCardRect, homeVisible);
  useCoach('home.tabbar', tabBarRef, routeKnown && showTabBar && !sheetOpen);
  useCoach('pools.new', tabPlusRef, poolsVisible);
  useCoach('rules.add', tabPlusRef, rulesVisible);

  /**
   * The one mark the shell paints, chosen by the shared store from every
   * screen's published targets (src/components/CoachMark.tsx). Screens never
   * render a mark themselves: an overlay inside a screen would be clipped by
   * the VerticalPager and would sit under this shell's bar and scrim.
   */
  const coach = useCoachMark();
  /** 下一步 — this mark is done, the next pending one takes over. */
  const handleCoachNext = useCallback(() => {
    if (coach) advanceCoach(coach.key);
  }, [coach]);
  /** 跳过 — dismiss the whole guide, not just the mark on screen. */
  const handleCoachSkip = useCallback(() => skipCoach(), []);

  /**
   * 开始使用: persist `wallflow:onboarded` and swap the guide for the tabs in
   * one go. The write is fire-and-forget — entering the app must not wait on
   * the disk — and a failure only means the guide shows again next launch.
   */
  const finishFirstRun = useCallback(
    (navigation: NativeStackNavigationProp<RootStackParamList, 'Onboarding'>) => {
      AsyncStorage.setItem(ONBOARDED_KEY, '1').catch(() => {
        /* storage unavailable — the app still opens */
      });
      navigation.replace('Tabs');
    },
    []
  );

  return (
    <View style={styles.shell}>
      <NavigationContainer
        ref={navigationRef}
        theme={navTheme}
        onReady={syncRoute}
        onStateChange={syncRoute}
      >
        <Stack.Navigator
          initialRouteName={firstRun ? 'Onboarding' : 'Tabs'}
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.bg },
            // The JS wrapper above owns the enter motion (140ms fade for
            // detail screens, 180ms fade + 12px rise for the preview modal).
            animation: 'none',
          }}
        >
          {/* First run: the guide is the only route a fresh install opens on.
              开始使用 writes `wallflow:onboarded` and replaces it with the tabs,
              so it is never reachable again — it is not a screen the app
              navigates to, and the shell's bar stays hidden on it because it is
              not a tab route. */}
          <Stack.Screen name="Onboarding">
            {(props: {
              navigation: NativeStackNavigationProp<RootStackParamList, 'Onboarding'>;
            }) => (
              <OnboardingScreen onFinish={() => finishFirstRun(props.navigation)} />
            )}
          </Stack.Screen>
          {/* The tab group is not animated here: Home ↔ Pools is the
              VerticalPager's own 260ms translateY glide (both pages live in
              this one route), and a stack push into Tabs (from a detail
              screen) only needs the page to appear, not to re-slide the whole
              tab shell. */}
          <Stack.Screen name="Tabs" component={Tabs} />
          <Stack.Screen name="Pool" component={PoolPage} />
          <Stack.Screen name="AllPhotos" component={AllPhotosPage} />
          <Stack.Screen
            name="Preview"
            component={PreviewPage}
            // Lightbox: keep the underlying screen visible while Preview fades
            // in from 12px below.
            options={{ presentation: 'transparentModal' }}
          />
          <Stack.Screen name="Rule" component={RulePage} />
          <Stack.Screen name="Logs" component={LogsPage} />
          <Stack.Screen name="Settings" component={SettingsPage} />
          <Stack.Screen name="Parallax" component={ParallaxPage} />
          <Stack.Screen name="Permissions" component={PermissionsPage} />
          <Stack.Screen name="Diagnostics" component={DiagnosticsPage} />
          <Stack.Screen name="Legal" component={LegalPage} />
        </Stack.Navigator>
      </NavigationContainer>

      {/* Above every screen, below the bar — the bottom scrim (z 40) only.
          The top ramp is per screen now (TopBar), not a shell overlay, so the
          preview has no shell gradient to hide; it does hide this scrim and
          the bar through the immersive flag. The guide has no scrim either: it
          is a full-bleed first screen, and a ramp would darken its own footer
          button. */}
      <BottomShade visible={!immersive && activeRoute !== 'Onboarding'} />

      {showTabBar ? (
        <TabBar
          activeTab={activeTab}
          onSelect={selectTab}
          onAdd={handleAdd}
          barRef={tabBarRef}
          plusRef={tabPlusRef}
        />
      ) : null}

      {/* The AddSheet — 专辑's "+": import from the gallery / create an album. */}
      <AddSheet
        visible={addOpen}
        onClose={closeAdd}
        onCreatePool={handleCreatePool}
        onImported={handleImported}
      />

      {/* The new-rule editor — 规则's "+": no `rule`, so the sheet is a blank
          create form. Saving writes through the store's addRule action and the
          rules tab (already mounted under it) picks the new card up on its own.
          This replaces the rules screen's own top-right "+": one add control,
          rendered by the shell, behaves the same on every tab. */}
      <RuleEditorSheet visible={ruleEditorOpen} onClose={closeRuleEditor} />

      {/* The coach mark sits above everything (z 60) — the scrim, the bar and
          the screens included — because the mark owns the screen while it is
          up. `key` remounts the component when the store hands over a new
          target, so the 180ms fade + scale replays for the next mark instead of
          the tooltip sliding to its new place. */}
      {coach ? (
        <CoachMark
          key={coach.key}
          rect={coach.rect}
          title={coach.title}
          text={coach.text}
          onNext={handleCoachNext}
          onSkip={handleCoachSkip}
        />
      ) : null}
    </View>
  );
}

/** How long the first-run flag read may take before the app opens normally. */
const ONBOARDING_READ_TIMEOUT_MS = 600;

export default function App() {
  useEffect(() => startScheduler(), []);

  /**
   * 'loading' → the flag is still being read (one AsyncStorage round trip, a
   * frame or two — the background is all that is painted); 'onboarding' → a
   * fresh install, the guide is the initial route; 'ready' → the tab shell.
   *
   * The flag is read BEFORE the navigator mounts: `initialRouteName` is only
   * consulted on first mount, so deciding it later would mean a visible flash
   * of the guide (or of the tabs) at every launch.
   */
  const [phase, setPhase] = useState<'loading' | 'onboarding' | 'ready'>('loading');

  useEffect(() => {
    let alive = true;
    /**
     * The first answer wins: once the shell has mounted, its navigator has
     * already read `initialRouteName`, so a late storage reply (the read and the
     * timeout below can race) must not flip the phase underneath it.
     */
    let settled = false;
    const settle = (next: 'onboarding' | 'ready') => {
      if (!alive || settled) return;
      settled = true;
      setPhase(next);
    };
    // A hung storage read must not hold the app on a black screen: after this
    // long the guide is assumed done and the tabs open — the stored flag (if
    // any) is unchanged, so the next launch gets it right.
    const fallback = setTimeout(() => settle('ready'), ONBOARDING_READ_TIMEOUT_MS);

    AsyncStorage.getItem(ONBOARDED_KEY)
      .then((raw) => settle(raw === '1' ? 'ready' : 'onboarding'))
      .catch(() => settle('onboarding'));

    return () => {
      alive = false;
      clearTimeout(fallback);
    };
  }, []);

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      {phase === 'loading' ? (
        <View style={styles.shell} />
      ) : (
        <Shell firstRun={phase === 'onboarding'} />
      )}
    </SafeAreaProvider>
  );
}

/* ----------------------------------------------------------------- styles */
/* One StyleSheet created once at module scope. The render path only builds
   the safe-area padding override — no reusable style object or handler is
   recreated. */

const styles = StyleSheet.create({
  shell: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  page: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  /* The bar is a full-width row with the 20/16 vertical padding; the pill +
     plus row inside it is the coach mark's 56-high band. */
  tabbar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 50,
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: TABBAR_PAD_TOP,
    paddingHorizontal: space.gutter,
  },
  barRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: TABBAR_GAP,
  },
  pill: {
    flex: 1,
    height: PILL_HEIGHT,
    borderRadius: TABBAR_RADIUS,
    backgroundColor: TABBAR_SURFACE,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: PILL_PAD_X,
    /* drop shadow — the CSS `0 12px 30px rgba(0, 0, 0, .35)`, no border */
    ...TABBAR_SHADOW,
  },
  tab: {
    width: TAB_W,
    height: TAB_H,
    borderRadius: TAB_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * The measure box around the plus: exactly the 56 × 56 button, no padding, so
   * the coach marks that point at this control get the button's own box and the
   * spotlight hole lands on it.
   */
  plusAnchor: {
    width: PLUS_SIZE,
    height: PLUS_SIZE,
  },
  plus: {
    width: PLUS_SIZE,
    height: PLUS_SIZE,
    borderRadius: TABBAR_RADIUS,
    backgroundColor: TABBAR_SURFACE,
    alignItems: 'center',
    justifyContent: 'center',
    /* same surface, same shadow, no border */
    ...TABBAR_SHADOW,
  },
});
