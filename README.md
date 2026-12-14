# WallFlow

An offline-first Android wallpaper manager with automated rotation rules, album
organisation, framing memory, Live Photo style playback, and a gyroscope
parallax live wallpaper.

Built with React Native 0.89 on the New Architecture, with a small Kotlin layer
that owns everything the OS only allows natively: writing wallpapers, scheduling
rules, running the foreground keeper service, and rendering live wallpapers.

<p align="center">
  <img src="docs/screenshots/home.png" width="30%" alt="Home" />
  <img src="docs/screenshots/pools.png" width="30%" alt="Albums" />
  <img src="docs/screenshots/rules.png" width="30%" alt="Rules" />
</p>

## Features

- **Wallpaper library** — import from the system picker, organise into albums,
  browse everything in one "All photos" grid with filters and multi-select.
- **Automated rotation** — eight trigger types: interval, daily, weekday,
  screen-off, Wi-Fi, battery, sunrise/sunset, and parallax wallpaper switching.
- **Works with the app closed** — a foreground service owns a 15-second tick, and
  `AlarmManager` plus boot receivers restore the schedule after a reboot or a
  task swipe-away.
- **Framing memory** — every photo remembers the zoom and offset you set in the
  preview; every later application (manual, random, scheduled) reuses that exact
  composition.
- **Live Photo playback** — motion photos play inline, looped, without leaving
  the preview.
- **Parallax live wallpaper** — up to six photos dissolve into each other as you
  tilt the device, rendered by a `WallpaperService` driven by the gyroscope.
- **Backup and restore** — export everything to a `.zip` in `Downloads/WallFlow`,
  restore from the same file.
- **Bilingual** — complete Chinese and English UI, switchable at runtime.
- **Offline by design** — no network calls, no analytics, no accounts.

## Screenshots

| Preview | Rules | Settings |
| --- | --- | --- |
| ![](docs/screenshots/preview.png) | ![](docs/screenshots/rules.png) | ![](docs/screenshots/settings.png) |

## Architecture

```
src/                      React Native application
  screens/                one file per screen
  components/             shared UI (TopBar, ScalePressable, CoachMark, …)
  store/                  zustand store, rule engine, seed data
  services/               scheduler, haptics, backup, licence, importer
  native/                 typed bridges to the Kotlin modules
  i18n/                   zh / en dictionaries and the useT hook

android/app/src/main/java/com/wallflow/
  WallpaperModule.kt          wallpaper writing, export, backup, permissions
  RuleScheduler.kt            alarm + prefs persistence for every rule
  RuleRunner.kt               single execution entry point (gates, rotation)
  RuleAlarmReceiver.kt        alarm → RuleRunner
  ScreenOnReceiver.kt         screen-off / user-present → RuleRunner
  WallflowService.kt          foreground keeper, 15 s tick, connectivity
  WallflowLiveWallpaperService.kt   video live wallpaper
  ParallaxWallpaperService.kt       gyroscope cross-fade live wallpaper
```

### Rule execution model

Every trigger — interval, daily, weekday, screen-off, Wi-Fi, battery, sunrise,
parallax — funnels into `RuleRunner.applyRule`, which:

1. checks the per-rule, per-slot gate (never fires twice for the same slot),
2. rotates the cursor modulo the list length (so it loops forever),
3. decodes and scales the bitmap to the exact screen size,
4. writes it with `WallpaperManager`, honouring the saved framing,
5. advances the cursor only on success, then re-arms the next occurrence,
6. emits `WallflowWallpaperApplied` so the UI follows along.

## Building

Requirements: JDK 17, Android SDK 37, Node.js 20+.

```bash
cd reactnative
npm install
npx react-native run-android          # debug, needs Metro
cd android && ./gradlew assembleRelease   # release APK
```

The release build bundles the default wallpaper library (127 photos, resized to
720 px) so a fresh install is never empty.

## Licence

Source is provided for reference. The wallpapers bundled with the demo build are
placeholders for local testing only — do not redistribute them.

Proprietary. All rights reserved.
