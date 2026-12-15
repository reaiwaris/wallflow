/**
 * TimeWheel — the clock field used by `RuleEditorSheet`.
 *
 * This began as a pair of custom snapping wheels (a 200pt `ScrollView` per
 * column, a 40pt highlight bar, `snapToInterval`, offset→index maths and a
 * throttled haptic per detent). It is now one control that borrows the
 * platform's own time picker instead:
 *
 *   field      a 46pt tappable row in the same rhythm as every other control
 *              (radius 12, surface-2, 17 / 600 tabular numerals) showing the
 *              value as `HH:MM`, with the clock glyph on the right;
 *   Android    tap → `DateTimePickerAndroid.open({ mode: 'time', is24Hour: true,
 *              minuteInterval: 1 })`. The dialog is driven imperatively, so no
 *              picker component is mounted behind the sheet's `Modal`; it is
 *              dismissed by the platform when the user picks a time, and
 *              `dismiss()` is called right after the selection as a belt-and-
 *              braces close (a safe no-op when nothing is showing);
 *   iOS        tap → the native picker inside a small dark `Modal` with
 *              取消 / 完成, because iOS has no imperative dialog API. The draft
 *              only reaches `onChange` on 完成.
 *
 * `value` stays `HH:MM` — the exact shape `Rule.config.at` and the native alarm
 * planner read — and the exported API is unchanged: `value`, `onChange`,
 * `label`, `onInteractionChange`. Minutes are every minute (`minuteInterval: 1`),
 * not a 5-minute grid.
 *
 * `onInteractionChange` still reports the interaction: `true` when the picker
 * opens and `false` once it closes, so the sheet body can keep its scroll lock
 * while a dialog owns the touch screen. Pickers report back through callbacks
 * rather than a promise, so every exit path (set / dismiss / error) has to clear
 * that flag — hence `finishAndroid()` and the modal's `onRequestClose`.
 *
 * The haptic tick survives one call per committed value: `select()` from
 * `services/haptics`, the same light vocabulary the carousel settles with.
 * Opening the picker and closing it unchanged does not tick, because the value
 * never reached `onChange`.
 */
import React, { useCallback, useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import DateTimePicker, {
  DateTimePickerAndroid,
} from '@react-native-community/datetimepicker';

import { Icon } from './Icon';
import { useT } from '../i18n';
import { select } from '../services/haptics';
import { colors } from '../theme';

/** Every standard control is 46pt tall with a 12pt radius (RuleEditorSheet). */
const FIELD_HEIGHT = 46;
const FIELD_RADIUS = 12;

/** Zero-padded two-digit clock part. */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * `HH:MM` → today at that clock time. The picker needs a `Date`, while the app
 * persists the string; the date part is irrelevant and only today's is used so
 * the picker does not jump to a past/future day. A malformed value falls back
 * to 08:00, the same default `RuleEditorSheet` uses.
 */
function parseClock(value: string): Date {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  const now = new Date();
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 8;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );
}

/** A picked `Date` → the `HH:MM` the state and the native planner expect. */
function formatClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export type TimeWheelProps = {
  /** `HH:MM`, the shape `Rule.config.at` uses. */
  value: string;
  onChange: (next: string) => void;
  /** Accessibility prefix and iOS dialog title, e.g. 每天 / 星期. */
  label?: string;
  /**
   * Reports the picker owning the interaction: `true` when it opens, `false`
   * when it closes. The sheet body is a vertical ScrollView, and while a
   * dialog is up it must not scroll underneath it.
   */
  onInteractionChange?: (active: boolean) => void;
};

/**
 * One `HH:MM` field: what the sheet shows in place of the old two columns.
 * Tapping it opens the platform time picker.
 */
export function TimeWheel({
  value,
  onChange,
  label,
  onInteractionChange,
}: TimeWheelProps) {
  const t = useT();
  /** The accessibility prefix and picker title; falls back to 「时间」. */
  const shownLabel = label ?? t('time.label');
  /** The value as the field renders it, normalised to `HH:MM`. */
  const shown = formatClock(parseClock(value));

  /** iOS only: the picker is mounted in a Modal while this is true. */
  const [iosOpen, setIosOpen] = useState(false);
  /** iOS only: the value being scrolled in the open picker. */
  const [draft, setDraft] = useState<Date>(() => parseClock(value));

  /** A committed value ticks once and is written back as `HH:MM`. */
  const commit = useCallback(
    (date: Date) => {
      const next = formatClock(date);
      // Compare against the normalised prop so "8:00" ⇄ "08:00" is not a change
      // the user made and therefore does not tick or write.
      if (next === formatClock(parseClock(value))) return;
      select();
      onChange(next);
    },
    [onChange, value],
  );

  /** Every Android exit path (set / back / dismiss / error) ends here. */
  const finishAndroid = useCallback(() => {
    onInteractionChange?.(false);
  }, [onInteractionChange]);

  /** Show the platform dialog; there is deliberately no picker in the tree. */
  const openAndroid = useCallback(() => {
    DateTimePickerAndroid.open({
      value: parseClock(value),
      mode: 'time',
      display: 'default',
      // 24-hour clock, every minute selectable, dialog buttons in the app language.
      is24Hour: true,
      minuteInterval: 1,
      positiveButton: { label: t('time.confirm') },
      negativeButton: { label: t('common.cancel') },
      onValueChange: (_event, date) => {
        // The dialog closes itself on 确定; this is the explicit "hide it after
        // selection" step, and a no-op when nothing is showing any more.
        void DateTimePickerAndroid.dismiss('time').catch(() => {});
        commit(date);
        finishAndroid();
      },
      onDismiss: finishAndroid,
      onError: finishAndroid,
    });
  }, [commit, finishAndroid, t, value]);

  const openIos = useCallback(() => {
    setDraft(parseClock(value));
    setIosOpen(true);
    onInteractionChange?.(true);
  }, [onInteractionChange, value]);

  const closeIos = useCallback(
    (apply: boolean) => {
      setIosOpen(false);
      onInteractionChange?.(false);
      if (apply) commit(draft);
    },
    [commit, draft, onInteractionChange],
  );

  const openPicker = useCallback(() => {
    if (Platform.OS === 'android') {
      onInteractionChange?.(true);
      openAndroid();
      return;
    }
    openIos();
  }, [onInteractionChange, openAndroid, openIos]);

  return (
    <>
      <Pressable
        style={({ pressed }) => [styles.field, pressed && styles.fieldPressed]}
        onPress={openPicker}
        accessibilityRole="button"
        accessibilityLabel={t('time.title', { label: shownLabel })}
        accessibilityValue={{ text: shown }}
        accessibilityHint={t('time.openHint')}
      >
        <Text style={styles.time}>{shown}</Text>
        <Icon name="clock" size={18} color={colors.text3} />
      </Pressable>

      {Platform.OS === 'ios' ? (
        <Modal
          visible={iosOpen}
          transparent
          animationType="fade"
          statusBarTranslucent
          onRequestClose={() => closeIos(false)}
        >
          <View style={styles.iosRoot}>
            <Pressable
              style={StyleSheet.absoluteFill}
              onPress={() => closeIos(false)}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            />
            <View style={styles.iosCard}>
              <View style={styles.iosHead}>
                <Pressable
                  onPress={() => closeIos(false)}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.cancel')}
                  hitSlop={8}
                >
                  <Text style={styles.iosCancel}>{t('common.cancel')}</Text>
                </Pressable>
                <Text style={styles.iosTitle}>
                  {t('time.title', { label: shownLabel })}
                </Text>
                <Pressable
                  onPress={() => closeIos(true)}
                  accessibilityRole="button"
                  accessibilityLabel={t('time.done')}
                  hitSlop={8}
                >
                  <Text style={styles.iosDone}>{t('time.done')}</Text>
                </Pressable>
              </View>
              {/* iOS has no imperative dialog: the native wheel lives here. */}
              <DateTimePicker
                value={draft}
                mode="time"
                display="spinner"
                minuteInterval={1}
                themeVariant="dark"
                textColor={colors.text}
                onValueChange={(_event, date) => setDraft(date)}
              />
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  /* The field is the same 46 / 12 control as the sheet's inputs. */
  field: {
    height: FIELD_HEIGHT,
    paddingHorizontal: 14,
    borderRadius: FIELD_RADIUS,
    backgroundColor: colors.surface2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  fieldPressed: { backgroundColor: colors.surface3 },
  time: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },

  /* iOS picker sheet — the same surface the editor sheet uses. */
  iosRoot: { flex: 1, justifyContent: 'flex-end' },
  iosCard: {
    backgroundColor: '#17171B',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 14,
    paddingBottom: 20,
    paddingHorizontal: 20,
  },
  iosHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  iosTitle: { color: colors.text3, fontSize: 13, fontWeight: '600' },
  iosCancel: { color: colors.text2, fontSize: 15, fontWeight: '600' },
  iosDone: { color: colors.accent, fontSize: 15, fontWeight: '700' },
});
