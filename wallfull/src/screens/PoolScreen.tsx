/**
 * 专辑详情 — port of src/views/grid.js (pool scope) and the matching CSS.
 *
 *   .topbar--back    height 52, padding 0 17, row, align center, gap 10
 *   .icon-btn--back  36×36 circle, margin-left -8, margin-right -6, glyph 22
 *   .topbar__title   22 / 700 / -0.3, single line with ellipsis
 *   .icon-btn        36×36, margin-right -6, glyph 24 → the "…" manager button
 *
 *   .screen--tight   side gutters 17
 *   .wp-grid         two columns, gap 10, padding 2 0 6 (`grid.js` markup)
 *   .wp-tile         radius 16, aspect 3 / 4, surface-2, clipped — one
 *                    continuous photo wall, no white borders or inner padding;
 *                    :active scale(.982) on the tile
 *   .wp-tile__check  24×24 ring, top 8 right 8, border 1.5 rgba(255,255,255,.75),
 *                    rgba(0,0,0,.25) glass, 14px white check;
 *                    selected = accent fill + accent ring
 *   .wp-tile--selected img { filter: brightness(.72) } → 28% black scrim,
 *                    because React Native has no CSS filters
 *   .wp-tile__love   24×24 glass circle (rgba(0,0,0,.45)), left 8 bottom 8,
 *                    13px accent heart, icon only (the count pill was dropped
 *                    on purpose)
 *   .empty           54 icon disc, title 15/700, body 12/1.5, padding 46 24
 *   .fab             the tab bar's plus, floated low: 56×56, radius 16,
 *                    surface #1E1D22, 0 12 30 rgba(0,0,0,.35) shadow, 28px add
 *                    glyph, right 17, bottom = insets.bottom + 24 (just above
 *                    the system bar). Shared with RuleScreen through
 *                    src/components/FloatingAdd.tsx, so the two cannot drift.
 *   .selection-bar   60 tall, radius 16, side 17, bottom safe-area + 6,
 *                    rgba(30,29,34,.96), count 13/700 flex 1,
 *                    buttons 40 tall / radius 10 / 13/600 / rgba(255,255,255,.07),
 *                    and the icon-only cancel at the end
 *   .toast           pill, padding 11 16, 13/600, 15px accent icon,
 *                    bottom safe-area + 84 (detail screens)
 *
 * Behaviour from grid.js:
 *   long press (380ms) → selection mode + 10ms Vibration, like `navigator.vibrate`
 *   tap                → preview, or toggle while a selection exists
 *   +                  → system picker (services/importer, the same image-picker
 *                        path AddSheet uses) appends to THIS album
 *   bar → 归档 / 加入专辑 / 取消, and it is not mounted at all while nothing is
 *         selected
 *
 * The album header's "…" opens the manager sheet (重命名 / 删除), which is the
 * subset of openPoolManager() the RN store models: `Pool` has no rotationMode.
 *
 * The store has no archive mutation yet, so 归档 writes the same `archived`
 * flag the WebView build uses (`actions.archiveWallpapers`) through
 * `useStore.setState` and this screen filters it out — no data is deleted.
 * Promote it into store/state.ts once that file grows the action.
 *
 * Smoothness: one FlatList with getItemLayout / windowSize 5 /
 * maxToRenderPerBatch 3 / removeClippedSubviews off, a memoised tile, hoisted
 * styles, and only native-driver opacity/transform animations.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  BackHandler,
  Easing,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  Vibration,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  FLOATING_ADD_LOW_BOTTOM,
  FloatingAdd,
} from '../components/FloatingAdd';
import { Icon, type IconName } from '../components/Icon';
import ScalePressable from '../components/Pressable/ScalePressable';
import { useT } from '../i18n';
import { tap } from '../services/haptics';
import { importImages } from '../services/importer';
import { canAddPhotos, requestLicenceSheet } from '../services/licence';
import { useStore, type Pool, type Wallpaper } from '../store/state';
import { colors, radius, space, timing } from '../theme';
import type { RootStackParamList } from '../../App';
import { LicenceLimitSheet } from './AllPhotosScreen';

/* ------------------------------------------------------------------ tokens */

/** --gutter */
const GUTTER = space.gutter;
/** --topbar-h */
const TOPBAR_H = 52;
/** .wp-grid gap (the reference screen uses the tighter 10px rhythm). */
const GRID_GAP = 10;
/** .wp-tile border-radius */
const TILE_RADIUS = radius.lg;
/** .wp-tile aspect-ratio: 3 / 4 */
const TILE_ASPECT = 4 / 3;
/** .wp-tile__check / .wp-tile__love — 24×24 at 8px from the edges. */
const BADGE_SIZE = 24;
const BADGE_INSET = 8;
/** .selection-bar height / bottom offset / pull-in travel (140% of 60 = 84). */
const SELECTION_BAR_H = 60;
const SELECTION_BAR_BOTTOM = 6;
const SELECTION_BAR_TRAVEL = SELECTION_BAR_H + 24;
/** grid.js long press: setTimeout(..., 380). */
const LONG_PRESS_MS = 380;
/** `.screen` bottom on detail screens: safe + 28, plus .wp-grid's 6px. */
const GRID_BOTTOM_CLEARANCE = 34;
/** ui.js toast(message, { timeout: 2200 }). */
const TOAST_MS = 2200;
/** `.device:not(.has-tabbar) .toast-layer { bottom: safe + 84 }`. */
const TOAST_BOTTOM = 84;
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;
/** components.css .sheet surface + motion. */
const SHEET_BG = '#17171B';
const SHEET_ENTER_MS = 260;
const SHEET_ENTER_OFFSET = 40;
const SHEET_EASE = Easing.bezier(0.16, 1, 0.3, 1);
/** .list-row--danger */
const DANGER = '#FF5D5D';

/** `.wp-tile--selected img { filter: brightness(0.72) }` → 1 − 0.72. */
const SELECTED_SCRIM = 0.28;

type Nav = NativeStackNavigationProp<RootStackParamList>;

/**
 * The WebView build stores `archived` on every wallpaper (src/state.js). The RN
 * `Wallpaper` type has not grown that field yet, so the soft flag is written
 * through this view of the record instead of duplicating a store.
 */
type ArchivedWallpaper = { archived?: boolean };

function isArchived(wallpaper: Wallpaper): boolean {
  return (wallpaper as Wallpaper & ArchivedWallpaper).archived === true;
}

/**
 * actions.archiveWallpapers(ids) — flips the flag, never removes anything, so
 * the wallpapers stay in the library (persisted together with the records).
 */
function archiveWallpapers(ids: string[]): void {
  const targets = new Set(ids);
  useStore.setState((state) => ({
    wallpapers: state.wallpapers.map((wallpaper) =>
      targets.has(wallpaper.id) ? { ...wallpaper, archived: true } : wallpaper
    ),
  }));
}

/**
 * actions.addToPool(poolId, ids) — appends the ids that are not in the album
 * yet, continuing its orderIndex run. Returns false when nothing was added,
 * which the caller turns into 已在「专辑」中 instead of 已加入.
 */
function addWallpapersToPool(poolId: string, ids: string[]): boolean {
  if (!ids.length) return false;
  const state = useStore.getState();
  const existing = new Set(
    state.poolItems
      .filter((item) => item.poolId === poolId)
      .map((item) => item.wallpaperId)
  );
  const fresh = ids.filter((id) => !existing.has(id));
  if (!fresh.length) return false;

  const nextOrder = state.poolItems.reduce(
    (max, item) => (item.poolId === poolId ? Math.max(max, item.orderIndex + 1) : max),
    0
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

/* ------------------------------------------------------------------ glyphs */

/**
 * The RN Icon set ships no archive / pencil glyph yet, so these two exact
 * MingCute paths are inlined from the WebView build's icons-mingcute.js.
 * Everything else keeps using <Icon />.
 */
const EXTRA_GLYPHS = {
  archive:
    'M3 9h18v10c-.017.43-.129.83-.386 1.181c-.385.526-.973.793-1.614.819H5c-1.146-.046-1.954-.854-2-2Zm8 6.185c-.254-.254-.5-.577-.867-.674c-.727-.19-1.412.495-1.221 1.221c.051.198.127.301.26.454l2.121 2.121c.205.179.429.293.707.293s.502-.114.707-.293l2.121-2.121c.133-.152.209-.256.26-.454c.191-.726-.494-1.411-1.221-1.221c-.367.097-.613.42-.867.674V12c-.06-1.039-1.425-1.407-1.898-.44A1 1 0 0 0 11 12ZM20.955 7H3.045c.112-.39.262-.7.541-1L6 3.586A2.12 2.12 0 0 1 7.414 3h9.172A2.12 2.12 0 0 1 18 3.586L20.414 6c.279.3.429.61.541 1',
  pencil:
    'm17.827 13.241l-7.173 7.174l-.241.205c-.349.253-.748.364-1.174.381H4.006c-.574-.033-.977-.437-1.01-1.011v-5.232a2 2 0 0 1 .099-.619c.1-.307.27-.56.487-.795l7.174-7.174Zm1.414-1.414L12.17 4.756l1.726-1.726c.353-.323.76-.537 1.243-.578c.604-.052 1.145.176 1.585.578l4.243 4.242c.646.707.794 1.742.231 2.552l-.231.277Z',
} as const;

type ExtraGlyphName = keyof typeof EXTRA_GLYPHS;

function ExtraGlyph({
  name,
  size = 22,
  color = colors.text,
}: {
  name: ExtraGlyphName;
  size?: number;
  color?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path d={EXTRA_GLYPHS[name]} fill={color} />
    </Svg>
  );
}

/* -------------------------------------------------------------------- tile */

type TileProps = {
  wallpaper: Wallpaper;
  width: number;
  height: number;
  selected: boolean;
  onPressTile: (id: string) => void;
  onLongPressTile: (id: string) => void;
};

/**
 * One .wp-tile. Memoised on primitives + the wallpaper record, so toggling a
 * selection only re-renders the two tiles that changed — the images never
 * re-decode. The check ring is only mounted on selected tiles, matching
 * `.wp-tile__check { opacity: 0 }` until `.wp-tile--selected`. The tile presses
 * in with `.wp-tile:active { transform: scale(0.982) }`; long press keeps the
 * 380ms / 10ms-vibration rhythm from grid.js.
 */
function TileView({ wallpaper, width, height, selected, onPressTile, onLongPressTile }: TileProps) {
  return (
    <ScalePressable
      style={[styles.tile, { width, height }]}
      pressedScale={0.982}
      onPress={() => onPressTile(wallpaper.id)}
      onLongPress={() => onLongPressTile(wallpaper.id)}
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

      {selected ? (
        <View pointerEvents="none" style={styles.check}>
          <Icon name="check" size={14} color="#FFFFFF" />
        </View>
      ) : null}
    </ScalePressable>
  );
}

const Tile = React.memo(TileView);

/* ----------------------------------------------------------- selection bar */

type SelectionBarProps = {
  count: number;
  /** safe bottom + 6 */
  bottom: number;
  onArchive: () => void;
  onAddToAlbum: () => void;
  onCancel: () => void;
};

/** .selection-bar — rises from below on mount, unmounted while empty. */
function SelectionBar({ count, bottom, onArchive, onAddToAlbum, onCancel }: SelectionBarProps) {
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
    [progress]
  );

  return (
    <Animated.View style={[styles.bar, { bottom }, enterStyle]}>
      <Text style={styles.barCount} numberOfLines={1}>
        {t('photos.selectedCount', { count })}
      </Text>

      <ScalePressable
        style={styles.barBtn}
        onPress={onArchive}
        accessibilityRole="button"
        accessibilityLabel={t('pool.archive')}
      >
        <ExtraGlyph name="archive" size={16} color={colors.text} />
        <Text style={styles.barBtnText}>{t('pool.archive')}</Text>
      </ScalePressable>

      <ScalePressable
        style={styles.barBtn}
        onPress={onAddToAlbum}
        accessibilityRole="button"
        accessibilityLabel={t('photos.addToAlbum')}
      >
        <Icon name="folder" size={16} color={colors.text} />
        <Text style={styles.barBtnText}>{t('photos.addToAlbum')}</Text>
      </ScalePressable>

      {/* .selection-bar__btn — the icon-only cancel at the right edge */}
      <ScalePressable
        style={styles.barBtn}
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel={t('common.cancel')}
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

/** .sheet / .scrim shared by the manager and the album picker. */
function Sheet({ visible, title, onClose, children }: SheetProps) {
  const t = useT();
  const insets = useSafeAreaInsets();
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
      <KeyboardAvoidingView
        style={styles.sheetRoot}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.close')}
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            { paddingBottom: safeBottom + 22, transform: [{ translateY: sheetY }] },
          ]}
        >
          <View style={styles.sheetHandle} />

          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {title}
            </Text>
            <Pressable
              style={({ pressed }) => [styles.iconBtn, pressed && styles.iconBtnPressed]}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              hitSlop={4}
            >
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </Pressable>
          </View>

          <View style={styles.sheetBody}>{children}</View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/* ------------------------------------------------------------- list rows */

function SheetRow({
  icon,
  label,
  value,
  onPress,
  divider,
  danger,
  chevron = true,
}: {
  icon: React.ReactNode;
  label: string;
  value?: string;
  onPress: () => void;
  divider?: boolean;
  danger?: boolean;
  /** pickPool() rows have no chevron; the manager rows do */
  chevron?: boolean;
}) {
  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {divider ? <View style={styles.rowDivider} /> : null}
      <View style={styles.rowIcon}>{icon}</View>
      <Text style={[styles.rowLabel, danger && styles.rowLabelDanger]} numberOfLines={1}>
        {label}
      </Text>
      {value ? <Text style={styles.rowValue}>{value}</Text> : null}
      {chevron ? (
        <View style={styles.rowChevron}>
          <Icon name="chevronRight" size={18} color={colors.text} />
        </View>
      ) : null}
    </Pressable>
  );
}

/* ---------------------------------------------------------- manage sheet */

type ManageSheetProps = {
  visible: boolean;
  pool: Pool | undefined;
  onClose: () => void;
  onDeleted: () => void;
};

/** openPoolManager() reduced to what the RN `Pool` type can do: rename/delete. */
function ManageSheet({ visible, pool, onClose, onDeleted }: ManageSheetProps) {
  const t = useT();
  const renamePool = useStore((state) => state.renamePool);
  const deletePool = useStore((state) => state.deletePool);

  const [mode, setMode] = useState<'menu' | 'rename'>('menu');
  const [name, setName] = useState('');
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setMode('menu');
    setName(pool?.name ?? '');
    setFocused(false);
    setError(null);
  }, [visible, pool]);

  const handleRename = useCallback(() => {
    if (!pool) return;
    if (!name.trim()) {
      setError(t('pool.nameRequired'));
      return;
    }
    renamePool(pool.id, name);
    onClose();
  }, [name, onClose, pool, renamePool, t]);

  const handleDelete = useCallback(() => {
    if (!pool) return;
    onClose();
    Alert.alert(
      t('pool.deleteAlbum'),
      t('pool.deleteMessage', { name: pool.name }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'),
          style: 'destructive',
          onPress: () => {
            if (deletePool(pool.id)) onDeleted();
          },
        },
      ],
    );
  }, [deletePool, onClose, onDeleted, pool, t]);

  return (
    <Sheet
      visible={visible}
      title={pool?.name ?? t('pool.fallbackName')}
      onClose={onClose}
    >
      {mode === 'menu' ? (
        <View style={styles.listGroup}>
          <SheetRow
            icon={<ExtraGlyph name="pencil" size={22} color={colors.text} />}
            label={t('pool.rename')}
            onPress={() => setMode('rename')}
          />
          {pool && pool.kind !== 'favorites' ? (
            <SheetRow
              icon={<Icon name="trash" size={22} color={colors.text} />}
              label={t('pool.deleteAlbum')}
              divider
              danger
              onPress={handleDelete}
            />
          ) : null}
        </View>
      ) : (
        <>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>{t('pool.nameLabel')}</Text>
            <TextInput
              value={name}
              onChangeText={(value) => {
                setName(value);
                if (error) setError(null);
              }}
              placeholder={t('pool.namePlaceholder')}
              placeholderTextColor={colors.text3}
              style={[styles.input, focused && styles.inputFocused]}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onSubmitEditing={handleRename}
              returnKeyType="done"
              maxLength={40}
              autoFocus
              autoCorrect={false}
              selectionColor={colors.accent}
            />
            {error ? <Text style={styles.fieldError}>{error}</Text> : null}
          </View>

          <View style={styles.sheetFoot}>
            <Pressable
              style={({ pressed }) => [styles.btn, styles.btnGhost, pressed && styles.btnPressed]}
              onPress={() => {
                setMode('menu');
                setName(pool?.name ?? '');
              }}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            >
              <Text style={styles.btnText}>{t('common.cancel')}</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [
                styles.btn,
                styles.btnPrimary,
                pressed && styles.btnPressed,
              ]}
              onPress={handleRename}
              accessibilityRole="button"
              accessibilityLabel={t('common.save')}
            >
              <Text style={styles.btnText}>{t('common.save')}</Text>
            </Pressable>
          </View>
        </>
      )}
    </Sheet>
  );
}

/* ---------------------------------------------------------- pool picker */

type PoolOption = { pool: Pool; count: number };

type PoolPickerSheetProps = {
  visible: boolean;
  options: PoolOption[];
  onPick: (pool: Pool) => void;
  onClose: () => void;
};

/** pickPool() — 加入专辑 source list, current album excluded. */
function PoolPickerSheet({ visible, options, onPick, onClose }: PoolPickerSheetProps) {
  const t = useT();
  return (
    <Sheet visible={visible} title={t('photos.addToAlbum')} onClose={onClose}>
      <Text style={styles.sheetDesc}>{t('photos.addToAlbumDesc')}</Text>

      <ScrollView
        style={styles.pickerScroll}
        contentContainerStyle={styles.listGroup}
        showsVerticalScrollIndicator={false}
      >
        {options.map(({ pool, count }, index) => (
          <SheetRow
            key={pool.id}
            icon={
              <Icon
                name={pool.kind === 'favorites' ? 'heart' : 'folder'}
                size={22}
                color={colors.text}
              />
            }
            label={pool.name}
            value={t('preview.photoCount', { count })}
            divider={index > 0}
            chevron={false}
            onPress={() => onPick(pool)}
          />
        ))}
      </ScrollView>
    </Sheet>
  );
}

/* ------------------------------------------------------------------ screen */

const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();

const keyExtractor = (item: Wallpaper) => item.id;

export default function PoolScreen() {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const navigation = useNavigation<Nav>();
  const route = useRoute<RouteProp<RootStackParamList, 'Pool'>>();
  const { poolId } = route.params;

  /* narrow selectors: whole slices only, so zustand keeps Object.is equality */
  const pool = useStore((state) => state.pools.find((entry) => entry.id === poolId));
  const wallpapers = useStore((state) => state.wallpapers);
  const poolItems = useStore((state) => state.poolItems);
  const pools = useStore((state) => state.pools);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(EMPTY_SELECTION);
  const [manageOpen, setManageOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** The free-tier ceiling sheet; opened when an import would cross 30 photos. */
  const [limitOpen, setLimitOpen] = useState(false);

  const [toast, setToast] = useState<{ text: string; icon: IconName } | null>(null);
  const toastProgress = useRef(new Animated.Value(0)).current;
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const selectionActive = selectedIds.size > 0;

  /** Tile box: (width − 2 gutters − column gap) / 2, then 3:4. */
  const tileWidth = (width - GUTTER * 2 - GRID_GAP) / 2;
  const tileHeight = tileWidth * TILE_ASPECT;
  const rowHeight = tileHeight + GRID_GAP;

  /* ------------------------------------------------------------- derived */

  /** select.poolWallpapers(poolId), album order, archived records dropped. */
  const items = useMemo(() => {
    const order = new Map<string, number>();
    poolItems.forEach((item) => {
      if (item.poolId !== poolId) return;
      if (!order.has(item.wallpaperId)) order.set(item.wallpaperId, item.orderIndex);
    });

    const byId = new Map(wallpapers.map((wallpaper) => [wallpaper.id, wallpaper]));
    const list: Wallpaper[] = [];
    [...order.entries()]
      .sort((a, b) => a[1] - b[1])
      .forEach(([id]) => {
        const wallpaper = byId.get(id);
        if (wallpaper && !isArchived(wallpaper)) list.push(wallpaper);
      });
    return list;
  }, [poolId, poolItems, wallpapers]);

  /** 加入专辑 targets: every album but this one, with its (live) image count. */
  const poolOptions = useMemo<PoolOption[]>(() => {
    const byId = new Map(wallpapers.map((wallpaper) => [wallpaper.id, wallpaper]));
    const counts = new Map<string, number>();
    poolItems.forEach((item) => {
      const wallpaper = byId.get(item.wallpaperId);
      if (!wallpaper || isArchived(wallpaper)) return;
      counts.set(item.poolId, (counts.get(item.poolId) ?? 0) + 1);
    });
    return pools
      .filter((entry) => entry.id !== poolId)
      .map((entry) => ({ pool: entry, count: counts.get(entry.id) ?? 0 }));
  }, [poolId, poolItems, pools, wallpapers]);

  /* --------------------------------------------------------------- toast */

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
    [toastProgress]
  );

  const showToast = useCallback(
    (text: string, icon: IconName = 'check') => {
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
    [toastProgress]
  );

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastProgress.stopAnimation();
    },
    [toastProgress]
  );

  /* ----------------------------------------------------------- selection */

  const clearSelection = useCallback(() => setSelectedIds(EMPTY_SELECTION), []);

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next.size ? next : EMPTY_SELECTION;
    });
  }, []);

  // read by the stable tile handler without rebuilding it on every toggle
  const selectionRef = useRef<ReadonlySet<string>>(EMPTY_SELECTION);
  useEffect(() => {
    selectionRef.current = selectedIds;
  }, [selectedIds]);

  const handleTilePress = useCallback(
    (id: string) => {
      if (selectionRef.current.size === 0) {
        // The same tick Home uses: tapping a photo opens the preview, so the
        // tap is felt BEFORE navigation, not after the new screen mounts.
        tap();
        navigation.navigate('Preview', { wallpaperId: id });
        return;
      }
      toggleSelection(id);
    },
    [navigation, toggleSelection]
  );

  const handleTileLongPress = useCallback((id: string) => {
    // navigator.vibrate(10) in grid.js
    Vibration.vibrate(10);
    setSelectedIds((previous) => {
      // already selected: the reference only re-syncs, it never untoggles
      if (previous.has(id)) return previous;
      const next = new Set(previous);
      next.add(id);
      return next;
    });
  }, []);

  const handleArchive = useCallback(() => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    archiveWallpapers(ids);
    showToast(t('pool.archivedToast', { count: ids.length }), 'check');
    clearSelection();
  }, [clearSelection, selectedIds, showToast, t]);

  const handleAddToAlbum = useCallback(() => {
    if (!selectedIds.size) return;
    if (!poolOptions.length) {
      showToast(t('photos.noAlbumsToast'), 'folder');
      return;
    }
    setPickerOpen(true);
  }, [poolOptions.length, selectedIds.size, showToast, t]);

  const handlePickPool = useCallback(
    (target: Pool) => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      const added = addWallpapersToPool(target.id, ids);
      setPickerOpen(false);
      showToast(
        added
          ? t('photos.addedToast', { name: target.name })
          : t('photos.alreadyToast', { name: target.name }),
        'folder',
      );
      clearSelection();
    },
    [clearSelection, selectedIds, showToast, t]
  );

  // Android back leaves selection mode before it leaves the screen.
  useEffect(() => {
    if (!selectionActive) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      clearSelection();
      return true;
    });
    return () => subscription.remove();
  }, [clearSelection, selectionActive]);

  /* -------------------------------------------------------------- import */

  const importingRef = useRef(false);

  /** grid.js pickImages(pool.id): import, then append straight into this album. */
  const handleImport = useCallback(async () => {
    if (importingRef.current) return;
    // The free tier may keep at most FREE_PHOTO_LIMIT photos. Check before the
    // system picker opens so the user is not asked to choose photos the store
    // would then refuse (the picker itself has no selection-limit hook here).
    if (!canAddPhotos(useStore.getState().wallpapers.length)) {
      setLimitOpen(true);
      return;
    }
    importingRef.current = true;
    try {
      const beforeCount = useStore.getState().wallpapers.length;
      const result = await importImages(poolId);
      const afterCount = useStore.getState().wallpapers.length;
      // picker dismissed, or it came back without usable assets: stay quiet
      if (result.cancelled || (!result.imported && !result.failed)) return;
      // addWallpapers refused the batch at the free ceiling. ImportResult has
      // no refusal field of its own, so the store's unchanged count is the
      // signal; no toast may claim a photo was imported when none was stored.
      if (result.imported > 0 && afterCount <= beforeCount) {
        setLimitOpen(true);
        return;
      }
      if (result.failed && !result.imported) {
        showToast(t('pool.importUnreadable'), 'image');
      } else if (result.failed) {
        showToast(
          t('pool.importedPartial', {
            imported: result.imported,
            failed: result.failed,
          }),
          'image',
        );
      } else {
        showToast(t('pool.imported', { count: result.imported }), 'image');
      }
    } catch (error) {
      console.warn('[wallflow] import failed', error);
      showToast(t('pool.importFailed'), 'image');
    } finally {
      importingRef.current = false;
    }
  }, [poolId, showToast, t]);

  const handleBack = useCallback(() => {
    if (selectionActive) {
      clearSelection();
      return;
    }
    if (navigation.canGoBack()) navigation.goBack();
  }, [clearSelection, navigation, selectionActive]);

  const handlePoolDeleted = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  const closeLimit = useCallback(() => setLimitOpen(false), []);

  /**
   * 去激活: close the ceiling sheet, ask 设置 to open 许可证, and push it. The
   * request outlives this screen so the licence sheet appears on focus rather
   * than the settings list.
   */
  const activateFromLimit = useCallback(() => {
    setLimitOpen(false);
    requestLicenceSheet();
    navigation.navigate('Settings');
  }, [navigation]);

  /* ---------------------------------------------------------------- list */

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<Wallpaper>) => (
      <Tile
        wallpaper={item}
        width={tileWidth}
        height={tileHeight}
        selected={selectedIds.has(item.id)}
        onPressTile={handleTilePress}
        onLongPressTile={handleTileLongPress}
      />
    ),
    [handleTileLongPress, handleTilePress, selectedIds, tileHeight, tileWidth]
  );

  const getItemLayout = useCallback(
    (_data: ArrayLike<Wallpaper> | null | undefined, index: number) => ({
      length: rowHeight,
      offset: rowHeight * index,
      index,
    }),
    [rowHeight]
  );

  const contentStyle = useMemo(
    () => [styles.content, { paddingBottom: safeBottom + GRID_BOTTOM_CLEARANCE }],
    [safeBottom]
  );

  return (
    <View style={styles.root}>
      <View style={[styles.topbar, { paddingTop: insets.top, height: TOPBAR_H + insets.top }]}>
        <Pressable
          style={({ pressed }) => [styles.backBtn, pressed && styles.iconBtnPressed]}
          onPress={handleBack}
          accessibilityRole="button"
          accessibilityLabel={t('common.back')}
          hitSlop={8}
        >
          <Icon name="chevronLeft" size={22} color={colors.text} />
        </Pressable>

        <Text style={styles.title} numberOfLines={1}>
          {pool?.name ?? t('pool.fallbackName')}
        </Text>

        <View style={styles.spacer} />

        <Pressable
          style={({ pressed }) => [styles.moreBtn, pressed && styles.iconBtnPressed]}
          onPress={() => setManageOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={t('pool.manageA11y')}
          hitSlop={4}
        >
          <Icon name="more" size={24} color={colors.text} />
        </Pressable>
      </View>

      <FlatList
        data={items}
        keyExtractor={keyExtractor}
        numColumns={2}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        windowSize={5}
        maxToRenderPerBatch={3}
        initialNumToRender={8}
        removeClippedSubviews={false}
        columnWrapperStyle={styles.column}
        contentContainerStyle={contentStyle}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        style={styles.list}
        ListEmptyComponent={
          <View style={styles.empty}>
            <View style={styles.emptyIcon}>
              <Icon name="image" size={24} color={colors.text3} />
            </View>
            <Text style={styles.emptyTitle}>{t('home.emptyTitle')}</Text>
            <Text style={styles.emptyText}>{t('home.emptyHint')}</Text>
          </View>
        }
      />

      {/* .fab — the tab bar's plus, floated low over the album; hidden while the
          selection bar owns the bottom edge */}
      {selectionActive ? null : (
        <FloatingAdd
          onPress={handleImport}
          bottomOffset={FLOATING_ADD_LOW_BOTTOM}
          accessibilityLabel={t('pool.importImagesA11y')}
        />
      )}

      {selectionActive ? (
        <SelectionBar
          count={selectedIds.size}
          bottom={safeBottom + SELECTION_BAR_BOTTOM}
          onArchive={handleArchive}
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

      <ManageSheet
        visible={manageOpen}
        pool={pool}
        onClose={() => setManageOpen(false)}
        onDeleted={handlePoolDeleted}
      />

      <PoolPickerSheet
        visible={pickerOpen}
        options={poolOptions}
        onPick={handlePickPool}
        onClose={() => setPickerOpen(false)}
      />

      <LicenceLimitSheet
        visible={limitOpen}
        onClose={closeLimit}
        onActivate={activateFromLimit}
      />
    </View>
  );
}

/* ----------------------------------------------------------------- styles */
/* One StyleSheet, created at module scope: nothing inside the render path
   builds a style object and every layout number stays hoisted. */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar--back + .icon-btn + .topbar__title ------------------------- */
  topbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: GUTTER,
  },
  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreBtn: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnPressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },
  spacer: { flex: 1 },

  /* .wp-grid ------------------------------------------------------------- */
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

  /* .wp-tile__check */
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

  /* .empty ---------------------------------------------------------------- */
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

  /* .selection-bar -------------------------------------------------------- */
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
  /** The icon-only cancel reuses the 40×40 button and rotates the add glyph. */
  barCancelGlyph: { transform: [{ rotate: '45deg' }] },

  /* .toast ---------------------------------------------------------------- */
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

  /* .sheet / .scrim ------------------------------------------------------- */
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

  /* .list-group / .list-row ----------------------------------------------- */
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
  rowLabelDanger: { color: DANGER },
  rowValue: { flexShrink: 0, color: colors.text2, fontSize: 13 },
  rowChevron: { opacity: 0.9 },

  /* .field / .input ------------------------------------------------------- */
  field: { gap: 7 },
  fieldLabel: {
    color: colors.text2,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  fieldError: { color: DANGER, fontSize: 11 },
  input: {
    height: 46,
    paddingHorizontal: 14,
    paddingVertical: 0,
    /* .field__input / .input — radius 12 */
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'transparent',
    backgroundColor: colors.surface2,
    color: colors.text,
    fontSize: 15,
  },
  inputFocused: {
    borderColor: colors.accent,
    backgroundColor: colors.surface3,
  },

  /* .sheet__foot / .btn --------------------------------------------------- */
  sheetFoot: { flexDirection: 'row', gap: 10 },
  btn: {
    flex: 1,
    height: 48,
    paddingHorizontal: 20,
    /* .btn — radius 12 */
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimary: { backgroundColor: colors.accent },
  btnGhost: { backgroundColor: colors.surface2 },
  btnPressed: { transform: [{ scale: 0.97 }] },
  btnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
});
