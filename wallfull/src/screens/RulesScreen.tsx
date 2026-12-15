/**
 * 规则中心 — port of src/views/rules.js plus the .rules-hero / .rule-card blocks
 * of styles/screens.css (the overrides at the bottom of that file win).
 *
 *   .topbar             52 tall, padding 0 17, gap 10; back 36×36 shifted -8,
 *                       title 22 / 700 / -0.3, spacer, then the right actions
 *   .icon-btn           36×36 disc, 24px glyph, margin-right -6,
 *                       8% white background while pressed
 *   .screen--tight      gutter 17, gap 10, bottom = tabbar 108 + 24
 *   .rules-hero          padding 14, radius 20, gap 12, #1C1C22 card surface:
 *                       0 12px 30px rgba(0,0,0,.35) shadow, no border and no
 *                       1px inset line across the rounded top
 *   .rules-hero__label  17 / 700 / -0.2 next to a 16px flag (text first when
 *                       the rule is live, flag first when idle — rules.js)
 *   .rules-hero__name   17 / 700 / -0.2 (line-height 1.4 → 24), one line (the
 *                       idle hero reuses it for the "选择下方任一规则…" hint)
 *   .rules-hero--idle   label + hint only, just the log button
 *   .round-btn          34×34 white disc, 17px glyph, springs to .94
 *   .rules-hero__strip  row, gap 6, radius 14, clipped; margin-top 12 ON TOP
 *                       of the hero's 12 gap (24 between head and strip);
 *                       58×76 thumbs radius 10, at most six of the rule's
 *                       images; without images it is only 27 tall
 *                       (margin-top 10 + the 12px hint line)
 *   .grid-2             2 columns, gap 10 (the `!important` at the end of the
 *                       stylesheet wins over .rule-grid's 12)
 *   .rule-card          radius 20, the same #1C1C22 surface (shadow, no
 *                       border), clipped; the final cascade
 *                       makes it display:block, so its gap:10 never reaches the
 *                       body: .rule-card__body padding 12 with the rhythm coming
 *                       from line boxes — name 16 / 700 line 22, glyphs 18,
 *                       hint 11 / --text-3 in the 20px body strut, strip 96
 *                       (card = 180 tall), whole card at 50% when off
 *   .rule-strip         96 tall, radius 8, four thumbs split the width
 *   .rule-card__toggle  26px disc at 10 / 10, 9px dot, accent glow when on,
 *                       disabled (35%) when the rule has no images
 *
 * Behaviour (rules.js):
 *   back → tab home · pause (全部停用, only while something is live) ·
 *   hero clock → Logs · hero shuffle → runNow ·
 *   hero strip → the active rule · card body → the rule · corner dot → toggle
 *   without leaving the list. There is no pull-down-to-home here: that gesture
 *   belongs to the album page only, so this screen never reacts to a vertical
 *   drag outside its own scroller.
 *
 * THE ADD CONTROL IS THE TAB BAR'S "+". This screen used to carry its own
 * top-right + (data-action="new-rule"); it is gone — the shell's one plus
 * button opens the new-rule editor directly while this tab is current (see the
 * context-aware "+" in App.tsx), and it publishes the `rules.add` coach mark
 * from that real button. So the only action left in this header is 全部停用,
 * which still appears exactly while at least one rule is live.
 *
 * Names: the hero and every card show `ruleDisplayName(rule)`
 * (store/ruleEngine.ts), never the raw `rule.name`. The derived name follows
 * trigger + config — a 1-minute rule reads "每 1 分钟切换", not the stale
 * "每小时轮换壁纸" a creation-time default baked into the stored name — while a
 * name the user really typed still wins over the derived one.
 *
 * The header is the shared <TopBar> (src/components/TopBar.tsx): it owns the
 * 52 + safe-top ramp and the status-bar inset, so this screen only supplies the
 * back / title / action slots. The 52px row and every card number below keep
 * the reference values.
 *
 * Why this file is shaped the way it is (the build felt janky):
 *   • The page is a plain View, not a SwipeScreen: pull-down-to-home exists on
 *     the album page only, so nothing here rubber-bands the page or pops back
 *     to the home tab. The grid keeps its own scroll for the whole gesture.
 *   • FlatList, not a ScrollView that mounts every card: fixed row heights plus
 *     getItemLayout, so nothing is measured twice and scroll positions map 1:1
 *     to rows. windowSize / maxToRenderPerBatch / initialNumToRender stay small
 *     because the grid is two columns of heavy thumbnails.
 *   • The grid is folded into row models in one useMemo; each card model is
 *     cached per rule and reused while that rule object, the library and its
 *     last run are unchanged, so toggling one dot re-renders exactly one card.
 *     Every row and card is a React.memo component fed by stable useCallback
 *     handlers.
 *   • No StyleSheet is built and no closure is created inside renderItem;
 *     per-card style arrays are memoised inside the (memoised) card component.
 *   • The only animations are FadeUpView (opacity + translateY), the toast
 *     (opacity / translateY / scale) and the ScalePressable springs — all on
 *     the native driver. Nothing animates width/height/top/left and
 *     LayoutAnimation is unused.
 *   • Store access is narrow — rules, wallpapers and the stable setRuleActive
 *     action; the log listener only writes state when the "上次执行" map really
 *     changes, so unrelated store updates never repaint the list.
 *
 * The RN Rule type has no triggerType / runtime.ruleError, so the reference's
 * "warn dot" has no source here and is omitted; `weekday` is the calendar kind
 * (config.days), which is what drives the four-glyph row in triggerIcons().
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
  type ViewStyle,
} from 'react-native';
import { CommonActions, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '../components/Icon';
import { useCoach, type CoachViewRef } from '../components/CoachMark';
import { localizedRuleName, useT, type TFunction } from '../i18n';
import ScalePressable, {
  FadeUpView,
  PRESSED_SCALE,
} from '../components/Pressable/ScalePressable';
import { TopBar } from '../components/TopBar';
import { tap } from '../services/haptics';
import { readLog, runNow, subscribeLog } from '../services/scheduler';
import { applyWithSavedFraming, type WallpaperTarget } from '../native/wallpaper';
import { activeRule } from '../store/ruleEngine';
import { useStore, type Rule, type Wallpaper } from '../store/state';
import { colors, space } from '../theme';
import type { RootStackParamList } from '../../App';

/** --gutter */
const GUTTER = space.gutter;
/** .grid-2 { gap: 10 !important } — the last rule of the cascade. */
const GRID_GAP = 10;
/** .screen--tight gap, i.e. the hero → first row distance. */
const HEADER_GAP = 10;
/** .rule-card__body padding. */
const CARD_PAD = 12;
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

/**
 * .rule-card ends up `display: block` (line 2551 of screens.css), so its
 * `gap: 10` only sits between the body and the absolutely-positioned toggle —
 * the body's children get no gap at all. Their beat is pure line-box leading:
 * name 16 × 1.4 = 22.4, the 18px glyph row, then the 11px hint centred in the
 * body's 14 × 1.4 = 19.6 strut, then the 96px strip.
 */
const CARD_NAME_LH = 22;
const CARD_HINT_LH = 20;
/** .rule-card__icon svg — 18×18. */
const CARD_ICON_SIZE = 18;
const CARD_ICON_GAP = 10;
const CARD_ICON_ROW_H = CARD_ICON_SIZE;
/** .rule-card .rule-strip / .rule-strip */
const CARD_STRIP_H = 96;
const CARD_STRIP_RADIUS = 8;
/** padding 12 + name 22 + icons 18 + hint 20 + strip 96 = 180. */
const CARD_H = CARD_PAD * 2 + CARD_NAME_LH + CARD_ICON_ROW_H + CARD_HINT_LH + CARD_STRIP_H;

/** .rules-hero */
const HERO_PAD = 14;
const HERO_GAP = 12;
/** .rules-hero__strip { margin-top: 12px } — it adds to the hero's own gap. */
const HERO_STRIP_TOP = 12;
/** 17 × 1.4 = 23.8, rounded to the pixel. */
const HERO_LABEL_LH = 24;
const HERO_NAME_LH = 24;
/** label 24 + 5 + name 24; taller than the 34px round buttons. */
const HERO_HEAD_H = HERO_LABEL_LH + 5 + HERO_NAME_LH;
/** .rules-hero__strip img — 58×76 even when fewer than six fit. */
const HERO_THUMB_W = 58;
const HERO_STRIP_H = 76;
const HERO_THUMB_RADIUS = 10;
const HERO_THUMB_GAP = 6;
/** .rules-hero__strip-empty { margin-top: 10; font 12 / line-height 1.4 }. */
const HERO_STRIP_EMPTY_H = 10 + 17;
/** The strip with images. */
const HERO_LIVE_H = HERO_PAD * 2 + HERO_HEAD_H + HERO_GAP + HERO_STRIP_TOP + HERO_STRIP_H;
/** Without images the strip collapses to that one hint line. */
const HERO_LIVE_EMPTY_H =
  HERO_PAD * 2 + HERO_HEAD_H + HERO_GAP + HERO_STRIP_TOP + HERO_STRIP_EMPTY_H;
/** rules-hero--idle reuses .rules-hero__name for its hint line: same head box. */
const HERO_IDLE_H = HERO_PAD * 2 + HERO_HEAD_H;

/** .screen padding-bottom: calc(var(--tabbar-h) + 24px). */
const BOTTOM_CLEARANCE = 108 + 24;
/** `.toast-layer` on a tab screen: the floating bar (20 + 56 + 2) + 20. */
const TOAST_BOTTOM = 98;
/** ui.js toast(): in 380ms spring, hold 2200ms, out 220ms ease-out. */
const TOAST_IN_MS = 380;
const TOAST_OUT_MS = 220;
const TOAST_HOLD_MS = 2200;
/** .rule-card:active { transform: scale(0.975) } */
const CARD_PRESSED_SCALE = 0.975;
/** .rule-card__toggle:active { transform: scale(0.9) } */
const DISC_PRESSED_SCALE = 0.9;

/** Source TRIGGER_ICONS mapped onto the glyphs the RN build actually ships. */
const TRIGGER_ICON: Record<Rule['trigger'], IconName> = {
  daily: 'calendar',
  // TRIGGER_ICONS has no "interval" key, so icon() falls back to "clock".
  interval: 'clock',
  // TRIGGER_ICONS.screen = "phone"; the RN set ships cellphone.
  screen: 'cellphone',
  unlock: 'lock',
  battery: 'battery',
  weekday: 'calendar',
  wifi: 'wifi',
  sunrise: 'clock',
  parallax: 'sparkles',
};

/**
 * triggerIcons() from rules.js: the calendar kind shows its four glyphs —
 * calendar, random, wifi, bluetooth — everything else shows the trigger glyph
 * followed by the rotation glyph, deduped.
 */
function triggerIcons(rule: Rule): IconName[] {
  const names: IconName[] =
    rule.trigger === 'weekday'
      ? ['calendar', 'shuffle', 'wifi', 'bluetooth']
      : [TRIGGER_ICON[rule.trigger] ?? 'clock', 'shuffle'];
  return names.filter((name, index) => names.indexOf(name) === index);
}

/** utils.formatRelativeTime, localized through rules.time.*. */
function relativeTime(at: number, t: TFunction): string {
  const diff = Date.now() - at;
  if (diff < 60_000) return t('rules.time.justNow');
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return t('rules.time.minutesAgo', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('rules.time.hoursAgo', { count: hours });
  const days = Math.round(hours / 24);
  if (days < 7) return t('rules.time.daysAgo', { count: days });
  const date = new Date(at);
  return t('rules.time.date', {
    month: date.getMonth() + 1,
    day: date.getDate(),
  });
}

/** The device surface a rule drives: both, or the one screen it owns. */
function targetForRule(rule: Rule): WallpaperTarget {
  const lock = rule.screens.lock.length > 0;
  const home = rule.screens.home.length > 0;
  return lock && home ? 'both' : lock ? 'lock' : home ? 'home' : 'both';
}

/**
 * state.runtime.lastRuleAt is not in the RN store; the scheduler log is the
 * only source of truth for "上次执行", so collapse it per rule name (newest
 * first, skipped runs ignored).
 */
function lastRunMap(): Record<string, number> {
  const map: Record<string, number> = {};
  readLog().forEach((entry) => {
    if (entry.kind === 'skipped') return;
    if (map[entry.text] === undefined) map[entry.text] = entry.at;
  });
  return map;
}

/** Keeps the log listener from re-rendering the list when nothing moved. */
function sameLastRuns(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(b);
  if (keys.length !== Object.keys(a).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

/** Everything one card needs, precomputed so renderItem only reads fields. */
type CardModel = {
  rule: Rule;
  /**
   * The rule's displayed name: derived from its trigger + config, with the
   * stored `rule.name` winning only while it is a real custom name
   * (`ruleDisplayName`, store/ruleEngine.ts). Precomputed here so a card never
   * re-derives it on a repaint.
   */
  displayName: string;
  /** The rule's own images, lock first then home, deduped; at most four shown. */
  images: Wallpaper[];
  /** The same list unsliced — the hero shows up to six of them. */
  allImages: Wallpaper[];
  icons: IconName[];
  lastRunAt: number | undefined;
  /** The library the images were resolved against (card cache freshness). */
  library: Wallpaper[];
};

/** Two columns folded into one row, so getItemLayout can be exact. */
type RowModel = {
  key: string;
  left: CardModel;
  right: CardModel | null;
};

const EMPTY_IMAGES: Wallpaper[] = [];
const CARD_IMAGE_COUNT = 4;
const HERO_IMAGE_COUNT = 6;

function RoundButton({
  name,
  label,
  onPress,
}: {
  name: IconName;
  label: string;
  onPress: () => void;
}) {
  return (
    <ScalePressable
      style={styles.roundBtn}
      // .round-btn:active was raised to scale(0.94) by the last override block.
      pressedScale={PRESSED_SCALE}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
    >
      <Icon name={name} size={17} color={colors.bg} />
    </ScalePressable>
  );
}

/** The rule's images inside the hero, clipped to the card, up to six. */
const HeroStrip = memo(function HeroStripView({
  images,
  onPress,
}: {
  images: Wallpaper[];
  onPress: () => void;
}) {
  const t = useT();
  return (
    <Pressable
      style={styles.heroStrip}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t('rules.editA11y')}
    >
      {images.length ? (
        images.map((wallpaper) => (
          <Image
            key={wallpaper.id}
            source={{ uri: wallpaper.uri }}
            style={styles.heroThumb}
            resizeMode="cover"
          />
        ))
      ) : (
        <Text style={styles.heroStripEmpty}>{t('rules.heroEmpty')}</Text>
      )}
    </Pressable>
  );
});

/** .rules-hero with a live rule: label + flag, name, log + rotate, images. */
const HeroCard = memo(function HeroCardView({
  displayName,
  images,
  onOpen,
  onLogs,
  onRotate,
}: {
  /** The rule's displayed name (`ruleDisplayName`, custom name wins). */
  displayName: string;
  images: Wallpaper[];
  onOpen: () => void;
  onLogs: () => void;
  onRotate: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.hero}>
      <View style={styles.heroHead}>
        <View style={styles.heroTitles}>
          <View style={styles.heroLabelRow}>
            <Text style={styles.heroLabel}>{t('rules.heroActive')}</Text>
            <Icon name="flag" size={16} color={colors.text} />
          </View>
          <Text style={styles.heroName} numberOfLines={1}>
            {displayName}
          </Text>
        </View>
        <View style={styles.heroActions}>
          <RoundButton name="clock" label={t('rules.logs')} onPress={onLogs} />
          <RoundButton name="shuffle" label={t('rules.next')} onPress={onRotate} />
        </View>
      </View>

      <HeroStrip images={images} onPress={onOpen} />
    </View>
  );
});

/** rules-hero--idle: nothing is enabled yet, so the hero says so. */
const IdleHero = memo(function IdleHeroView({ onLogs }: { onLogs: () => void }) {
  const t = useT();
  return (
    <View style={styles.hero}>
      <View style={styles.heroHead}>
        <View style={styles.heroTitles}>
          <View style={styles.heroLabelRow}>
            <Icon name="flag" size={16} color={colors.text} />
            <Text style={styles.heroLabel}>{t('rules.heroIdle')}</Text>
          </View>
          <Text style={styles.heroName} numberOfLines={1}>
            {t('rules.heroIdleHint')}
          </Text>
        </View>
        <View style={styles.heroActions}>
          <RoundButton name="clock" label={t('rules.logs')} onPress={onLogs} />
        </View>
      </View>
    </View>
  );
});

/** emptyHTML("sparkles", rules.empty, rules.emptyHint). */
const EmptyState = memo(function EmptyStateView() {
  const t = useT();
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Icon name="sparkles" size={24} color={colors.text3} />
      </View>
      <Text style={styles.emptyTitle}>{t('rules.emptyTitle')}</Text>
      <Text style={styles.emptyText}>{t('rules.emptyHint')}</Text>
    </View>
  );
});

/** .rule-card: body opens the rule, the corner dot switches it on in place. */
const RuleCard = memo(function RuleCardView({
  card,
  size,
  onOpen,
  onToggle,
  switchRef,
}: {
  card: CardModel;
  /** Hoisted { width } from the row, so no style object is built per render. */
  size: ViewStyle;
  onOpen: (ruleId: string) => void;
  onToggle: (ruleId: string) => void;
  /**
   * Coach-mark handle for this card's corner switch. Only the first card of the
   * grid receives one (see RulesScreen): the guide's "启用规则" mark points at
   * the switch that is on screen, and the wrapper exists so the 26 × 26 disc
   * has a view the shared store can measure — ScalePressable is not a
   * forwardRef. Every card still lays out identically.
   */
  switchRef?: CoachViewRef;
}) {
  const { rule, displayName, images, icons, lastRunAt } = card;
  const hasImages = images.length > 0;
  const t = useT();

  const handleOpen = useCallback(() => onOpen(rule.id), [onOpen, rule.id]);
  const handleToggle = useCallback(() => onToggle(rule.id), [onToggle, rule.id]);

  const cardStyle = useMemo(
    () => [styles.card, size, rule.active ? null : styles.cardOff],
    [size, rule.active]
  );
  const toggleStyle = useMemo(
    () => [styles.toggle, rule.active ? styles.toggleOn : null, hasImages ? null : styles.toggleOff],
    [rule.active, hasImages]
  );

  return (
    <ScalePressable
      style={cardStyle}
      pressedScale={CARD_PRESSED_SCALE}
      onPress={handleOpen}
      accessibilityRole="button"
      accessibilityLabel={displayName}
    >
      <View style={styles.cardBody}>
        <Text style={styles.cardName} numberOfLines={1}>
          {displayName}
        </Text>
        <View style={styles.cardIcons}>
          {icons.map((name, index) => (
            <Icon key={`${name}-${index}`} name={name} size={CARD_ICON_SIZE} color={colors.text} />
          ))}
        </View>
        <Text style={styles.cardHint} numberOfLines={1}>
          {lastRunAt
            ? t('rules.lastRun', { time: relativeTime(lastRunAt, t) })
            : t('rules.neverRun')}
        </Text>
        <View style={styles.strip}>
          {images.map((wallpaper) => (
            <Image
              key={wallpaper.id}
              source={{ uri: wallpaper.uri }}
              style={styles.stripImage}
              resizeMode="cover"
            />
          ))}
        </View>
      </View>

      {/* the corner dot enables the rule without opening it. The wrapper is
          the coach target (26 × 26, on the 10/10 corner), so the pressable
          inside fills it and the card's own layout is unchanged. */}
      <View ref={switchRef} collapsable={false} style={styles.toggleAnchor}>
        <ScalePressable
          style={toggleStyle}
          pressedScale={DISC_PRESSED_SCALE}
          onPress={handleToggle}
          disabled={!hasImages}
          hitSlop={8}
          haptic
          accessibilityRole="switch"
          accessibilityLabel={displayName}
          accessibilityState={{ checked: rule.active, disabled: !hasImages }}
        >
          <View style={[styles.dot, rule.active ? styles.dotOn : null]} />
        </ScalePressable>
      </View>
    </ScalePressable>
  );
});

/** One grid row: two cards, or a spacer so a lone card keeps its column. */
const RuleRow = memo(function RuleRowView({
  row,
  size,
  onOpen,
  onToggle,
  switchRef,
}: {
  row: RowModel;
  size: ViewStyle;
  onOpen: (ruleId: string) => void;
  onToggle: (ruleId: string) => void;
  /** Coach target for the left card's switch (first row only). */
  switchRef?: CoachViewRef;
}) {
  return (
    <View style={styles.row}>
      <RuleCard
        card={row.left}
        size={size}
        onOpen={onOpen}
        onToggle={onToggle}
        switchRef={switchRef}
      />
      {row.right ? (
        <RuleCard card={row.right} size={size} onOpen={onOpen} onToggle={onToggle} />
      ) : (
        <View style={styles.rowSpacer} />
      )}
    </View>
  );
});

const RowSeparator = memo(function RowSeparatorView() {
  return <View style={styles.rowSeparator} />;
});

export default function RulesScreen() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const t = useT();

  // Narrow selectors only: two arrays that change when they really change, and
  // the stable action (a stable reference, so subscribing costs no re-renders).
  const rules = useStore((state) => state.rules);
  const wallpapers = useStore((state) => state.wallpapers);
  const setRuleActive = useStore((state) => state.setRuleActive);

  // refresh the "上次执行" hints when the scheduler writes a new log line
  const [lastRuns, setLastRuns] = useState<Record<string, number>>(lastRunMap);
  useEffect(() => {
    const unsubscribe = subscribeLog(() => {
      const next = lastRunMap();
      setLastRuns((prev) => (sameLastRuns(prev, next) ? prev : next));
    });
    return () => {
      unsubscribe();
    };
  }, []);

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

  const library = useMemo(
    () => new Map(wallpapers.map((wallpaper) => [wallpaper.id, wallpaper] as const)),
    [wallpapers]
  );

  /**
   * One card model per rule, cached by rule id: the store already keeps the
   * untouched rules by reference, so a toggle only rebuilds the card it hit.
   */
  const cardCache = useRef(new Map<string, CardModel>());
  const cards = useMemo<CardModel[]>(() => {
    const next = new Map<string, CardModel>();
    const out = rules.map((rule) => {
      const lastRunAt = lastRuns[rule.name];
      const displayName = localizedRuleName(rule, t);
      const cached = cardCache.current.get(rule.id);
      if (
        cached &&
        cached.rule === rule &&
        cached.library === wallpapers &&
        cached.lastRunAt === lastRunAt &&
        cached.displayName === displayName
      ) {
        next.set(rule.id, cached);
        return cached;
      }

      // heroStripHTML / select.ruleWallpapers(rule, screen): lock first, then home
      const seen = new Set<string>();
      const allImages: Wallpaper[] = [];
      const take = (id: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        const wallpaper = library.get(id);
        if (wallpaper) allImages.push(wallpaper);
      };
      rule.screens.lock.forEach(take);
      rule.screens.home.forEach(take);

      const model: CardModel = {
        rule,
        displayName,
        images: allImages.slice(0, CARD_IMAGE_COUNT),
        allImages,
        icons: triggerIcons(rule),
        lastRunAt,
        library: wallpapers,
      };
      next.set(rule.id, model);
      return model;
    });
    cardCache.current = next;
    return out;
  }, [library, lastRuns, rules, t, wallpapers]);

  /** The first enabled rule owns the hero; everything else fills the grid. */
  const active = useMemo(() => cards.find((card) => card.rule.active) ?? null, [cards]);
  const activeId = active?.rule.id ?? null;
  const liveCount = useMemo(
    () => rules.reduce((count, rule) => count + (rule.active ? 1 : 0), 0),
    [rules]
  );

  const rows = useMemo<RowModel[]>(() => {
    const rest = cards.filter((card) => card.rule.id !== activeId);
    const out: RowModel[] = [];
    for (let index = 0; index < rest.length; index += 2) {
      const left = rest[index];
      const right = rest[index + 1] ?? null;
      out.push({
        key: right ? `${left.rule.id}|${right.rule.id}` : left.rule.id,
        left,
        right,
      });
    }
    return out;
  }, [cards, activeId]);

  /* --------------------------------------------------------- coach marks */

  /**
   * The one control this screen still teaches: the corner switch on the first
   * card of the grid (启用规则). `useCoach` publishes it while the tab is
   * focused; the shell paints the one mark whose turn it is (see
   * src/components/CoachMark.tsx).
   *
   * `rules.add` is NOT registered here: the add control is the shell's tab bar
   * plus now, and the shell publishes that mark from the real button (measured
   * inline), so two owners cannot fight over one target.
   */
  const switchRef = useRef<React.ComponentRef<typeof View>>(null);
  useCoach('rules.switch', switchRef, rows.length > 0);

  const heroImages = useMemo(
    () => (active ? active.allImages.slice(0, HERO_IMAGE_COUNT) : EMPTY_IMAGES),
    [active]
  );

  const columnWidth = Math.floor((width - GUTTER * 2 - GRID_GAP) / 2);
  /** Hoisted so RuleCard never builds `{ width }` during a render pass. */
  const cardSize = useMemo<ViewStyle>(() => ({ width: columnWidth }), [columnWidth]);

  // The list starts after the hero: getItemLayout needs that offset up front.
  // With no images the live hero's strip collapses to its hint line.
  const headerHeight =
    rules.length === 0
      ? 0
      : active
        ? heroImages.length
          ? HERO_LIVE_H
          : HERO_LIVE_EMPTY_H
        : HERO_IDLE_H;
  const listTop = headerHeight + HEADER_GAP;

  /** Every card tap opens the rule with the shared 18ms `tap()` tick. */
  const openRule = useCallback(
    (ruleId: string) => {
      tap();
      navigation.navigate('Rule', { ruleId });
    },
    [navigation]
  );
  const openLogs = useCallback(() => navigation.navigate('Logs'), [navigation]);

  /** The reference back button goes to #/home: this tab has no stack entry. */
  const goBack = useCallback(() => {
    navigation.dispatch(CommonActions.navigate('Home'));
  }, [navigation]);

  /** Read the fresh rule so the handler stays stable across every store update. */
  const toggleRule = useCallback(
    (ruleId: string) => {
      const rule = useStore.getState().rules.find((item) => item.id === ruleId);
      if (rule) setRuleActive(ruleId, !rule.active);
    },
    [setRuleActive]
  );

  /** actions.stopAllRules() — the RN store has no bulk action. */
  const stopAll = useCallback(() => {
    const current = useStore.getState().rules;
    const hadLive = current.some((rule) => rule.active);
    current.forEach((rule) => {
      if (rule.active) setRuleActive(rule.id, false);
    });
    if (hadLive) showToast(t('rules.toastStopAll'), 'pause');
  }, [setRuleActive, showToast, t]);

  /**
   * The hero shuffle button: run the live rule once, right now.
   *
   * runNow() only advances the first *runnable* active rule and writes the
   * untransformed photo. The store pointer is then re-applied through
   * applyWithSavedFraming so the phone gets the crop the user saved in the
   * preview, and the toast reports what actually happened instead of leaving
   * the button looking inert when the scheduler skips the run.
   */
  const rotate = useCallback(async () => {
    const rule = activeRule(useStore.getState().rules);
    if (!rule) {
      showToast(t('rules.toastNoRule'), 'sparkles');
      return;
    }

    await runNow();

    // runNow() logs 'manual' only when the native write really happened.
    const entry = readLog()[0];
    if (!entry || entry.kind !== 'manual') {
      showToast(entry?.text ?? t('rules.toastNoRule'), 'shield');
      return;
    }

    const state = useStore.getState();
    const target = targetForRule(rule);
    const id =
      target === 'lock'
        ? state.lockWallpaperId
        : target === 'home'
          ? state.homeWallpaperId
          : state.homeWallpaperId ?? state.lockWallpaperId;
    const item = id
      ? state.wallpapers.find((wallpaper) => wallpaper.id === id)
      : undefined;
    if (!item) {
      showToast(t('rules.toastNoImage'), 'sparkles');
      return;
    }

    const ok = await applyWithSavedFraming(item.id, item.uri, target);
    showToast(
      ok ? t('rules.toastSwitched') : t('rules.toastFailed'),
      ok ? 'shuffle' : 'shield'
    );
  }, [showToast, t]);

  const openActive = useCallback(() => {
    if (activeId) openRule(activeId);
  }, [activeId, openRule]);

  const header = useMemo(() => {
    if (rules.length === 0) return undefined;
    return (
      <View style={styles.header}>
        <FadeUpView>
          {active ? (
            <HeroCard
              displayName={active.displayName}
              images={heroImages}
              onOpen={openActive}
              onLogs={openLogs}
              onRotate={rotate}
            />
          ) : (
            <IdleHero onLogs={openLogs} />
          )}
        </FadeUpView>
      </View>
    );
  }, [rules.length, active, heroImages, openActive, openLogs, rotate]);

  const renderRow = useCallback(
    ({ item, index }: ListRenderItemInfo<RowModel>) => (
      <RuleRow
        row={item}
        size={cardSize}
        onOpen={openRule}
        onToggle={toggleRule}
        // The guide's switch mark points at the first card that is on screen.
        switchRef={index === 0 ? switchRef : undefined}
      />
    ),
    [cardSize, openRule, toggleRule]
  );

  const keyExtractor = useCallback((row: RowModel) => row.key, []);

  /** Rows are all CARD_H tall, so the list never has to measure one. */
  const getItemLayout = useCallback(
    (_data: ArrayLike<RowModel> | null | undefined, index: number) => ({
      length: CARD_H,
      offset: listTop + index * (CARD_H + GRID_GAP),
      index,
    }),
    [listTop]
  );

  /* The page is a plain View: no SwipeScreen wrapper, no drag state to feed.
     Pull-down-to-home is an album-page gesture and must not exist here. */

  return (
    <View style={styles.root}>
      {/* .topbar.topbar--back — shared <TopBar>: back · 规则中心 · actions */}
      <TopBar
        left={
          <Pressable
            style={({ pressed }) => [styles.iconBtn, styles.backBtn, pressed && styles.iconPressed]}
            onPress={goBack}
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
        right={
          <View style={styles.topbarActions}>
            {/* data-action="stop-all" — only while at least one rule is live.
                The old data-action="new-rule" + is gone: creating a rule is
                the bottom tab bar's "+" while this tab is current (App.tsx). */}
            {liveCount > 0 ? (
              <Pressable
                style={({ pressed }) => [styles.iconBtn, pressed && styles.iconPressed]}
                onPress={stopAll}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={t('rules.stopAll')}
              >
                <Icon name="pause" size={24} color={colors.text} />
              </Pressable>
            ) : null}
          </View>
        }
      />

      <FlatList
        data={rows}
        renderItem={renderRow}
        keyExtractor={keyExtractor}
        getItemLayout={getItemLayout}
        windowSize={5}
        maxToRenderPerBatch={3}
        initialNumToRender={4}
        removeClippedSubviews={false}
        ListHeaderComponent={header}
        ListEmptyComponent={rules.length === 0 ? <EmptyState /> : undefined}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        keyboardShouldPersistTaps="handled"
      />

      {/* .toast-layer — hero shuffle / 全部停用 feedback, transform + opacity */}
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

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  /* .topbar / .topbar--back ---------------------------------------------- */
  /**
   * The row itself — height 52, gutter 17, gap 10 and the status-bar inset —
   * belongs to <TopBar>. `.icon-btn { margin-right: -6px }` applies to every
   * button, so the title starts at x = 49 on a 375 frame, not 55.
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
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  /** Two trailing .icon-btn discs keep the row's 10px gap between them. */
  topbarActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },

  /* list ----------------------------------------------------------------- */
  content: { paddingHorizontal: GUTTER, paddingBottom: BOTTOM_CLEARANCE },
  header: { paddingBottom: HEADER_GAP },
  row: { flexDirection: 'row', gap: GRID_GAP },
  rowSpacer: { flex: 1 },
  rowSeparator: { height: GRID_GAP },

  /* .rules-hero ---------------------------------------------------------- */
  hero: {
    ...CARD_SURFACE,
    padding: HERO_PAD,
    gap: HERO_GAP,
    overflow: 'hidden',
  },
  heroHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  heroTitles: { flex: 1, minWidth: 0, gap: 5 },
  heroLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  heroLabel: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: HERO_LABEL_LH,
  },
  heroName: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: HERO_NAME_LH,
  },
  heroActions: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 },
  roundBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* .rules-hero__strip --------------------------------------------------- */
  heroStrip: {
    // no height: the images give it 76, the empty hint gives it 27
    marginTop: HERO_STRIP_TOP,
    flexDirection: 'row',
    gap: HERO_THUMB_GAP,
    borderRadius: 14,
    overflow: 'hidden',
  },
  heroThumb: {
    width: HERO_THUMB_W,
    height: HERO_STRIP_H,
    borderRadius: HERO_THUMB_RADIUS,
    backgroundColor: colors.surface2,
  },
  heroStripEmpty: { marginTop: 10, fontSize: 12, lineHeight: 17, color: colors.text3 },

  /* .rule-card ----------------------------------------------------------- */
  card: {
    ...CARD_SURFACE,
    overflow: 'hidden',
  },
  cardOff: { opacity: 0.5 },
  cardBody: { padding: CARD_PAD },
  cardName: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    lineHeight: CARD_NAME_LH,
    /** keep the title clear of the corner switch */
    paddingRight: 34,
  },
  cardIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: CARD_ICON_GAP,
    height: CARD_ICON_ROW_H,
    paddingRight: 34,
  },
  cardHint: {
    color: colors.text3,
    fontSize: 11,
    letterSpacing: 0.1,
    lineHeight: CARD_HINT_LH,
  },

  /* .rule-strip ---------------------------------------------------------- */
  strip: {
    height: CARD_STRIP_H,
    borderRadius: CARD_STRIP_RADIUS,
    overflow: 'hidden',
    flexDirection: 'row',
    backgroundColor: colors.surface2,
  },
  stripImage: { flex: 1, height: CARD_STRIP_H },

  /* .rule-card__toggle --------------------------------------------------- */
  /**
   * The 26px disc sits at 10/10 on the card. The anchor is a plain positioning
   * box (the coach mark measures it); the pressable inside fills it, so the
   * switch keeps its exact size and corner.
   */
  toggleAnchor: {
    position: 'absolute',
    top: 10,
    right: 10,
    width: 26,
    height: 26,
  },
  toggle: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  toggleOn: { backgroundColor: 'rgba(255, 0, 104, 0.16)' },
  toggleOff: { opacity: 0.35 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.text3 },
  dotOn: {
    backgroundColor: colors.accent,
    shadowColor: colors.accent,
    shadowOpacity: 0.6,
    shadowRadius: 5,
    shadowOffset: { width: 0, height: 0 },
    elevation: 4,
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
  emptyTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  emptyText: {
    maxWidth: 240,
    color: colors.text2,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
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
