/**
 * 光栅壁纸规则预览 — the lock-screen preview of a parallax rule.
 *
 * The rule detail screen opens this for a `rule.trigger === 'parallax'` rule.
 * It paints the rule's own photos full-bleed and cross-fades the current photo
 * into the next one from the device's tilt, driven by the native
 * `WallflowParallaxTilt` stream (`ParallaxTiltModule`). There is no timer and
 * no auto-rotation: the tilt mapping (1.5° dead zone, loop wrap, smoothstep
 * dissolve) is the live wallpaper's, with the preview's 16.5°-per-photo step
 * instead of the engine's 15° so it is 10 % less sensitive; the preview shows
 * the same dissolve the `ParallaxWallpaperService` engine would paint in the
 * user's hand.
 *
 * The lock-screen date + clock are painted over the photos, matching the
 * PreviewScreen lock overlay (16/700 date, 92/700 clock at insets.top + 66).
 * There is no tab bar and no bottom scrim: this screen sets the shared
 * `setPreviewImmersive` flag while focused, just like the photo lightbox. The
 * rest of the chrome is just the back disc and the hint. This screen is a
 * read-only preview: it has no apply button and no auto-hiding chrome, so the
 * photo and clock stay visible for the whole session.
 *
 * The rule page's 设为壁纸 action stores the rule's photos and opens the system
 * live-wallpaper picker, where the user confirms Android's live wallpaper. This
 * preview only mirrors the tilt-driven dissolve.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  Image,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  useFocusEffect,
  useNavigation,
  useRoute,
  type RouteProp,
} from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '../components/Icon';
import ScalePressable from '../components/Pressable/ScalePressable';
import { useT, type TFunction } from '../i18n';
import {
  resolveParallaxUris,
  startParallaxTiltPreview,
  stopParallaxTiltPreview,
  subscribeParallaxTilt,
} from '../native/parallax';
import { tap } from '../services/haptics';
import { useStore } from '../store/state';
import { colors, space } from '../theme';
import { setPreviewImmersive } from './PreviewScreen';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

const GUTTER = space.gutter;
/** `.pv-lock` padding-top: status bar + 66. */
const LOCK_TOP_GAP = 66;
/** `.preview__chrome` top: status bar + 6, on the 17px gutter. */
const CHROME_TOP_GAP = 6;
/** `.preview__circle-btn` — 38px disc, 19px glyph. */
const CHROME_SIZE = 38;
const CHROME_ICON = 19;
const SAFE_BOTTOM_MIN = 12;
/** base.css's --safe-bottom floor plus a little breathing room. */
const FOOTER_BOTTOM_GAP = 16;

/* ----------------------------------------------------------------- utils */

const pad2 = (value: number) => String(value).padStart(2, '0');

/** Same clock shape as PreviewScreen. */
function formatClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Same localized date line as PreviewScreen (`10月12日 周日`). */
function formatDateLine(date: Date, t: TFunction): string {
  return t('preview.dateLine', {
    month: date.getMonth() + 1,
    day: date.getDate(),
    weekday: t(`preview.weekday.${date.getDay()}`),
  });
}

/* ---------------------------------------------------------------- screen */

export default function ParallaxPreviewScreen() {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const route = useRoute<RouteProp<RootStackParamList, 'ParallaxPreview'>>();
  const { ruleId } = route.params;
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const t = useT();

  const rule = useStore(state =>
    state.rules.find(item => item.id === ruleId),
  );
  const wallpapers = useStore(state => state.wallpapers);

  const uris = useMemo(
    () => (rule ? resolveParallaxUris(rule, wallpapers) : []),
    [rule, wallpapers],
  );
  const count = uris.length;

  const [now, setNow] = useState(() => new Date());
  /** The engine's absolute pager position, fed by the native tilt stream. */
  const [tiltPosition, setTiltPosition] = useState(0);

  /* ------------------------------------------------------ immersive shell */

  // No tab bar and no bottom scrim while this page is on screen, exactly like
  // the photo lightbox (App.tsx reads this flag and hides both).
  useFocusEffect(
    useCallback(() => {
      setPreviewImmersive(true);
      return () => {
        setPreviewImmersive(false);
      };
    }, []),
  );

  /* ------------------------------------------------------------- the clock */

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const next = new Date();
      setNow(next);
      timer = setTimeout(tick, 60_000 - (next.getSeconds() * 1000 + next.getMilliseconds()));
    };
    timer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => clearTimeout(timer);
  }, []);

  /* ----------------------------------------------------------- the preview */

  /**
   * The accelerometer lives only while this preview is focused. The native
   * helper resets its resting angle on every start and emits the normalised
   * pager position with the same mapping as the live wallpaper engine (the
   * preview's 16.5°-per-photo step is 10 % less sensitive than the engine's
   * 15°). The frame render below applies the same smoothstep dissolve.
   */
  useFocusEffect(
    useCallback(() => {
      setTiltPosition(0);
      if (count === 0) return undefined;

      const unsubscribe = subscribeParallaxTilt(event => {
        setTiltPosition(previous =>
          Math.abs(previous - event.progress) < 0.0005
            ? previous
            : event.progress,
        );
      });
      startParallaxTiltPreview(count);

      return () => {
        unsubscribe();
        stopParallaxTiltPreview();
      };
    }, [count]),
  );

  /* ------------------------------------------------------------- actions */

  const goBack = useCallback(() => {
    tap();
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  /* -------------------------------------------------------------- render */

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const hidden = count === 0;

  // The same dissolve as ParallaxWallpaperService.drawFrame: the integer part
  // of the wrapped position is the photo filling the screen, its fraction is
  // the smoothstep progress of the next photo fading in over it.
  const wrapped = count > 0 ? ((tiltPosition % count) + count) % count : 0;
  const baseIndex = count > 0 ? Math.min(count - 1, Math.floor(wrapped)) : 0;
  const fraction = count > 0 ? wrapped - baseIndex : 0;
  const blend = fraction * fraction * (3 - 2 * fraction);
  const nextIndex = count > 1 ? (baseIndex + 1) % count : baseIndex;
  const baseUri = uris[baseIndex] ?? uris[0];
  const nextUri = uris[nextIndex] ?? baseUri;
  // Sequential fade, matching the wallpaper service: the old photo fades out
  // over the first half, the new one fades in over the second. The two are
  // never visible at the same time, so there is no double exposure.
  const baseOpacity = blend < 0.5 ? 1 - blend * 2 : 0;
  const nextOpacity = blend < 0.5 ? 0 : (blend - 0.5) * 2;
  const showBase = count > 0 && baseOpacity > 0.001;
  const showIncoming = count > 1 && nextOpacity > 0.001;

  return (
    <View style={styles.root}>
      {count > 0 ? (
        <View style={styles.stage} pointerEvents="none">
          {showBase ? (
            <Image
              source={{ uri: baseUri }}
              style={[styles.photo, { width, height, opacity: baseOpacity }]}
              resizeMode="cover"
              fadeDuration={0}
            />
          ) : null}
          {showIncoming ? (
            <Image
              source={{ uri: nextUri }}
              style={[styles.photo, { width, height, opacity: nextOpacity }]}
              resizeMode="cover"
              fadeDuration={0}
            />
          ) : null}
        </View>
      ) : (
        <View style={styles.empty} pointerEvents="none">
          <View style={styles.emptyIcon}>
            <Icon name="image" size={24} color={colors.text3} />
          </View>
          <Text style={styles.emptyText}>{t('parallaxPreview.empty')}</Text>
        </View>
      )}

      {/* .pv-lock — date + big clock, the same lock-screen mock as Preview. */}
      {!hidden ? (
        <View
          style={[styles.lock, { paddingTop: insets.top + LOCK_TOP_GAP }]}
          pointerEvents="none"
        >
          <Text style={styles.lockDate}>{formatDateLine(now, t)}</Text>
          <Text style={styles.lockTime}>{formatClock(now)}</Text>
        </View>
      ) : null}

      {/* Top-left back, same 38px surface disc as the photo lightbox. */}
      <View
        style={[styles.chrome, { top: insets.top + CHROME_TOP_GAP }]}
        pointerEvents="box-none"
      >
        <ScalePressable
          style={styles.circle}
          pressedScale={0.9}
          onPress={goBack}
          accessibilityRole="button"
          accessibilityLabel={t('parallaxPreview.backA11y')}
        >
          <Icon name="chevronLeft" size={CHROME_ICON} color={colors.text} />
        </ScalePressable>
      </View>

      {/* Hint stays visible: this preview has no apply button and no auto-hide. */}
      <View
        style={[styles.footer, { bottom: safeBottom + FOOTER_BOTTOM_GAP }]}
        pointerEvents="none"
      >
        <Text style={styles.hint}>{t('parallaxPreview.hint')}</Text>
      </View>
    </View>
  );
}

/* ---------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000000' },

  stage: {
    ...StyleSheet.absoluteFill,
    overflow: 'hidden',
    backgroundColor: '#000000',
  },
  photo: {
    position: 'absolute',
    left: 0,
    top: 0,
  },

  /* .pv-lock ------------------------------------------------------------- */
  lock: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
  },
  lockDate: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.2,
    opacity: 0.92,
  },
  lockTime: {
    color: '#FFFFFF',
    fontSize: 92,
    lineHeight: 90,
    fontWeight: '700',
    letterSpacing: -5,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlign: 'center',
  },

  /* .preview__chrome ----------------------------------------------------- */
  chrome: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 4,
  },
  circle: {
    width: CHROME_SIZE,
    height: CHROME_SIZE,
    borderRadius: CHROME_SIZE / 2,
    backgroundColor: colors.cardTop,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* bottom hint — the only footer content on this read-only preview. */
  footer: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    zIndex: 5,
  },
  hint: {
    color: colors.text3,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    paddingHorizontal: 8,
  },

  /* empty ----------------------------------------------------------------- */
  empty: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 10,
  },
  emptyIcon: {
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyText: {
    color: colors.text2,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
