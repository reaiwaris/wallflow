# React Native build notes

## First run

```powershell
cd D:\vibe_coding\wallflow\reactnative
npm install
npx react-native run-android
```

## Already wired

| Item | Where |
| --- | --- |
| Gesture handler entry import | `index.js` (first line) |
| Reanimated / worklets babel plugin | `babel.config.js` |
| Native wallpaper module | `android/app/src/main/java/com/wallflow/WallpaperModule.kt` |
| Module registration | `MainApplication.kt` → `add(WallpaperPackage())` |
| Permissions | `AndroidManifest.xml` (SET_WALLPAPER, VIBRATE, …) |

## If the build complains

- **`Worklets` / `Reanimated` errors**: make sure `npm install` finished and
  Metro was restarted with `--reset-cache` (`npx react-native start --reset-cache`).
- **`WallpaperModule` is null**: the Kotlin files must sit in the `com.wallflow`
  package and `MainApplication.kt` must list `WallpaperPackage()`.
- **Nothing renders / white screen**: check `App.tsx` is the WallFlow shell, not
  the template sample.
