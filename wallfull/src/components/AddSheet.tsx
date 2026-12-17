/**
 * AddSheet — port of openAddSheet() in src/main.js plus .sheet / .list-row /
 * .field / .btn from styles/components.css.
 *
 *   .sheet            bottom sheet, max-height 88%, bg #17171b,
 *                     radius 24 24 0 0, shadow 0 18 40 rgba(0,0,0,.55)
 *   .sheet__handle    38×4, radius 2, rgba(255,255,255,.22), margin 9 auto 0
 *   .sheet__head      padding 14 20 8, row, space-between, gap 10
 *   .sheet__title     18 / 700 / -0.2
 *   .icon-btn         36×36, radius 50%, 24px glyph, margin-right -6
 *   .sheet__body      padding 4 20 22, column, gap 14
 *   .list-group       surface, radius 16, clipped
 *   .list-row         min-height 58, padding 0 14, gap 12, divider 1px from x=14
 *   .list-row__icon   21×21 box, 22px glyph
 *   .list-row__label  16 / 600 / -0.1
 *   .field            gap 7; label 12/600 text-2; input 46, radius 12,
 *                     surface-2, 15px, focus = accent border + surface-3
 *   .sheet__foot      padding 12 20 safe+8, gap 10, buttons flex 1
 *   .btn              48, radius 12, 15 / 700; primary accent; ghost surface-2
 *
 * Motion — the final .scrim / .sheet rules in styles/components.css, driven the
 * way openSheet()/destroySheet() in src/ui.js drive them:
 *   scrim   opacity 0 → 1 over 260ms --ease-out, and back to 0 when closing
 *   panel   translateY(100%) → 0 over 380ms cubic-bezier(0.22, 1, 0.36, 1);
 *           closing reverses it, the panel stays mounted for the whole motion
 *           and `onClose` fires once it ends (ui.js drops the nodes after 420ms)
 *   handle  a downward swipe dismisses when dy > 60px or vy > 0.6px/ms
 * Both run on the core Animated API with useNativeDriver.
 *
 * Options are 从相册导入 (react-native-image-picker via services/importer) and
 * 新建专辑 (name prompt → store pool). The close button reuses the MingCute
 * "add" glyph rotated 45°, because the Icon set ships no close glyph.
 *
 * Keyboard — the handle and header stay outside the KeyboardAvoidingView, so
 * they are never covered or pushed away. Both modes share one scroll body
 * (padding on iOS, height on Android) with keyboardShouldPersistTaps="handled";
 * the 新建专辑 footer is a sibling of that scroll view, so it rides above the
 * keyboard too. The TextInput asks the sheet to scroll itself above the reported
 * keyboard top, keeping FIELD_REVEAL_GAP below it, and the iOS KAV offset is the
 * panel's own distance from the window top.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type TextInputInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from './Icon';
import { useT } from '../i18n';
import { importImages, type ImportResult } from '../services/importer';
import { useStore } from '../store/state';
import { colors, radius } from '../theme';

/** components.css: the sheet is a slightly lighter surface than the page. */
const SHEET_BG = '#17171B';
/** base.css overrides --safe-bottom with max(env(...), 12px). */
const SAFE_BOTTOM_MIN = 12;

/* .scrim / .sheet motion — components.css (final rules) + ui.js openSheet() */
/** .scrim { transition: opacity 260ms var(--ease-out) } */
const SCRIM_MS = 260;
/** .sheet { transition: transform 380ms cubic-bezier(0.22, 1, 0.36, 1) } */
const PANEL_MS = 380;
/** --ease-out = cubic-bezier(0.16, 1, 0.3, 1) */
const SCRIM_EASE = Easing.bezier(0.16, 1, 0.3, 1);
/** cubic-bezier(0.22, 1, 0.36, 1) — "no overshoot on sheets" */
const PANEL_EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** the window the panel is anchored to; the modal never rotates it */
const WINDOW_HEIGHT = Dimensions.get('window').height;
/** travel until the first onLayout can report the real panel height */
const FALLBACK_TRAVEL = WINDOW_HEIGHT;
/** handle swipe-to-dismiss: dy > 60 or a downward flick faster than 0.6px/ms */
const DISMISS_DY = 60;
const DISMISS_VY = 0.6;
/** the 38×4 handle is too thin to grab, so the touch area is padded out */
const HANDLE_HIT_SLOP = { top: 12, bottom: 12, left: 60, right: 60 };
/** Space kept between a revealed field and the top of the keyboard. */
const FIELD_REVEAL_GAP = 12;

export type AddSheetProps = {
  visible: boolean;
  onClose: () => void;
  /** album that receives the imported images; omitted = library (首页) */
  poolId?: string;
  /** called with the trimmed name when 新建专辑 is confirmed */
  onCreatePool?: (name: string) => void;
  /** called after a successful import so the parent can toast / navigate */
  onImported?: (result: ImportResult) => void;
};

/**
 * 兜底建专辑: the persisted store has no createPool action yet. App.tsx should
 * pass onCreatePool (backed by a real store action) once it has one.
 */
function createUserPool(name: string): string {
  const id = `pool-${Date.now().toString(36)}`;
  useStore.setState((state) => ({
    pools: [...state.pools, { id, name, kind: 'user' as const }],
  }));
  return id;
}

function SheetRow({
  icon,
  label,
  onPress,
  divider,
  dimmed,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  divider?: boolean;
  dimmed?: boolean;
}) {
  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed, dimmed && styles.rowDimmed]}
      onPress={onPress}
      disabled={dimmed}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {divider ? <View style={styles.rowDivider} /> : null}
      <View style={styles.rowIcon}>
        <Icon name={icon} size={22} color={colors.text} />
      </View>
      <Text style={styles.rowLabel} numberOfLines={1}>
        {label}
      </Text>
      <View style={styles.rowChevron}>
        <Icon name="arrowRight" size={18} color={colors.text} />
      </View>
    </Pressable>
  );
}

export function AddSheet({
  visible,
  onClose,
  poolId = '',
  onCreatePool,
  onImported,
}: AddSheetProps) {
  const insets = useSafeAreaInsets();
  const t = useT();
  const [mode, setMode] = useState<'menu' | 'pool'>('menu');
  const [name, setName] = useState('');
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // the system picker is native and modal: refuse a second launch in flight
  const importingRef = useRef(false);
  /** The name field, so the sheet can bring it above the keyboard on focus. */
  const nameInputRef = useRef<TextInputInstance | null>(null);

  /* ------------------------------------------------------- keyboard safety */
  /** The body's one scroll view; the header stays pinned above it. */
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  /** Last reported scroll offset — the origin a field reveal scrolls from. */
  const scrollOffsetRef = useRef(0);
  /** The input that is editing right now; keyboard events reveal it again. */
  const focusedInputRef = useRef<TextInputInstance | null>(null);
  /** Keyboard top in screen space; null while the keyboard is closed. */
  const keyboardTopRef = useRef<number | null>(null);

  /**
   * Bring a field above the keyboard. `measure()` reports the input's real
   * screen position, so the body scrolls by exactly the overlap it finds: an
   * input that is already visible never moves.
   */
  const revealFocusedInput = useCallback((input: TextInputInstance | null) => {
    focusedInputRef.current = input;
    const keyboardTop = keyboardTopRef.current;
    if (!input || keyboardTop === null) return;

    input.measure((_x, _y, _width, height, _pageX, pageY) => {
      const overlap = pageY + height - (keyboardTop - FIELD_REVEAL_GAP);
      if (overlap <= 0) return;
      scrollRef.current?.scrollTo({
        y: scrollOffsetRef.current + overlap,
        animated: true,
      });
    });
  }, []);

  // The keyboard reports its top once per opening: record it, then reveal the
  // field that asked for focus (the usual first focus precedes this event).
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', event => {
      keyboardTopRef.current = event.endCoordinates.screenY;
      revealFocusedInput(focusedInputRef.current);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardTopRef.current = null;
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [revealFocusedInput]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
    },
    [],
  );

  /* ---------------------------------------------------------- sheet motion */
  // The Modal is mounted while the panel animates out, so unmounting really
  // happens after the motion instead of cutting it off.
  const [mounted, setMounted] = useState(visible);
  /** Measured panel height as state: iOS needs it for the KAV offset. */
  const [measuredHeight, setMeasuredHeight] = useState(0);
  // 0 = fully open, panelHeight = translateY(100%), i.e. just offscreen
  const sheetY = useRef(new Animated.Value(FALLBACK_TRAVEL)).current;
  const scrimOpacity = useRef(new Animated.Value(0)).current;
  /** 'closed' | 'opening' | 'open' | 'closing' — gates drags and races. */
  const phase = useRef<'closed' | 'opening' | 'open' | 'closing'>('closed');
  /** bumped on every phase change so stale animation callbacks are ignored. */
  const generation = useRef(0);
  /** measured panel height = the 100% behind the CSS translateY(100%). */
  const panelHeight = useRef(0);
  /** first open: hold the motion until onLayout knows the real height. */
  const awaitingLayout = useRef(false);
  /** last drag offset, so a dismissed drag can scale its exit duration. */
  const dragOffset = useRef(0);
  const mountedRef = useRef(mounted);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const stopMotion = useCallback(() => {
    sheetY.stopAnimation();
    scrimOpacity.stopAnimation();
  }, [scrimOpacity, sheetY]);

  /** .sheet--in + .scrim--in: the panel rises while the scrim fades in. */
  const playOpen = useCallback(() => {
    const token = ++generation.current;
    awaitingLayout.current = false;
    dragOffset.current = 0;
    stopMotion();
    const travel = panelHeight.current || FALLBACK_TRAVEL;
    sheetY.setValue(travel);
    scrimOpacity.setValue(0);
    phase.current = 'opening';
    Animated.timing(scrimOpacity, {
      toValue: 1,
      duration: SCRIM_MS,
      easing: SCRIM_EASE,
      useNativeDriver: true,
    }).start();
    Animated.timing(sheetY, {
      toValue: 0,
      duration: PANEL_MS,
      easing: PANEL_EASE,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && token === generation.current) phase.current = 'open';
    });
  }, [scrimOpacity, sheetY, stopMotion]);

  /** The reverse: panel back down and scrim back out. `done` only on success. */
  const playClose = useCallback(
    (done?: () => void, duration: number = PANEL_MS) => {
      const token = ++generation.current;
      awaitingLayout.current = false;
      stopMotion();
      phase.current = 'closing';
      const travel = panelHeight.current || FALLBACK_TRAVEL;
      Animated.parallel([
        Animated.timing(sheetY, {
          toValue: travel,
          duration,
          easing: PANEL_EASE,
          useNativeDriver: true,
        }),
        Animated.timing(scrimOpacity, {
          toValue: 0,
          duration: SCRIM_MS,
          easing: SCRIM_EASE,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (!finished || token !== generation.current) return;
        phase.current = 'closed';
        done?.();
      });
    },
    [scrimOpacity, sheetY, stopMotion],
  );

  /** 弹回去: the drag stayed under the dismissal threshold. */
  const snapBack = useCallback(() => {
    const token = ++generation.current;
    dragOffset.current = 0;
    stopMotion();
    phase.current = 'opening';
    Animated.parallel([
      Animated.timing(sheetY, {
        toValue: 0,
        duration: 220,
        easing: PANEL_EASE,
        useNativeDriver: true,
      }),
      Animated.timing(scrimOpacity, {
        toValue: 1,
        duration: 200,
        easing: SCRIM_EASE,
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (finished && token === generation.current) phase.current = 'open';
    });
  }, [scrimOpacity, sheetY, stopMotion]);

  /** Every close ends here: unmount after the motion, then tell the parent. */
  const finishClose = useCallback(() => {
    focusedInputRef.current = null;
    keyboardTopRef.current = null;
    setMeasuredHeight(0);
    mountedRef.current = false;
    setMounted(false);
    onCloseRef.current();
  }, []);

  /** User-initiated close; safe to call twice (scrim tap + close button). */
  const requestClose = useCallback(() => {
    if (phase.current === 'closing' || phase.current === 'closed') return;
    playClose(finishClose);
  }, [finishClose, playClose]);

  /** A swipe past the threshold dismisses like the buttons, just shorter. */
  const dismissByDrag = useCallback(() => {
    if (phase.current === 'closing' || phase.current === 'closed') return;
    const travel = panelHeight.current || FALLBACK_TRAVEL;
    const remaining = 1 - Math.min(dragOffset.current, travel) / travel;
    playClose(finishClose, Math.max(160, Math.round(PANEL_MS * remaining)));
  }, [finishClose, playClose]);

  // visible → mount and play the opening; hidden → reverse, then drop it.
  useEffect(() => {
    if (visible) {
      if (!mountedRef.current) {
        mountedRef.current = true;
        setMounted(true);
      }
      if (panelHeight.current > 0) {
        playOpen();
        return;
      }
      // First open: park the panel below the screen and wait for onLayout to
      // hand playOpen() the exact height, so it always travels a full 100%.
      generation.current += 1;
      awaitingLayout.current = true;
      stopMotion();
      sheetY.setValue(FALLBACK_TRAVEL);
      scrimOpacity.setValue(0);
      phase.current = 'opening';
      return;
    }
    if (!mountedRef.current) return;
    playClose(() => {
      focusedInputRef.current = null;
      keyboardTopRef.current = null;
      setMeasuredHeight(0);
      mountedRef.current = false;
      setMounted(false);
    });
  }, [visible, playClose, playOpen, scrimOpacity, sheetY, stopMotion]);

  const handlePanelLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { height } = event.nativeEvent.layout;
      if (height <= 0) return;
      panelHeight.current = height;
      setMeasuredHeight(height);
      if (awaitingLayout.current) {
        awaitingLayout.current = false;
        playOpen();
      }
    },
    [playOpen],
  );

  // The handle: a downward drag follows the finger, then either snaps back or
  // dismisses. Only a settled sheet is draggable — while a native animation is
  // running its value cannot be read from JS, so grabbing it would jump.
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => phase.current === 'open',
        onMoveShouldSetPanResponder: (_event, gesture) =>
          phase.current === 'open' && gesture.dy > 2,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          dragOffset.current = 0;
          stopMotion();
        },
        onPanResponderMove: (_event, gesture) => {
          const travel = panelHeight.current || FALLBACK_TRAVEL;
          const dy = Math.max(0, Math.min(gesture.dy, travel));
          dragOffset.current = dy;
          sheetY.setValue(dy);
          scrimOpacity.setValue(1 - 0.5 * (dy / travel));
        },
        onPanResponderRelease: (_event, gesture) => {
          // a plain tap on the handle moves nothing: leave the sheet alone
          if (dragOffset.current === 0 && gesture.dy <= 0) return;
          if (gesture.dy > DISMISS_DY || gesture.vy > DISMISS_VY) {
            dismissByDrag();
          } else {
            snapBack();
          }
        },
        onPanResponderTerminate: () => snapBack(),
      }),
    [dismissByDrag, scrimOpacity, sheetY, snapBack, stopMotion],
  );

  // every open starts on the option list, exactly like openSheet() in ui.js
  useEffect(() => {
    if (!visible) return;
    importingRef.current = false;
    setMode('menu');
    setName('');
    setFocused(false);
    setBusy(false);
    setStatus(null);
  }, [visible]);

  const handleImport = useCallback(async () => {
    if (importingRef.current) return;
    importingRef.current = true;
    setBusy(true);
    setStatus(null);
    try {
      const result = await importImages(poolId);
      if (result.cancelled) return; // picker dismissed: stay quiet
      if (result.imported > 0) {
        onImported?.(result);
        requestClose();
        return;
      }
      setStatus(
        result.failed
          ? t('pool.importUnreadableSelection')
          : t('pool.nothingToImport'),
      );
    } catch (error) {
      console.warn('[wallflow] import failed', error);
      setStatus(t('pool.importFailed'));
    } finally {
      importingRef.current = false;
      setBusy(false);
    }
  }, [onImported, poolId, requestClose, t]);

  const handleCreatePool = useCallback(() => {
    const next = name.trim();
    if (!next) {
      setStatus(t('pool.nameRequired'));
      return;
    }
    if (onCreatePool) onCreatePool(next);
    else createUserPool(next);
    setName('');
    setStatus(null);
    requestClose();
  }, [name, onCreatePool, requestClose, t]);

  const safeBottom = Math.max(insets.bottom, SAFE_BOTTOM_MIN);
  const message = busy ? t('pool.importing') : status;

  /**
   * The body's KeyboardAvoidingView sits inside the panel, so its frame is
   * panel-relative: on iOS the offset that turns its computed overlap into the
   * real one is the panel's own distance from the top of the window. Android
   * already resizes the modal window, so there the offset stays 0.
   */
  const keyboardOffset =
    Platform.OS === 'ios' && measuredHeight > 0
      ? Math.max(0, WINDOW_HEIGHT - measuredHeight)
      : 0;

  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={requestClose}
    >
      <View style={styles.root}>
        <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={requestClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.close')}
          />
        </Animated.View>

        <Animated.View
          style={[styles.sheet, { transform: [{ translateY: sheetY }] }]}
          onLayout={handlePanelLayout}
        >
          <View
            style={styles.handleArea}
            hitSlop={HANDLE_HIT_SLOP}
            {...panResponder.panHandlers}
          >
            <View style={styles.handle} />
          </View>

          <View style={styles.head}>
            <Text style={styles.title}>
              {mode === 'pool' ? t('pool.createTitle') : t('tabs.add')}
            </Text>
            <Pressable
              style={({ pressed }) => [styles.close, pressed && styles.closePressed]}
              onPress={requestClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              hitSlop={4}
            >
              <View style={styles.closeGlyph}>
                <Icon name="add" size={24} color={colors.text} />
              </View>
            </Pressable>
          </View>

          {/* The header above stays outside the KeyboardAvoidingView, so it is
              never covered or pushed off screen. Only the scroll area and the
              footer below it give way to the keyboard (padding on iOS, height
              on Android); both modes share this one scroll container. */}
          <KeyboardAvoidingView
            style={styles.keyboard}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={keyboardOffset}
          >
            <ScrollView
              ref={scrollRef}
              style={styles.scroll}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              onScroll={handleScroll}
              scrollEventThrottle={16}
              showsVerticalScrollIndicator={false}
            >
              {mode === 'menu' ? (
                <View style={[styles.body, { paddingBottom: insets.bottom + 22 }]}>
                  <View style={styles.group}>
                    <SheetRow
                      icon="cellphone"
                      label={t('pool.importFromAlbum')}
                      onPress={() => {
                        handleImport();
                      }}
                      dimmed={busy}
                    />
                    <SheetRow
                      icon="folder"
                      label={t('pool.createTitle')}
                      divider
                      onPress={() => {
                        setName('');
                        setStatus(null);
                        setMode('pool');
                      }}
                      dimmed={busy}
                    />
                  </View>
                  {message ? <Text style={styles.status}>{message}</Text> : null}
                </View>
              ) : (
                <View style={styles.body}>
                  <View style={styles.field}>
                    <Text style={styles.fieldLabel}>{t('pool.nameLabel')}</Text>
                    <TextInput
                      ref={nameInputRef}
                      value={name}
                      onChangeText={(value) => {
                        setName(value);
                        if (status) setStatus(null);
                      }}
                      placeholder={t('pool.namePlaceholder')}
                      placeholderTextColor={colors.text3}
                      style={[styles.input, focused && styles.inputFocused]}
                      onFocus={() => {
                        setFocused(true);
                        revealFocusedInput(nameInputRef.current);
                      }}
                      onBlur={() => setFocused(false)}
                      onSubmitEditing={handleCreatePool}
                      returnKeyType="done"
                      maxLength={40}
                      autoFocus
                      autoCorrect={false}
                      selectionColor={colors.accent}
                    />
                  </View>
                  {message ? <Text style={styles.status}>{message}</Text> : null}
                </View>
              )}
            </ScrollView>

            {mode === 'pool' ? (
              <View style={[styles.foot, { paddingBottom: safeBottom + 8 }]}>
                <Pressable
                  style={({ pressed }) => [
                    styles.btn,
                    styles.btnGhost,
                    pressed && styles.btnPressed,
                  ]}
                  onPress={() => {
                    setMode('menu');
                    setStatus(null);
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
                  onPress={handleCreatePool}
                  accessibilityRole="button"
                  accessibilityLabel={t('pool.createTitle')}
                >
                  <Text style={styles.btnText}>{t('pool.create')}</Text>
                </Pressable>
              </View>
            ) : null}
          </KeyboardAvoidingView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    maxHeight: '88%',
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
  // transparent grab area around the 4px handle; adds no height to the layout
  handleArea: {
    alignSelf: 'stretch',
    alignItems: 'center',
  },

  /**
   * The KeyboardAvoidingView below the header and the scroll view inside it:
   * both may shrink, so the header stays put and only the body gives way to
   * the keyboard. The footer (新建专辑's buttons) is a sibling of the scroll
   * view, so it is lifted above the keyboard too.
   */
  keyboard: { flexShrink: 1 },
  scroll: { flexShrink: 1 },

  head: {
    paddingTop: 14,
    paddingHorizontal: 20,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  close: {
    width: 36,
    height: 36,
    marginRight: -6,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closePressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  closeGlyph: { transform: [{ rotate: '45deg' }] },

  body: {
    paddingTop: 4,
    paddingHorizontal: 20,
    paddingBottom: 22,
    gap: 14,
  },

  group: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    overflow: 'hidden',
  },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowPressed: { backgroundColor: 'rgba(255,255,255,0.04)' },
  rowDimmed: { opacity: 0.55 },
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
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  rowChevron: { opacity: 0.9 },

  status: { color: colors.text2, fontSize: 13, lineHeight: 18 },

  field: { gap: 7 },
  fieldLabel: {
    color: colors.text2,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  input: {
    height: 46,
    paddingHorizontal: 14,
    paddingVertical: 0,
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

  foot: {
    paddingTop: 12,
    paddingHorizontal: 20,
    flexDirection: 'row',
    gap: 10,
  },
  btn: {
    flex: 1,
    height: 48,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPressed: { transform: [{ scale: 0.97 }] },
  btnPrimary: { backgroundColor: colors.accent },
  btnGhost: { backgroundColor: colors.surface2 },
  btnText: { color: colors.text, fontSize: 15, fontWeight: '700' },
});
