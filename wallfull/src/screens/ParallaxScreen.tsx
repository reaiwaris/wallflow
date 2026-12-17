/**
 * 光栅壁纸 — the UI entry for the gyroscope parallax live wallpaper.
 *
 * The Android side already ships the engine (`ParallaxWallpaperService`) and the
 * two bridge calls this page drives:
 *
 *   setParallaxWallpaper(urisCsv)  stores 1..6 layers front→back, re-encodes
 *                                  each into files/parallax/ and resolves
 *                                  `{ ok, needsPick }`
 *   openParallaxPicker()           ACTION_CHANGE_LIVE_WALLPAPER for the service
 *
 * Until now nothing in the app reached them, so the 光栅 wallpaper existed but
 * was unreachable. This screen is that entry: Settings → 光栅壁纸.
 *
 * WHAT THE PAGE IS (gutter 17 → a 341pt column):
 *
 *   .topbar--back   52 + safe-top, back disc 36, title 光栅壁纸 22 / 700 / -0.3
 *   explainer card  #1C1C22, radius 20, padding 16, no border, no inset line:
 *                   the one-sentence behaviour + the OS limitation
 *   grid            three columns, gap 10; every wallpaper in the store, in
 *                   store order. Tiles keep a 3:4 portrait box, radius 12, and
 *                   a tap toggles them — a selected tile wears a 2px accent ring
 *                   drawn ON TOP of the photo (an absolute overlay, so the
 *                   picture never shifts by the border width) plus a numbered
 *                   badge 1..6.
 *   action bar      screen − 34 wide, 56 high, radius 16, #1E1D22 and the tab
 *                   bar's own `0 12px 30px rgba(0,0,0,.35)` shadow: 已选 N/6 on
 *                   the left, the primary 设为光栅壁纸 button on the right,
 *                   disabled under one selection.
 *   status line     a toast-style pill directly above the bar, so the answer of
 *                   the native call (or the 系统面板 step) survives the trip to
 *                   the live-wallpaper preview and back.
 *
 * SELECTION ORDER IS PART OF THE FEATURE. The native module reads the CSV
 * front-to-back: the first image is the layer shown while the phone is still,
 * and every later one is a deeper step of the stack. The page therefore keeps an
 * ORDERED id array, not a Set, and the badge number is the image's position in
 * that stack — deselecting tile 2 renumbers the rest, exactly as the engine will
 * layer them.
 *
 * THE LIMIT IS SIX. `PARALLAX_MAX_LAYERS` mirrors
 * `ParallaxWallpaperService.MAX_LAYERS`; a seventh tap is refused (the selection
 * does not change) and the small inline 最多选择 6 张 hint appears under the
 * explainer for a couple of seconds instead of a dialog. The apply button is
 * also disabled below one selection, so the empty stack can never be sent.
 *
 * THE SELECTION SURVIVES. Every tap writes the ordered ids to AsyncStorage under
 * `wallflow:parallax`, so reopening the screen restores the same photos in the
 * same front-to-back order. The same list is mirrored to the native module
 * (`saveParallaxSelection`), next to the copied layer files that the wallpaper
 * service reads, so the stack does not depend on this screen or the JS runtime
 * staying alive.
 *
 * APPLYING is one call plus, while the system still shows another wallpaper, one
 * intent. `WallpaperModule` answers `needsPick = !selected`; when it is true the
 * page opens the preview and states that confirming 「WallFlow 光栅」 there is
 * what makes it live. Android applies a live wallpaper to BOTH the home and the
 * lock screen — the app cannot scope it to one surface — which is why the card
 * says so before the user picks anything.
 *
 * Every tap and every selection goes through the shared `tap()` haptic
 * (src/services/haptics.ts); a completed store also fires the `success()`
 * pattern. No animation beyond the tile spring and the native bar shadow: the
 * grid itself never animates.
 */
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  FlatList,
  Image,
  NativeModules,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '../components/Icon';
import { TopBar } from '../components/TopBar';
import ScalePressable from '../components/Pressable/ScalePressable';
import { useStore, type Wallpaper } from '../store/state';
import { useT } from '../i18n';
import { success as successHaptic, tap } from '../services/haptics';
import {
  PARALLAX_MAX_LAYERS,
  openParallaxPicker,
  setParallaxWallpaper,
} from '../native/wallpaper';
import { colors, radius, space } from '../theme';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

/** --gutter: the page column is 375 − 34 = 341. */
const GUTTER = space.gutter; // 17
/** The grid's own gap (the .wp-grid rhythm, 10). */
const GRID_GAP = 10;
/** Three columns per row. */
const COLUMNS = 3;
/** .wp-tile style corner, one step tighter than the 16 used by the two-column walls. */
const TILE_RADIUS = 12;
/** 3:4 portrait — width : height = 3 : 4. */
const TILE_ASPECT = 4 / 3;
/** The selected tile's ring: 2px, in the live accent. */
const RING_WIDTH = 2;
/** Numbered badge 1..6, 6px in from the top-right corner. */
const BADGE_SIZE = 22;
const BADGE_INSET = 6;

/** `.tabbar__plus` surface — the action bar's plate. */
const BAR_SURFACE = '#1E1D22';
/** Action bar: 56 high, radius 16, the same shadow as the tab bar's plus. */
const BAR_HEIGHT = 56;
const BAR_RADIUS = radius.lg; // 16
/** How far the bar floats above the safe edge. */
const BAR_BOTTOM_OFFSET = 6;
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;
/** The primary pill inside the bar. */
const ACTION_HEIGHT = 40;
const ACTION_RADIUS = 12;
/** The bar's plus shadow: `0 12px 30px rgba(0, 0, 0, .35)`. */
const BAR_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
} as const;

/** `.wp-tile:active { transform: scale(0.982) }` — the same shallow spring. */
const TILE_PRESSED_SCALE = 0.982;

/** How long 最多选择 6 张 stays up after a refused seventh tap. */
const LIMIT_HINT_MS = 2000;
/** The status pill sits this far above the action bar. */
const STATUS_GAP = 10;

/** The three status lines the page can show — translation keys. */
const STATUS_PICKER = 'parallax.statusPicker';
const STATUS_APPLIED = 'parallax.statusApplied';
const STATUS_FAILED = 'parallax.statusFailed';

/** The a11y radio-shaped state pair, allocated once. */
const A11Y_SELECTED = { selected: true };
const A11Y_UNSELECTED = { selected: false };
const A11Y_DISABLED = { disabled: true };

/** No selection is a shared empty array, so a toggle starts from a stable value. */
const EMPTY_SELECTION: readonly string[] = [];

/** Where the ordered selection is restored from when the screen reopens. */
const PARALLAX_STORAGE_KEY = 'wallflow:parallax';

/**
 * The native half of the persistence: `WallpaperModule.saveParallaxSelection`
 * stores the same ordered ids next to the copied layer files. Optional because
 * an older APK may not expose it yet.
 */
type ParallaxSelectionBridge = {
  saveParallaxSelection?: (idsJson: string) => Promise<unknown>;
};

/** A stored JSON array as the ordered selection; anything malformed is empty. */
function parseStoredSelection(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_SELECTION;
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!Array.isArray(decoded)) return EMPTY_SELECTION;
    const ids: string[] = [];
    for (const entry of decoded as unknown[]) {
      if (typeof entry !== 'string') continue;
      const id = entry.trim();
      if (id.length === 0 || ids.includes(id)) continue;
      ids.push(id);
      if (ids.length >= PARALLAX_MAX_LAYERS) break;
    }
    return ids;
  } catch (error) {
    console.warn('[wallflow] could not read the parallax selection', error);
    return EMPTY_SELECTION;
  }
}

/** Mirrors the selection natively; a missing bridge / failure never breaks a tap. */
function rememberParallaxSelection(ids: readonly string[]): void {
  const bridge = NativeModules.WallpaperModule as
    | ParallaxSelectionBridge
    | undefined;
  const save = bridge?.saveParallaxSelection;
  if (typeof save !== 'function') return;
  try {
    void save
      .call(bridge, JSON.stringify(ids))
      .catch(error =>
        console.warn('[wallflow] could not save the parallax selection natively', error),
      );
  } catch (error) {
    console.warn('[wallflow] could not save the parallax selection natively', error);
  }
}

/* -------------------------------------------------------------------- tile */

type TileProps = {
  wallpaper: Wallpaper;
  /** Outer tile box, 3:4, from the measured window. */
  width: number;
  height: number;
  /**
   * 1-based position in the front-to-back stack, or 0 when the tile is not
   * selected. It is the badge number, not the grid index.
   */
  position: number;
  /** The screen's one toggle handler; it takes the wallpaper id, never the tile. */
  onPressTile: (id: string) => void;
};

/**
 * One grid tile. Memoised on primitives + the wallpaper record, so toggling one
 * selection only re-renders the tiles whose `position` actually changed — the
 * photos never re-decode.
 */
function TileView({ wallpaper, width, height, position, onPressTile }: TileProps) {
  const { id, title } = wallpaper;
  const handlePress = useCallback(() => onPressTile(id), [id, onPressTile]);
  const selected = position > 0;

  return (
    <ScalePressable
      style={[styles.tile, { width, height }]}
      pressedScale={TILE_PRESSED_SCALE}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={selected ? A11Y_SELECTED : A11Y_UNSELECTED}
    >
      <Image
        source={{ uri: wallpaper.uri }}
        style={styles.tileImage}
        resizeMode="cover"
        fadeDuration={0}
      />

      {/* The ring is an overlay, so a selected tile never resizes the photo. */}
      {selected ? <View pointerEvents="none" style={styles.ring} /> : null}

      {selected ? (
        <View pointerEvents="none" style={styles.badge}>
          <Text style={styles.badgeText}>{position}</Text>
        </View>
      ) : null}
    </ScalePressable>
  );
}

const Tile = memo(TileView);

/* ------------------------------------------------------------- explainer */

type ExplainerProps = {
  /** True while the 最多选择 6 张 hint is up. */
  limitHint: boolean;
};

/**
 * The one card above the wall: what the feature does and what the OS does to it.
 * Deliberately short — the page is a picker, not a manual — and it carries no
 * border and no hairline, so it reads as the same surface as every other card.
 */
const Explainer = memo(function Explainer({ limitHint }: ExplainerProps) {
  const t = useT();
  return (
    <View style={styles.header}>
      <View style={styles.card}>
        <View style={styles.cardIcon}>
          <Icon name="sparkles" size={18} color={colors.accent} />
        </View>
        <View style={styles.cardBody}>
          <Text style={styles.cardTitle}>{t('parallax.cardTitle')}</Text>
          <Text style={styles.cardHint}>{t('parallax.cardHint')}</Text>
        </View>
      </View>

      {limitHint ? (
        <Text
          style={styles.limitHint}
          accessibilityLiveRegion="polite"
          numberOfLines={1}
        >
          {t('parallax.limitHint')}
        </Text>
      ) : null}
    </View>
  );
});

/* ------------------------------------------------------------------- list */

function EmptyState() {
  const t = useT();
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Icon name="image" size={24} color={colors.text3} />
      </View>
      <Text style={styles.emptyTitle}>{t('parallax.emptyTitle')}</Text>
      <Text style={styles.emptyText}>{t('parallax.emptyText')}</Text>
    </View>
  );
}

const Empty = memo(EmptyState);

const keyExtractor = (item: Wallpaper) => item.id;

/* ----------------------------------------------------------------- screen */

type Nav = NativeStackNavigationProp<RootStackParamList>;

export default function ParallaxScreen() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const navigation = useNavigation<Nav>();
  const t = useT();

  /** Every wallpaper in the store, in store order. */
  const wallpapers = useStore(state => state.wallpapers);

  /**
   * The chosen ids, FRONT TO BACK. An array rather than a Set because the order
   * is the layer stack: `setParallaxWallpaper` stores the CSV in this order.
   */
  const [selectedIds, setSelectedIds] =
    useState<readonly string[]>(EMPTY_SELECTION);
  /** Read by the stable tile handler without rebuilding it on every toggle. */
  const selectedRef = useRef<readonly string[]>(EMPTY_SELECTION);

  const [limitHint, setLimitHint] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** False until the stored selection has been read, so it is not overwritten. */
  const [hydrated, setHydrated] = useState(false);
  const limitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** The selection write: keeps the ref in step with the state in one place. */
  const commitSelection = useCallback((next: readonly string[]) => {
    selectedRef.current = next;
    setSelectedIds(next);
  }, []);

  // Reopening the screen restores the ordered stack, before anything can write
  // an empty selection over it. A tap that happens while the read is in flight
  // wins over the stored list.
  useEffect(() => {
    let cancelled = false;

    const restore = async () => {
      let restored: readonly string[] = EMPTY_SELECTION;
      try {
        const raw = await AsyncStorage.getItem(PARALLAX_STORAGE_KEY);
        restored = parseStoredSelection(raw);
      } catch (error) {
        console.warn('[wallflow] could not restore the parallax selection', error);
      }
      if (cancelled) return;
      if (selectedRef.current.length === 0) commitSelection(restored);
      setHydrated(true);
    };

    void restore();
    return () => {
      cancelled = true;
    };
  }, [commitSelection]);

  // Every change is written for the screen's own restore and mirrored natively
  // next to the copied layer files the wallpaper service paints.
  useEffect(() => {
    if (!hydrated) return;
    AsyncStorage.setItem(
      PARALLAX_STORAGE_KEY,
      JSON.stringify(selectedIds),
    ).catch(error => {
      console.warn('[wallflow] could not save the parallax selection', error);
    });
    rememberParallaxSelection(selectedIds);
  }, [hydrated, selectedIds]);

  /** Show 最多选择 6 张 for a moment, replacing any earlier timer. */
  const flagLimit = useCallback(() => {
    setLimitHint(true);
    if (limitTimer.current) clearTimeout(limitTimer.current);
    limitTimer.current = setTimeout(() => {
      limitTimer.current = null;
      setLimitHint(false);
    }, LIMIT_HINT_MS);
  }, []);

  // A screen can unmount while the hint is still counting down.
  useEffect(
    () => () => {
      if (limitTimer.current) clearTimeout(limitTimer.current);
      limitTimer.current = null;
    },
    [],
  );

  /* --------------------------------------------------------------- toggle */

  /**
   * One tap = one selection change + one tick. Deselecting renumbers the stack
   * (the tiles read their badge from the new array); a seventh image is refused
   * and only raises the hint — the selection itself is untouched.
   */
  const toggleTile = useCallback(
    (id: string) => {
      tap();
      const current = selectedRef.current;
      // A new selection invalidates whatever the last apply answered.
      setStatus(null);

      if (current.includes(id)) {
        if (limitTimer.current) {
          clearTimeout(limitTimer.current);
          limitTimer.current = null;
        }
        setLimitHint(false);
        commitSelection(current.filter(entry => entry !== id));
        return;
      }

      if (current.length >= PARALLAX_MAX_LAYERS) {
        flagLimit();
        return;
      }

      if (limitTimer.current) {
        clearTimeout(limitTimer.current);
        limitTimer.current = null;
      }
      setLimitHint(false);
      commitSelection([...current, id]);
    },
    [commitSelection, flagLimit],
  );

  /* ---------------------------------------------------------------- apply */

  /** wallpaper id → its uri, so a press never walks the whole library. */
  const uriById = useMemo(() => {
    const map = new Map<string, string>();
    wallpapers.forEach(wallpaper => map.set(wallpaper.id, wallpaper.uri));
    return map;
  }, [wallpapers]);

  /**
   * 设为光栅壁纸. Stores the ordered stack, then — only when the system still
   * shows another wallpaper — opens the live-wallpaper preview. Both native
   * helpers never throw; the failure line is decided from `ok`.
   */
  const handleApply = useCallback(async () => {
    if (busy) return;
    const ids = selectedRef.current;
    if (!ids.length) return;

    tap();
    const uris = ids
      .map(id => uriById.get(id))
      .filter((uri): uri is string => typeof uri === 'string' && uri.length > 0);
    if (!uris.length) {
      setStatus(STATUS_FAILED);
      return;
    }

    setBusy(true);
    setStatus(null);
    try {
      const result = await setParallaxWallpaper(uris, [...ids]);
      if (!result.ok) {
        setStatus(STATUS_FAILED);
        return;
      }

      successHaptic();
      if (result.needsPick) {
        // Android gives an app no API to bind a WallpaperService itself: the
        // system preview is the only route to actually showing the stack.
        await openParallaxPicker();
        setStatus(STATUS_PICKER);
      } else {
        setStatus(STATUS_APPLIED);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, uriById]);

  /* ------------------------------------------------------------- geometry */

  const tileWidth = (width - GUTTER * 2 - GRID_GAP * (COLUMNS - 1)) / COLUMNS;
  const tileHeight = tileWidth * TILE_ASPECT;

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const barBottom = safeBottom + BAR_BOTTOM_OFFSET;

  /** Stack position per id (1-based); an unselected tile reads 0. */
  const positions = useMemo(() => {
    const map = new Map<string, number>();
    selectedIds.forEach((id, index) => map.set(id, index + 1));
    return map;
  }, [selectedIds]);

  /* ---------------------------------------------------------------- list */

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<Wallpaper>) => (
      <Tile
        wallpaper={item}
        width={tileWidth}
        height={tileHeight}
        position={positions.get(item.id) ?? 0}
        onPressTile={toggleTile}
      />
    ),
    [positions, tileHeight, tileWidth, toggleTile],
  );

  const header = useMemo(
    () => <Explainer limitHint={limitHint} />,
    [limitHint],
  );

  const contentStyle = useMemo(
    () => [
      styles.content,
      {
        paddingBottom: barBottom + BAR_HEIGHT + STATUS_GAP * 2 + 24,
      },
    ],
    [barBottom],
  );

  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  const backStyle = useCallback(
    ({ pressed }: { pressed: boolean }) =>
      pressed ? styles.backPressed : styles.backBtn,
    [],
  );

  const canApply = selectedIds.length > 0 && !busy;

  /* -------------------------------------------------------------- render */

  return (
    <View style={styles.root}>
      <TopBar
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('parallax.backA11y')}
            hitSlop={8}
            onPress={goBack}
            style={backStyle}
          >
            <Icon name="chevronLeft" size={22} color={colors.text} />
          </Pressable>
        }
        center={
          <Text style={styles.title} numberOfLines={1}>
            {t('parallax.title')}
          </Text>
        }
      />

      <FlatList
        data={wallpapers}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        numColumns={COLUMNS}
        ListHeaderComponent={header}
        ListEmptyComponent={<Empty />}
        columnWrapperStyle={styles.column}
        contentContainerStyle={contentStyle}
        extraData={positions}
        initialNumToRender={12}
        maxToRenderPerBatch={9}
        windowSize={7}
        removeClippedSubviews={false}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        style={styles.list}
      />

      {status ? (
        <View
          pointerEvents="none"
          style={[styles.statusLayer, { bottom: barBottom + BAR_HEIGHT + STATUS_GAP }]}
        >
          <View style={styles.statusPill}>
            <Text
              style={styles.statusText}
              accessibilityLiveRegion="polite"
              numberOfLines={3}
            >
              {t(status)}
            </Text>
          </View>
        </View>
      ) : null}

      <View style={[styles.bar, { bottom: barBottom }]}>
        <Text style={styles.barCount} numberOfLines={1}>
          {t('parallax.selectedCount', {
            count: selectedIds.length,
            max: PARALLAX_MAX_LAYERS,
          })}
        </Text>

        <ScalePressable
          style={[styles.action, !canApply && styles.actionDisabled]}
          pressedScale={0.97}
          onPress={handleApply}
          disabled={!canApply}
          accessibilityRole="button"
          accessibilityLabel={t('parallax.applyA11y')}
          accessibilityState={canApply ? undefined : A11Y_DISABLED}
        >
          <Text style={[styles.actionText, !canApply && styles.actionTextDisabled]}>
            {busy ? t('parallax.applying') : t('parallax.apply')}
          </Text>
        </ScalePressable>
      </View>
    </View>
  );
}

/* ----------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar--back -------------------------------------------------------- */
  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backPressed: { backgroundColor: 'rgba(255, 255, 255, 0.08)' },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },

  /* explainer card ------------------------------------------------------- */
  header: { paddingBottom: GRID_GAP },
  card: {
    backgroundColor: colors.cardTop,
    borderRadius: radius.xl, // 20
    padding: 16,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  cardIcon: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(255, 0, 104, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardBody: { flex: 1, minWidth: 0, gap: 4 },
  cardTitle: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
    lineHeight: 22,
  },
  cardHint: {
    color: colors.text3,
    fontSize: 12,
    lineHeight: 17,
  },
  limitHint: {
    marginTop: 8,
    color: colors.text3,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },

  /* three-column wall ---------------------------------------------------- */
  list: { flex: 1 },
  content: {
    paddingHorizontal: GUTTER,
    paddingTop: 2,
    gap: GRID_GAP,
  },
  column: { gap: GRID_GAP, justifyContent: 'flex-start' },

  tile: {
    borderRadius: TILE_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  tileImage: { width: '100%', height: '100%' },
  /** The 2px accent border, painted over the photo instead of around it. */
  ring: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: TILE_RADIUS,
    borderWidth: RING_WIDTH,
    borderColor: colors.accent,
  },
  badge: {
    position: 'absolute',
    top: BADGE_INSET,
    right: BADGE_INSET,
    width: BADGE_SIZE,
    height: BADGE_SIZE,
    borderRadius: BADGE_SIZE / 2,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 15,
  },

  /* empty state ---------------------------------------------------------- */
  empty: {
    paddingVertical: 42,
    paddingHorizontal: 20,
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

  /* status pill + action bar --------------------------------------------- */
  statusLayer: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    alignItems: 'center',
    zIndex: 69,
  },
  statusPill: {
    maxWidth: '100%',
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 999,
    backgroundColor: 'rgba(30, 29, 34, 0.96)',
  },
  statusText: {
    color: colors.text2,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
    textAlign: 'center',
  },
  bar: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    height: BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 16,
    paddingRight: 8,
    borderRadius: BAR_RADIUS,
    backgroundColor: BAR_SURFACE,
    zIndex: 70,
    ...BAR_SHADOW,
  },
  barCount: {
    flex: 1,
    minWidth: 0,
    color: colors.text,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  action: {
    flexShrink: 0,
    height: ACTION_HEIGHT,
    paddingHorizontal: 16,
    borderRadius: ACTION_RADIUS,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionDisabled: { backgroundColor: colors.surface2 },
  actionText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  actionTextDisabled: { color: colors.text3 },
});
