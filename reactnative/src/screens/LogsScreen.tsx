import React, { useEffect, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';

import { readLog, subscribeLog, type LogEntry } from '../services/scheduler';
import { colors, radius, space } from '../theme';

const kindLabel: Record<LogEntry['kind'], string> = {
  rule: '规则触发',
  manual: '手动执行',
  skipped: '已跳过',
};

function relative(at: number): string {
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export default function LogsScreen() {
  const [entries, setEntries] = useState<LogEntry[]>(readLog());

  useEffect(() => subscribeLog(() => setEntries([...readLog()])), []);

  return (
    <View style={styles.root}>
      <Text style={styles.title}>执行记录</Text>

      {entries.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>还没有执行记录</Text>
          <Text style={styles.emptyHint}>规则触发或手动执行后会出现在这里</Text>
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
                <Text style={styles.rowKind}>{kindLabel[item.kind]}</Text>
              </View>
              <Text style={styles.rowTime}>{relative(item.at)}</Text>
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
