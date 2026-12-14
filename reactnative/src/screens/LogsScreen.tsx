import React, { useEffect, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';

import { useT, type TFunction } from '../i18n';
import { readLog, subscribeLog, type LogEntry } from '../services/scheduler';
import { colors, radius, space } from '../theme';

const KIND_LABEL_KEY: Record<LogEntry['kind'], string> = {
  rule: 'logs.kind.rule',
  manual: 'logs.kind.manual',
  skipped: 'logs.kind.skipped',
};

function relative(at: number, t: TFunction): string {
  const diff = Date.now() - at;
  if (diff < 60_000) return t('rules.time.justNow');
  if (diff < 3_600_000) {
    return t('rules.time.minutesAgo', { count: Math.floor(diff / 60_000) });
  }
  if (diff < 86_400_000) {
    return t('rules.time.hoursAgo', { count: Math.floor(diff / 3_600_000) });
  }
  return t('rules.time.daysAgo', { count: Math.floor(diff / 86_400_000) });
}

export default function LogsScreen() {
  const t = useT();
  const [entries, setEntries] = useState<LogEntry[]>(readLog());

  useEffect(() => subscribeLog(() => setEntries([...readLog()])), []);

  return (
    <View style={styles.root}>
      <Text style={styles.title}>{t('rules.logs')}</Text>

      {entries.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>{t('logs.emptyTitle')}</Text>
          <Text style={styles.emptyHint}>{t('logs.emptyHint')}</Text>
        </View>
      ) : (
        <FlatList
          data={entries}
          keyExtractor={(item, index) => `${item.at}-${index}`}
          contentContainerStyle={{ gap: 8, paddingBottom: 40 }}
          renderItem={({ item }) => (
            <View style={styles.row}>
              <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>
                  {item.text}
                </Text>
                <Text style={styles.rowKind}>
                  {t(KIND_LABEL_KEY[item.kind])}
                </Text>
              </View>
              <Text style={styles.rowTime}>{relative(item.at, t)}</Text>
            </View>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg, paddingTop: 56, paddingHorizontal: space.gutter },
  title: { color: colors.text, fontSize: 24, fontWeight: '700', marginBottom: 14 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 6 },
  emptyText: { color: colors.text2, fontSize: 15, fontWeight: '600' },
  emptyHint: { color: colors.text3, fontSize: 13 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: radius.lg,
    backgroundColor: colors.cardTop,
  },
  rowText: { flex: 1, gap: 3 },
  rowTitle: { color: colors.text, fontSize: 14, fontWeight: '600' },
  rowKind: { color: colors.text3, fontSize: 12 },
  rowTime: { color: colors.text3, fontSize: 12 },
});
