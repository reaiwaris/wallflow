# WallFlow

一个完全离线的 Android 壁纸应用：自动轮换规则、专辑管理、位置记忆、实况图播放，
以及陀螺仪驱动的光栅动态壁纸。

技术栈是 React Native 0.89（新架构）+ 一层 Kotlin 原生代码。系统只允许原生完成的
部分都放在 Kotlin 里：写入壁纸、调度规则、前台常驻服务、动态壁纸渲染。

## 功能

- **壁纸库**：从系统相册导入、按专辑整理、「全部照片」页支持筛选与多选。
- **自动化轮换**：八种触发方式——间隔、每天、工作日、熄屏、Wi-Fi、电量、
  日出日落、光栅壁纸切换。
- **应用关闭后仍然生效**：前台服务持有 15 秒一次的 tick，配合 `AlarmManager`
  与开机广播，在重启或从最近任务划掉之后都能恢复调度。
- **位置记忆**：每张照片记住你在预览里调好的缩放与位移，之后无论手动、随机还是
  定时应用，都复用同一套构图。
- **实况图播放**：运动照片在原预览框内循环播放，不离开页面。
- **光栅动态壁纸**：最多 6 张照片随设备倾斜交叉溶解，由 `WallpaperService`
  读取陀螺仪实时绘制。
- **备份与恢复**：导出为 `.zip` 到 `Downloads/WallFlow`，也可从同一文件恢复。
- **中英双语**：完整的中文与英文界面，运行时切换，无需重启。
- **离线优先**：不联网、不埋点、不需要账号。

## 架构

```
src/                      React Native 应用
  screens/                每个页面一个文件
  components/             通用组件（TopBar、ScalePressable、CoachMark…）
  store/                  zustand 状态、规则引擎、种子数据
  services/               调度、震动、备份、许可证、导入
  native/                 指向 Kotlin 模块的类型化桥接
  i18n/                   中英文字典与 useT hook

android/app/src/main/java/com/wallflow/
  WallpaperModule.kt          壁纸写入、导出、备份、权限
  RuleScheduler.kt            闹钟与规则持久化
  RuleRunner.kt               唯一执行入口（门控、轮换）
  RuleAlarmReceiver.kt        闹钟 → RuleRunner
  ScreenOnReceiver.kt         熄屏 / 解锁 → RuleRunner
  WallflowService.kt          前台常驻、15 秒 tick、网络与蓝牙监听
  WallflowLiveWallpaperService.kt   视频动态壁纸
  ParallaxWallpaperService.kt       光栅动态壁纸
```

### 规则执行模型

所有触发（间隔、每天、工作日、熄屏、Wi-Fi、电量、日出日落、光栅）都会汇入
`RuleRunner.applyRule`，它依次完成：

1. 按「规则 + 时间槽」做去重门控，同一槽位绝不触发两次；
2. 游标按列表长度取模推进，因此永远循环；
3. 解码并缩放到屏幕实际尺寸；
4. 按保存的构图写入系统壁纸；
5. **只有成功才推进游标**，然后重新排下一次；
6. 发出 `WallflowWallpaperApplied` 事件，界面随之更新。

## 构建

需要 JDK 17、Android SDK 37、Node.js 20+。

```bash
cd reactnative
npm install
npx react-native run-android              # 调试，需要 Metro
cd android && ./gradlew assembleRelease   # 生成 release APK
```

release 包会内置 127 张默认壁纸（已压缩到 720px 宽），所以首次安装不会是空列表。

## 许可

源码仅供参考。演示包内置的壁纸仅用于本地测试，请勿再分发。

专有软件，保留所有权利。
