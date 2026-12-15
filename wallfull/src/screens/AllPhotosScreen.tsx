/**
 * 全部照片 — the whole library as one continuous two-column wall.
 *
 * Reached from the album list (PoolsScreen): the photos disc floats 20px above
 * the shell's tab bar and opens this screen. The route lives in the root stack,
 * so the shell's tab bar hides here exactly like every other detail page.
 *
 *   .topbar--back    52 high, back disc 36, title 22 / 700 / -0.3,
 *                    live count 12 / 600 / text-3, 筛选 pill 36 high
 *   .screen--tight   side gutters 17, top 2
 *   .wp-grid         two columns, gap 10
 *   .wp-tile         radius 16, aspect 3 / 4, surface-2, clipped — the exact
 *                    tile the album page (PoolScreen) uses, so the two grids
 *                    read as the same wall
 *   .wp-tile__check  24×24 round check, 8px in from the top-right corner,
 *                    accent fill for a selected tile and a 1.5px glass ring
 *                    for the rest while a selection is live
 *   .selection-bar   60 tall, radius 16, side 17, bottom safe-area + 6,
 *                    rgba(30,29,34,.96), count 13/700 flex 1, buttons 40 tall /
 *                    radius 10 / 13/600 / rgba(255,255,255,.07), the icon-only
 *                    cancel at the end — the album page's bar, with 删除
 *                    instead of 归档
 *   .sheet           #17171B, radius 24 up top, 260ms rise from 40px
 *   .toast           pill, bottom safe-area + 84 (detail screens)
 *
 * Filtering (筛选) is a draft sheet with three groups:
 *
 *   来源  全部 / 已收藏 / 实况 / 最近 7 天 / 未分组
 *   排序  添加时间 新→旧 · 旧→新 / 名称 / 尺寸（面积，大的在前）
 *   专辑  全部专辑 / 任意专辑 / 未分组
 *
 * 应用 commits the draft: the grid fades out over 90ms, the filters swap at the
 * dark frame, and the new wall fades back in over 180ms — one native-driver
 * opacity animation, no re-layout of the tiles.
 *
 * Selection behaves like the album page: long press (380ms) enters selection
 * with a 10ms tick, tap toggles, and the bottom bar offers 删除 (removes the
 * photos from `wallpapers` + every album + every rule screen in one store
 * write) and 加入专辑 (the same picker the album page uses, including the
 * favourites album). Android back leaves selection mode before the screen.
 *
 * Smoothness: ONE FlatList with numColumns 2 and getItemLayout, a memoised
 * tile whose only dynamic style is the hoisted `{ width, height }` object, and
 * only opacity/transform on the native driver.
 */
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Animated,
  BackHandler,
  Easing,
  FlatList,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  Vibration,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '../components/Icon';
import { useCoach } from '../components/CoachMark';
import ScalePressable from '../components/Pressable/ScalePressable';
import { TopBar } from '../components/TopBar';
import { useStore, type Pool, type Wallpaper } from '../store/state';
import { FREE_PHOTO_LIMIT, FREE_RULE_LIMIT } from '../services/licence';
import { useT } from '../i18n';
import { colors, radius, space, timing } from '../theme';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

/** --gutter */
const GUTTER = space.gutter;
/** .wp-grid gap */
const GRID_GAP = 10;
/** .wp-tile border-radius */
const TILE_RADIUS = radius.lg;
/** .wp-tile aspect-ratio: 3 / 4 */
const TILE_ASPECT = 4 / 3;
/** .wp-tile__check / .wp-tile__love — 24×24 at 8px from the edges. */
const BADGE_SIZE = 24;
const BADGE_INSET = 8;
/** `.wp-tile--selected img { filter: brightness(.72) }` → 1 − 0.72. */
const SELECTED_SCRIM = 0.28;

/** grid.js long press: setTimeout(..., 380). */
const LONG_PRESS_MS = 380;
/** `.screen` bottom on detail screens: safe + 28, plus .wp-grid's 6px. */
const GRID_BOTTOM_CLEARANCE = 34;

/** .selection-bar height / bottom offset / pull-in travel (140% of 60 = 84). */
const SELECTION_BAR_H = 60;
const SELECTION_BAR_BOTTOM = 6;
const SELECTION_BAR_TRAVEL = SELECTION_BAR_H + 24;

/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;

/**
 * The filter commit: fade the old wall out fast, swap the data while it is
 * dark, then bring the new wall back over exactly 180ms.
 */
const GRID_FADE_OUT_MS = 90;
const GRID_FADE_IN_MS = 180;

/** components.css .sheet surface + motion. */
const SHEET_BG = '#17171B';
const SHEET_ENTER_MS = 260;
const SHEET_ENTER_OFFSET = 40;
const SHEET_EASE = Easing.bezier(0.16, 1, 0.3, 1);

/** .fav-card__shuffle / .round-btn / .icon-btn background. */
const DISC = 'rgba(255,255,255,0.09)';
/** .list-row--danger */
const DANGER = '#FF5D5D';
/** ui.js toast(message, { timeout: 2200 }). */
const TOAST_MS = 2200;
/** `.device:not(.has-tabbar) .toast-layer { bottom: safe + 84 }`. */
const TOAST_BOTTOM = 84;

/** 最近 7 天 — the source filter's rolling window. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** `.wp-tile:active { transform: scale(0.982) }` */
const TILE_PRESSED_SCALE = 0.982;

type Nav = NativeStackNavigationProp<RootStackParamList>;

/* ----------------------------------------------------------------- filters */

type SourceFilter = 'all' | 'favorites' | 'live' | 'recent' | 'ungrouped';
type SortMode = 'newest' | 'oldest' | 'name' | 'size';

/**
 * `album` is either ANY_ALBUM, NO_ALBUM or a real pool id. Pool ids are
 * generated (`pool-…`), so neither sentinel can collide with one.
 */
const ANY_ALBUM = 'all';
const NO_ALBUM = '__ungrouped__';

type Filters = {
  source: SourceFilter;
  sort: SortMode;
  album: string;
};

const DEFAULT_FILTERS: Filters = {
  source: 'all',
  sort: 'newest',
  album: ANY_ALBUM,
};

const SOURCE_OPTIONS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: 'all', label: 'photos.source.all' },
  { value: 'favorites', label: 'photos.source.favorites' },
  { value: 'live', label: 'photos.source.live' },
  { value: 'recent', label: 'photos.source.recent' },
  { value: 'ungrouped', label: 'photos.source.ungrouped' },
];

const SORT_OPTIONS: ReadonlyArray<{ value: SortMode; label: string }> = [
  { value: 'newest', label: 'photos.sort.newest' },
  { value: 'oldest', label: 'photos.sort.oldest' },
  { value: 'name', label: 'photos.sort.name' },
  { value: 'size', label: 'photos.sort.size' },
];

/** One option in the album group: any album, a real album, or 未分组. */
type AlbumOption = { value: string; label: string };

/** The pixel area used by the 尺寸 sort (largest first). */
function areaOf(wallpaper: Wallpaper): number {
  return wallpaper.width * wallpaper.height;
}

/**
 * The 排序 group. 添加时间 uses the record's epoch `createdAt`; 名称 is a plain
 * code-point comparison (Hermes ships without full ICU collation, so asking
 * for a zh locale would not sort by pinyin either); 尺寸 is the pixel area,
 * descending. Every order falls back to newest-first so equal keys stay stable
 * and the wall never shuffles between renders.
 */
function sortWallpapers(
  list: readonly Wallpaper[],
  mode: SortMode,
): Wallpaper[] {
  const sorted = [...list];
  switch (mode) {
    case 'oldest':
      sorted.sort((a, b) => a.createdAt - b.createdAt);
      break;
    case 'name':
      sorted.sort(
        (a, b) => a.title.localeCompare(b.title) || b.createdAt - a.createdAt,
      );
      break;
    case 'size':
      sorted.sort((a, b) => areaOf(b) - areaOf(a) || b.createdAt - a.createdAt);
      break;
    case 'newest':
    default:
      sorted.sort((a, b) => b.createdAt - a.createdAt);
      break;
  }
  return sorted;
}

/* -------------------------------------------------------------- store ops */

/**
 * Drop the given ids in ONE store update — the same cleanup `removeWallpaper`
 * does (wallpapers, every album membership, every rule's two screen lists),
 * but once instead of once per id, so a delete of N photos is one persist
 * write and one render.
 */
function deleteWallpapers(ids: readonly string[]): void {
  if (!ids.length) return;
  const doomed = new Set(ids);
  useStore.setState(state => ({
    wallpapers: state.wallpapers.filter(wallpaper => !doomed.has(wallpaper.id)),
    poolItems: state.poolItems.filter(item => !doomed.has(item.wallpaperId)),
    rules: state.rules.map(rule => ({
      ...rule,
      screens: {
        lock: rule.screens.lock.filter(id => !doomed.has(id)),
        home: rule.screens.home.filter(id => !doomed.has(id)),
      },
    })),
  }));
}

/**
 * actions.addToPool(poolId, ids) — appends the ids that are not in the album
 * yet, continuing its orderIndex run. Returns false when nothing was added,
 * which the caller turns into 已在「专辑」中 instead of 已加入.
 */
function addWallpapersToPool(poolId: string, ids: readonly string[]): boolean {
  if (!ids.length) return false;
  const state = useStore.getState();
  const existing = new Set(
    state.poolItems
      .filter(item => item.poolId === poolId)
      .map(item => item.wallpaperId),
  );
  const fresh = ids.filter(id => !existing.has(id));
  if (!fresh.length) return false;

  const nextOrder = state.poolItems.reduce(
    (max, item) =>
      item.poolId === poolId ? Math.max(max, item.orderIndex + 1) : max,
    0,
  );
  useStore.setState({
    poolItems: [
      ...state.poolItems,
      ...fresh.map((id, index) => ({
        poolId,
        wallpaperId: id,
        orderIndex: nextOrder + index,
      })),
    ],
  });
  return true;
}

/* -------------------------------------------------------------------- tile */

type TileProps = {
  wallpaper: Wallpaper;
  width: number;
  height: number;
  selected: boolean;
  /** True while any tile is selected: shows the empty ring on the rest. */
  selectionMode: boolean;
  onPressTile: (id: string) => void;
  onLongPressTile: (id: string) => void;
};

/**
 * One .wp-tile — the same surface the album page draws: the photo fills a
 * 16-radius, 3:4, clipped box; a favourite heart sits in the bottom-left
 * glass disc; a selected tile gets the 28% scrim and the accent round check.
 * Memoised on primitives + the record, so toggling one selection only
 * re-renders the tile that changed (the image never re-decodes).
 */
function TileView({
  wallpaper,
  width,
  height,
  selected,
  selectionMode,
  onPressTile,
  onLongPressTile,
}: TileProps) {
  const handlePress = useCallback(
    () => onPressTile(wallpaper.id),
    [onPressTile, wallpaper.id],
  );
  const handleLongPress = useCallback(
    () => onLongPressTile(wallpaper.id),
    [onLongPressTile, wallpaper.id],
  );

  return (
    <ScalePressable
      style={[styles.tile, { width, height }]}
      pressedScale={TILE_PRESSED_SCALE}
      onPress={handlePress}
      onLongPress={handleLongPress}
      delayLongPress={LONG_PRESS_MS}
      accessibilityRole="button"
      accessibilityLabel={wallpaper.title}
      accessibilityState={{ selected }}
    >
      <Image
        source={{ uri: wallpaper.uri }}
        style={styles.tileImage}
        resizeMode="cover"
        fadeDuration={0}
      />

      {selected ? <View pointerEvents="none" style={styles.tileScrim} /> : null}

      {wallpaper.favorite ? (
        <View pointerEvents="none" style={styles.love}>
          <Icon name="heart" size={13} color={colors.accent} />
        </View>
      ) : null}

      {selectionMode ? (
        selected ? (
          <View pointerEvents="none" style={styles.check}>
            <Icon name="check" size={14} color="#FFFFFF" />
          </View>
        ) : (
          <View pointerEvents="none" style={styles.checkIdle} />
        )
      ) : null}
    </ScalePressable>
  );
}

const Tile = memo(TileView);

/* ----------------------------------------------------------- selection bar */

type SelectionBarProps = {
  count: number;
  /** safe bottom + 6 */
  bottom: number;
  onDelete: () => void;
  onAddToAlbum: () => void;
  onCancel: () => void;
};

/** .selection-bar — rises from below on mount, unmounted while empty. */
function SelectionBar({
  count,
  bottom,
  onDelete,
  onAddToAlbum,
  onCancel,
}: SelectionBarProps) {
  const t = useT();
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const enter = Animated.timing(progress, {
      toValue: 1,
      duration: timing.slow,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
      useNativeDriver: true,
    });
    enter.start();
    return () => enter.stop();
  }, [progress]);

  const enterStyle = useMemo(
    () => ({
      opacity: progress,
      transform: [
        {
          translateY: progress.interpolate({
            inputRange: [0, 1],
            outputRange: [SELECTION_BAR_TRAVEL, 0],
          }),
        },
      ],
    }),
    [progress],
  );

  return (
    <Animated.View style={[styles.bar, { bottom }, enterStyle]}>
      <Text style={styles.barCount} numberOfLines={1}>
        {t('photos.selectedCount', { count })}
      </Text>

      <ScalePressable
        style={styles.barBtn}
        onPress={onDelete}
        accessibilityRole="button"
        accessibilityLabel={t('photos.deleteA11y')}
      >
        <Icon name="trash" size={16} color={DANGER} />
        <Text style={[styles.barBtnText, styles.barDanger]}>
          {t('photos.delete')}
        </Text>
      </ScalePressable>

      <ScalePressable
        style={styles.barBtn}
        onPress={onAddToAlbum}
        accessibilityRole="button"
        accessibilityLabel={t('photos.addToAlbumA11y')}
      >
        <Icon name="folder" size={16} color={colors.text} />
        <Text style={styles.barBtnText}>{t('photos.addToAlbum')}</Text>
      </ScalePressable>

      {/* .selection-bar__btn — the icon-only cancel at the right edge */}
      <ScalePressable
        style={styles.barBtn}
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel={t('photos.cancelA11y')}
      >
        <View style={styles.barCancelGlyph}>
          <Icon name="add" size={16} color={colors.text} />
        </View>
      </ScalePressable>
    </Animated.View>
  );
}

/* ------------------------------------------------------------------- sheet */

type SheetProps = {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
};

/** .sheet / .scrim shared by the filter sheet and the album picker. */
function Sheet({ visible, title, onClose, children }: SheetProps) {
  const insets = useSafeAreaInsets();
  const t = useT();
  const sheetY = useRef(new Animated.Value(SHEET_ENTER_OFFSET)).current;
  const scrimOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!visible) return;
    sheetY.setValue(SHEET_ENTER_OFFSET);
    scrimOpacity.setValue(0);
    const rise = Animated.timing(sheetY, {
      toValue: 0,
      duration: SHEET_ENTER_MS,
      easing: SHEET_EASE,
      useNativeDriver: true,
    });
    const fade = Animated.timing(scrimOpacity, {
      toValue: 1,
      duration: SHEET_ENTER_MS,
      easing: SHEET_EASE,
      useNativeDriver: true,
    });
    rise.start();
    fade.start();
    return () => {
      rise.stop();
      fade.stop();
    };
  }, [visible, sheetY, scrimOpacity]);

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.sheetRoot}>
        <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('photos.close')}
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            {
              paddingBottom: safeBottom + 22,
              transform: [{ translateY: sheetY }],
            },
          ]}
        >
          <View style={styles.sheetHandle} />

          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {title}
            </Text>
            <Pressable
              style={({ pressed }) => [
                styles.iconBtn,
                pressed && styles.iconBtnPressed,
              ]}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t('photos.close')}
              hitSlop={4}
            >
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </Pressable>
          </View>

          <View style={styles.sheetBody}>{children}</View>
        </Animated.View>
      </View>
    </Modal>
  );
}

/* ------------------------------------------------------ licence limit sheet */

/**
 * The free-tier ceiling sheet shared by the photo walls (PoolScreen imports it
 * from here rather than keeping a second copy of the sheet chrome). It states
 * both ceilings, whichever action was actually blocked, and its one 去激活
 * action leaves the next screen (设置 → 许可证) to open itself.
 */
export const LicenceLimitSheet = memo(function LicenceLimitSheet({
  visible,
  onClose,
  onActivate,
}: {
  visible: boolean;
  onClose: () => void;
  onActivate: () => void;
}) {
  const t = useT();
  return (
    <Sheet
      visible={visible}
      title={t('settings.limit.title')}
      onClose={onClose}
    >
      <Text style={styles.sheetDesc}>
        {t('settings.limit.photoMessage', { count: FREE_PHOTO_LIMIT })}
      </Text>
      <Text style={styles.sheetDesc}>
        {t('settings.limit.ruleMessage', { count: FREE_RULE_LIMIT })}
      </Text>
      <View style={styles.sheetFoot}>
        <Pressable
          style={({ pressed }) => [
            styles.btn,
            styles.btnPrimary,
            pressed && styles.btnPressed,
          ]}
          onPress={onActivate}
          accessibilityRole="button"
          accessibilityLabel={t('settings.limit.activate')}
        >
          <Text style={styles.btnText}>{t('settings.limit.activate')}</Text>
        </Pressable>
      </View>
    </Sheet>
  );
});

/* ------------------------------------------------------------- filter chip */

function FilterChip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.chip,
        active && styles.chipActive,
        pressed && styles.chipPressed,
      ]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
    >
      <Text
        style={[styles.chipText, active && styles.chipTextActive]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/* ------------------------------------------------------------ filter sheet */

type FilterSheetProps = {
  visible: boolean;
  filters: Filters;
  pools: readonly Pool[];
  onClose: () => void;
  onApply: (filters: Filters) => void;
};

/**
 * 筛选 — source / sort / album as three chip groups. Edits stay in a local
 * draft until 应用, so the wall behind the sheet only moves once. 重置 puts the
 * draft back to the defaults (it still needs 应用 to commit).
 */
function FilterSheet({
  visible,
  filters,
  pools,
  onClose,
  onApply,
}: FilterSheetProps) {
  const t = useT();
  const [draft, setDraft] = useState<Filters>(filters);

  useEffect(() => {
    if (visible) setDraft(filters);
  }, [filters, visible]);

  const albumOptions = useMemo<AlbumOption[]>(
    () => [
      { value: ANY_ALBUM, label: 'photos.albumAll' },
      ...pools.map(pool => ({ value: pool.id, label: pool.name })),
      { value: NO_ALBUM, label: 'photos.albumUngrouped' },
    ],
    [pools],
  );

  const pickSource = useCallback(
    (source: SourceFilter) => setDraft(previous => ({ ...previous, source })),
    [],
  );
  const pickSort = useCallback(
    (sort: SortMode) => setDraft(previous => ({ ...previous, sort })),
    [],
  );
  const pickAlbum = useCallback(
    (album: string) => setDraft(previous => ({ ...previous, album })),
    [],
  );
  const resetDraft = useCallback(() => setDraft(DEFAULT_FILTERS), []);

  return (
    <Sheet visible={visible} title={t('photos.filter')} onClose={onClose}>
      <ScrollView
        style={styles.filterScroll}
        contentContainerStyle={styles.filterScrollContent}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.sectionLabel}>{t('photos.sourceTitle')}</Text>
        <View style={styles.chipWrap}>
          {SOURCE_OPTIONS.map(option => (
            <FilterChip
              key={option.value}
              label={t(option.label)}
              active={draft.source === option.value}
              onPress={() => pickSource(option.value)}
            />
          ))}
        </View>

        <Text style={styles.sectionLabel}>{t('photos.sortTitle')}</Text>
        <View style={styles.chipWrap}>
          {SORT_OPTIONS.map(option => (
            <FilterChip
              key={option.value}
              label={t(option.label)}
              active={draft.sort === option.value}
              onPress={() => pickSort(option.value)}
            />
          ))}
        </View>

        <Text style={styles.sectionLabel}>{t('photos.albumTitle')}</Text>
        <View style={styles.chipWrap}>
          {albumOptions.map(option => (
            <FilterChip
              key={option.value}
              label={t(option.label)}
              active={draft.album === option.value}
              onPress={() => pickAlbum(option.value)}
            />
          ))}
        </View>
      </ScrollView>

      <View style={styles.sheetFoot}>
        <Pressable
          style={({ pressed }) => [
            styles.btn,
            styles.btnGhost,
            pressed && styles.btnPressed,
          ]}
          onPress={resetDraft}
          accessibilityRole="button"
          accessibilityLabel={t('photos.reset')}
        >
          <Text style={styles.btnText}>{t('photos.reset')}</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [
            styles.btn,
            styles.btnPrimary,
            pressed && styles.btnPressed,
          ]}
          onPress={() => onApply(draft)}
          accessibilityRole="button"
          accessibilityLabel={t('photos.apply')}
        >
          <Text style={styles.btnText}>{t('photos.apply')}</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

/* ---------------------------------------------------------- album picker */

type PoolOption = { pool: Pool; count: number };

type PoolPickerSheetProps = {
  visible: boolean;
  options: readonly PoolOption[];
  onPick: (pool: Pool) => void;
  onClose: () => void;
};

/** 加入专辑 — the album page's picker, listing every album with its count. */
function PoolPickerSheet({
  visible,
  options,
  onPick,
  onClose,
}: PoolPickerSheetProps) {
  const t = useT();
  return (
    <Sheet visible={visible} title={t('photos.addToAlbum')} onClose={onClose}>
      <Text style={styles.sheetDesc}>{t('photos.addToAlbumDesc')}</Text>

      {options.length ? (
        <ScrollView
          style={styles.pickerScroll}
          contentContainerStyle={styles.listGroup}
          showsVerticalScrollIndicator={false}
        >
          {options.map(({ pool, count }, index) => (
            <Pressable
              key={pool.id}
              style={({ pressed }) => [
                styles.row,
                pressed && styles.rowPressed,
              ]}
              onPress={() => onPick(pool)}
              accessibilityRole="button"
              accessibilityLabel={t('photos.pickerAddA11y', { name: pool.name })}
            >
              {index > 0 ? <View style={styles.rowDivider} /> : null}
              <View style={styles.rowIcon}>
                <Icon
                  name={pool.kind === 'favorites' ? 'heart' : 'folder'}
                  size={22}
                  color={colors.text}
                />
              </View>
              <Text style={styles.rowLabel} numberOfLines={1}>
                {pool.name}
              </Text>
              <Text style={styles.rowValue}>
                {t('common.photosCount', { count })}
              </Text>
              <View style={styles.rowChevron}>
                <Icon name="chevronRight" size={18} color={colors.text} />
              </View>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <Text style={styles.sheetEmpty}>{t('photos.pickerEmpty')}</Text>
      )}
    </Sheet>
  );
}

/* -------------------------------------------------------------- empty state */

function EmptyState({ filtered }: { filtered: boolean }) {
  const t = useT();
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Icon name="image" size={24} color={colors.text3} />
      </View>
      <Text style={styles.emptyTitle}>
        {filtered ? t('photos.emptyFilteredTitle') : t('photos.emptyTitle')}
      </Text>
      <Text style={styles.emptyText}>
        {filtered ? t('photos.emptyFilteredHint') : t('photos.emptyHint')}
      </Text>
    </View>
  );
}

const Empty = memo(EmptyState);

/* ------------------------------------------------------------------ screen */

const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();

const keyExtractor = (item: Wallpaper) => item.id;

export default function AllPhotosScreen() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const navigation = useNavigation<Nav>();
  const t = useT();

  /* Narrow selectors: the three slices the wall is built from. */
  const wallpapers = useStore(state => state.wallpapers);
  const pools = useStore(state => state.pools);
  const poolItems = useStore(state => state.poolItems);

  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedIds, setSelectedIds] =
    useState<ReadonlySet<string>>(EMPTY_SELECTION);

  const gridOpacity = useRef(new Animated.Value(1)).current;
  /** The one scroller, so a filter commit can land on the first row again. */
  const listRef = useRef<FlatList<Wallpaper>>(null);

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const selectionActive = selectedIds.size > 0;

  /* ------------------------------------------------------------ coach mark */

  /**
   * The one control this screen teaches: 筛选. Registered while the page is
   * focused and no selection bar is up (the bar covers the header's utility —
   * a mark there would point at a button the user is not using yet).
   */
  const filterRef = useRef<React.ComponentRef<typeof View>>(null);
  useCoach('photos.filter', filterRef, !selectionActive);

  /* ------------------------------------------------------------- geometry */

  const tileWidth = (width - GUTTER * 2 - GRID_GAP) / 2;
  const tileHeight = tileWidth * TILE_ASPECT;
  const rowHeight = tileHeight + GRID_GAP;

  /* -------------------------------------------------------------- derived */

  /** wallpaper id → every album it belongs to (for the album filters). */
  const poolIdsByWallpaper = useMemo(() => {
    const map = new Map<string, Set<string>>();
    poolItems.forEach(item => {
      const ids = map.get(item.wallpaperId);
      if (ids) ids.add(item.poolId);
      else map.set(item.wallpaperId, new Set([item.poolId]));
    });
    return map;
  }, [poolItems]);

  /**
   * 全部照片, filtered and sorted. The source and album groups compose (e.g.
   * 已收藏 inside one album); the cutoff is recomputed whenever the filters
   * change, so 最近 7 天 stays a rolling window.
   */
  const items = useMemo(() => {
    const cutoff = Date.now() - RECENT_MS;
    const visible = wallpapers.filter(wallpaper => {
      if (filters.source === 'favorites' && !wallpaper.favorite) return false;
      if (filters.source === 'live' && wallpaper.live !== true) return false;
      if (filters.source === 'recent' && wallpaper.createdAt < cutoff)
        return false;
      if (
        filters.source === 'ungrouped' &&
        (poolIdsByWallpaper.get(wallpaper.id)?.size ?? 0) > 0
      ) {
        return false;
      }

      if (filters.album !== ANY_ALBUM) {
        const albumIds = poolIdsByWallpaper.get(wallpaper.id);
        if (filters.album === NO_ALBUM) {
          if (albumIds && albumIds.size) return false;
        } else if (!albumIds?.has(filters.album)) {
          return false;
        }
      }
      return true;
    });
    return sortWallpapers(visible, filters.sort);
  }, [filters, poolIdsByWallpaper, wallpapers]);

  /** 加入专辑 options: every album (the favourites included), with its count. */
  const poolOptions = useMemo<PoolOption[]>(() => {
    const known = new Set(wallpapers.map(wallpaper => wallpaper.id));
    const counts = new Map<string, number>();
    poolItems.forEach(item => {
      if (!known.has(item.wallpaperId)) return;
      counts.set(item.poolId, (counts.get(item.poolId) ?? 0) + 1);
    });
    return pools.map(pool => ({ pool, count: counts.get(pool.id) ?? 0 }));
  }, [pools, poolItems, wallpapers]);

  const filtersActive =
    filters.source !== DEFAULT_FILTERS.source ||
    filters.sort !== DEFAULT_FILTERS.sort ||
    filters.album !== DEFAULT_FILTERS.album;

  /* --------------------------------------------------------------- toast */

  const [toast, setToast] = useState<{
    text: string;
    icon: 'check' | 'folder' | 'trash';
  } | null>(null);
  const toastProgress = useRef(new Animated.Value(0)).current;
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastProgress.stopAnimation();
      gridOpacity.stopAnimation();
    },
    [gridOpacity, toastProgress],
  );

  const toastStyle = useMemo(
    () => ({
      opacity: toastProgress,
      transform: [
        {
          translateY: toastProgress.interpolate({
            inputRange: [0, 1],
            outputRange: [6, 0],
          }),
        },
      ],
    }),
    [toastProgress],
  );

  const showToast = useCallback(
    (text: string, icon: 'check' | 'folder' | 'trash' = 'check') => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      setToast({ text, icon });

      toastProgress.stopAnimation(() => {
        toastProgress.setValue(0);
        Animated.timing(toastProgress, {
          toValue: 1,
          duration: timing.fast,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }).start();
      });

      toastTimer.current = setTimeout(() => {
        Animated.timing(toastProgress, {
          toValue: 0,
          duration: timing.fast,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (finished) setToast(null);
        });
      }, TOAST_MS);
    },
    [toastProgress],
  );

  /* ------------------------------------------------------------- filters */

  /**
   * Commit the draft: fade the current wall out, swap the filters at the dark
   * frame, fade back in. The top bar and the selection bar are outside the
   * animated view, so only the photos move.
   */
  const applyFilters = useCallback(
    (next: Filters) => {
      setFilterOpen(false);
      setSelectedIds(EMPTY_SELECTION);
      gridOpacity.stopAnimation();
      Animated.timing(gridOpacity, {
        toValue: 0,
        duration: GRID_FADE_OUT_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!finished) return;
        setFilters(next);
        // The new wall may be shorter: land on its first row while the grid is
        // still fully faded out, so the swap is never seen.
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
        Animated.timing(gridOpacity, {
          toValue: 1,
          duration: GRID_FADE_IN_MS,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }).start();
      });
    },
    [gridOpacity],
  );

  const openFilter = useCallback(() => setFilterOpen(true), []);
  const closeFilter = useCallback(() => setFilterOpen(false), []);

  /* ----------------------------------------------------------- selection */

  const clearSelection = useCallback(() => setSelectedIds(EMPTY_SELECTION), []);

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next.size ? next : EMPTY_SELECTION;
    });
  }, []);

  // Read by the stable tile handlers without rebuilding them on every toggle.
  const selectionRef = useRef<ReadonlySet<string>>(EMPTY_SELECTION);
  useEffect(() => {
    selectionRef.current = selectedIds;
  }, [selectedIds]);

  const handleTilePress = useCallback(
    (id: string) => {
      if (selectionRef.current.size === 0) {
        navigation.navigate('Preview', { wallpaperId: id });
        return;
      }
      toggleSelection(id);
    },
    [navigation, toggleSelection],
  );

  const handleTileLongPress = useCallback((id: string) => {
    // navigator.vibrate(10) in grid.js
    Vibration.vibrate(10);
    setSelectedIds(previous => {
      // Already selected: long press only re-syncs, it never untoggles.
      if (previous.has(id)) return previous;
      const next = new Set(previous);
      next.add(id);
      return next;
    });
  }, []);

  const handleDelete = useCallback(() => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    Alert.alert(
      t('photos.deleteAlertTitle'),
      t('photos.deleteAlertMessage', { count: ids.length }),
      [
        { text: t('photos.deleteAlertCancel'), style: 'cancel' },
        {
          text: t('photos.deleteAlertConfirm'),
          style: 'destructive',
          onPress: () => {
            deleteWallpapers(ids);
            clearSelection();
            showToast(t('photos.deletedToast', { count: ids.length }), 'trash');
          },
        },
      ],
    );
  }, [clearSelection, selectedIds, showToast, t]);

  const handleAddToAlbum = useCallback(() => {
    if (!selectedIds.size) return;
    if (!poolOptions.length) {
      showToast(t('photos.noAlbumsToast'), 'folder');
      return;
    }
    setPickerOpen(true);
  }, [poolOptions.length, selectedIds.size, showToast, t]);

  const closePicker = useCallback(() => setPickerOpen(false), []);

  const handlePickPool = useCallback(
    (target: Pool) => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      const added = addWallpapersToPool(target.id, ids);
      setPickerOpen(false);
      clearSelection();
      showToast(
        added
          ? t('photos.addedToast', { name: target.name })
          : t('photos.alreadyToast', { name: target.name }),
        'folder',
      );
    },
    [clearSelection, selectedIds, showToast, t],
  );

  // Android back leaves selection mode before it leaves the screen.
  useEffect(() => {
    if (!selectionActive) return;
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        clearSelection();
        return true;
      },
    );
    return () => subscription.remove();
  }, [clearSelection, selectionActive]);

  const handleBack = useCallback(() => {
    if (selectionActive) {
      clearSelection();
      return;
    }
    if (navigation.canGoBack()) navigation.goBack();
  }, [clearSelection, navigation, selectionActive]);

  /* ---------------------------------------------------------------- list */

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<Wallpaper>) => (
      <Tile
        wallpaper={item}
        width={tileWidth}
        height={tileHeight}
        selected={selectedIds.has(item.id)}
        selectionMode={selectionActive}
        onPressTile={handleTilePress}
        onLongPressTile={handleTileLongPress}
      />
    ),
    [
      handleTileLongPress,
      handleTilePress,
      selectedIds,
      selectionActive,
      tileHeight,
      tileWidth,
    ],
  );

  /**
   * numColumns 2 makes FlatList lay the data out as rows: `index` here is the
   * ROW index, so one row advances by the tile height plus one gap. This is
   * what lets the scroller jump to any row without measuring it.
   */
  const getItemLayout = useCallback(
    (_data: ArrayLike<Wallpaper> | null | undefined, index: number) => ({
      length: rowHeight,
      offset: rowHeight * index,
      index,
    }),
    [rowHeight],
  );

  const contentStyle = useMemo(
    () => [
      styles.content,
      { paddingBottom: safeBottom + GRID_BOTTOM_CLEARANCE },
    ],
    [safeBottom],
  );

  /* --------------------------------------------------------------- render */

  return (
    <View style={styles.root}>
      <TopBar
        left={
          <Pressable
            style={({ pressed }) => [
              styles.backBtn,
              pressed && styles.iconBtnPressed,
            ]}
            onPress={handleBack}
            accessibilityRole="button"
            accessibilityLabel={t('photos.backA11y')}
            hitSlop={8}
          >
            <Icon name="chevronLeft" size={22} color={colors.text} />
          </Pressable>
        }
        center={
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={1}>
              {t('photos.title')}
            </Text>
            <Text style={styles.count}>{items.length}</Text>
          </View>
        }
        right={
          // The wrapper is the coach target for `photos.filter`; the pill keeps
          // its own 36-high box inside it.
          <View ref={filterRef} collapsable={false}>
            <ScalePressable
              style={styles.filterBtn}
              pressedScale={0.94}
              onPress={openFilter}
              hitSlop={6}
              haptic
              accessibilityRole="button"
              accessibilityLabel={t('photos.filterA11y')}
            >
              <Text style={styles.filterBtnText}>{t('photos.filter')}</Text>
              {filtersActive ? (
                <View pointerEvents="none" style={styles.filterDot} />
              ) : null}
            </ScalePressable>
          </View>
        }
      />

      {/* Only the wall fades; the header and the selection bar stay put. */}
      <Animated.View style={[styles.listWrap, { opacity: gridOpacity }]}>
        <FlatList
          ref={listRef}
          data={items}
          keyExtractor={keyExtractor}
          numColumns={2}
          renderItem={renderItem}
          getItemLayout={getItemLayout}
          extraData={selectedIds}
          windowSize={7}
          maxToRenderPerBatch={8}
          initialNumToRender={10}
          removeClippedSubviews={false}
          columnWrapperStyle={styles.column}
          contentContainerStyle={contentStyle}
          ListEmptyComponent={<Empty filtered={wallpapers.length > 0} />}
          showsVerticalScrollIndicator={false}
          overScrollMode="never"
          style={styles.list}
        />
      </Animated.View>

      {selectionActive ? (
        <SelectionBar
          count={selectedIds.size}
          bottom={safeBottom + SELECTION_BAR_BOTTOM}
          onDelete={handleDelete}
          onAddToAlbum={handleAddToAlbum}
          onCancel={clearSelection}
        />
      ) : null}

      {toast ? (
        <View
          pointerEvents="none"
          style={[styles.toastLayer, { bottom: safeBottom + TOAST_BOTTOM }]}
        >
          <Animated.View
            accessibilityLiveRegion="polite"
            style={[styles.toast, toastStyle]}
          >
            <Icon name={toast.icon} size={15} color={colors.accent} />
            <Text style={styles.toastText} numberOfLines={2}>
              {toast.text}
            </Text>
          </Animated.View>
        </View>
      ) : null}

      <FilterSheet
        visible={filterOpen}
        filters={filters}
        pools={pools}
        onClose={closeFilter}
        onApply={applyFilters}
      />

      <PoolPickerSheet
        visible={pickerOpen}
        options={poolOptions}
        onPick={handlePickPool}
        onClose={closePicker}
      />
    </View>
  );
}

/* ----------------------------------------------------------------- styles */
/* One StyleSheet at module scope: no style object is built in a render path
   except the hoisted { width, height } tile box. */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar--back + .icon-btn + title + count ---------------------------- */
  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnPressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    flexShrink: 1,
  },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },
  count: {
    flexShrink: 0,
    color: colors.text3,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
  },
  filterBtn: {
    height: 36,
    paddingHorizontal: 14,
    marginRight: -6,
    borderRadius: 18,
    backgroundColor: DISC,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBtnText: { color: colors.text, fontSize: 13, fontWeight: '600' },
  /** A 6px accent dot: a filter is active beyond the defaults. */
  filterDot: {
    position: 'absolute',
    top: 6,
    right: 7,
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.accent,
  },

  /* .wp-grid ------------------------------------------------------------- */
  listWrap: { flex: 1 },
  list: { flex: 1 },
  content: {
    paddingHorizontal: GUTTER,
    paddingTop: 2,
    gap: GRID_GAP,
  },
  column: { gap: GRID_GAP },

  tile: {
    borderRadius: TILE_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  tileImage: { width: '100%', height: '100%' },
  tileScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: `rgba(0,0,0,${SELECTED_SCRIM})`,
  },

  /* .wp-tile__love — 24px glass circle, icon only */
  love: {
    position: 'absolute',
    left: BADGE_INSET,
    bottom: BADGE_INSET,
    width: BADGE_SIZE,
    height: BADGE_SIZE,
    borderRadius: BADGE_SIZE / 2,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* .wp-tile__check — selected: accent fill + white check */
  check: {
    position: 'absolute',
    top: BADGE_INSET,
    right: BADGE_INSET,
    width: BADGE_SIZE,
    height: BADGE_SIZE,
    borderRadius: BADGE_SIZE / 2,
    borderWidth: 1.5,
    borderColor: colors.accent,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /* …and the rest of the wall while a selection is live: the glass ring */
  checkIdle: {
    position: 'absolute',
    top: BADGE_INSET,
    right: BADGE_INSET,
    width: BADGE_SIZE,
    height: BADGE_SIZE,
    borderRadius: BADGE_SIZE / 2,
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.75)',
    backgroundColor: 'rgba(0,0,0,0.25)',
  },

  /* .empty --------------------------------------------------------------- */
  empty: {
    paddingVertical: 46,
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
  emptyTitle: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '700',
    lineHeight: 20,
    textAlign: 'center',
  },
  emptyText: {
    maxWidth: 240,
    color: colors.text2,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },

  /* .selection-bar ------------------------------------------------------- */
  bar: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    height: SELECTION_BAR_H,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 18,
    paddingRight: 8,
    borderRadius: radius.lg,
    backgroundColor: 'rgba(30,29,34,0.96)',
    shadowColor: '#000',
    shadowOpacity: 0.55,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 18 },
    zIndex: 70,
    elevation: 12,
  },
  barCount: {
    flex: 1,
    color: colors.text,
    fontSize: 13,
    fontWeight: '700',
  },
  barBtn: {
    height: 40,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(255,255,255,0.07)',
  },
  barBtnText: {
    color: colors.text,
    fontSize: 13,
    fontWeight: '600',
  },
  barDanger: { color: DANGER },
  /** The icon-only cancel reuses the 40×40 button and rotates the add glyph. */
  barCancelGlyph: { transform: [{ rotate: '45deg' }] },

  /* .toast --------------------------------------------------------------- */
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

  /* .sheet / .scrim ------------------------------------------------------ */
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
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
  sheetHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    marginTop: 9,
    alignSelf: 'center',
    backgroundColor: 'rgba(255,255,255,0.22)',
  },
  sheetHead: {
    paddingTop: 14,
    paddingHorizontal: 20,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  sheetTitle: {
    flex: 1,
    minWidth: 0,
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  iconBtn: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeGlyph: { transform: [{ rotate: '45deg' }] },
  sheetBody: {
    flexShrink: 1,
    paddingTop: 4,
    paddingHorizontal: 20,
    gap: 14,
  },
  sheetDesc: { color: colors.text2, fontSize: 12, lineHeight: 18 },
  sheetEmpty: {
    paddingVertical: 18,
    color: colors.text3,
    fontSize: 13,
    textAlign: 'center',
  },

  /* filter chips --------------------------------------------------------- */
  filterScroll: { flexGrow: 0, flexShrink: 1 },
  filterScrollContent: { paddingBottom: 16 },
  sectionLabel: {
    marginTop: 2,
    marginBottom: 9,
    color: colors.text2,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 14,
  },
  chip: {
    height: 34,
    paddingHorizontal: 14,
    borderRadius: 17,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipActive: { backgroundColor: colors.accent },
  chipPressed: { transform: [{ scale: 0.97 }] },
  chipText: { color: colors.text2, fontSize: 13, fontWeight: '600' },
  chipTextActive: { color: '#FFFFFF' },

  /* .list-group / .list-row ---------------------------------------------- */
  listGroup: {
    backgroundColor: colors.surface2,
    borderRadius: radius.lg,
    overflow: 'hidden',
  },
  pickerScroll: { flexGrow: 0, flexShrink: 1 },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowPressed: { backgroundColor: 'rgba(255,255,255,0.04)' },
  rowDivider: {
    position: 'absolute',
    top: 0,
    left: 14,
    right: 0,
    height: 1,
    backgroundColor: colors.line,
  },
  rowIcon: {
    width: 21,
    height: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: {
    flex: 1,
    minWidth: 0,
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  rowValue: { flexShrink: 0, color: colors.text2, fontSize: 13 },
  rowChevron: { opacity: 0.9 },

  /* .sheet__foot / .btn -------------------------------------------------- */
  sheetFoot: { flexDirection: 'row', gap: 10 },
  btn: {
    flex: 1,
    height: 48,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimary: { backgroundColor: colors.accent },
  btnGhost: { backgroundColor: colors.surface2 },
  btnPressed: { transform: [{ scale: 0.97 }] },
  btnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
});
