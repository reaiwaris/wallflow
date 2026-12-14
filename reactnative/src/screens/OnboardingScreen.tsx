/**
 * OnboardingScreen — 新手引导, the five-page first-run guide.
 *
 * WHAT IT IS
 *
 *   brand      the WallFlow mark + wordmark, centred in a 52pt header that owns
 *              the status-bar inset (no TopBar: there is nothing to go back to)
 *   pages      one horizontal, paging FlatList:
 *                导入 → 专辑 → 规则 → 动态壁纸 → 权限
 *              Each page is the same block: a brand-coloured illustration (an
 *              accent radial-gradient halo with an accent icon in a tinted
 *              disc), a 24/700 title, a 14/--text-2 body. The last page carries
 *              去配置, the one forward action of the guide (it opens the real
 *              Permissions screen, not a sheet).
 *   dots       one 6px dot per page; the current page is --accent
 *   primary    one 48-high --accent plate: 下一步 on pages 1–4, 开始使用 on 5
 *
 * WHY A PAGER AND NOT FIVE VIEWS. Swiping is the gesture the rest of the app is
 * built around (the carousel, the vertical pager between Home and Pools), so the
 * guide is a real paging list — `pagingEnabled` on a horizontal FlatList — and
 * the 下一步 plate simply asks the same list to advance. `getItemLayout` gives
 * the list exact page geometry, so a programmatic `scrollToIndex` lands dead on
 * the page instead of measuring its way there.
 *
 * THE ILLUSTRATION IS DRAWN, NOT SHIPPED. It is one react-native-svg radial
 * gradient in --accent (a soft 148pt halo) with the same accent used for a
 * tinted core disc and the MingCute glyph inside it — so every page reads as
 * brand-coloured at any density and the guide adds nothing to the bundle. The
 * glyph is the one the rest of the app already uses for that idea
 * (image / album / rules / sparkles / shield), and it is tinted with the accent
 * rather than white so it keeps the page's brand colour.
 *
 * OWNERSHIP. The screen reports 开始使用 through `onFinish`; it never writes
 * AsyncStorage and never replaces a route itself — the shell (App.tsx) owns the
 * `wallflow:onboarded` flag and the swap into the app. 去配置 is the one
 * navigation this screen performs on its own, because it must land on the very
 * page the settings row opens (push it, so Back returns to the guide).
 */
import React, { useCallback, useRef, useState } from 'react';
import {
  FlatList,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Svg, { Circle, Defs, RadialGradient, Rect, Stop } from 'react-native-svg';

import { Icon, type IconName } from '../components/Icon';
import ScalePressable from '../components/Pressable/ScalePressable';
import { colors, radius, space } from '../theme';
import { useT } from '../i18n';
import type { RootStackParamList } from '../../App';

/** The page gutter: the pager's copy column, wider than the app's 17 because
 *  these are the only few lines the page will ever show. */
const PAGE_GUTTER = 32;
/** The footer keeps the app's own gutter, so the plate lines up with every
 *  other primary button in the product. */
const GUTTER = space.gutter; // 17
/** The primary plate — the same 48 as 一键授权 on the permissions page. */
const PRIMARY_H = 48;
/** The guide's only secondary plate (去配置), on the permissions page. */
const SECONDARY_H = 44;
/** 下一步 / 开始使用 sit this far above the gesture edge. */
const FOOTER_GAP = 24;

/** The dots: 6px, 8 apart. */
const DOT_SIZE = 6;
const DOT_GAP = 8;

/** The brand mark's own 16 × 24 box, drawn 1.75× so it reads at the top of a
 *  first-run page (28 × 42). */
const BRAND_W = 16;
const BRAND_H = 24;
const BRAND_SCALE = 1.75;

/** The illustration block: a 148pt accent halo with a 96pt tinted core disc. */
const ILLUS_SIZE = 148;
const ILLUS_CORE = 96;
/** The MingCute glyph inside the core disc. */
const ILLUS_ICON = 42;
/** Halo → title. */
const ILLUS_GAP = 28;

/** The accent, spelled out where the gradient stops need an alpha channel. */
const ACCENT = colors.accent; // #FF0068

/* ------------------------------------------------------------------- pages */

type GuidePage = {
  readonly key: 'import' | 'albums' | 'rules' | 'live' | 'permissions';
  readonly title: string;
  readonly text: string;
  /** The glyph the rest of the app uses for this idea. */
  readonly icon: IconName;
};

/**
 * The five pages. The copy names exactly what each part of the product does —
 * the eight triggers are the ones the rule editor offers (每天 / 间隔 / 亮屏 /
 * 星期 / 电量 / Wi-Fi / 解锁 / 日出日落, see components/RuleEditorSheet.tsx),
 * and the three permission switches are the ones PermissionsScreen opens.
 */
const PAGES: readonly GuidePage[] = [
  {
    key: 'import',
    title: 'onboarding.pages.import.title',
    text: 'onboarding.pages.import.text',
    icon: 'image',
  },
  {
    key: 'albums',
    title: 'onboarding.pages.albums.title',
    text: 'onboarding.pages.albums.text',
    icon: 'album',
  },
  {
    key: 'rules',
    title: 'onboarding.pages.rules.title',
    text: 'onboarding.pages.rules.text',
    icon: 'rules',
  },
  {
    key: 'live',
    title: 'onboarding.pages.live.title',
    text: 'onboarding.pages.live.text',
    icon: 'sparkles',
  },
  {
    key: 'permissions',
    title: 'onboarding.pages.permissions.title',
    text: 'onboarding.pages.permissions.text',
    icon: 'shield',
  },
];

/** The last page's index — every label and the pager's end hinge on it. */
const LAST_PAGE = PAGES.length - 1;

/** Hoisted so the FlatList never sees a fresh key / layout callback. */
const keyExtractor = (page: GuidePage) => page.key;

/**
 * The brand mark: the same 16 × 24 geometry the Home header draws (three white
 * rounded bars and the accent tail), scaled up for the first screen.
 */
function BrandMark() {
  return (
    <Svg
      width={BRAND_W * BRAND_SCALE}
      height={BRAND_H * BRAND_SCALE}
      viewBox={`0 0 ${BRAND_W} ${BRAND_H}`}
      fill="none"
    >
      <Rect width={16} height={5} rx={2} fill={colors.text} />
      <Rect y={10} width={16} height={5} rx={2} fill={colors.text} />
      <Rect width={5} height={24} rx={2} fill={colors.text} />
      <Rect x={7} y={19} width={9} height={5} rx={2} fill={ACCENT} />
    </Svg>
  );
}

/**
 * The illustration block: one accent radial gradient (a halo that fades to
 * nothing at the edge), a tinted core disc with an accent hairline, and the
 * page's glyph in the middle, tinted with the same accent.
 *
 * The gradient id is derived from the page key: the pager keeps every page
 * mounted, so all five `<Svg>` roots are in the tree at once and each needs its
 * own `url(#…)` target.
 */
const Illustration = React.memo(function IllustrationView({
  pageKey,
  icon,
}: {
  pageKey: GuidePage['key'];
  icon: IconName;
}) {
  const half = ILLUS_SIZE / 2;
  const gradientId = `wfOnboarding-${pageKey}`;

  return (
    <View
      style={styles.illustration}
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={ILLUS_SIZE} height={ILLUS_SIZE}>
        <Defs>
          <RadialGradient id={gradientId} cx="50%" cy="46%" r="60%">
            <Stop offset="0%" stopColor={ACCENT} stopOpacity={0.46} />
            <Stop offset="55%" stopColor={ACCENT} stopOpacity={0.18} />
            <Stop offset="100%" stopColor={ACCENT} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Circle cx={half} cy={half} r={half} fill={`url(#${gradientId})`} />
        <Circle
          cx={half}
          cy={half}
          r={ILLUS_CORE / 2}
          fill="rgba(255, 0, 104, 0.12)"
          stroke="rgba(255, 0, 104, 0.32)"
          strokeWidth={1}
        />
      </Svg>

      <View style={styles.illustrationCore}>
        <Icon name={icon} size={ILLUS_ICON} color={ACCENT} />
      </View>
    </View>
  );
});

export type OnboardingScreenProps = {
  /** 开始使用 — the shell persists the flag and swaps in the app. */
  onFinish: () => void;
};

export default function OnboardingScreen({ onFinish }: OnboardingScreenProps) {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const t = useT();

  /** The page the dots and the primary label are showing. */
  const [page, setPage] = useState(0);
  /**
   * Mirror of `page` for the press handler: the handler is memoised on
   * `onFinish`, so it must read the live index from a ref, not a captured
   * render value.
   */
  const pageRef = useRef(0);

  const listRef = useRef<FlatList<GuidePage>>(null);

  /**
   * The pager writes the page as it moves — `onScroll` (not just
   * `onMomentumScrollEnd`) so the dots follow the finger, and the ref guard
   * keeps a 60fps scroll event from re-rendering on every frame.
   */
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = Math.min(
        LAST_PAGE,
        Math.max(0, Math.round(event.nativeEvent.contentOffset.x / width))
      );
      if (next === pageRef.current) return;
      pageRef.current = next;
      setPage(next);
    },
    [width]
  );

  /** Exact page geometry, so `scrollToIndex` never has to measure. */
  const getItemLayout = useCallback(
    (_data: ArrayLike<GuidePage> | null | undefined, index: number) => ({
      length: width,
      offset: width * index,
      index,
    }),
    [width]
  );

  /** 下一步 advances the pager; 开始使用 (the last page) hands over to the shell. */
  const handlePrimary = useCallback(() => {
    if (pageRef.current >= LAST_PAGE) {
      onFinish();
      return;
    }
    listRef.current?.scrollToIndex({
      index: pageRef.current + 1,
      animated: true,
    });
  }, [onFinish]);

  /** 去配置 opens the real permissions page; Back returns to this guide. */
  const openPermissions = useCallback(
    () => navigation.navigate('Permissions'),
    [navigation]
  );

  const renderPage = useCallback(
    ({ item }: ListRenderItemInfo<GuidePage>) => (
      <View style={[styles.page, { width }]}>
        <Illustration pageKey={item.key} icon={item.icon} />

        <Text style={styles.pageTitle}>{t(item.title)}</Text>
        <Text style={styles.pageText}>{t(item.text)}</Text>

        {item.key === 'permissions' ? (
          <ScalePressable
            style={styles.secondary}
            onPress={openPermissions}
            pressedScale={0.98}
            haptic
            accessibilityRole="button"
            accessibilityLabel={t('onboarding.configure')}
            accessibilityHint={t('onboarding.configureHint')}
          >
            <Text style={styles.secondaryLabel}>{t('onboarding.configure')}</Text>
          </ScalePressable>
        ) : null}
      </View>
    ),
    [openPermissions, t, width]
  );

  const isLast = page === LAST_PAGE;
  const primaryLabel = isLast ? t('onboarding.start') : t('onboarding.next');

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.brandBar}>
        <BrandMark />
        <Text style={styles.wordmark}>WallFlow</Text>
      </View>

      <FlatList<GuidePage>
        ref={listRef}
        style={styles.pager}
        data={PAGES}
        horizontal
        pagingEnabled
        bounces={false}
        showsHorizontalScrollIndicator={false}
        keyExtractor={keyExtractor}
        renderItem={renderPage}
        getItemLayout={getItemLayout}
        // A horizontal list does not hand its height to the pages by itself:
        // the track is pinned to the pager's full height and the pages stretch
        // to it, so `justifyContent: center` centres the block in the space
        // between the brand header and the footer. (The Home carousel pins its
        // own track the same way.)
        contentContainerStyle={styles.track}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        // The pages never re-order and never grow: render all five up front so
        // a swipe is a scroll, not a mount.
        initialNumToRender={PAGES.length}
        windowSize={PAGES.length}
        accessibilityLabel={t('onboarding.guideA11y')}
      />

      <View
        style={[
          styles.footer,
          { paddingBottom: insets.bottom + FOOTER_GAP },
        ]}
      >
        <View
          style={styles.dots}
          accessibilityRole="tablist"
          accessibilityLabel={t('onboarding.pageA11y', {
            current: page + 1,
            total: PAGES.length,
          })}
        >
          {PAGES.map((item, index) => (
            <View
              key={item.key}
              style={[styles.dot, index === page ? styles.dotActive : null]}
            />
          ))}
        </View>

        <ScalePressable
          style={styles.primary}
          onPress={handlePrimary}
          pressedScale={0.98}
          haptic
          accessibilityRole="button"
          accessibilityLabel={primaryLabel}
        >
          <Text style={styles.primaryLabel} numberOfLines={1}>
            {primaryLabel}
          </Text>
        </ScalePressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* The brand header: the same 52pt rhythm as TopBar, so the guide shares the
     app's header height even though it has no bar of its own. */
  brandBar: {
    height: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  wordmark: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },

  pager: { flex: 1 },
  /** The pages stretch to the pager's full height (see the FlatList above). */
  track: { height: '100%', alignItems: 'stretch' },
  page: {
    height: '100%',
    justifyContent: 'center',
    paddingHorizontal: PAGE_GUTTER,
  },

  /* The illustration: the halo and the core disc are drawn by the SVG, the
     glyph sits in an overlay so it does not have to live inside the svg. */
  illustration: {
    width: ILLUS_SIZE,
    height: ILLUS_SIZE,
    alignSelf: 'center',
    marginBottom: ILLUS_GAP,
  },
  illustrationCore: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },

  pageTitle: {
    color: colors.text,
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.4,
    lineHeight: 30,
  },
  pageText: {
    marginTop: 12,
    color: colors.text2,
    fontSize: 14,
    lineHeight: 22,
  },

  /* 去配置 — the quiet plate on the permissions page. It sits under the copy,
     never next to the primary: the guide's main action is still 开始使用. */
  secondary: {
    marginTop: 20,
    height: SECONDARY_H,
    paddingHorizontal: 18,
    alignSelf: 'flex-start',
    borderRadius: radius.md,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryLabel: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },

  /* Dots + the primary plate; the gutter is the app's own, so the plate lines
     up with every other primary button. */
  footer: {
    paddingHorizontal: GUTTER,
    paddingTop: 18,
    gap: 18,
  },
  dots: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: DOT_GAP,
  },
  dot: {
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
    backgroundColor: colors.surface3,
  },
  dotActive: { backgroundColor: ACCENT },

  primary: {
    height: PRIMARY_H,
    borderRadius: radius.md,
    backgroundColor: ACCENT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryLabel: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
});
