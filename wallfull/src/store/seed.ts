import { Image } from 'react-native';

import type { Pool, Rule, Wallpaper } from './state';
import { DEMO_IMAGES } from './assets.generated';

/**
 * Demo content built from the bundled wallpaper mock set, so a fresh install
 * looks like the real product instead of an empty shell.
 */

const POOLS: { id: string; name: string; range: [number, number] }[] = [
  { id: 'pool-featured', name: '精选', range: [0, 22] },
  { id: 'pool-nature', name: '自然', range: [22, 43] },
  { id: 'pool-city', name: '城市', range: [43, 64] },
  { id: 'pool-night', name: '夜色', range: [64, 85] },
  { id: 'pool-light', name: '光影', range: [85, 106] },
  { id: 'pool-abstract', name: '抽象', range: [106, 127] },
];

function assetInfo(index: number): { uri: string; width: number; height: number } {
  const module = DEMO_IMAGES[index % DEMO_IMAGES.length];
  const resolved = Image.resolveAssetSource(module);
  return {
    uri: resolved?.uri ?? '',
    width: resolved?.width || 720,
    height: resolved?.height || 1280,
  };
}

export function seedWallpapers(): Wallpaper[] {
  return DEMO_IMAGES.map((_, index) => {
    const source = assetInfo(index);
    return {
      id: `demo-${index + 1}`,
      uri: source.uri,
      title: `壁纸 ${index + 1}`,
      width: source.width,
      height: source.height,
      favorite: index < 8,
      createdAt: Date.now() - index * 3_600_000,
    };
  });
}

export const demoPools: Pool[] = [
  { id: 'favorites', name: '我的喜欢', kind: 'favorites' },
  ...POOLS.map((pool) => ({ id: pool.id, name: pool.name, kind: 'user' as const })),
];

export function demoPoolItems(wallpapers: Wallpaper[]) {
  const items: { poolId: string; wallpaperId: string; orderIndex: number }[] = [];

  wallpapers.forEach((wallpaper, index) => {
    if (wallpaper.favorite) {
      items.push({ poolId: 'favorites', wallpaperId: wallpaper.id, orderIndex: index });
    }
    const pool = POOLS.find((entry) => index >= entry.range[0] && index < entry.range[1]);
    if (pool) {
      items.push({
        poolId: pool.id,
        wallpaperId: wallpaper.id,
        orderIndex: index - pool.range[0],
      });
    }
  });

  return items;
}

function idsFor(wallpapers: Wallpaper[], poolId: string): string[] {
  const pool = POOLS.find((entry) => entry.id === poolId);
  if (!pool) return [];
  return wallpapers
    .filter((_, index) => index >= pool.range[0] && index < pool.range[1])
    .map((wallpaper) => wallpaper.id);
}

export function demoRules(wallpapers: Wallpaper[]): Rule[] {
  const featured = idsFor(wallpapers, 'pool-featured');
  const nature = idsFor(wallpapers, 'pool-nature');
  const city = idsFor(wallpapers, 'pool-city');

  return [
    {
      id: 'rule-rotation',
      name: '每四小时切换一次壁纸',
      trigger: 'interval',
      config: { minutes: 240 },
      targetPoolId: 'pool-featured',
      screens: { lock: featured, home: featured },
      order: { lock: 'sequence', home: 'sequence' },
      active: false,
    },
    {
      id: 'rule-daily',
      name: '每天 8 点换一张',
      trigger: 'daily',
      config: { at: '08:00' },
      targetPoolId: 'pool-nature',
      screens: { lock: nature, home: nature },
      order: { lock: 'shuffle', home: 'shuffle' },
      active: false,
    },
    {
      id: 'rule-screen',
      name: '每次亮屏切换',
      trigger: 'screen',
      config: {},
      targetPoolId: 'pool-city',
      screens: { lock: city, home: city },
      order: { lock: 'random', home: 'random' },
      active: false,
    },
  ];
}
