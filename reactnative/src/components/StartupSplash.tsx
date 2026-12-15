/**
 * StartupSplash — the launch animation.
 *
 * A brand-coloured veil that plays while the JS tree hydrates: the app icon
 * springs in from 0.86 with a fade, the wordmark follows 80 ms later, then the
 * whole veil fades away (and the first screen rises 8 px) so the hand-off from
 * the native window background to React Native reads as one motion instead of
 * a flash. Everything runs on the native driver and the component unmounts
 * itself once the veil is invisible.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Image, StyleSheet, Text, View } from 'react-native';

import { colors } from '../theme';

const LOGO = require('../assets/logo.png');

/** Veil visible for at least this long after mount. */
const HOLD_MS = 520;
const FADE_OUT_MS = 380;

export default function StartupSplash() {
  const [visible, setVisible] = useState(true);

  const veil = useRef(new Animated.Value(1)).current;
  const icon = useRef(new Animated.Value(0)).current;
  const mark = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const intro = Animated.parallel([
      Animated.spring(icon, {
        toValue: 1,
        friction: 7,
        tension: 80,
        useNativeDriver: true,
      }),
      Animated.timing(mark, {
        toValue: 1,
        duration: 360,
        delay: 80,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    ]);

    intro.start();
    const timer = setTimeout(() => {
      Animated.timing(veil, {
        toValue: 0,
        duration: FADE_OUT_MS,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setVisible(false);
      });
    }, HOLD_MS);

    return () => {
      clearTimeout(timer);
      intro.stop();
      veil.stopAnimation();
    };
  }, [icon, mark, veil]);

  if (!visible) return null;

  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.veil, { opacity: veil }]}
    >
      <Animated.View
        style={{
          opacity: icon,
          transform: [
            {
              scale: icon.interpolate({
                inputRange: [0, 1],
                outputRange: [0.84, 1],
              }),
            },
          ],
        }}
      >
        <Image source={LOGO} style={styles.logo} resizeMode="contain" />
      </Animated.View>
      <Animated.Text
        style={[
          styles.wordmark,
          {
            opacity: mark,
            transform: [
              {
                translateY: mark.interpolate({
                  inputRange: [0, 1],
                  outputRange: [6, 0],
                }),
              },
            ],
          },
        ]}
      >
        WallFlow
      </Animated.Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  veil: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bg,
  },
  logo: { width: 96, height: 96, borderRadius: 24 },
  wordmark: {
    marginTop: 14,
    color: colors.text,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
});
