/**
 * DiagnosticsScreen — 自动化自检.
 *
 * A self-check page for the background automation, reached from
 * 设置 → 自动化自检. It answers one question in one place: "would a rule fire
 * right now, and if not, which switch is missing?" The screen is deliberately
 * read-only apart from two actions:
 *
 *   重新检测         re-runs every probe and repaints the report
 *   20 秒后测试触发   asks the native scheduler to arm a one-off test alarm
 *
 * The five blocks, in order:
 *
 *   1. 权限          精确闹钟 / 通知 / 电池优化已忽略, each 是 / 否 / 未知
 *   2. 服务          前台服务运行中, 是 / 否 / 未知
 *   3. 已排闹钟      getScheduledRules(): 规则名 · 触发类型 · 下次时间 (relative)
 *   4. 最近日志      the last 20 lines of getRuleLog() in a monospace scroll box
 *   5. 复制报告      the whole report as text, via Clipboard from react-native
 *
 * Everything is written to degrade instead of throw: every probe behind
 * src/native/rules.ts already resolves a fallback, and this screen renders a
 * missing native method as 未知 rather than inventing an answer. The page never
 * claims "已授权" when the bridge could not be asked.
 *
 * Styling follows the app card surface exactly: #1C1C22, radius 20, no border
 * and no inset highlight line. Rows inside a card are separated by spacing, not
 * hairlines, so nothing draws a 1px line across the rounded corners.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Clipboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
  type ViewStyle,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '../components/Icon';
import { TopBar } from '../components/TopBar';
import ScalePressable from '../components/Pressable/ScalePressable';
import {
  INITIAL_PERMISSION_STATE,
  readPermissionState,
  type PermissionState,
  type PermissionStatus,
} from '../native/permissions';
import {
  getRuleLog,
  getScheduledRules,
  isServiceRunning,
  scheduleTestAlarm,
  type RuleLogReport,
  type ScheduledRule,
  type ScheduledTrigger,
} from '../native/rules';
import { useT, type TFunction } from '../i18n';
import { colors, radius, space } from '../theme';
import type { RootStackParamList } from '../../App';

const GUTTER = space.gutter;
/** .app-card surface: #1C1C22, radius 20, no border, no inset highlight. */
const CARD_RADIUS = radius.xl;
const CARD_SHADOW: ViewStyle = {
  shadowColor: '#000000',
  shadowOpacity: 0.35,
  shadowRadius: 30,
  shadowOffset: { width: 0, height: 12 },
  elevation: 12,
};
const CARD_SURFACE: ViewStyle = {
  backgroundColor: colors.cardTop,
  borderRadius: CARD_RADIUS,
  ...CARD_SHADOW,
};

/** The native ring buffer is asked for exactly the 20 lines the page shows. */
const LOG_LINES = 20;
/** 20 秒后测试触发. */
const TEST_ALARM_SECONDS = 20;
/** The monospace stack for the log box (Android ships `monospace`). */
const MONO_FONT = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

/** 是 / 否 / 未知. `null` is the honest "the bridge could not be asked" value. */
type Flag = boolean | null;

type Snapshot = {
  permissions: PermissionState;
  service: Flag;
  scheduled: ScheduledRule[];
  /** Set only when getScheduledRules() itself failed (it normally falls back). */
  scheduledError: string | null;
  log: RuleLogReport;
  /** Epoch millis of the last completed check; 0 before the first one. */
  checkedAt: number;
};

function emptySnapshot(): Snapshot {
  return {
    permissions: { ...INITIAL_PERMISSION_STATE },
    service: null,
    scheduled: [],
    scheduledError: null,
    log: { lines: [], source: 'none', error: null },
    checkedAt: 0,
  };
}

/* --------------------------------------------------------------- formatting */

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** A full local timestamp for the report header. */
function clockText(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
    date.getDate(),
  )} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(
    date.getSeconds(),
  )}`;
}

/**
 * The next fire time as a short relative label — "45 秒后", "12 分钟后".
 * An event-driven rule has no alarm (`at === 0`) and says so instead.
 */
function relativeText(at: number, t: TFunction): string {
  if (!(at > 0)) return t('diagnostics.relative.event');
  const diff = at - Date.now();
  if (diff <= 0) return t('diagnostics.relative.soon');
  const seconds = Math.ceil(diff / 1000);
  if (seconds < 60) return t('diagnostics.relative.seconds', { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('diagnostics.relative.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('diagnostics.relative.hours', { hours });
  return t('diagnostics.relative.days', { days: Math.floor(hours / 24) });
}

const TRIGGER_LABEL_KEY: Record<ScheduledTrigger, string> = {
  daily: 'editor.trigger.daily',
  interval: 'editor.trigger.interval',
  screen: 'editor.trigger.screen',
  unlock: 'editor.trigger.unlock',
  battery: 'editor.trigger.battery',
  weekday: 'rule.workdays',
  wifi: 'editor.trigger.wifi',
  parallax: 'diagnostics.trigger.parallax',
  sunrise: 'editor.trigger.sunrise',
};

function triggerText(rule: ScheduledRule, t: TFunction): string {
  const key = rule.trigger ? TRIGGER_LABEL_KEY[rule.trigger] : undefined;
  return t(key ?? 'diagnostics.unknown');
}

/** A scheduled rule's name, with a readable fallback for a debug-only id. */
function scheduledName(rule: ScheduledRule, t: TFunction): string {
  const name = rule.name?.trim();
  if (name) return name;
  return /test/i.test(rule.id)
    ? t('diagnostics.testAlarm')
    : t('diagnostics.unknown');
}

/** One permission status → the page's 是 / 否 / 未知. */
function permissionFlag(status: PermissionStatus): Flag {
  if (status === 'granted' || status === 'notRequired') return true;
  if (status === 'missing') return false;
  return null;
}

function flagText(flag: Flag, t: TFunction): string {
  if (flag === null) return t('diagnostics.unknown');
  return flag ? t('diagnostics.yes') : t('diagnostics.no');
}

/** `error: unknown` → a short line for the copy report. */
function errorText(error: unknown, t: TFunction): string {
  if (error instanceof Error)
    return error.message.trim() || error.name || t('diagnostics.unknownError');
  if (typeof error === 'string' && error.trim()) return error.trim();
  return t('diagnostics.unknownError');
}

/**
 * The complete clipboard report. Kept as one pure function so the copy button
 * always mirrors exactly what the screen shows, including 未知 values.
 */
function buildReport(snapshot: Snapshot, t: TFunction): string {
  const exactAlarm = permissionFlag(snapshot.permissions.exactAlarm);
  const notifications = permissionFlag(snapshot.permissions.notifications);
  const battery = permissionFlag(snapshot.permissions.battery);

  const line = (labelKey: string, value: string) =>
    t('diagnostics.report.line', { label: t(labelKey), value });

  const lines: string[] = [
    t('diagnostics.report.title'),
    t('diagnostics.report.checkedAt', {
      time:
        snapshot.checkedAt > 0
          ? clockText(snapshot.checkedAt)
          : t('diagnostics.notChecked'),
    }),
    '',
    t('diagnostics.section.permissions'),
    line('diagnostics.exactAlarm', flagText(exactAlarm, t)),
    line('diagnostics.notifications', flagText(notifications, t)),
    line('diagnostics.battery', flagText(battery, t)),
    '',
    t('diagnostics.section.service'),
    line('diagnostics.foregroundService', flagText(snapshot.service, t)),
    '',
    t('diagnostics.section.scheduled'),
  ];

  if (snapshot.scheduledError) {
    lines.push(
      t('diagnostics.unknownWith', { detail: snapshot.scheduledError }),
    );
  } else if (snapshot.scheduled.length === 0) {
    lines.push(t('diagnostics.scheduledEmpty'));
  } else {
    snapshot.scheduled.forEach(rule => {
      lines.push(
        `${scheduledName(rule, t)} · ${triggerText(rule, t)} · ${relativeText(
          rule.at,
          t,
        )}`,
      );
    });
  }

  lines.push('', t('diagnostics.section.log'));

  if (snapshot.log.source === 'none') {
    lines.push(
      t('diagnostics.unknownWith', {
        detail: snapshot.log.error ?? t('diagnostics.nativeLogUnavailable'),
      }),
    );
  } else if (snapshot.log.lines.length === 0) {
    lines.push(t('diagnostics.logEmpty'));
  } else {
    lines.push(...snapshot.log.lines);
  }

  return lines.join('\n');
}

/* ------------------------------------------------------------------- widgets */

function Section({
  title,
  caption,
  children,
}: {
  title: string;
  caption?: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {caption ? <Text style={styles.sectionCaption}>{caption}</Text> : null}
      </View>
      {children}
    </View>
  );
}

function StatusRow({ label, flag }: { label: string; flag: Flag }) {
  const t = useT();
  const badgeStyle =
    flag === true
      ? styles.badgeOn
      : flag === false
      ? styles.badgeOff
      : styles.badgeUnknown;
  const inkStyle =
    flag === true
      ? styles.badgeInkOn
      : flag === false
      ? styles.badgeInkOff
      : styles.badgeInkUnknown;

  return (
    <View
      style={styles.statusRow}
      accessible
      accessibilityLabel={t('diagnostics.statusA11y', {
        label,
        status: flagText(flag, t),
      })}
    >
      <Text style={styles.statusLabel}>{label}</Text>
      <View style={[styles.badge, badgeStyle]}>
        <Text style={[styles.badgeText, inkStyle]}>{flagText(flag, t)}</Text>
      </View>
    </View>
  );
}

function ScheduledRow({ rule }: { rule: ScheduledRule }) {
  const t = useT();
  return (
    <View style={styles.scheduledRow}>
      <View style={styles.scheduledText}>
        <Text style={styles.scheduledName} numberOfLines={1}>
          {scheduledName(rule, t)}
        </Text>
        <Text style={styles.scheduledMeta} numberOfLines={1}>
          {triggerText(rule, t)} ·{' '}
          {rule.at > 0 ? clockText(rule.at) : t('diagnostics.noFixedTime')}
        </Text>
      </View>
      <Text style={styles.scheduledNext}>{relativeText(rule.at, t)}</Text>
    </View>
  );
}

/* -------------------------------------------------------------------- screen */

export default function DiagnosticsScreen() {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const insets = useSafeAreaInsets();
  const t = useT();

  const [snapshot, setSnapshot] = useState<Snapshot>(emptySnapshot);
  const [refreshing, setRefreshing] = useState(true);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  /** Ignore a probe that settles after the screen unmounted. */
  const alive = useRef(true);
  /** Only the newest refresh may paint the screen. */
  const sequence = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The native log is a transcript (newest last); keep the tail in view. */
  const logScrollRef = useRef<ScrollViewInstance | null>(null);

  /**
   * Re-run every probe in parallel. The three helpers behind src/native/rules.ts
   * never reject by contract, and readPermissionState() degrades to unknown, so
   * the catch is only a safety net for an unexpected bridge failure.
   */
  const refresh = useCallback(async () => {
    const token = ++sequence.current;
    setRefreshing(true);

    let next: Snapshot;
    try {
      const [permissions, service, scheduled, log] = await Promise.all([
        readPermissionState(),
        isServiceRunning(),
        getScheduledRules(),
        getRuleLog(LOG_LINES),
      ]);
      next = {
        permissions,
        service,
        scheduled,
        scheduledError: null,
        log,
        checkedAt: Date.now(),
      };
    } catch (error) {
      next = {
        ...emptySnapshot(),
        scheduledError: errorText(error, t),
        checkedAt: Date.now(),
      };
    }

    if (!alive.current || token !== sequence.current) return;
    setSnapshot(next);
    setRefreshing(false);
  }, [t]);

  useEffect(() => {
    alive.current = true;
    refresh();
    return () => {
      alive.current = false;
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, [refresh]);

  /** 重新检测 clears the last notice, then re-runs every probe. */
  const handleRefresh = useCallback(() => {
    setNotice(null);
    refresh();
  }, [refresh]);

  const runTestAlarm = useCallback(async () => {
    if (testing) return;
    setTesting(true);
    setNotice(null);

    const result = await scheduleTestAlarm(TEST_ALARM_SECONDS);
    if (!alive.current) return;
    setTesting(false);

    setNotice(
      result.ok
        ? t('diagnostics.testScheduled', { seconds: result.seconds })
        : t('diagnostics.testFailed', {
            detail: result.error ?? t('diagnostics.unknown'),
          }),
    );
    // Re-read either way: a refused test still appends its reason to the native
    // log, and a successful one may show up in the schedule list.
    refresh();
  }, [refresh, t, testing]);

  const copyReport = useCallback(() => {
    try {
      Clipboard.setString(buildReport(snapshot, t));
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {
        if (alive.current) setCopied(false);
      }, 1600);
    } catch {
      setNotice(t('diagnostics.copyFailed'));
    }
  }, [snapshot, t]);

  const goBack = useCallback(() => {
    if (navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  return (
    <View style={styles.root}>
      <TopBar
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('common.back')}
            hitSlop={8}
            onPress={goBack}
            style={styles.backBtn}
          >
            <Icon name="chevronLeft" size={22} color={colors.text} />
          </Pressable>
        }
        center={
          <Text style={styles.topbarTitle} numberOfLines={1}>
            {t('diagnostics.title')}
          </Text>
        }
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.actions}>
          <ScalePressable
            style={styles.action}
            onPress={handleRefresh}
            disabled={refreshing}
            pressedScale={0.97}
            haptic
            accessibilityRole="button"
            accessibilityLabel={t('diagnostics.refresh')}
            accessibilityState={{ disabled: refreshing }}
          >
            <Icon name="refresh" size={16} color={colors.text} />
            <Text style={styles.actionText}>
              {refreshing ? t('diagnostics.checking') : t('diagnostics.refresh')}
            </Text>
          </ScalePressable>

          <ScalePressable
            style={[styles.action, styles.actionPrimary]}
            onPress={runTestAlarm}
            disabled={testing}
            pressedScale={0.97}
            haptic
            accessibilityRole="button"
            accessibilityLabel={t('diagnostics.testAction')}
            accessibilityState={{ disabled: testing }}
          >
            <Text style={styles.actionPrimaryText}>
              {testing ? t('diagnostics.testing') : t('diagnostics.testAction')}
            </Text>
          </ScalePressable>
        </View>

        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        <Text style={styles.checkedAt}>
          {snapshot.checkedAt > 0
            ? t('diagnostics.checkedAt', {
                time: clockText(snapshot.checkedAt),
              })
            : t('diagnostics.notChecked')}
        </Text>

        <Section title={t('diagnostics.section.permissions')}>
          <View style={[styles.card, styles.cardList]}>
            <StatusRow
              label={t('diagnostics.exactAlarm')}
              flag={permissionFlag(snapshot.permissions.exactAlarm)}
            />
            <StatusRow
              label={t('diagnostics.notifications')}
              flag={permissionFlag(snapshot.permissions.notifications)}
            />
            <StatusRow
              label={t('diagnostics.battery')}
              flag={permissionFlag(snapshot.permissions.battery)}
            />
          </View>
        </Section>

        <Section title={t('diagnostics.section.service')}>
          <View style={[styles.card, styles.cardList]}>
            <StatusRow
              label={t('diagnostics.foregroundService')}
              flag={snapshot.service}
            />
          </View>
        </Section>

        <Section
          title={t('diagnostics.section.scheduled')}
          caption={
            snapshot.scheduledError
              ? undefined
              : t('diagnostics.scheduledCount', {
                  count: snapshot.scheduled.length,
                })
          }
        >
          {snapshot.scheduledError ? (
            <View style={[styles.card, styles.cardPad]}>
              <Text style={styles.unknownText}>
                {t('diagnostics.unknownWith', {
                  detail: snapshot.scheduledError,
                })}
              </Text>
            </View>
          ) : snapshot.checkedAt === 0 && refreshing ? (
            <View style={[styles.card, styles.cardPad]}>
              <Text style={styles.emptyText}>{t('diagnostics.checking')}</Text>
            </View>
          ) : snapshot.scheduled.length === 0 ? (
            <View style={[styles.card, styles.cardPad]}>
              <Text style={styles.emptyText}>
                {t('diagnostics.scheduledEmpty')}
              </Text>
            </View>
          ) : (
            <View style={[styles.card, styles.cardList]}>
              {snapshot.scheduled.map((rule, index) => (
                <ScheduledRow key={`${rule.id}-${index}`} rule={rule} />
              ))}
            </View>
          )}
        </Section>

        <Section
          title={t('diagnostics.section.log')}
          caption={t('diagnostics.lastLines', { count: LOG_LINES })}
        >
          <View style={[styles.card, styles.cardPad]}>
            <ScrollView
              ref={logScrollRef}
              style={styles.logBox}
              contentContainerStyle={styles.logContent}
              nestedScrollEnabled
              showsVerticalScrollIndicator
              onContentSizeChange={() =>
                logScrollRef.current?.scrollToEnd({ animated: false })
              }
            >
              {snapshot.checkedAt === 0 && refreshing ? (
                <Text style={styles.logEmpty}>{t('diagnostics.checking')}</Text>
              ) : snapshot.log.source === 'none' ? (
                <Text style={styles.logUnknown}>
                  {t('diagnostics.unknownWith', {
                    detail:
                      snapshot.log.error ??
                      t('diagnostics.nativeLogUnavailable'),
                  })}
                </Text>
              ) : snapshot.log.lines.length === 0 ? (
                <Text style={styles.logEmpty}>{t('diagnostics.logEmpty')}</Text>
              ) : (
                snapshot.log.lines.map((line, index) => (
                  <Text key={`${index}-${line.length}`} style={styles.logLine}>
                    {line}
                  </Text>
                ))
              )}
            </ScrollView>
          </View>
        </Section>

        <ScalePressable
          style={[styles.copy, copied ? styles.copyDone : null]}
          onPress={copyReport}
          pressedScale={0.98}
          haptic
          accessibilityRole="button"
          accessibilityLabel={t('diagnostics.copyReport')}
        >
          <Text style={styles.copyText}>
            {copied ? t('diagnostics.copied') : t('diagnostics.copyReport')}
          </Text>
        </ScalePressable>

        <Text style={styles.footnote}>{t('diagnostics.footnote')}</Text>
      </ScrollView>
    </View>
  );
}

/* -------------------------------------------------------------------- styles */

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  scroll: { flex: 1 },
  content: { paddingHorizontal: GUTTER, paddingTop: 8 },

  backBtn: {
    width: 36,
    height: 36,
    marginLeft: -8,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
  },
  topbarTitle: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
    lineHeight: 28,
  },

  actions: {
    flexDirection: 'row',
    gap: space.sm,
    marginTop: 4,
  },
  action: {
    flex: 1,
    height: 48,
    borderRadius: radius.md,
    backgroundColor: colors.surface2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10,
  },
  actionPrimary: { backgroundColor: colors.accent },
  actionText: { color: colors.text, fontSize: 13, fontWeight: '600' },
  actionPrimaryText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },

  notice: {
    marginTop: space.md,
    color: colors.text,
    fontSize: 13,
    lineHeight: 19,
    paddingHorizontal: 2,
  },
  checkedAt: {
    marginTop: space.md,
    marginBottom: 2,
    color: colors.text3,
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 2,
    fontVariant: ['tabular-nums'],
  },

  section: { marginTop: space.lg + 2 },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    marginBottom: space.sm,
    paddingHorizontal: 2,
  },
  sectionTitle: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  sectionCaption: { color: colors.text3, fontSize: 12 },

  /* The app card surface: #1C1C22 · radius 20 · no border · no inset line. */
  card: CARD_SURFACE,
  cardPad: { paddingHorizontal: 16, paddingVertical: 14 },
  cardList: { paddingHorizontal: 16, paddingVertical: 6, gap: 2 },

  statusRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  statusLabel: { color: colors.text, fontSize: 15, fontWeight: '600' },

  badge: {
    minWidth: 44,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeOn: { backgroundColor: 'rgba(110, 231, 168, 0.14)' },
  badgeOff: { backgroundColor: 'rgba(255, 122, 122, 0.14)' },
  badgeUnknown: { backgroundColor: 'rgba(255, 255, 255, 0.06)' },
  badgeText: { fontSize: 12, fontWeight: '700' },
  badgeInkOn: { color: '#6EE7A8' },
  badgeInkOff: { color: '#FF7A7A' },
  badgeInkUnknown: { color: colors.text3 },

  scheduledRow: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  scheduledText: { flex: 1, gap: 3 },
  scheduledName: { color: colors.text, fontSize: 15, fontWeight: '600' },
  scheduledMeta: { color: colors.text3, fontSize: 12 },
  scheduledNext: {
    color: colors.text,
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },

  logBox: {
    maxHeight: 220,
    backgroundColor: colors.cardBottom,
    borderRadius: radius.md,
  },
  logContent: { padding: 12, gap: 2 },
  logLine: {
    color: colors.text2,
    fontSize: 11,
    lineHeight: 17,
    fontFamily: MONO_FONT,
  },
  logEmpty: { color: colors.text3, fontSize: 12, lineHeight: 18 },
  logUnknown: { color: colors.text3, fontSize: 12, lineHeight: 18 },

  emptyText: { color: colors.text2, fontSize: 14, lineHeight: 20 },
  unknownText: { color: colors.text2, fontSize: 14, lineHeight: 20 },

  copy: {
    marginTop: space.lg + 2,
    height: 50,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface2,
  },
  copyDone: { backgroundColor: 'rgba(110, 231, 168, 0.16)' },
  copyText: { color: colors.text, fontSize: 14, fontWeight: '600' },

  footnote: {
    marginTop: space.md,
    color: colors.text3,
    fontSize: 11,
    lineHeight: 16,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
});
