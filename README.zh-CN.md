# WallFlow · 壁纸自动化

<p align="center">
  <img src="docs/logo.png" alt="WallFlow" width="120" />
</p>

<h3 align="center">让壁纸自己换，不用你动手。</h3>

<p align="center">
  一款完全离线的 Android 壁纸管理应用：自动换壁纸规则、专辑整理、位置记忆、
  实况图播放，以及陀螺仪驱动的动态壁纸。
</p>

<p align="center">
  <a href="#安装"><img src="https://img.shields.io/badge/Android-8.0%2B-3DDC84?logo=android&logoColor=white" alt="Android 8.0+" /></a>
  <a href="https://github.com/reaiwaris/wallflow/releases/latest"><img src="https://img.shields.io/badge/下载-APK-FF0068" alt="下载 APK" /></a>
  <a href="README.md"><img src="https://img.shields.io/badge/README-English-0B0B0D" alt="English README" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/home.png" width="30%" alt="首页" />
  <img src="docs/screenshots/pools.png" width="30%" alt="专辑" />
  <img src="docs/screenshots/rules.png" width="30%" alt="规则" />
</p>

## 这是什么

WallFlow 只专心做一件事：**替你可靠地换壁纸**，而不是让你为了换一张壁纸去翻各种设置页。

你把照片导进来、按专辑整理好，然后描述「**什么时候**该换」——每小时、每天早上、
每次熄屏、连上某个 Wi-Fi、电量掉到 20% 以下、日出时分，或者你自定义的时刻。
规则触发时，WallFlow 会挑下一张图，**套用你手动调好的构图**，再写入锁屏、主屏或两者。

所有数据都在本机。没有账号、没有埋点、没有联网请求。唯一可选需要联网的功能是
WebDAV 同步，同步到**你自己**的服务器。

## 功能

### 壁纸库

- 从系统相册导入，**原图画质不压缩**；
- 按专辑整理，自带「我的喜欢」；
- 「全部照片」页支持多选、筛选（已收藏 / 实况 / 最近 7 天 / 未分组）、排序、删除、加入专辑；
- 内置 **127 张默认壁纸**，首次安装不会是一张空列表。

### 自动化：八种触发方式

| 触发方式 | 作用 |
| --- | --- |
| 间隔 | 每 N 分钟或 N 小时换一张 |
| 每天 | 每天在指定时刻切换 |
| 工作日 | 在你选中的星期、指定时刻切换 |
| 每次亮屏 | 熄屏时静默换好，点亮屏幕就能看到新图 |
| Wi-Fi | 连上指定网络时切换 |
| 电量 | 低于阈值时切换，回升 5% 后重新布防 |
| 日出 / 日落 | 按你设定的经纬度在日出或日落时切换 |
| 陀螺仪壁纸 | 把系统壁纸切换为动态壁纸 |

规则在**重启**（开机广播）、**从最近任务划掉**（前台常驻服务）、**进程被杀**
（AlarmManager）之后都能恢复。电池优化豁免与精准闹钟权限会在权限页里给出直达入口。

### 真正影响体验的细节

- **位置记忆**：每张照片都记住你在预览里调好的缩放与位移，之后无论手动、随机还是定时
  应用，都用这套构图，而不是系统默认的居中裁剪。
- **按屏幕独立排序**：锁屏与主屏各自维护图片列表；顺序模式下，第 n 张锁屏配第 n 张主屏，
  配对由你决定。
- **实况图**：运动照片（内嵌 MP4 的 JPEG）可在原预览框内循环播放，锁屏时钟和所有按钮
  保持可见；备份与导出时视频会一起带上。
- **陀螺仪壁纸**：最多 6 张照片随倾斜**交叉溶解**，由真正的 `WallpaperService`
  以 60fps 绘制，陀螺仪信号做了平滑与死区处理；应用内预览同样由传感器驱动。
- **备份**：壁纸、专辑、规则、设置、许可证、引导进度以及**图片文件本身**，全部打进一个
  `.zip`；也从 `.zip` 或 `.json` 恢复。
- **WebDAV 同步**：可从任意 WebDAV 服务上传与下载。
- **中英双语**：完整中英文界面，默认跟随系统语言，切换即时生效。
- **开源免费**：采用 MIT 许可，全部功能免费开放，无需激活，没有广告，也不需要账号。

## 截图

| 预览 | 专辑 | 设置 |
| --- | --- | --- |
| ![](docs/screenshots/preview.png) | ![](docs/screenshots/pools.png) | ![](docs/screenshots/settings.png) |

## 安装

1. 从 [Releases](https://github.com/reaiwaris/wallflow/releases/latest) 下载最新 APK；
2. 允许文件管理器「安装未知来源应用」；
3. 首次启动会有引导页；权限页会直达后台运行最需要的两个系统设置：
   - **忽略电池优化**
   - **精准闹钟**

两者均要求 Android 8.0（API 26）及以上。

## 架构

```
src/                      React Native 应用
  screens/                每个页面一个文件
  components/             通用组件（TopBar、ScalePressable、CoachMark…）
  store/                  zustand 状态、规则引擎、种子数据
  services/               调度、震动、备份、同步、许可证、导入
  native/                 指向 Kotlin 模块的类型化桥接
  i18n/                   中英文字典与 useT hook

android/app/src/main/java/com/wallflow/
  WallpaperModule.kt                壁纸写入、导出、备份、权限
  RuleScheduler.kt                  闹钟与规则持久化
  RuleRunner.kt                     唯一执行入口（门控、轮换）
  RuleAlarmReceiver.kt              闹钟 → RuleRunner
  ScreenOnReceiver.kt               熄屏 / 解锁 → RuleRunner
  WallflowService.kt                前台常驻、15 秒 tick、网络与蓝牙监听
  WallflowLiveWallpaperService.kt   视频动态壁纸
  ParallaxWallpaperService.kt       陀螺仪渐变动态壁纸
  LivePlaybackModule.kt             运动照片检测与内联播放
```

React Native 0.89（新架构）+ Kotlin 原生层。没有 reanimated、没有 worklets ——
动画全部基于核心 `Animated` 与 `PanResponder`。

### 规则执行模型

所有触发都会汇入 `RuleRunner.applyRule`：

1. 按「规则 + 时间槽」去重，同一槽位绝不触发两次；
2. 游标按列表长度取模推进，序列永远循环；
3. 解码并缩放到屏幕实际尺寸；
4. 按保存的构图写入系统壁纸；
5. **只有成功才推进游标**，然后重排下一次；
6. 发出 `WallflowWallpaperApplied`，界面实时跟随。

## 构建

需要 JDK 17、Android SDK 37、Node.js 20+。

```bash
cd wallfull
npm install
npx react-native run-android              # 调试，需要 Metro
cd android && ./gradlew assembleRelease   # 生成 release APK
```

一个已知的坑：`npm install` 会把 `react-native-image-picker` 的 `compileSdkVersion`
改回 35，导致 AAR 校验（fbjni 0.8.1）失败。构建前把它改回 37：
`node_modules/react-native-image-picker/android/build.gradle`。

release 包内置 127 张默认壁纸（缩放到 720px），这也是 APK 有 83MB 的原因。

## 路线图

- [ ] 按专辑生效的规则（只在一个专辑里轮换）
- [ ] 整文件夹导入
- [ ] 桌面小部件，直接切专辑
- [ ] Android 15+ 边到边适配

## 许可

WallFlow 以 [MIT 许可](LICENSE) 开源。仓库根目录的许可证适用于整个仓库，包括
`wallfull/` 下的 React Native 应用。

应用完全免费，全部功能均可使用：无需激活，没有广告，也不需要账号。第三方组件和
内置的 Pexels 默认壁纸仍遵循各自的许可，详见应用内的「开源说明」。

## 相关链接

- [English README](README.md)
- [官网](https://reaiwaris.github.io/wallflow/)
- [Releases](https://github.com/reaiwaris/wallflow/releases)
- [Gitee 镜像](https://gitee.com/warisablimit/wallflow)
