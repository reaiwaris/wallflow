/**
 * 专辑列表 — port of src/views/pools.js and the favourites / album cascade in
 * styles/screens.css (the last rules in that file win):
 *
 *   .topbar--brand     52 high, content flush with the 17px gutters
 *   .brand             26 × 34, no horizontal padding (ink starts at 17)
 *   .icon-btn          36 × 36 disc, 24 glyph right-aligned (ends at 17);
 *                      the RN touch box is 56 × 56 with hitSlop 20 and no
 *                      pressed surface (the scale spring is the only feedback)
 *   .screen--tight     gutters 17, gap 10, padding-bottom tabbar-h + 24 (= 132)
 *   .fav-card          padding 14, radius 20, #1C1C22 card surface,
 *                      0 12px 30px rgba(0,0,0,.35) drop shadow — never a
 *                      border, and no 1px inset line across the rounded top
 *   .fav-card__head    row, space-between, gap 10, margin-bottom 12
 *   .fav-card__label   19 / 700 / -0.3      .fav-card__count 12 / 600 / text-3
 *   .fav-card__shuffle 34 disc, white 9%, 16 glyph, :active scale 0.92
 *   .fav-card__media   radius 14, clipped
 *   .fav-cover         lead 1.62fr + side 1fr, gap 2, height 186, bg surface-2
 *   .fav-cover__side   two rows, gap 2
 *   .fav-cover--single one image fills the whole 186-high block
 *   .fav-cover--empty  height 120, 13 / text-3
 *   .grid-2            two columns, gap 10
 *   .album-card        padding 12, radius 20 (the "one card language" override),
 *                      the same card surface (shadow, no border), :active
 *                      scale 0.98, gap 12 head → strip
 *   .album-card__head  row, space-between, gap 8; name 15 / 700 / -0.2
 *   .round-btn--sm     30 × 30 disc, white 9%, 15 glyph (arrowUpRight)
 *   .photo-strip       4:3, gap 2, radius 14, clipped, no per-image border
 *   .photo-strip--empty height 108 (not the 4:3 box), 12 / 1.5 text-3,
 *                      heart 22 at .6, dashed line-strong
 *
 * The header is the shared <TopBar> (src/components/TopBar.tsx): it is
 * transparent and owns the status-bar inset, so this screen only supplies the
 * .brand and .icon-btn slots. Its content row is exactly the tab bar's width
 * (screen − 34) on the 17px inset and spaces the two slots apart. The brand has
 * no horizontal padding and the gear glyph is right-aligned in its disc, so the
 * visible ink of both slots sits on those two 17px verticals — the same edges
 * as the home header and the tab bar, with no negative margin on either slot.
 *
 * Why the file is shaped this way (the build felt janky):
 *   • One FlatList with numColumns 2. The "我的喜欢" hero rides in
 *     ListHeaderComponent, so the whole page — hero and grid — is a single
 *     native scroller: no nested ScrollView, no second scroll context to keep
 *     in sync while the finger is down.
 *   • Every card is a React.memo component whose props stay reference-equal
 *     while the store is untouched (cover arrays are sliced inside one
 *     useMemo), so favouriting one image repaints one card, not the grid.
 *   • No StyleSheet and no closure is built inside renderItem; the only per-card
 *     dynamic style is the hoisted `{ width, minHeight }` object.
 *   • The screen is page 1 of the shared VerticalPager, not a tab screen of its
 *     own: a downward drag from the top of the grid slides the whole physical
 *     page back to Home (the pager's 260ms translateY), and the tab bar's Home
 *     button plays the same glide. The pager captures the gesture above this
 *     screen and reports `isPagerDragging`, so the grid holds
 *     `scrollEnabled={!isPagerDragging}` for as long as the page is moving.
 *     The grid writes its latest offset into the pager's shared ref, so while
 *     the grid is scrolled a downward drag still scrolls it — the page drag
 *     only exists at the top, the rule pools.js used (`root.scrollTop > 0`).
 *   • The only animations are FadeUpView (opacity + translateY) on the header,
 *     the ScalePressable press spring, the pager's translateY, and the toast
 *     (opacity, translateY, scale) — all `useNativeDriver: true`,
 *     transform/opacity only. No LayoutAnimation and nothing animates
 *     width/height/top/left, so the JS thread never has to re-layout a card.
 *   • Store access is narrow: the three arrays the grid is built from plus the
 *     stable rotate action.
 *   • This page carries no floating "+": adding belongs to the tab bar's plus
 *     in the shell (App.tsx), which is context aware — on this tab it opens the
 *     one shared <AddSheet> (从相册导入 / 新建专辑), and it is also the view the
 *     `pools.new` coach mark measures, so the spotlight lands on the real
 *     button. The single-album page (PoolScreen) is the only screen floating
 *     its own add button over the list.
 */
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  FlatList,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '../components/Icon';
import { useCoach, type CoachViewRef } from '../components/CoachMark';
import ScalePressable, { FadeUpView } from '../components/Pressable/ScalePressable';
import { TopBar } from '../components/TopBar';
import { goToPagerPage, usePagerPage } from '../components/VerticalPager';
import { applyWithSavedFraming } from '../native/wallpaper';
import { tap } from '../services/haptics';
import { useStore, type Pool, type Wallpaper } from '../store/state';
import { useT } from '../i18n';
import { colors, space } from '../theme';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

/** --gutter */
const GUTTER = space.gutter; // 17
/** .grid-2 { gap: 10 !important } — the AlbumCard grid gap, both axes. */
const GRID_GAP = 10;
/** .grid-2 columns. Fixed, so the FlatList can keep one key set for its life. */
const GRID_COLUMNS = 2;
/** .screen--tight gap — favourites card → first row */
const SCREEN_GAP = 10;
/** .screen padding-bottom 132 = tabbar 108 + 24, minus the 22px safe-bottom
 *  token that on Android already comes from the inset. */
const BOTTOM_CLEARANCE = 110;

/**
 * The 全部照片 disc, floated directly above the shell's tab bar.
 *
 * It is the `.tabbar__plus` recipe from App.tsx / FloatingAdd.tsx, verbatim:
 * 56 × 56, radius 16, #1E1D22, the `0 12px 30px rgba(0,0,0,.35)` shadow and a
 * 28px glyph. The bar's visible top edge is its 16px bottom padding plus the
 * 56px plus, i.e. 72px above the safe edge, so 72 + 20 leaves exactly the
 * 20px gap the album page asks for. Right-aligned on the 17px gutter, it sits
 * perfectly stacked over the bar's plus.
 */
const ALL_PHOTOS_SIZE = 56;
const ALL_PHOTOS_RADIUS = 16;
const ALL_PHOTOS_SURFACE = '#1E1D22';
const ALL_PHOTOS_ICON_SIZE = 28;
const ALL_PHOTOS_PRESSED_SCALE = 0.92;
const ALL_PHOTOS_SHADOW: ViewStyle = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
};
/** 16 (bar bottom padding) + 56 (plus) + 20 (the requested gap). */
const ALL_PHOTOS_BOTTOM = 16 + 56 + 20;

/** .fav-card padding / radius */
const FAV_PAD = 14;
const CARD_RADIUS = 20;

/**
 * The one surface every card on this screen wears — the recipe the WebView
 * settled on for `.current-card` / `.tabbar__pill`:
 *
 *   background  #1C1C22 · radius 20
 *   box-shadow  0 12px 30px rgba(0,0,0,.35)
 *
 * The CSS inset top line (`0 1px 0 rgba(255,255,255,.05)`) is deliberately
 * dropped: on device it reads as a white seam across the rounded top edge, so
 * a card's outline is shadow + radius only and no card ever needs a border.
 */
const CARD_SURFACE = {
  backgroundColor: '#1C1C22',
  borderRadius: CARD_RADIUS,
  shadowColor: '#000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

/** .fav-card__head height (the 34px shuffle disc) and its margin-bottom */
const FAV_HEAD_H = 34;
const FAV_HEAD_GAP = 12;
/** .fav-cover height */
const COVER_H = 186;
/** .fav-cover--empty height */
const COVER_EMPTY_H = 120;
/** .fav-card__media / .fav-cover gap */
const COVER_RADIUS = 14;
const COVER_GAP = 2;
/** .fav-cover grid-template-columns: 1.62fr 1fr */
const LEAD_FLEX = 1.62;
const SIDE_FLEX = 1;

/** .album-card padding, head height (30px open disc) and head → strip gap */
const CARD_PAD = 12;
const CARD_HEAD_H = 30;
const CARD_GAP = 12;
/** .photo-strip--album aspect-ratio: 144 / 108 */
const STRIP_ASPECT = 144 / 108;
/** .photo-strip border-radius (the `!important` at the end of components.css) */
const STRIP_RADIUS = 14;
/** .photo-strip--empty overrides the album ratio with a fixed 108px box. */
const STRIP_EMPTY_H = 108;

/** .fav-card__shuffle:active { transform: scale(0.92) } */
const SHUFFLE_PRESSED_SCALE = 0.92;
/** .album-card:active { transform: scale(0.98) } */
const CARD_PRESSED_SCALE = 0.98;
/** The media block is a big surface: a full .94 press reads as a glitch. */
const COVER_PRESSED_SCALE = 0.985;

/** .toast-layer bottom: the floating tab bar (20 pad + 56 pill + 2) + 20. */
const TOAST_BOTTOM = 98;
/** .toast animation: toast-in 380ms spring, toast-out 220ms ease-out. */
const TOAST_IN_MS = 380;
const TOAST_OUT_MS = 220;
/** ui.js toast() hold time before the fade-out. */
const TOAST_HOLD_MS = 2200;

/** .fav-card__shuffle / .round-btn background */
const DISC = 'rgba(255,255,255,0.09)';

/** i18n pools.emptyHint — the favourites cover with nothing in it. */
const EMPTY_COVER_HINT = '新建专辑，把喜欢的壁纸分组管理。';
/** i18n pools.favoritesHint — an album with nothing in it. */
const EMPTY_STRIP_HINT = '在预览页点击爱心，壁纸会出现在这里';

const EMPTY_COVERS: Wallpaper[] = [];

type Nav = NativeStackNavigationProp<RootStackParamList>;

/* ---------------------------------------------------------------- helpers */

/** The reference's `select.poolCover(poolId, 3)`: a lead plus two companions. */
const FAVOURITES_COVER_COUNT = 3;
/** `select.poolCover(pool.id, 4)` in albumCardHTML(). */
const ALBUM_COVER_COUNT = 4;

/** Everything one album card needs; `covers` is already sliced so the card's
 *  props stay reference-equal while the store does not change. */
type AlbumModel = {
  pool: Pool;
  covers: Wallpaper[];
};

/** Favourites card summary: the album id, the count in the head + the cover. */
type FavouritesModel = {
  id: string;
  count: number;
  covers: Wallpaper[];
};

/* -------------------------------------------------------------------- brand */

/** Brand mark, same 16 × 24 geometry as the WebView topbar logo.
 *
 *  The ink is scaled by 20 / 24 to 13.33 × 20, exactly like the home header: the
 *  mark fills its 16 × 24 box edge to edge while the gear glyph only fills the
 *  middle ~20 of its 24px box, so at the same nominal size the brand read 4px
 *  taller than the gear beside it. The same scale in both headers is what makes
 *  the two left slots — and therefore the two rows — pixel-identical. */
const BRAND_MARK_W = 16;
const BRAND_MARK_H = 24;
/** The gear glyph's real ink height inside its 24px box. */
const GEAR_INK_H = 20;
const BRAND_SCALE = GEAR_INK_H / BRAND_MARK_H;

/**
 * The gear's touch box. It matches Home's header target: a 56 × 56 box (above
 * the 48 × 48 minimum) plus hitSlop 20, so the effective target is 96 × 96.
 * The box ends on the header container's right edge and the glyph is
 * right-aligned inside it, keeping the ink on the page's 17px gutter.
 */
const GEAR_BOX = 56;
const GEAR_HIT_SLOP = 20;
/** The only press feedback: the shared scale spring, never a background wash. */
const GEAR_PRESSED_SCALE = 0.94;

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

/**
 * The gear's press handler. Navigation fires on touch-down, never on release:
 * the shell's VerticalPager claims a vertical drag in the capture phase, so a
 * gear press whose finger moves a few pixels is terminated before `onPress`
 * could run — the plate would spring back but Settings would stay closed.
 * `onPressIn` is delivered before any capture claim and cannot be swallowed.
 * The ref makes the `onPress` of the same physical tap (and an accessibility
 * click, which has no press-in) a no-op, so each press opens Settings once.
 */
function SettingsButton({ onPress }: { onPress: () => void }) {
  const t = useT();
  /** This press already opened Settings on its press-in. */
  const navigatedRef = useRef(false);

  const handlePressIn = useCallback(() => {
    navigatedRef.current = true;
    onPress();
  }, [onPress]);

  const handlePress = useCallback(() => {
    if (navigatedRef.current) return;
    onPress();
  }, [onPress]);

  const handlePressOut = useCallback(() => {
    // onPressOut fires before onPress on a normal release: drop the latch on
    // the next tick so this release's onPress is ignored but the next touch
    // (or a cancelled press, where no onPress arrives) starts clean.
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
      accessibilityLabel={t('pools.settingsA11y')}
    >
      <Icon name="settings" size={24} color={colors.text} />
    </ScalePressable>
  );
}

/** brandTopbarHTML(): brand on the left → #/home, gear on the right → #/settings.
 *
 *  Both slots are handed to the shared <TopBar>; the brand keeps its 26×34
 *  geometry and the gear is a 56×56 touch box (hitSlop 20) whose glyph is
 *  right-aligned, so its ink still ends on the 17px gutter. Neither carries a
 *  horizontal offset or padding: TopBar's row is exactly the tab bar's content
 *  width (screen − 34, i.e. the 17px inset on both edges) and spaces the two
 *  slots apart. */
const PoolsTopbar = memo(function PoolsTopbarView({
  onHome,
  onSettings,
}: {
  onHome: () => void;
  onSettings: () => void;
}) {
  const t = useT();
  return (
    <TopBar
      left={
        <Pressable
          style={styles.brand}
          hitSlop={6}
          onPress={onHome}
          accessibilityRole="button"
          accessibilityLabel={t('pools.homeA11y')}
        >
          <BrandMark />
        </Pressable>
      }
      right={<SettingsButton onPress={onSettings} />}
    />
  );
});

/* ------------------------------------------------------------ favourites */

/** favCoverHTML(): lead image + stacked pair inside one 14px rounded block. */
const FavCover = memo(function FavCover({ covers }: { covers: Wallpaper[] }) {
  const t = useT();
  if (!covers.length) {
    return (
      <View style={styles.favCoverEmpty}>
        <Text style={styles.favCoverEmptyText} numberOfLines={2}>
          {t('pools.emptyCoverHint')}
        </Text>
      </View>
    );
  }

  // a single favourite fills the whole cover instead of leaving dead space
  if (covers.length === 1) {
    return (
      <View style={styles.favCoverSingle}>
        <Image source={{ uri: covers[0].uri }} style={styles.favCoverFill} resizeMode="cover" />
      </View>
    );
  }

  // the side column is always two 1fr rows (grid-template-rows: 1fr 1fr): a
  // lone companion keeps the top half and the second cell stays empty, so the
  // lead + pair always reads as the same 1.62fr / 1fr block
  const companions = covers.slice(1, FAVOURITES_COVER_COUNT);
  const sideCells: (Wallpaper | null)[] =
    companions.length === 1 ? [companions[0], null] : companions;

  return (
    <View style={styles.favCover}>
      <Image source={{ uri: covers[0].uri }} style={styles.favCoverLead} resizeMode="cover" />
      <View style={styles.favCoverSide}>
        {sideCells.map((wallpaper, index) =>
          wallpaper ? (
            <Image
              key={wallpaper.id}
              source={{ uri: wallpaper.uri }}
              style={styles.favSideImage}
              resizeMode="cover"
            />
          ) : (
            <View key={`side-empty-${index}`} style={styles.favSideCell} />
          )
        )}
      </View>
    </View>
  );
});

type FavCardProps = {
  favourites: FavouritesModel;
  onOpen: () => void;
  onShuffle: () => void;
};

/**
 * .fav-card — title 19/700 + count, the 34px shuffle disc and the cover.
 * Memoised so a store write that leaves the favourites set alone (rules,
 * settings, another album) never rebuilds it.
 */
const FavCard = memo(function FavCard({ favourites, onOpen, onShuffle }: FavCardProps) {
  const t = useT();
  const canShuffle = favourites.count > 0;

  return (
    <View style={styles.favCard}>
      <View style={styles.favHead}>
        <View style={styles.favTitles}>
          <Text style={styles.favLabel} numberOfLines={1}>
            {t('pools.favorites')}
          </Text>
          <Text style={styles.favCount}>{favourites.count}</Text>
        </View>

        <ScalePressable
          style={styles.favShuffle}
          pressedScale={SHUFFLE_PRESSED_SCALE}
          onPress={onShuffle}
          disabled={!canShuffle}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('pools.shuffleA11y')}
          accessibilityState={{ disabled: !canShuffle }}
        >
          <Icon name="shuffle" size={16} color={colors.text} />
        </ScalePressable>
      </View>

      <ScalePressable
        style={styles.favMedia}
        pressedScale={COVER_PRESSED_SCALE}
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={t('pools.openFavoritesA11y')}
      >
        <FavCover covers={favourites.covers} />
      </ScalePressable>
    </View>
  );
});

/* -------------------------------------------------------------- album card */

type AlbumCardProps = {
  album: AlbumModel;
  /** Hoisted `{ width, minHeight }` from the screen, so no style object is
   *  built per render. */
  size: ViewStyle;
  onOpen: (poolId: string) => void;
};

/**
 * .album-card — 15/700 name, the 30px open disc and one rounded strip shell
 * holding up to four covers (no per-image borders or radii, gap 2).
 */
const AlbumCard = memo(function AlbumCard({ album, size, onOpen }: AlbumCardProps) {
  const t = useT();
  const { pool, covers } = album;
  const handlePress = useCallback(() => onOpen(pool.id), [onOpen, pool.id]);

  return (
    <ScalePressable
      style={[styles.card, size]}
      pressedScale={CARD_PRESSED_SCALE}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={t('pools.openAlbumA11y', { name: pool.name })}
    >
      <View style={styles.cardHead}>
        <Text style={styles.cardName} numberOfLines={1}>
          {pool.name}
        </Text>
        <View style={styles.openBtn}>
          {/* icon("arrowUpRight"): the shipped glyph is arrowRight, turned -45° */}
          <View style={styles.openGlyph}>
            <Icon name="arrowRight" size={15} color={colors.text} />
          </View>
        </View>
      </View>

      {covers.length ? (
        <View style={styles.strip}>
          {covers.map((wallpaper) => (
            <Image
              key={wallpaper.id}
              source={{ uri: wallpaper.uri }}
              style={styles.stripImage}
              resizeMode="cover"
            />
          ))}
        </View>
      ) : (
        <View style={styles.stripEmpty}>
          <View style={styles.stripEmptyIcon}>
            <Icon name="heart" size={22} color={colors.text3} />
          </View>
          <Text style={styles.stripEmptyText} numberOfLines={2}>
            {t('pools.emptyStripHint')}
          </Text>
        </View>
      )}
    </ScalePressable>
  );
});

/** The 10px band between two grid rows (FlatList: between column wrappers). */
const RowSeparator = memo(function RowSeparator() {
  return <View style={styles.rowSeparator} />;
});

/* --------------------------------------------------------- all photos disc */

/** 全部照片 — the photos disc floating above the tab bar. */
const AllPhotosButton = memo(function AllPhotosButtonView({
  onPress,
  anchorRef,
}: {
  onPress: () => void;
  /**
   * Coach-mark handle. The floating disc is the album page's one coach target
   * (`pools.allphotos`); the wrapper carries the absolute placement so the
   * shared store has a 56 × 56 view to measure — ScalePressable is not a
   * forwardRef, and the disc keeps exactly its old box and shadow.
   */
  anchorRef?: CoachViewRef;
}) {
  const insets = useSafeAreaInsets();
  const t = useT();

  return (
    <View
      ref={anchorRef}
      collapsable={false}
      style={[styles.allPhotosAnchor, { bottom: insets.bottom + ALL_PHOTOS_BOTTOM }]}
    >
      <ScalePressable
        style={styles.allPhotos}
        onPress={onPress}
        pressedScale={ALL_PHOTOS_PRESSED_SCALE}
        haptic
        accessibilityRole="button"
        accessibilityLabel={t('pools.allPhotos')}
      >
        {/* icon("pic2") — the same MingCute photo glyph the app uses elsewhere */}
        <Icon name="image" size={ALL_PHOTOS_ICON_SIZE} color={colors.text2} />
      </ScalePressable>
    </View>
  );
});

/* ------------------------------------------------------------------ screen */

type PoolsScreenProps = {
  /**
   * True while the VerticalPager owns a vertical gesture (including the
   * Android touch-down guard). The grid holds still so the page can follow the
   * finger; at rest it scrolls normally.
   */
  isPagerDragging?: boolean;
  /**
   * Shared with the pager: this screen writes its latest `contentOffset.y`
   * here on every scroll frame (a ref, so a scroll frame renders nothing). The
   * pager reads it to leave a downward drag to the grid until the grid is back
   * at the top.
   */
  pagerScrollRef?: { current: number };
};

export default function PoolsScreen({
  isPagerDragging = false,
  pagerScrollRef,
}: PoolsScreenProps) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const navigation = useNavigation<Nav>();
  const t = useT();

  /* Narrow selectors only: the arrays the grid is built from plus the stable
     rotate action. */
  const pools = useStore((state) => state.pools);
  const poolItems = useStore((state) => state.poolItems);
  const wallpapers = useStore((state) => state.wallpapers);
  const rotate = useStore((state) => state.rotate);

  /**
   * `select.poolWallpapers(poolId)`: the album's live wallpapers. The reference
   * collects the album's ids into a Set and keeps every matching wallpaper in
   * library order (it does not sort by orderIndex, and the Set de-dupes), so a
   * cover can never repeat inside one strip.
   */
  const coversByPool = useMemo(() => {
    const idsByPool = new Map<string, Set<string>>();
    poolItems.forEach((item) => {
      const ids = idsByPool.get(item.poolId);
      if (ids) ids.add(item.wallpaperId);
      else idsByPool.set(item.poolId, new Set([item.wallpaperId]));
    });

    const resolved = new Map<string, Wallpaper[]>();
    idsByPool.forEach((ids, poolId) => {
      resolved.set(
        poolId,
        wallpapers.filter((wallpaper) => ids.has(wallpaper.id))
      );
    });
    return resolved;
  }, [poolItems, wallpapers]);

  const favourites = useMemo<FavouritesModel | null>(() => {
    const pool = pools.find((entry) => entry.kind === 'favorites');
    if (!pool) return null;
    const all = coversByPool.get(pool.id) ?? EMPTY_COVERS;
    return { id: pool.id, count: all.length, covers: all.slice(0, FAVOURITES_COVER_COUNT) };
  }, [coversByPool, pools]);

  const favouritesId = favourites?.id ?? null;

  /** The album cards in library order; covers are sliced here, once, so the
   *  render path never allocates a cover array. Favourites are the hero, not a
   *  grid cell. */
  const albums = useMemo<AlbumModel[]>(
    () =>
      pools
        .filter((pool) => pool.kind !== 'favorites')
        .map((pool) => ({
          pool,
          covers: (coversByPool.get(pool.id) ?? EMPTY_COVERS).slice(0, ALBUM_COVER_COUNT),
        })),
    [coversByPool, pools]
  );

  /* ------------------------------------------------------------- geometry */

  const columnWidth = (width - GUTTER * 2 - GRID_GAP) / 2;
  /** .album-card height: padding 12 × 2 + head 30 + gap 12 + the 4:3 strip.
   *  An album with no covers swaps the strip for a fixed 108-high placeholder,
   *  which is a few px shorter at this column width — pinning the card to the
   *  4:3 height keeps every row level and every card the same tap target. */
  const stripHeight = (columnWidth - CARD_PAD * 2) / STRIP_ASPECT;
  const cardHeight =
    CARD_PAD * 2 + CARD_HEAD_H + CARD_GAP + Math.max(stripHeight, STRIP_EMPTY_H);

  /** Hoisted so AlbumCard never builds a style object during a render pass. */
  const cardSize = useMemo<ViewStyle>(
    () => ({ width: columnWidth, minHeight: cardHeight }),
    [cardHeight, columnWidth]
  );

  /* ----------------------------------------------------------- navigation */

  /** Every card tap lands on the album page with the shared 18ms `tap()` tick. */
  const openPool = useCallback(
    (poolId: string) => {
      tap();
      navigation.navigate('Pool', { poolId });
    },
    [navigation]
  );
  const openSettings = useCallback(() => navigation.navigate('Settings'), [navigation]);
  /** The disc above the tab bar opens the whole-library wall. */
  const openAllPhotos = useCallback(() => {
    navigation.navigate('AllPhotos');
  }, [navigation]);
  const openFavourites = useCallback(() => {
    if (favouritesId) openPool(favouritesId);
  }, [favouritesId, openPool]);
  /**
   * The brand goes back to Home. Home and Pools are the two pages of ONE
   * VerticalPager, so this asks the pager to slide to page 0 — the same 260ms
   * translateY a completed upward swipe uses. Navigation never swaps the
   * screen, so there is nothing here to `navigate()` / `goBack()` to.
   */
  const goHome = useCallback(() => {
    goToPagerPage(0);
  }, []);

  /**
   * The grid's latest scroll offset goes straight into the pager's shared ref:
   * with the grid scrolled, a downward drag is the user scrolling back up, and
   * stealing it for the page slide would make the list impossible to scroll.
   * The pager asks the ref on every candidate move, so the page drag only ever
   * starts from the top of the grid. A ref write, so a scroll frame renders
   * nothing.
   */
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (pagerScrollRef) pagerScrollRef.current = event.nativeEvent.contentOffset.y;
    },
    [pagerScrollRef]
  );

  /* ---------------------------------------------------------------- toasts */

  const [toast, setToast] = useState<{ text: string; icon: IconName } | null>(null);
  const toastProgress = useRef(new Animated.Value(0)).current;
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastProgress.stopAnimation();
    },
    [toastProgress]
  );

  /** ui.js toast(): in 380ms spring, hold 2200ms, out 220ms ease-out. */
  const showToast = useCallback(
    (text: string, icon: IconName) => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      setToast({ text, icon });

      toastProgress.stopAnimation(() => {
        toastProgress.setValue(0);
        Animated.timing(toastProgress, {
          toValue: 1,
          duration: TOAST_IN_MS,
          easing: Easing.bezier(0.34, 1.32, 0.64, 1),
          useNativeDriver: true,
        }).start();
      });

      toastTimer.current = setTimeout(() => {
        Animated.timing(toastProgress, {
          toValue: 0,
          duration: TOAST_OUT_MS,
          easing: Easing.bezier(0.22, 1, 0.36, 1),
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (finished) setToast(null);
        });
      }, TOAST_HOLD_MS);
    },
    [toastProgress]
  );

  const toastStyle = useMemo(
    () => ({
      opacity: toastProgress,
      transform: [
        {
          translateY: toastProgress.interpolate({
            inputRange: [0, 1],
            outputRange: [14, 0],
          }),
        },
        {
          scale: toastProgress.interpolate({
            inputRange: [0, 1],
            outputRange: [0.96, 1],
          }),
        },
      ],
    }),
    [toastProgress]
  );

  /** data-action="shuffle-favorites" — actions.rotate() inside the album, then
   *  toast(t("home.rotated"), { iconName: "shuffle" }).
   *
   *  pools.js also calls applySystemWallpaper() right after the rotation: the
   *  store pointer alone changes nothing on the phone, so without this second
   *  step the button "works" in the app and silently leaves the wallpaper as
   *  it was. applyWithSavedFraming keeps the crop the preview stored. */
  const shuffleFavourites = useCallback(async () => {
    if (!favouritesId) return;
    const pickedId = rotate(favouritesId);
    if (!pickedId) return;

    const state = useStore.getState();
    const picked = state.wallpapers.find((entry) => entry.id === pickedId);
    if (!picked) return;

    const ok = await applyWithSavedFraming(picked.id, picked.uri, state.settings.target);
    showToast(
      ok ? t('pools.rotated') : t('pools.applyFailed'),
      ok ? 'shuffle' : 'shield'
    );
  }, [favouritesId, rotate, showToast, t]);

  /* ------------------------------------------------------------ render items */

  /** One FlatList cell = one album card; numColumns 2 lays the grid out. */
  const renderAlbum = useCallback(
    ({ item }: ListRenderItemInfo<AlbumModel>) => (
      <AlbumCard album={item} size={cardSize} onOpen={openPool} />
    ),
    [cardSize, openPool]
  );

  /** The "我的喜欢" hero is the list header, so it scrolls with the grid and
   *  never becomes a second, nested scroll container. */
  const header = useMemo(() => {
    if (!favourites) return undefined;
    return (
      <View style={styles.header}>
        <FadeUpView>
          <FavCard
            favourites={favourites}
            onOpen={openFavourites}
            onShuffle={shuffleFavourites}
          />
        </FadeUpView>
      </View>
    );
  }, [favourites, openFavourites, shuffleFavourites]);

  const contentStyle = useMemo(
    () => [styles.content, { paddingBottom: BOTTOM_CLEARANCE + insets.bottom }],
    [insets.bottom]
  );

  /* ------------------------------------------------------------ coach mark */

  /**
   * The one control this page teaches: 全部照片. The disc only exists on pager
   * page 1, so the registration is gated on it — the page above is Home, and a
   * mark measured there would point at a box below the window.
   */
  const allPhotosRef = useRef<React.ComponentRef<typeof View>>(null);
  const pagerPage = usePagerPage();
  useCoach('pools.allphotos', allPhotosRef, pagerPage === 1);

  return (
    // Page 1 of the VerticalPager: the pager captures the vertical drag above
    // this screen (and holds the grid through `isPagerDragging`), so Pools
    // itself paints no gesture wrapper.
    <View style={styles.root}>
      <PoolsTopbar onHome={goHome} onSettings={openSettings} />

      {/* One native scroller: hero in the header, album cards in the grid. */}
      <FlatList
        data={albums}
        numColumns={GRID_COLUMNS}
        renderItem={renderAlbum}
        keyExtractor={keyExtractor}
        columnWrapperStyle={styles.row}
        windowSize={5}
        maxToRenderPerBatch={6}
        initialNumToRender={6}
        removeClippedSubviews={false}
        ListHeaderComponent={header}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={contentStyle}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        /**
         * No bounce / overscroll at the top: a bouncing scroller emits scroll
         * events while it is pinned at 0, becomes the JS responder through
         * ScrollView's onScrollShouldSetResponder, and then refuses the
         * termination request that would hand the downward page drag back to
         * the pager. With the bounce gone a drag at the top produces no scroll
         * at all, so nothing competes for the gesture.
         */
        bounces={false}
        alwaysBounceVertical={false}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        // Frozen while the pager owns a vertical drag (see VerticalPager); the
        // grid scrolls normally the moment the page is at rest.
        scrollEnabled={!isPagerDragging}
      />

      {/* 全部照片 — 20px above the tab bar, same disc as the bar's plus. */}
      <AllPhotosButton onPress={openAllPhotos} anchorRef={allPhotosRef} />

      {/* No floating "+" here: the album list stays clean. Adding is the shell
          tab bar's plus, which on this tab opens the shared <AddSheet>
          (从相册导入 / 新建专辑) and is the `pools.new` coach target — the shell
          measures that real button, so nothing here has to mirror its rect. */}

      {/* .toast-layer — the shuffle confirmation, opacity / translateY / scale */}
      {toast ? (
        <View
          style={[styles.toastLayer, { bottom: insets.bottom + TOAST_BOTTOM }]}
          pointerEvents="none"
        >
          <Animated.View style={[styles.toast, toastStyle]}>
            <Icon name={toast.icon} size={15} color={colors.accent} />
            <Text style={styles.toastText} numberOfLines={2}>
              {toast.text}
            </Text>
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
}

/** Hoisted: FlatList must never see a fresh key function. */
function keyExtractor(album: AlbumModel): string {
  return album.pool.id;
}

/* ------------------------------------------------------------------ styles */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar--brand / .brand / .icon-btn ---------------------------------- */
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
    // The glyph is right-aligned so its visible edge lands on the 17px gutter,
    // not inset by the box's centring slack. The box itself is transparent: no
    // background, ripple or pressed wash of any kind.
    alignItems: 'flex-end',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },

  /* list ---------------------------------------------------------------- */
  content: { paddingHorizontal: GUTTER },
  header: { paddingBottom: SCREEN_GAP },
  /* FlatList columnWrapperStyle: exactly two equal columns, 10px apart. */
  row: { flexDirection: 'row', gap: GRID_GAP },
  rowSeparator: { height: GRID_GAP },

  /* .fav-card ----------------------------------------------------------- */
  favCard: {
    ...CARD_SURFACE,
    padding: FAV_PAD,
    overflow: 'hidden',
  },
  favHead: {
    height: FAV_HEAD_H,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: FAV_HEAD_GAP,
  },
  favTitles: { flexDirection: 'row', alignItems: 'baseline', gap: 8, flexShrink: 1 },
  favLabel: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 24,
    color: colors.text,
  },
  favCount: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
    color: colors.text3,
  },
  favShuffle: {
    flexGrow: 0,
    flexShrink: 0,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: DISC,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* .fav-card__media / .fav-cover --------------------------------------- */
  favMedia: { borderRadius: COVER_RADIUS, overflow: 'hidden' },
  favCover: {
    height: COVER_H,
    flexDirection: 'row',
    gap: COVER_GAP,
    backgroundColor: colors.surface2,
  },
  favCoverLead: {
    flex: LEAD_FLEX,
    height: '100%',
    backgroundColor: colors.surface2,
  },
  favCoverSide: {
    flex: SIDE_FLEX,
    gap: COVER_GAP,
  },
  favSideImage: {
    flex: 1,
    width: '100%',
    backgroundColor: colors.surface2,
  },
  /** The empty second row when the album holds only one companion. */
  favSideCell: { flex: 1, width: '100%' },
  favCoverSingle: { height: COVER_H, backgroundColor: colors.surface2 },
  favCoverFill: { width: '100%', height: '100%' },
  favCoverEmpty: {
    height: COVER_EMPTY_H,
    borderRadius: COVER_RADIUS,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  favCoverEmptyText: { fontSize: 13, color: colors.text3, textAlign: 'center' },

  /* .album-card --------------------------------------------------------- */
  card: {
    ...CARD_SURFACE,
    padding: CARD_PAD,
    overflow: 'hidden',
  },
  cardHead: {
    height: CARD_HEAD_H,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: CARD_GAP,
  },
  cardName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: 20,
    color: colors.text,
  },
  /* .round-btn--sm */
  openBtn: {
    flexGrow: 0,
    flexShrink: 0,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: DISC,
    alignItems: 'center',
    justifyContent: 'center',
  },
  openGlyph: { transform: [{ rotate: '-45deg' }] },

  /* .photo-strip — one rounded shell, no per-image border ------------- */
  strip: {
    width: '100%',
    aspectRatio: STRIP_ASPECT,
    flexDirection: 'row',
    gap: 2,
    borderRadius: STRIP_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  stripImage: { flex: 1, height: '100%' },

  /* .photo-strip--empty — fixed 108 high, the album ratio does not apply.
     Its own `border-radius: var(--r-sm)` loses to the later
     `.photo-strip { border-radius: 14px !important }`, so it is 14 here too. */
  stripEmpty: {
    width: '100%',
    height: STRIP_EMPTY_H,
    borderRadius: STRIP_RADIUS,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(255,255,255,0.16)',
    backgroundColor: 'rgba(255,255,255,0.03)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 18,
  },
  /* .photo-strip--empty svg { opacity: .6 } */
  stripEmptyIcon: { opacity: 0.6 },
  stripEmptyText: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.text3,
    textAlign: 'center',
  },

  /* 全部照片 disc ---------------------------------------------------------- */
  /** Only the anchor is placed: the disc keeps its own 56 × 56 box inside it
   *  so the coach mark can measure the button itself. */
  allPhotosAnchor: {
    position: 'absolute',
    right: GUTTER,
    width: ALL_PHOTOS_SIZE,
    height: ALL_PHOTOS_SIZE,
  },
  allPhotos: {
    width: ALL_PHOTOS_SIZE,
    height: ALL_PHOTOS_SIZE,
    borderRadius: ALL_PHOTOS_RADIUS,
    backgroundColor: ALL_PHOTOS_SURFACE,
    alignItems: 'center',
    justifyContent: 'center',
    ...ALL_PHOTOS_SHADOW,
  },

  /* .toast-layer / .toast ------------------------------------------------- */
  toastLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 20,
    zIndex: 300,
  },
  toast: {
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: 'rgba(32,31,37,0.92)',
    shadowColor: '#000',
    shadowOpacity: 0.55,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 18 },
    elevation: 16,
  },
  toastText: {
    flexShrink: 1,
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
});
