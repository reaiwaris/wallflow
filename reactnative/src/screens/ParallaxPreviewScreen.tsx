/**
 * 光栅壁纸规则预览 — the lock-screen preview of a parallax rule.
 *
 * The rule detail screen opens this for a `rule.trigger === 'parallax'` rule.
 * It paints the rule's own photos full-bleed and cross-fades the current photo
 * into the next one from the device's tilt, driven by the native
 * `WallflowParallaxTilt` stream (`ParallaxTiltModule`). There is no timer and
 * no auto-rotation: the tilt mapping (dead zone, degrees per photo, loop wrap)
 * is the live wallpaper's, so the preview shows the same dissolve the
 * `ParallaxWallpaperService` engine would paint in the user's hand.
 *
 * The lock-screen date + clock are painted over the photos, matching the
 * PreviewScreen lock overlay (16/700 date, 92/700 clock at insets.top + 66).
 * There is no tab bar and no bottom scrim: this screen sets the shared
 * `setPreviewImmersive` flag while focused, just like the photo lightbox. The
 * rest of the chrome (back disc, hint, 设为 button) auto-hides after three
 * seconds without a touch and returns on the next touch; the photo and clock
 * stay visible.
 *
 * 启用陀螺仪壁纸 stores the rule's photos through the same JS bridge the rule's
 * native apply relies on (`setParallaxWallpaper` → `files/parallax/`), then
 * turns the rule on so `syncRules` pushes it to `RuleRunner.applyParallax`.
 * A refused direct bind (the OS's normal answer for a third-party
 * `setWallpaperComponent`) shows the first photo as a still lock + home
 * wallpaper at once and reveals a 去系统确认动态壁纸 button; the page never
 * opens the picker by itself and never pretends the live effect was applied.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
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
import {
  applyWallpaperDetailed,
  openParallaxPicker,
  setParallaxWallpaper,
} from '../native/wallpaper';
import { success as successHaptic, tap } from '../services/haptics';
import { useStore } from '../store/state';
import { colors, radius, space } from '../theme';
import { setPreviewImmersive } from './PreviewScreen';
import type { RootStackParamList } from '../../App';

/* ------------------------------------------------------------------ tokens */

const GUTTER = space.gutter;
/** The back disc, hint and 设为 button disappear after this idle stretch. */
const CHROME_HIDE_MS = 3000;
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
const FOOTER_GAP = 10;
const ACTION_HEIGHT = 56;
const ACTION_RADIUS = radius.lg;

/** The status keys this page can show, resolved with the live `t`. */
const STATUS_APPLIED = 'parallaxPreview.statusApplied';
const STATUS_NEEDS_CONFIRM = 'parallaxPreview.statusNeedsConfirm';
const STATUS_PICKER = 'parallaxPreview.statusPicker';
const STATUS_FAILED = 'parallaxPreview.statusFailed';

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
  const activateParallaxRule = useStore(state => state.activateParallaxRule);

  const uris = useMemo(
    () => (rule ? resolveParallaxUris(rule, wallpapers) : []),
    [rule, wallpapers],
  );
  const count = uris.length;

  const [now, setNow] = useState(() => new Date());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  /**
   * The direct live bind was refused. Only then does the "去系统确认动态壁纸"
   * button appear — the page never jumps to the picker on its own.
   */
  const [needsConfirm, setNeedsConfirm] = useState(false);
  /** The engine's absolute pager position, fed by the native tilt stream. */
  const [tiltPosition, setTiltPosition] = useState(0);
  const [chromeVisible, setChromeVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  /* ------------------------------------------------------------ the chrome */

  /**
   * Show the chrome and (re)arm the idle hide. It is called for every touch
   * anywhere on the screen (the root's capture handler), so touching the
   * photo brings the controls back and touching a control keeps them around.
   */
  const showChrome = useCallback(() => {
    setChromeVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      setChromeVisible(false);
    }, CHROME_HIDE_MS);
  }, []);

  useEffect(() => {
    showChrome();
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = null;
    };
  }, [showChrome]);

  /* ----------------------------------------------------------- the preview */

  /**
   * The accelerometer lives only while this preview is focused. The native
   * helper resets its resting angle on every start, and every sample is the
   * same pager position the live wallpaper engine keeps.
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

  /**
   * 启用陀螺仪壁纸. Store the rule's photos (the exact native stack the rule
   * applies) and attempt the direct live bind. A refused bind never jumps to
   * the system picker: the first photo is written as a still lock + home
   * wallpaper at once, and a separate 去系统确认动态壁纸 button appears so the
   * user decides when to open the picker.
   */
  const handleApply = useCallback(async () => {
    if (busy || !rule || count === 0) return;

    tap();
    showChrome();
    setBusy(true);
    setStatus(null);
    setNeedsConfirm(false);
    try {
      const result = await setParallaxWallpaper(uris);
      if (result.ok && !result.needsPick) {
        successHaptic();
        activateParallaxRule(ruleId);
        setStatus(STATUS_APPLIED);
        return;
      }

      // Direct bind refused / unavailable: make the change visible right away
      // with the first photo as a normal lock + home wallpaper.
      const fallback = await applyWallpaperDetailed(uris[0], 'both');
      if (fallback.ok) {
        successHaptic();
        activateParallaxRule(ruleId);
        setNeedsConfirm(true);
        setStatus(STATUS_NEEDS_CONFIRM);
      } else {
        // The live stack is stored, so the system route can still finish it.
        setNeedsConfirm(true);
        setStatus(STATUS_FAILED);
      }
    } finally {
      setBusy(false);
    }
  }, [
    activateParallaxRule,
    busy,
    count,
    rule,
    ruleId,
    showChrome,
    uris,
  ]);

  /**
   * 去系统确认动态壁纸 — runs only when the user taps the button shown after
   * a refused direct bind. Opening the picker is the only route that can make
   * the OS accept a third-party WallpaperService.
   */
  const handleConfirmLive = useCallback(async () => {
    if (busy) return;
    tap();
    showChrome();
    setBusy(true);
    try {
      const opened = await openParallaxPicker();
      if (!opened) {
        setStatus(STATUS_FAILED);
        return;
      }
      activateParallaxRule(ruleId);
      setStatus(STATUS_PICKER);
    } finally {
      setBusy(false);
    }
  }, [activateParallaxRule, busy, ruleId, showChrome]);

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
  const showIncoming = count > 1 && fraction > 0.001;

  return (
    <View
      style={styles.root}
      onTouchStartCapture={showChrome}
    >
      {count > 0 ? (
        <View style={styles.stage} pointerEvents="none">
          <Image
            source={{ uri: baseUri }}
            style={[styles.photo, { width, height }]}
            resizeMode="cover"
            fadeDuration={0}
          />
          {showIncoming ? (
            <Image
              source={{ uri: nextUri }}
              style={[styles.photo, { width, height, opacity: blend }]}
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

      {chromeVisible ? (
        <>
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

          <View
            style={[styles.footer, { bottom: safeBottom + FOOTER_BOTTOM_GAP }]}
            pointerEvents="box-none"
          >
            {status ? (
              <View style={styles.statusPill} pointerEvents="none">
                <Text
                  style={styles.statusText}
                  accessibilityLiveRegion="polite"
                  numberOfLines={3}
                >
                  {t(status)}
                </Text>
              </View>
            ) : null}

            <Text style={styles.hint} pointerEvents="none">
              {t('parallaxPreview.hint')}
            </Text>

            {needsConfirm ? (
              <ScalePressable
                style={styles.confirmAction}
                pressedScale={0.97}
                onPress={() => {
                  void handleConfirmLive();
                }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={t('parallaxPreview.confirmLiveA11y')}
                accessibilityState={busy ? { disabled: true } : undefined}
              >
                <Text style={styles.confirmActionText}>
                  {t('parallaxPreview.confirmLive')}
                </Text>
              </ScalePressable>
            ) : null}

            <ScalePressable
              style={[styles.action, hidden && styles.actionDisabled]}
              pressedScale={0.97}
              onPress={handleApply}
              disabled={hidden || busy}
              accessibilityRole="button"
              accessibilityLabel={t('parallaxPreview.enableA11y')}
              accessibilityState={hidden || busy ? { disabled: true } : undefined}
            >
              <Text style={[styles.actionText, hidden && styles.actionTextDisabled]}>
                {busy ? t('parallaxPreview.applying') : t('parallaxPreview.enable')}
              </Text>
            </ScalePressable>
          </View>
        </>
      ) : null}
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

  /* bottom hint + 启用光栅壁纸 ------------------------------------------- */
  footer: {
    position: 'absolute',
    left: GUTTER,
    right: GUTTER,
    gap: FOOTER_GAP,
    zIndex: 5,
  },
  statusPill: {
    alignSelf: 'center',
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
  hint: {
    color: colors.text3,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
  action: {
    height: ACTION_HEIGHT,
    borderRadius: ACTION_RADIUS,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmAction: {
    height: 48,
    borderRadius: radius.lg,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmActionText: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '600',
  },
  actionDisabled: { backgroundColor: colors.surface2 },
  actionText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  actionTextDisabled: { color: colors.text3 },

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
