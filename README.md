# WallFlow

<p align="center">
  <img src="docs/logo.png" alt="WallFlow" width="120" />
</p>

<h3 align="center">Your wallpaper, on autopilot.</h3>

<p align="center">
  An offline-first Android wallpaper manager with automated rotation rules, album
  organisation, framing memory, Live Photo playback, and a gyroscope-driven
  parallax live wallpaper.
</p>

<p align="center">
  <a href="#install"><img src="https://img.shields.io/badge/Android-8.0%2B-3DDC84?logo=android&logoColor=white" alt="Android 8.0+" /></a>
  <a href="https://github.com/reaiwaris/wallflow/releases/latest"><img src="https://img.shields.io/badge/download-APK-FF0068" alt="Download APK" /></a>
  <a href="README.zh-CN.md"><img src="https://img.shields.io/badge/README-中文-E11D48" alt="中文 README" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/home.png" width="30%" alt="Home" />
  <img src="docs/screenshots/pools.png" width="30%" alt="Albums" />
  <img src="docs/screenshots/rules.png" width="30%" alt="Rules" />
</p>

## What it is

WallFlow does one thing well: it changes your wallpaper for you, reliably, and
does not make you fight the settings screens while doing it.

You import your own photos, organise them into albums, and then describe *when*
the wallpaper should change — every hour, every morning, whenever the screen
turns off, when you connect to a particular Wi-Fi, when the battery drops below
20%, at sunrise, or on a schedule you pick. When a rule fires, WallFlow picks
the next image, applies the framing you set by hand, and writes it to the lock
screen, the home screen, or both.

Everything runs on the device. There is no account, no analytics, no network
call, and no telemetry. The only optional network feature is WebDAV sync to a
server *you* configure.

## Features

### Wallpaper library

- Import photos from the system picker; originals are kept intact, never
  recompressed.
- Organise into albums, with "My favourites" built in.
- "All photos" page with multi-select, filters (favourites, live, recent,
  ungrouped), sorting, delete, and move-to-album.
- 127 bundled default wallpapers, so a fresh install is never an empty grid.

### Automation — eight triggers

| Trigger | What it does |
| --- | --- |
| Interval | Changes every N minutes or hours. |
| Daily | Changes at a chosen time, every day. |
| Weekdays | Changes at a chosen time on the days you select. |
| Screen off | Changes silently as the screen turns off, so the new image is already waiting when you light it up. |
| Wi-Fi | Changes when the device connects to a chosen network. |
| Battery | Changes when the level falls below a threshold, then re-arms after it rises 5 %. |
| Sunrise / sunset | Changes at the local sunrise or sunset, computed from the location you set. |
| Gyroscope wallpaper | Switches the system wallpaper to the animated parallax wallpaper. |

Rules survive a reboot (boot receiver), a task swipe-away (foreground keeper
service), and a killed process (AlarmManager). Exact-alarm and battery-optimisation
permissions are surfaced in the permissions screen with one-tap deep links.

### The details that matter

- **Framing memory** — every photo remembers the zoom and offset you set in the
  preview. Later applications — manual, random, or by a rule — reuse that exact
  composition instead of the system's default centre-crop.
- **Per-screen ordering** — lock screen and home screen keep independent image
  lists, and in *sequence* mode the n-th lock image is paired with the n-th home
  image. You choose the pairs.
- **Live Photos** — motion photos (JPEG with an embedded MP4 track) play inline,
  looped, with the lock-screen clock and all controls still visible. The clip is
  also written to the folder on backup and export.
- **Gyroscope wallpaper** — up to six photos dissolve into each other as you tilt
  the phone, drawn by a real `WallpaperService` at 60 fps with a smoothed
  gyroscope signal. Previewed in-app with the same sensor-driven effect.
- **Backup** — everything (wallpapers, albums, rules, settings, licence, coach
  progress, and the image files themselves) in one `.zip`. Restore from a `.zip`
  or a plain `.json`.
- **WebDAV sync** — upload to and download from any WebDAV endpoint you own.
- **Bilingual** — complete Chinese and English UI, follows the system language
  by default and switches instantly.
- **Free and open source** — MIT licensed; every feature is available with no
  activation, no ads and no account.

## Screenshots

| Preview | Albums | Settings |
| --- | --- | --- |
| ![](docs/screenshots/preview.png) | ![](docs/screenshots/pools.png) | ![](docs/screenshots/settings.png) |

## Install

1. Download the latest APK from
   [Releases](https://github.com/reaiwaris/wallflow/releases/latest).
2. Allow installation from unknown sources for the file manager you use.
3. On first launch the onboarding explains the app; the permissions screen links
   straight to the two settings that matter for background switching:
   - **Ignore battery optimisation**
   - **Exact alarms**

Both are on Android 8.0+ (API 26) and above.

## Architecture

```
src/                      React Native application
  screens/                one file per screen
  components/             shared UI (TopBar, ScalePressable, CoachMark, …)
  store/                  zustand store, rule engine, seed data
  services/               scheduler, haptics, backup, sync, licence, importer
  native/                 typed bridges to the Kotlin modules
  i18n/                   zh / en dictionaries and the useT hook

android/app/src/main/java/com/wallflow/
  WallpaperModule.kt                wallpaper writing, export, backup, permissions
  RuleScheduler.kt                  alarm + prefs persistence for every rule
  RuleRunner.kt                     single execution entry point (gates, rotation)
  RuleAlarmReceiver.kt              alarm → RuleRunner
  ScreenOnReceiver.kt               screen-off / user-present → RuleRunner
  WallflowService.kt                foreground keeper, 15 s tick, network and Bluetooth listeners
  WallflowLiveWallpaperService.kt   video live wallpaper
  ParallaxWallpaperService.kt       gyroscope reveal-and-dissolve live wallpaper
  LivePlaybackModule.kt             motion-photo detection and inline playback view
```

React Native 0.89 on the New Architecture, with a Kotlin layer for everything
the OS only allows natively. No reanimated, no worklets — the animations use the
core `Animated` API and `PanResponder`.

### Rule execution model

Every trigger funnels into `RuleRunner.applyRule`, which:

1. checks the per-rule, per-slot gate, so a trigger can never fire twice for the
   same slot;
2. rotates the cursor modulo the list length, so a sequence loops forever;
3. decodes and scales the bitmap to the exact screen size;
4. writes it with `WallpaperManager`, honouring the saved framing;
5. advances the cursor **only** on success, then re-arms the next occurrence;
6. emits `WallflowWallpaperApplied`, so the UI follows along live.

## Building

Requirements: JDK 17, Android SDK 37, Node.js 20+.

```bash
cd wallfull
npm install
npx react-native run-android              # debug, needs Metro
cd android && ./gradlew assembleRelease   # release APK
```

One known quirk: `npm install` resets `react-native-image-picker`'s
`compileSdkVersion` to 35, which fails the AAR metadata check against
`fbjni 0.8.1`. Set it to 37 in
`node_modules/react-native-image-picker/android/build.gradle` before building.

The release bundle embeds the default wallpaper library (127 photos, resized to
720 px), which is why the APK is ~83 MB.

## Roadmap

- [ ] Per-album rules (switch only inside one album).
- [ ] Import a whole folder at once.
- [ ] Widget for switching albums from the home screen.
- [ ] Android 15+ edge-to-edge polish.

## Licence

WallFlow is open source under the [MIT License](LICENSE). The license at the
repository root covers the whole repository, including the `wallfull/` React
Native app.

The app is free, and every feature is available with no activation, no ads and
no account. Third-party components and the bundled Pexels default wallpapers
remain under their own licenses; the in-app Open Source notice lists them.

## Links

- [中文 README](README.zh-CN.md)
- [Website](https://reaiwaris.github.io/wallflow/)
- [Releases](https://github.com/reaiwaris/wallflow/releases)
- [Gitee mirror](https://gitee.com/warisablimit/wallflow)
