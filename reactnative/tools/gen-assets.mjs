import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'D:/vibe_coding/wallflow/reactnative/src/assets/wallpapers';
const files = readdirSync(dir).filter((name) => name.endsWith('.jpg')).sort();

const lines = [
  '/* Generated file — do not edit by hand. */',
  '',
  'export const DEMO_IMAGES: number[] = [',
  ...files.map((name) => `  require('../assets/wallpapers/${name}'),`),
  '];',
  '',
];

writeFileSync('D:/vibe_coding/wallflow/reactnative/src/store/assets.generated.ts', lines.join('\n'), 'utf8');
console.log(`manifest written: ${files.length} images`);
