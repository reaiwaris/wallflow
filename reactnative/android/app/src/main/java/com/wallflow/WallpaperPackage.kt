package com.wallflow

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class WallpaperPackage : ReactPackage {
    /**
     * `WallpaperModule` writes the wallpaper / owns the rule schedule;
     * `LivePlaybackModule` probes a picked image for an embedded motion video
     * and extracts it for the in-app replay (see `src/services/live.ts`);
     * `ParallaxTiltModule` feeds the 光栅 preview's tilt-driven cross-fade from
     * the accelerometer (see `src/native/parallax.ts`).
     */
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
        listOf(
            WallpaperModule(context),
            LivePlaybackModule(context),
            ParallaxTiltModule(context)
        )

    /**
     * The replay surface behind `requireNativeComponent('LiveVideoView')`: a
     * looping, muted `VideoView` the preview mounts full-bleed while a live
     * wallpaper is being replayed.
     */
    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
        listOf(LiveVideoViewManager())
}
