#!/usr/bin/env node
/**
 * Builds the bundled default wallpaper library.
 *
 * Sources are the eight curated photos in DEFAULT_PHOTOS_DIR (D:/下载/默认壁纸).
 * Every JPG/PNG of at least 50 KB is downscaled to 1080 px wide and re-encoded
 * as JPEG quality 85 (EXIF rotation baked in) into src/assets/wallpapers.
 *
 * Output names follow DEFAULT_ORDER (wp01.jpg … wp08.jpg), so wp01 is 大本钟
 * and wp08 is 雨晚; the Chinese source names become the wallpaper titles in
 * src/store/seed.ts. Unknown extra files are appended by SHA-256 order after
 * the curated ones, so rebuilding this folder is deterministic. Every stale
 * wpNN asset is removed as part of the run, and src/store/assets.generated.ts
 * is rewritten.
 *
 * Usage: node tools/gen-default-library.mjs
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PHOTOS_DIR = 'D:/下载/默认壁纸';
const SOURCE_DIR = process.env.WALLFLOW_DEFAULT_PHOTOS || DEFAULT_PHOTOS_DIR;
const OUTPUT_DIR = join(ROOT, 'src', 'assets', 'wallpapers');
const MANIFEST = join(ROOT, 'src', 'store', 'assets.generated.ts');
const PYTHON =
  process.env.WALLFLOW_PYTHON ||
  'C:/Users/22231/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe';

const TARGET_WIDTH = 1080;
const JPEG_QUALITY = 85;
const MIN_SOURCE_BYTES = 50 * 1024;
const SOURCE_EXTENSION = /\.(?:jpg|png)$/i;
const GENERATED_OUTPUT = /^wp\d+\.(?:jpe?g|png)$/i;
/** The curated order — wp01.jpg is the first entry, wp08.jpg the last. */
const DEFAULT_ORDER = [
  '大本钟',
  '挪威',
  '摩天轮',
  '沙漠',
  '海边日落',
  '花朵',
  '阿尔卑斯',
  '雨晚',
];
const OUTPUT_NAME = (index) => `wp${String(index + 1).padStart(2, '0')}.jpg`;

/** Resize jobs run inside the bundled Python, which already has Pillow. */
const PILLOW_SCRIPT = String.raw`
import json
import os
import sys

from PIL import Image, ImageOps


def prepare(image, width):
    # Let libjpeg decode a reduced-resolution copy before the exact resize.
    if image.format == "JPEG":
        image.draft("RGB", (width, width))
    image = ImageOps.exif_transpose(image)
    if image.mode in ("RGBA", "LA") or (
        image.mode == "P" and "transparency" in image.info
    ):
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        image = background
    else:
        image = image.convert("RGB")
    if image.width != width:
        height = max(1, round(image.height * width / image.width))
        image = image.resize((width, height), Image.Resampling.LANCZOS)
    return image


def main():
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        jobs = json.load(handle)

    failures = []
    for index, job in enumerate(jobs, start=1):
        try:
            with Image.open(job["source"]) as image:
                prepared = prepare(image, job["width"])
                os.makedirs(os.path.dirname(job["output"]), exist_ok=True)
                prepared.save(
                    job["output"],
                    format="JPEG",
                    quality=job["quality"],
                    optimize=True,
                    progressive=True,
                )
            if index % 20 == 0 or index == len(jobs):
                print("  rendered %d/%d" % (index, len(jobs)))
        except Exception as error:  # keep going so every bad source is reported
            failures.append(
                {"source": job["source"], "error": "%s: %s" % (type(error).__name__, error)}
            )

    if failures:
        for failure in failures:
            print("FAILED %s: %s" % (failure["source"], failure["error"]), file=sys.stderr)
        return 1
    print("  Pillow rendered %d wallpapers" % len(jobs))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

function hashFilename(name) {
  return createHash('sha256').update(name, 'utf8').digest('hex');
}

/**
 * Every eligible source, with the 50 KB floor applied. The hash is computed
 * once and used only for ordering; the filename breaks (impossible) ties.
 */
function readSources() {
  if (!existsSync(SOURCE_DIR)) {
    throw new Error(`default photo folder not found: ${SOURCE_DIR}`);
  }

  const sources = [];
  const skipped = [];
  for (const entry of readdirSync(SOURCE_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !SOURCE_EXTENSION.test(entry.name)) continue;
    const path = join(SOURCE_DIR, entry.name);
    const size = statSync(path).size;
    if (size < MIN_SOURCE_BYTES) {
      skipped.push({ name: entry.name, size });
      continue;
    }
    sources.push({ name: entry.name, path, size, hash: hashFilename(entry.name) });
  }

  const rank = (name) => {
    const stem = name.replace(/\.[^.]+$/, '');
    const index = DEFAULT_ORDER.indexOf(stem);
    return index < 0 ? DEFAULT_ORDER.length : index;
  };
  sources.sort((a, b) => {
    const byRank = rank(a.name) - rank(b.name);
    if (byRank !== 0) return byRank;
    if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { sources, skipped };
}

function buildJobs(sources) {
  return sources.map((source, index) => ({
    source: source.path,
    output: join(OUTPUT_DIR, OUTPUT_NAME(index)),
    width: TARGET_WIDTH,
    quality: JPEG_QUALITY,
  }));
}

async function loadSharp() {
  if (!existsSync(join(ROOT, 'node_modules', 'sharp'))) return null;
  try {
    const imported = await import('sharp');
    return imported.default ?? imported;
  } catch (error) {
    console.warn(`sharp is installed but unusable (${error.message}); falling back to Pillow`);
    return null;
  }
}

async function renderWithSharp(sharp, jobs) {
  for (const [index, job] of jobs.entries()) {
    await sharp(job.source)
      .rotate()
      .resize({ width: job.width })
      .jpeg({ quality: job.quality, progressive: true })
      .toFile(job.output);
    if ((index + 1) % 20 === 0 || index + 1 === jobs.length) {
      console.log(`  rendered ${index + 1}/${jobs.length}`);
    }
  }
}

function renderWithPillow(jobs) {
  const tempDir = mkdtempSync(join(tmpdir(), 'wallflow-default-library-'));
  const scriptPath = join(tempDir, 'resize.py');
  const jobsPath = join(tempDir, 'jobs.json');
  try {
    writeFileSync(scriptPath, PILLOW_SCRIPT.trimStart(), 'utf8');
    writeFileSync(jobsPath, JSON.stringify(jobs), 'utf8');
    const result = spawnSync(PYTHON, [scriptPath, jobsPath], { stdio: 'inherit' });
    if (result.error) {
      throw new Error(`could not start Pillow python (${PYTHON}): ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`Pillow resize failed with exit code ${result.status ?? 'unknown'}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function assertOutputs(jobs) {
  const broken = jobs.filter((job) => {
    try {
      return statSync(job.output).size === 0;
    } catch {
      return true;
    }
  });
  if (broken.length > 0) {
    throw new Error(
      `missing or empty output: ${broken.map((job) => basename(job.output)).join(', ')}`
    );
  }
}

/** Drops every generated wpNNN asset that the new library no longer uses. */
function removeStaleOutputs(jobs) {
  const expected = new Set(jobs.map((job) => basename(job.output)));
  const removed = [];
  for (const name of readdirSync(OUTPUT_DIR)) {
    if (!GENERATED_OUTPUT.test(name) || expected.has(name)) continue;
    unlinkSync(join(OUTPUT_DIR, name));
    removed.push(name);
  }
  return removed;
}

function writeManifest(jobs) {
  const lines = [
    '/* Generated file — do not edit by hand. */',
    '',
    'export const DEMO_IMAGES: number[] = [',
    ...jobs.map((job) => `  require('../assets/wallpapers/${basename(job.output)}'),`),
    '];',
    '',
  ];
  writeFileSync(MANIFEST, lines.join('\n'), 'utf8');
}

async function main() {
  const { sources, skipped } = readSources();
  if (sources.length === 0) {
    throw new Error(`no ${SOURCE_EXTENSION} files of at least 50 KB in ${SOURCE_DIR}`);
  }

  const jobs = buildJobs(sources);
  mkdirSync(OUTPUT_DIR, { recursive: true });

  console.log(`source: ${SOURCE_DIR}`);
  console.log(`photos: ${sources.length} (${skipped.length} skipped under 50 KB)`);

  const sharp = await loadSharp();
  if (sharp) {
    console.log('renderer: sharp');
    await renderWithSharp(sharp, jobs);
  } else {
    console.log('renderer: Pillow (bundled python)');
    renderWithPillow(jobs);
  }

  assertOutputs(jobs);
  const removed = removeStaleOutputs(jobs);
  writeManifest(jobs);

  console.log(`wallpapers: ${jobs.length} written to ${OUTPUT_DIR}`);
  console.log(`manifest: ${basename(MANIFEST)}`);
  if (removed.length > 0) {
    console.log(`removed ${removed.length} stale asset(s): ${removed.join(', ')}`);
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
