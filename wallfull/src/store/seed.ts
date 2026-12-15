import { Image } from 'react-native';

import type { Pool, Rule, Wallpaper } from './state';
import { DEMO_IMAGES } from './assets.generated';

/**
 * Demo content built from the bundled wallpaper set, so a fresh install looks
 * like the real product instead of an empty shell.
 *
 * The eight photos are the curated library (wp01 … wp08), and the Chinese
 * source names are the wallpaper titles. One favourites album holds all of
 * them; two inactive demo rules (gyroscope parallax and unlock) point at the
 * whole set so the user can switch them on without picking images first.
 */

/** Titles of the eight bundled photos, in wp01 … wp08 order. */
const TITLES = [
  '大本钟',
  '挪威',
  '摩天轮',
  '沙漠',
  '海边日落',
  '花朵',
  '阿尔卑斯',
  '雨晚',
];

function assetInfo(index: number): { uri: string; width: number; height: number } {
  const module = DEMO_IMAGES[index % DEMO_IMAGES.length];
  const resolved = Image.resolveAssetSource(module);
  return {
    uri: resolved?.uri ?? '',
    width: resolved?.width || 1080,
    height: resolved?.height || 1920,
  };
}

export function seedWallpapers(): Wallpaper[] {
  return DEMO_IMAGES.map((_, index) => {
    const source = assetInfo(index);
    return {
      id: `demo-${index + 1}`,
      uri: source.uri,
      title: TITLES[index] ?? `壁纸 ${index + 1}`,
      width: source.width,
      height: source.height,
      favorite: true,
      createdAt: Date.now() - index * 3_600_000,
    };
  });
}

export const demoPools: Pool[] = [
  { id: 'favorites', name: '我的喜欢', kind: 'favorites' },
];

export function demoPoolItems(wallpapers: Wallpaper[]) {
  return wallpapers.map((wallpaper, index) => ({
    poolId: 'favorites',
    wallpaperId: wallpaper.id,
    orderIndex: index,
  }));
}

export function demoRules(wallpapers: Wallpaper[]): Rule[] {
  const ids = wallpapers.map((wallpaper) => wallpaper.id);

  return [
    {
      id: 'rule-parallax',
      name: '陀螺仪壁纸',
      trigger: 'parallax',
      config: { target: 'both' },
      screens: { lock: ids, home: ids },
      order: { lock: 'sequence', home: 'sequence' },
      active: false,
    },
    {
      id: 'rule-unlock',
      name: '每次解锁切换',
      trigger: 'unlock',
      config: {},
      screens: { lock: ids, home: ids },
      order: { lock: 'sequence', home: 'sequence' },
      active: false,
    },
  ];
}
