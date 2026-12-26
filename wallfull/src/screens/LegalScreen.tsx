/**
 * LegalScreen — long-form document page (user guide / privacy / disclaimer /
 * open source).
 * Ported from src/views/legal.js + .legal rules in styles/screens.css:
 * a back top bar (52 high) above a scrolling strip of sections
 * (gutter 17, section gap 9, block gap 24, bottom padding 36).
 */
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LEGAL, LEGAL_EN, type LegalDocId } from '../content/legal';
import { Icon } from '../components/Icon';
import { useLanguage } from '../i18n';
import { colors, space } from '../theme';

export type LegalRouteParams = { id: LegalDocId };

const KNOWN_IDS: LegalDocId[] = ['manual', 'privacy', 'terms', 'opensource'];

export default function LegalScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const route = useRoute();
  const language = useLanguage();

  const params = route.params as Partial<LegalRouteParams> | undefined;
  const requested = params?.id;
  // The long-form documents are authored in Chinese and have a shorter English
  // fallback; follow the app language so the page never mixes the two.
  const docs = language === 'en' ? LEGAL_EN : LEGAL;
  const doc =
    requested && KNOWN_IDS.includes(requested) ? docs[requested] : docs.manual;

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      {/* .topbar.topbar--back — height 52, gutter 17, gap 10, back button 36 with -8 margin */}
      <View style={styles.topbar}>
        <Pressable
          style={({ pressed }) => [styles.back, pressed && styles.backPressed]}
          onPress={() => navigation.goBack()}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={language === 'en' ? 'Back' : '返回'}
        >
          <View style={styles.backIcon}>
            <Icon name="arrowRight" size={22} color={colors.text} />
          </View>
        </Pressable>

        <Text style={styles.title} numberOfLines={1}>
          {doc.title}
        </Text>
        <View style={styles.spacer} />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: 36 + insets.bottom }]}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.lede}>{doc.lede}</Text>

        {doc.sections.map((section) => (
          <View key={section.h} style={styles.section}>
            <Text style={styles.heading} accessibilityRole="header">
              {section.h}
            </Text>
            {section.p.map((paragraph, index) => (
              <Text
                key={`${section.h}-${index}`}
                style={styles.paragraph}
                selectable
              >
                {paragraph}
              </Text>
            ))}
          </View>
        ))}

        <Text style={styles.meta}>{doc.updated}</Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  topbar: {
    height: 52,
    paddingHorizontal: space.gutter,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  back: {
    width: 36,
    height: 36,
    marginLeft: -8,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backPressed: { backgroundColor: 'rgba(255,255,255,0.08)' },
  backIcon: { transform: [{ rotate: '180deg' }] },
  title: {
    flexShrink: 1,
    color: colors.text,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  spacer: { flex: 1 },

  scroll: { flex: 1 },
  content: { paddingHorizontal: space.gutter, gap: 24 },

  lede: {
    color: colors.text2,
    fontSize: 14,
    lineHeight: 24,
    letterSpacing: 0.1,
  },
  section: { gap: 9 },
  heading: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  paragraph: {
    color: colors.text2,
    fontSize: 14,
    lineHeight: 22,
    letterSpacing: 0.1,
  },
  meta: {
    paddingTop: 8,
    textAlign: 'center',
    color: colors.text3,
    fontSize: 11,
  },
});
