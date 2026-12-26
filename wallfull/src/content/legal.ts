/**
 * Long-form legal / help copy for the React Native build.
 *
 * The shapes mirror the original WebView document model on purpose: a document
 * is a title, an update line, a lede, and a list of sections whose body is an
 * array of paragraphs. `LEGAL` keeps the Chinese documents (the default
 * language) and `LEGAL_EN` carries the English fallback the Legal screen picks
 * when the app language resolves to English. Both records use the same
 * `LegalDocId` keys so the screen never needs a second route or a different
 * renderer.
 */

export type LegalDocId = 'privacy' | 'terms' | 'manual' | 'opensource';

export type LegalSection = {
  h: string;
  p: string[];
};

export type LegalDoc = {
  title: string;
  updated: string;
  lede: string;
  sections: LegalSection[];
};

/* ------------------------------------------------------------------ 中文 */

const manual: LegalDoc = {
  title: '用户手册',
  updated: '适用于 WallFlow 1.0.6',
  lede: 'WallFlow 是一款本地优先的 Android 壁纸管理应用：把相册里的照片整理成壁纸库，用规则让锁屏与主屏自动换图，也可以用陀螺仪壁纸和实况照片做出动态效果。本手册按安装、导入、浏览、规则、备份的顺序说明每个功能，并给出常见问题的排查方法。应用不要求注册账号，壁纸、规则和设置默认只保存在本机。',
  sections: [
    {
      h: '安装与更新',
      p: [
        'WallFlow 以 Android APK 形式发布。请从官方 GitHub Releases 下载最新版本；中文界面下应用内的更新检查会访问 Gitee 镜像。安装包面向 Android 8.0 及以上系统（应用清单最低支持 API 24，部分后台能力需要更高版本）。',
        '首次安装时，系统会要求允许安装未知来源应用。请按提示为浏览器或文件管理器打开该开关，再返回安装。新版本可以直接覆盖安装，通常会保留现有壁纸库和规则；升级前仍建议导出一份 ZIP 备份。',
        '应用内更新位于「设置 → 检查更新」。检查到新版本后会显示版本号和更新说明，点「立即更新」下载 APK；如果系统阻止安装，请按提示允许 WallFlow 安装未知应用，再点一次「立即更新」。更新检查只在你点击时发起，不会在后台自动运行。',
        'WallFlow 不提供账号或云账号同步。更换手机时，请使用「备份与恢复」或 WebDAV 迁移数据；只安装新版本不会自动把旧手机的数据带过来。',
      ],
    },
    {
      h: '首次启动与新手指引',
      p: [
        '首次启动会进入五页引导：导入壁纸、整理专辑、设置规则、动态壁纸、权限配置。可以左右滑动或点「下一步」翻页，最后一页点「开始使用」进入首页；权限页的「去配置」会直接打开权限配置页面。',
        '引导结束后会出现若干轻量提示，指向首页轮播、当前壁纸卡片、底部导航、专辑页、规则页、备份与恢复、预览页的设为壁纸等控件。按提示操作或选择跳过即可；这些提示只显示一次，卸载、清除应用数据或恢复包含旧进度的备份后可能再次出现。',
        '全新安装自带 8 张默认示例壁纸（来自 Pexels），全部收藏在「我的喜欢」专辑中；另有「陀螺仪壁纸」和「每次解锁切换」两条示例规则，默认全部关闭。启用前请确认触发条件和图片列表。',
      ],
    },
    {
      h: '导入照片',
      p: [
        '从首页、专辑页或规则页点底部「+」，选择「导入照片」，会打开系统相册选择器。可一次选择多张，也可以进入某个专辑后在专辑内点「+」直接导入，照片会同时加入该专辑。导入时应用记录系统返回的图片地址、标题、尺寸和导入时间，不会二次压缩或重新编码原图。',
        '有文件名的照片以文件名（去掉扩展名）作为标题，否则显示「导入壁纸」。导入完成会提示成功数量；个别资源无法读取时会提示失败数量，其余照片仍会保留。',
        '导入的壁纸默认加入壁纸库并出现在首页；加入专辑的还会写入对应专辑。原图仍由系统相册管理：如果在系统相册删除、移动原图或撤销授权，应用中的对应壁纸可能显示不出来。需要长期保留时，请使用备份把图片一并打包。',
        '首次从相册读取照片时，Android 会请求相册读取权限：Android 13 及以上按图片类型申请，旧版本申请存储读取。使用系统照片选择器选择单张或有限图片时，不需要授予整库权限；权限被拒绝后，可在「设置 → 权限配置 → 相册读取」重新授权。',
        '免费版最多保留 30 张照片，达到上限后导入会被拒绝并提示；激活许可证后照片数量不再受限。',
      ],
    },
    {
      h: '首页、预览与设为壁纸',
      p: [
        '首页是横向轮播的竖版壁纸卡片：左右滑动浏览，居中的卡片放大并变亮，两侧露出相邻卡片；轮播首尾相接，可以一直滑动。竖直上滑进入专辑页，下滑返回首页。',
        '轻点居中的卡片进入全屏预览；轻点两侧卡片会先把它滑到中间。首页底部的「当前壁纸」卡片显示当前锁屏与主屏的缩略图，点缩略图会把那张壁纸同时写入两屏；「下一张」和「随机切换」分别按库顺序和随机方式应用，并把轮播滑到对应卡片。',
        '预览页根据壁纸顶部亮度自动选择深色或浅色时钟文字；轻点画面可隐藏或唤出操作栏，静置后按钮会自动淡出。点右下角的手机按钮会弹出「锁屏 / 主屏 / 两者」选项，选择后开始写入系统壁纸。',
        '预览只是应用内的模拟效果，字体、字号、时间位置和裁剪以系统实际设置为准。不同厂商可能对锁屏和主屏采用不同裁剪；ColorOS（OPPO、realme、一加）的锁屏「景深效果」还会叠一层模糊和压暗，屏幕颜色可能与预览不同。',
        '写入系统壁纸需要系统授予写入权限。部分机型在系统设置中还有「锁屏与主屏」使用同一张或不同图片的选项，WallFlow 会按你选择的「锁屏 / 主屏 / 两者」分别调用系统接口，最终显示以系统为准。',
      ],
    },
    {
      h: '取景记忆',
      p: [
        '在预览页双指缩放（1× 到 4×）、单指拖动可以调整构图；双击画面恢复默认取景。取景被限制在照片自身范围内，不会露出黑边或拉伸变形。',
        '每张壁纸的缩放和位移会单独记住并保存在本机（同时记录比例、偏移和当时的预览框尺寸）。之后无论是首页的下一张/随机、专辑切换、规则手动执行，还是后台定时切换，都会沿用它，而不是重新居中裁剪。',
        '屏幕尺寸或方向变化时，应用会按保存时的预览框和当前预览框换算偏移，尽量维持相同构图。导出备份时每张壁纸的取景会一起保存；恢复时无法读取或无效的取景会被忽略，并在恢复结果中提示数量。',
        '如果某张图片的地址无法被原生解码器打开，写入时会退回到对预览画面做截图，因此这类图片的清晰度可能低于直接按原图写入。',
      ],
    },
    {
      h: '实况照片与动态壁纸',
      p: [
        'Android 没有与 iOS 完全相同的 Live Photo 接口，WallFlow 把实况照片实现为「一张静态图 + 一段可选短视频」。导入时应用会检测 Pixel、三星等相机写入 JPEG 的 Motion Photo：找到内嵌 MP4 后会提取到应用存储，供预览播放；普通照片只保留静态图。',
        '检测到实况照片后，预览页底部操作栏会出现实况徽标。点徽标可在当前预览框内循环播放或停止片段；片段静音播放，锁屏时钟和其他按钮保持可见，播放期间操作栏不会因静置而隐藏。',
        '「设为壁纸」菜单中会多出「动态壁纸」一项：选择后应用保存视频并打开系统的动态壁纸选择器，只有在系统面板确认后才会生效。普通的「锁屏 / 主屏 / 两者」始终写入静态画面，因为 Android 的静态壁纸接口无法播放动画。',
        '动态壁纸接管后，应用会停用其他已启用的规则，避免定时静态壁纸覆盖它；恢复使用普通静态规则时，需要手动重新启用相应规则。切换为其他动态壁纸也会替换当前 WallFlow 动态壁纸。',
        '实况照片的视频随备份一起导出和恢复；如果视频文件丢失或无法解码，照片仍作为普通静态图使用，只是不显示实况徽标。',
      ],
    },
    {
      h: '专辑与全部照片',
      p: [
        '专辑页顶部是内置的「我的喜欢」，下面是自建专辑。点「+」可新建专辑，在专辑内点右上角的「…」可重命名或删除；删除专辑只删除分组，不会删除里面的壁纸。在预览页点爱心会自动加入「我的喜欢」，取消爱心则移出。',
        '每个专辑用叠放的缩略图做封面。进入专辑后可以看到缩略图墙：点图片打开预览，长按进入多选，多选状态栏提供「归档」「加入专辑」「取消」；专辑内的「+」可直接从系统相册导入照片到该专辑。归档只给照片加标记并从该专辑网格隐藏，不会删除文件。',
        '「全部照片」展示整个壁纸库，顶部有筛选入口：来源可选全部、已收藏、实况、最近 7 天、未分组；排序可按添加时间新到旧/旧到新、名称、尺寸；专辑可选全部专辑、任意专辑、未分组。条件点「应用」后生效，「重置」恢复默认。',
        '长按照片进入多选后，可以批量加入专辑或删除。删除会同时从壁纸库、所有专辑和所有规则图片列表中移除照片记录，但不会删除系统相册中的原图；删除前请确认，因为此操作不可撤销。',
      ],
    },
    {
      h: '规则中心与触发条件',
      p: [
        '规则由触发条件、图片列表、作用屏幕、轮换顺序和启用开关组成。规则中心以卡片列出全部规则：顶部「正在使用」显示当前生效的规则，可以点时钟图标进入执行记录，或点切换图标手动换一张；卡片右上角的圆点直接启用/停用单条规则；有规则启用时还可「全部停用」。',
        '点「+」新建规则，点卡片进入详情。详情页可以修改名称、触发条件和启用开关，并分别向「锁屏」「主屏」添加图片；图片支持拖动排序和长按多选移除。作用屏幕可选锁屏、主屏或两者。轮换顺序有「按顺序」「随机」「洗牌」：顺序模式下第 n 张锁屏配第 n 张主屏；随机每次从列表中选择且尽量不重复上一张；洗牌按一轮一轮打乱。',
        '规则由后台执行器运行。每次触发会按「规则 + 时间槽」去重，同一时间槽不会重复执行；游标按列表长度循环前进，并且只在图片写入成功后才推进，失败时会保留下一次机会。',
        '免费版最多保留 2 条规则，达到上限后新建规则会被拒绝并提示；激活许可证后规则数量不再受限。',
        '规则编辑器提供以下触发条件。新手引导把其中常用的 8 种概括为：每天、间隔、亮屏、星期、电量、Wi-Fi、解锁、日出日落；编辑器还提供蓝牙和陀螺仪壁纸。下面逐一说明。',
        '间隔：每 N 分钟或每 N 小时切换一次，范围 1–99999 分钟。它从上一次成功执行开始计时，满一个完整间隔才会再次触发。',
        '每天：每天在指定时刻切换一次，时刻使用系统时间选择器，精确到分钟。',
        '星期：在选中的星期几的指定时刻切换。提供工作日、周末、每天三种快捷预设，也可以逐日勾选；至少选择一天。',
        '亮屏（实际触发点为熄屏）：每次熄屏时静默换一张，亮屏解锁后就能看到新图；单纯点亮屏幕或打开应用不会切换。启用前请确认图片列表非空。',
        '电量：电量从阈值上方降到阈值下方时切换一次，不看是否正在充电。触发后会锁定，直到电量回升到「阈值 + 5%」以上才会再次布防。阈值可设 1%–100%。',
        'Wi-Fi：连接到指定 SSID 时切换一次；断开后再次连接会重新触发。读取当前 SSID 需要定位权限且系统定位开启，名称必须与系统显示的完全一致；编辑器里的「使用当前 Wi-Fi」可以帮你填入。',
        '蓝牙：连接到指定蓝牙设备时切换一次；读取当前设备名需要「附近设备」权限，名称要与系统蓝牙设置里显示的一致。',
        '日出/日落：在本地日出或日落时刻切换。当前版本在没有经纬度设置时按固定的本地 06:30（日出）/18:30（日落）计算；如果设置数据里已有经纬度，则按坐标计算真实时刻，并在每天 0 点重新排期。',
        '陀螺仪壁纸：这类规则不按时间轮换，而是将系统动态壁纸设置为陀螺仪壁纸。它的图片列表最多 6 张，启用或点「设为壁纸」时立即应用，并关闭其他已启用规则，避免被静态规则覆盖。详见下一节。',
        '解锁：每次解锁手机时切换一次。它由系统的解锁广播（ACTION_USER_PRESENT）触发，与时间无关，不需要设置时刻或星期；只是熄屏、或者点亮锁屏但没有解锁，都不会触发。解锁后写入的新壁纸会立即显示。规则列表里的解锁图标与「亮屏（熄屏）」是两个不同的触发。',
      ],
    },
    {
      h: '陀螺仪壁纸规则页',
      p: [
        '在规则编辑器把触发条件选为「陀螺仪壁纸」，保存后进入规则详情。详情页只显示一个图片列表，不区分锁屏和主屏；可以添加图片，但实际写入动态壁纸的是列表的前 6 张（按你排好的顺序）。第 1 张是手机静止时显示的底图，后面的图片依次作为更深的图层，倾斜手机时相邻图层交叉溶解。',
        '点页面底部的「设为壁纸」，应用会先按当前顺序保存图层，然后打开系统的动态壁纸预览页。Android 不允许第三方应用直接绑定自己的 WallpaperService，因此必须在系统面板中选中 WallFlow 的陀螺仪壁纸并确认「应用 / 设置壁纸」后才会生效。页面会显示「请在系统面板中确认」。',
        '在系统面板中确认后，这条规则会成为当前动态壁纸的所有者，其他已启用规则会被关闭；之后应用启动、保存规则或切换壁纸时，会把这条规则的图片重新写回动态壁纸，尽量保持它不被静态规则覆盖。',
        '规则详情的眼睛按钮会打开传感器驱动的预览：倾斜手机时按与动态壁纸相同的逻辑翻页和溶解，预览的灵敏度约为实际壁纸的 90%，只用于查看效果，不会写入系统。',
        '系统限制：同一个动态壁纸会同时用于主屏和锁屏，应用无法只作用于其中一屏。没有陀螺仪时引擎会尝试用加速度计；两者都没有时保持第一张图。动态壁纸会持续使用传感器并重绘，耗电可能高于静态壁纸，低电量或省电模式下可能被系统限制。',
        '至少要有 1 张图片才能保存并按系统流程设置；超过 6 张时，只有前 6 张参与图层，其余图片仍保留在规则里但不会出现在动态壁纸中。若要停止使用，请切回普通静态壁纸或启用另一条普通规则，系统会替换掉当前动态壁纸。',
      ],
    },
    {
      h: '后台运行与权限配置',
      p: [
        '规则不只在前台运行。应用使用前台服务（每隔 15 秒巡检）执行到期规则，并用 AlarmManager 作为进程被杀后的兜底；设备重启或应用更新后会重新排期，任务被划掉后服务会尝试继续运行。',
        '为了让这条链路可靠，请到「设置 → 权限配置」逐项检查。页面把相关开关放在一张卡片里：写入壁纸、忽略电池优化、精准闹钟、后台运行、自启动、定位(Wi-Fi 名称)、蓝牙、相册读取、通知(可选)。',
        '状态会显示「已授权」或「去设置」。定位、蓝牙、相册、通知这类能弹系统对话框的权限，点一下会先申请；被拒绝或不再询问时才会跳到应用设置页。写入壁纸、忽略电池优化、精准闹钟、后台运行、自启动属于特殊访问或安装时权限，通常只能手动打开对应系统页面；页面底部还会显示设备 API 等级、检测到的 OEM 和 ColorOS 景深效果提示。',
        '从系统页返回时，权限状态会自动刷新。通知是可选的：不授权时后台调度仍会继续，只是部分系统不显示前台服务的通知。',
        '如果某条规则依赖特定权限（例如 Wi-Fi 规则需要读取 SSID），权限缺失时规则不会触发；可在「规则中心 → 执行记录」查看最近触发、跳过和失败记录，结合权限页排查。',
      ],
    },
    {
      h: '备份与恢复',
      p: [
        '设置 → 备份与恢复 → 导出为 ZIP，会把壁纸库、专辑及专辑条目、规则、设置、许可证、引导和提示进度、当前壁纸、轮换游标、触发记录，以及图片和实况视频文件，打包成一个 ZIP，写入系统「下载」目录下的 WallFlow 文件夹。压缩包根目录是 backup.json，图片和视频位于 media/ 下。',
        '导出前确认有足够存储空间；结果会显示导出的壁纸和媒体数量以及文件位置。被引用但已经丢失的文件会列出来，不会悄悄跳过。备份包含照片、WebDAV 凭据和许可证，请妥善保管。',
        '恢复时点「从备份恢复」，在系统文件选择器中选择 .zip 或旧版 .json 备份。应用会先校验内容并统计数量，再显示确认页；确认后当前壁纸库、专辑、规则和设置会被这份备份替换，此操作不可撤销。备份中的图片和视频会复制回应用存储并重写地址，缺失的媒体会被列出，取景和引导标记会尽量恢复。',
        '换机、重装或刷机前请先导出备份。恢复旧备份会带回备份当时的设置，包括语言、同步地址和许可证；恢复后建议检查后台权限和规则是否仍然启用。',
        '应用当前没有「一键清空全部数据」的入口。要清空本地数据，可以卸载应用，或在系统设置 → 应用 → WallFlow → 存储中清除数据；清除前请先备份。系统相册中的原图不受影响，但已写入系统的壁纸会保留为当前壁纸，直到被替换。',
      ],
    },
    {
      h: 'WebDAV 云同步',
      p: [
        '设置 → 云同步 可以填写自己的 WebDAV 备份文件地址，例如 https://dav.example.com/WallFlow/backup.zip，以及用户名和密码。如果地址不以 .zip 结尾，应用会把它当作目录并自动追加 /backup.zip。上传和下载使用 HTTP Basic 认证，传输内容与本地备份相同：一个 ZIP，内含 backup.json 和 media/。',
        '「自动同步」开关保存你的偏好；当前版本的实际上传、下载由「立即上传」「立即下载」按钮触发。上传会覆盖服务器上的备份文件；下载会用服务器上的备份替换本地库，并重新应用本机刚填写的 WebDAV 地址和凭据，避免还原后无法再次连接同一服务器。',
        '同步失败时，状态栏会显示 HTTP 状态码、网络错误或备份恢复错误。部分 WebDAV 服务器可能限制 Basic 认证、自签名证书或单次传输大小；使用前建议先做一次本地 ZIP 备份。',
        'WebDAV 地址、用户名和密码保存在本机设置中，并会随着备份一起导出或上传；请只连接你信任的服务器，并为备份文件设置合适的访问权限。',
      ],
    },
    {
      h: '许可证激活',
      p: [
        '设置 → 许可证 显示当前状态。未激活时输入许可证密钥并点「激活」；密钥格式为 WF-XXXX-XXXX-XXXX。中间 12 位使用 Crockford Base32 字符，去掉了容易混淆的 I、L、O、U。输入不区分大小写，空格和连字符会被忽略，I 或 L 会按 1、O 会按 0 处理，校验通过后以标准大写格式保存。',
        '密钥完全在本机离线校验，不会联网：前 8 位是载荷，最后 4 位是用 FNV-1a 计算的校验值。输入为空、格式不对或校验值不匹配时，会分别给出对应提示。激活成功后页面显示 Pro 已激活、激活码和激活时间，也可以「取消授权」回到未激活状态。',
        '许可证页会对比激活前后的范围：免费版最多保留 30 张照片和 2 条规则；激活后解除这两个上限，并解锁实况与动态壁纸等 Pro 功能。取消授权不会删除已经保存的照片和规则，但免费版的添加上限会重新生效。',
        '许可证记录保存在本机设置里，并会随 ZIP 备份一起导出和恢复；应用每次读取都会重新校验，被手工修改或损坏的记录会显示为未激活。许可证不绑定账号或设备，同一个合法密钥可以在任意安装上使用；本版本没有服务器端吊销或在线验证。',
        '激活过程不需要登录、不会上传密钥，也不会因为换机而自动失效；具体可用的 Pro 功能以应用内许可证页的说明为准。',
      ],
    },
    {
      h: '常见问题',
      p: [
        '规则没有按预期切换。请依次检查：规则是否已启用、图片列表是否为空、作用屏幕是否选对、触发条件是否满足（例如 Wi-Fi 是否真的连上、电量是否低于阈值）、应用是否被系统强行停止、相关权限是否打开。还要注意规则互斥：启用陀螺仪壁纸会关闭其他已启用规则；启用普通规则会关闭已启用的陀螺仪壁纸；视频动态壁纸生效时后台静态规则会暂停。',
        '应用被划掉或被杀后还会换壁纸吗？正常会：前台服务每 15 秒巡检，AlarmManager 和开机广播负责进程被杀或重启后的兜底。但小米、华为、OPPO、vivo、三星等厂商的省电策略可能冻结或结束后台进程；请在权限页打开「忽略电池优化」「自启动」「后台运行」，并在最近任务中锁定 WallFlow。若在系统设置里执行了「强行停止」，系统会取消闹钟和后台服务，需要重新打开一次应用。',
        'Wi-Fi 名称读不到。Android 只把当前 Wi-Fi 名称交给有定位权限的应用，并且系统定位开关需要打开。请到权限页授予「定位(Wi-Fi 名称)」，确认系统定位已开启，保持连接后再点「使用当前 Wi-Fi」。如果仍然失败，请手动输入 SSID，注意大小写、空格和引号要与系统显示的一致。WallFlow 只用这项权限读取网络名称，不采集或上传位置。',
        '精准闹钟没有开启。Android 12 及以上把「闹钟和提醒」做成单独授权。请到「设置 → 权限配置 → 精准闹钟 → 去设置」打开 WallFlow 的该项权限。未授权时，时间类规则会退回非精确闹钟加 15 秒后台巡检，可能延迟几分钟；电量、Wi-Fi、熄屏、蓝牙和陀螺仪触发不依赖精准闹钟。',
        '按时间的规则在重启后不触发。请确认「后台运行」「自启动」已授权，并在重启后打开过一次应用（部分厂商需要）让开机广播恢复闹钟；如果系统开启了严格省电模式，请把 WallFlow 加入白名单。',
        '为什么删除照片后系统相册里还有？应用只删除自己的壁纸库记录和关联，不删除系统相册中的原图。需要清理原图时，请在系统相册中操作。',
      ],
    },
  ],
};

const privacy: LegalDoc = {
  title: '隐私政策',
  updated: '最后更新：2026 年 12 月',
  lede: 'WallFlow 是本地优先的应用。我们不设账号、不收集个人数据，也不接入任何广告、统计或崩溃上报 SDK。你的壁纸、专辑、规则和设置默认只保存在当前设备；只有你主动配置 WebDAV 同步或手动检查更新时，应用才会访问网络。',
  sections: [
    {
      h: '我们不收集什么',
      p: [
        '不收集设备标识、广告标识、通讯录、剪贴板、短信、通话记录等个人信息，也不读取你未选择的照片。',
        '不需要注册或登录，应用内不存在账号体系，也不会建立与你身份关联的云端档案。',
        '不使用崩溃统计、行为分析、广告投放或推送 SDK，不向第三方出售、出租或共享个人数据。',
        '定位权限只用于读取当前 Wi-Fi 的网络名称（SSID），应用不采集、保存或上传经纬度位置。蓝牙权限只用于读取已连接设备的名称。',
      ],
    },
    {
      h: '我们保存哪些数据',
      p: [
        '壁纸记录：系统相册返回的图片地址、标题、宽高、收藏状态、添加时间，以及是否实况和实况视频的地址。导入时不会二次压缩或重新编码原图；实况照片内嵌的视频会被提取到应用自己的存储中，供预览播放。',
        '专辑与整理数据：专辑名称、专辑类型、专辑中的壁纸及其顺序。',
        '规则数据：规则名称、触发类型和配置（例如时间、间隔、星期、电量阈值、Wi-Fi 名称、蓝牙设备名称、日出/日落选择）、锁屏和主屏各自的图片顺序与轮换方式、启用状态，以及每条规则最近一次成功触发的记录。',
        '设置：界面语言、品牌色、默认作用屏幕、轮换间隔、WebDAV 地址/用户名/密码/自动同步开关/上次同步时间，以及许可证激活记录（激活码、激活时间和 Pro 状态）。',
        '取景与引导数据：每张壁纸在预览中保存的缩放、位移和预览框尺寸；新手引导和操作提示的完成进度；陀螺仪壁纸当前选择的图片顺序。',
        '运行状态：当前锁屏与主屏使用的壁纸 ID、轮播游标和触发去重记录，用于让自动切换在重启后接着进行。',
      ],
    },
    {
      h: '数据保存在哪里',
      p: [
        '应用数据保存在 Android 应用私有目录中：壁纸记录、专辑、规则、设置、取景和引导进度使用键值存储（AsyncStorage）；实况视频片段、动态壁纸图层副本、备份恢复出的媒体文件等使用应用私有文件目录。其他应用无法直接读取这些私有数据。',
        'WebDAV 用户名和密码会以应用设置的字段保存在应用私有存储中，应用没有对它们做额外加密。导出的 ZIP 备份和上传到 WebDAV 的归档同样包含这些凭据、照片、规则和许可证；请保管好设备和备份文件。',
        'WebDAV 同步时，ZIP 会通过网络发送到你填写的服务器地址；该服务器由你选择和控制，我们不会收到或保存其中的内容。',
        '应用不运营云端服务器，也不保留你的壁纸库副本。系统当前显示的壁纸由 Android 系统管理，不在本应用的私有目录内。',
      ],
    },
    {
      h: '联网与数据共享',
      p: [
        '应用不会在后台自动上传任何数据，也不包含埋点、广告或远程配置功能。',
        '（1）WebDAV 同步：只有你在「设置 → 云同步」填写地址并点击「立即上传」或「立即下载」时，应用才会连接你填写的服务器，传输完整备份（backup.json 及媒体文件）。',
        '（2）检查更新：只有你在「设置 → 检查更新」点击该行时，应用才会访问 Gitee（中文界面）或 GitHub（英文界面）的公开版本接口，以获取版本号、更新说明和 APK 下载地址。这类请求会让对方看到常规的网络信息（如 IP 地址和客户端标识），其处理方式受对应平台的隐私政策约束。',
        '许可证校验完全在设备本地完成，不发起网络请求；应用也不使用任何在线账号、云同步服务或统计服务。',
        '除上述你主动触发的操作外，应用不会把你的照片、规则、设置或使用情况发送给任何人。',
      ],
    },
    {
      h: '权限及用途',
      p: [
        '设置壁纸（SET_WALLPAPER / SET_WALLPAPER_HINTS）：把图片写入锁屏、主屏或两者；在系统设置中查询当前壁纸信息（QUERY_WALLPAPER）用于判断动态壁纸是否已启用。',
        '相册读取（READ_MEDIA_IMAGES、READ_MEDIA_VISUAL_USER_SELECTED、API 32 及以下的 READ_EXTERNAL_STORAGE）：让你从系统相册挑选要导入的图片。应用只处理你主动选择或授权的图片。',
        '定位（ACCESS_FINE_LOCATION、ACCESS_COARSE_LOCATION）：Android 只向有定位权限的应用提供 Wi-Fi 名称，因此 Wi-Fi 规则和「使用当前 Wi-Fi」需要它。应用只读取 SSID，不采集位置坐标。',
        '蓝牙（BLUETOOTH_CONNECT；旧版本为 BLUETOOTH / BLUETOOTH_ADMIN）：读取已连接设备的名称，用于蓝牙规则。',
        '通知（POST_NOTIFICATIONS，可选）：显示前台服务的运行状态；不授权时后台调度仍然工作。',
        '后台运行（FOREGROUND_SERVICE、FOREGROUND_SERVICE_SPECIAL_USE、WAKE_LOCK）：让定时切换在应用退到后台或任务被划掉后继续执行；开机广播（RECEIVE_BOOT_COMPLETED）用于重启后恢复规则。',
        '忽略电池优化（REQUEST_IGNORE_BATTERY_OPTIMIZATIONS）：避免系统冻结后台调度。',
        '精准闹钟（SCHEDULE_EXACT_ALARM、USE_EXACT_ALARM）：让按时间触发的规则尽量准点执行。',
        '网络（INTERNET、ACCESS_NETWORK_STATE）：仅用于你配置的 WebDAV 同步、手动检查更新和下载更新包。',
        '振动（VIBRATE）：按钮、收藏、切换壁纸等操作时的触觉反馈，可在系统设置中关闭。',
        '存储（WRITE_EXTERNAL_STORAGE，仅 Android 9 及以下）：把 ZIP 备份写入系统「下载」目录。',
        '传感器（陀螺仪、加速度计）：陀螺仪壁纸及其预览根据手机倾斜度切换图层；没有相应的硬件特性时应用仍可安装，只是不提供该效果。',
        '安装未知应用（REQUEST_INSTALL_PACKAGES）：应用内下载更新包后，请求系统的安装权限；你可以在系统设置中随时拒绝。',
      ],
    },
    {
      h: '第三方组件与开源许可',
      p: [
        '应用使用 React Native（MIT 许可）与 AndroidX（Apache 2.0 许可）等开源组件构建，并使用 AsyncStorage、React Navigation、react-native-svg、react-native-image-picker、react-native-view-shot、react-native-gesture-handler、react-native-screens、react-native-safe-area-context、react-native-datetimepicker、zustand 等库。它们按各自的许可在本机运行。',
        '界面图标使用 MingCute Icon（MIT 许可）；应用内置的 8 张默认示例壁纸来自 Pexels，按 Pexels License 使用。相关名称和许可归各自作者所有。',
        '这些组件不包含广告或用户追踪功能，应用也没有为它们配置额外的数据收集。第三方库可能随版本更新而变化，具体版本以应用安装包内的清单为准。',
      ],
    },
    {
      h: '你的数据控制权与删除方式',
      p: [
        '导出备份：设置 → 备份与恢复 → 导出为 ZIP 可以随时导出完整备份，文件为开放结构的 ZIP（backup.json + media/），可用于换机或存档。请自行保管备份，因为其中包含照片和 WebDAV 凭据。',
        '应用内删除：在「全部照片」长按多选后可删除照片记录，这会同时从壁纸库、专辑和规则图片列表中移除；也可以删除专辑、删除规则、在许可证页点「取消授权」。删除照片记录不会删除系统相册中的原图。',
        '清理缓存：设置 → 清理缓存 只移除壁纸库中不再被引用的记录；它不会清理仍被引用的照片，也不能替代系统级的清除数据。',
        '彻底删除：卸载应用，或在 Android 系统设置 → 应用 → WallFlow → 存储中清除数据/清除存储空间，会移除应用的全部本地数据（包括壁纸记录、规则、设置、取景、实况视频副本和许可证记录）。系统相册中的原图不会被删除；已经上传到 WebDAV 服务器的备份需要你自行删除；已经写入系统的当前壁纸可能继续保留，直到你更换壁纸。',
        '应用没有远程删除功能，也不能从服务器端删除你的数据，因为我们不保存这些数据。如需帮助，请联系下方邮箱。',
      ],
    },
    {
      h: '未成年人、政策更新与联系我们',
      p: [
        'WallFlow 不面向未成年人收集个人信息，也不提供社交、广告或在线内容服务；如未成年人使用本应用，应在监护人指导下使用。',
        '当功能或数据处理方式发生变化时，我们会更新本政策并在应用内公布新的版本和日期。请以当前应用内显示的文本为准。',
        '如对本政策有任何疑问，或希望了解、删除本机数据、反馈隐私问题，请发送邮件至 waris.ablimit@qq.com。我们会在合理时间内回复。',
      ],
    },
  ],
};

const terms: LegalDoc = {
  title: '免责声明',
  updated: '最后更新：2026 年 12 月',
  lede: 'WallFlow 提供本地壁纸管理、规则自动切换、实况照片预览和陀螺仪动态壁纸。使用本应用即表示你理解并接受以下说明；请在依赖自动切换前自行确认设备与系统限制。',
  sections: [
    {
      h: '用途与使用前提',
      p: [
        '本应用用于本地壁纸的导入、整理、预览、动态效果展示和自动切换，不提供在线壁纸下载、社交分享或云端存储服务；应用内没有账号，也没有运营方服务器。',
        '你需要自行准备合法的照片和视频素材，并自行确认设备、系统版本和系统设置支持相关功能。应用按现状提供，功能和界面可能随版本更新而变化。',
      ],
    },
    {
      h: '系统与厂商限制',
      p: [
        '写入锁屏或主屏需要系统授权，最终显示由系统的壁纸管理器和厂商界面决定。不同厂商可能采用不同的裁剪比例、缩放方式和压缩策略，预览结果与实际壁纸可能存在差异。',
        '后台自动切换依赖前台服务、AlarmManager、开机广播和设备权限。小米、华为、OPPO、vivo、三星等厂商的省电策略、自启动限制或「强行停止」可能暂停、延迟或取消规则，应用无法保证在所有设备和系统版本上按时切换。',
        'Android 12 及以上的精准闹钟需要单独授权；没有授权时会退回非精确闹钟和后台巡检，触发时间可能延迟。忽略电池优化、后台运行、自启动、定位（Wi-Fi 名称）、蓝牙和通知等权限都需要你手动授予，缺少任一相关权限都可能导致对应规则静默失效。',
        '充电、重启、系统升级、应用更新或清除缓存后，规则的时间排期可能需要重新计算；请通过权限页和规则中心的执行记录确认状态，并定期检查是否仍按预期工作。',
      ],
    },
    {
      h: '动态壁纸与陀螺仪壁纸',
      p: [
        '第三方应用不能自行绑定系统的动态壁纸服务，必须先打开系统的动态壁纸预览页，并由你在系统中确认。只有你在系统面板中选中 WallFlow 并确认后，动态壁纸才会生效；应用无法绕过这一步，也无法保证系统一定接受。',
        'Android 会把同一个动态壁纸同时用于主屏和锁屏，应用不能只作用于其中一屏。动态壁纸会持续使用陀螺仪/加速度计并重绘，耗电量可能高于静态壁纸；在低电量、省电模式、游戏模式或系统限制下，动画可能暂停、降帧或被替换。',
        '设备没有陀螺仪时，引擎会尝试使用加速度计；两者都不可用、传感器被系统禁止或发生异常时，壁纸可能停留在第一张图或不再变化。动态壁纸也可能被其他动态壁纸、主题或系统壁纸覆盖，应用不保证它始终保持为当前壁纸。',
        '实况照片依赖相机写入的内嵌视频或文件中的视频轨道，无法保证识别所有机型和所有 Motion Photo 格式。普通静态壁纸接口只能写入静态图片；实况效果主要在应用内预览中呈现，除非你另行选择动态壁纸并在系统中确认。',
      ],
    },
    {
      h: '预览、时钟与显示效果',
      p: [
        '应用内的锁屏和主屏预览是模拟渲染，字体、字号、时间位置、日期格式和裁剪可能与系统实际显示不同。时钟文字颜色根据壁纸顶部亮度自动估算，极端亮度或复杂背景下可能出现对比度不足。',
        'ColorOS 等系统的锁屏「景深效果」会在壁纸上叠加模糊和压暗，主题、壁纸着色、深色模式和第三方启动器也可能改变最终颜色或布局；这些效果由系统控制，应用无法保证预览与实机一致。',
        '如果图片地址失效、文件被移动、权限被撤销或系统解码器无法处理该文件，应用可能无法写入或只能使用降级方案（例如对预览画面截图），此时清晰度和效果可能与原图不同。',
      ],
    },
    {
      h: '内置素材与第三方许可',
      p: [
        '应用内置的 8 张默认示例壁纸（首次启动时全部收藏在「我的喜欢」中）来自 Pexels。Pexels 上的图片可根据 Pexels License 免费使用，通常不要求署名；我们仍在此向原作者致谢。Pexels 与 WallFlow 没有关联，也未对本应用提供背书或担保。',
        '示例壁纸的版权归原作者所有。你可以在 Pexels License 允许的范围内使用这些图片，但不应暗示原作者或 Pexels 为你的使用背书；如需用于商业发布、再分发或其他用途，请先自行核对 Pexels 当前的许可条款。',
        '界面图标使用 MingCute Icon（MIT 许可）；React Native、AndroidX 等开源组件依照 MIT、Apache 2.0 等各自许可使用。相关版权和许可条款归各自权利人所有。本声明不改变这些开源许可赋予你的权利。',
      ],
    },
    {
      h: '用户导入内容的版权责任',
      p: [
        '你通过系统相册导入或自行保存的照片、视频及其他素材，其版权和合法使用责任由你自行承担。请只导入你拥有版权、已获得授权或法律允许用于个人壁纸的内容。',
        '如果导入内容涉及人像、商标、艺术作品、受版权保护的摄影作品或其他第三方权利，请事先确认你的使用范围是否合法。因导入、保存、分享或使用这些内容引发的任何争议、索赔或损失，由你自行负责，开发者不承担责任。',
        '本应用不提供公开传播、在线分享或内容审核功能；你应自行避免将侵权或违法内容用于公开场景，并遵守所在地区的法律法规。',
      ],
    },
    {
      h: '数据、备份与第三方服务',
      p: [
        '卸载应用、清除应用数据、删除照片记录、恢复旧备份或更换设备都可能造成本地数据丢失。应用不保存云端副本；请自行定期使用「备份与恢复」导出 ZIP，并妥善保管备份文件。',
        'ZIP 备份和 WebDAV 同步包含照片、规则、设置（包括 WebDAV 凭据）和许可证。因备份文件泄露、设备丢失、服务器配置不当或未经授权访问造成的数据或账号风险，由你自行承担；请使用强密码并限制备份的访问权限。',
        'WebDAV 服务器由你选择和控制，应用不运营也不担保任何第三方云服务。服务器的可用性、传输速度、认证方式、数据持久性和安全性不受我们控制。',
        '「检查更新」会访问 Gitee 或 GitHub 的公开接口并下载 APK；这些平台的可用性、发布内容和网络条件由第三方决定。应用不保证更新一定可用，也不对下载的第三方平台页面或链接负责。',
      ],
    },
    {
      h: '不作保证',
      p: [
        '应用按「现状」和「可用」状态提供，不附带任何明示或默示的担保，包括但不限于适销性、特定用途适用性、不侵权、无错误、不中断或任何特定结果的保证。',
        '我们不保证应用能在所有设备、系统版本、厂商定制系统或权限配置下正常运行，也不保证规则一定在指定时刻触发、动态壁纸一定持续播放或备份一定完整可恢复。',
        '你应自行评估使用本应用的风险，并在重要的壁纸、照片和设置上保留额外副本；不要依赖应用作为唯一的数据保存方式。',
      ],
    },
    {
      h: '责任限制',
      p: [
        '在适用法律允许的最大范围内，开发者及其关联方不对因使用或无法使用本应用而产生的任何直接、间接、附带、特殊、惩罚性或后果性损失承担责任，包括但不限于数据丢失、设备或系统异常、壁纸未按时切换、动态壁纸耗电或显示异常、第三方服务中断以及因导入内容引发的权利争议。',
        '无论损失基于合同、侵权、严格责任或其他法律理论，即使开发者已被告知可能发生此类损失，上述限制仍然适用。',
        '部分司法辖区不允许排除或限制某些责任；在这些辖区，法律强制规定的责任不受本声明影响，本声明也不排除消费者依法享有的不可排除权利。',
      ],
    },
    {
      h: '条款更新与联系',
      p: [
        '我们可能根据功能变化或法律要求更新本声明，并在应用内公布更新后的版本和日期。更新后继续使用应用，视为你接受更新后的说明；如不同意，请停止使用并卸载应用。',
        '如对本声明有疑问，或需要反馈壁纸切换、动态壁纸、备份恢复或版权方面的问题，请发送邮件至 waris.ablimit@qq.com。',
      ],
    },
  ],
};

const opensource: LegalDoc = {
  title: '开源说明',
  updated: '最后更新：2026 年 12 月',
  lede: 'WallFlow 是开源软件，按 MIT 许可发布，源代码托管在 GitHub 与 Gitee。应用免费开放全部功能：无需激活，没有广告，也不需要注册账号。',
  sections: [
    {
      h: '开源许可',
      p: [
        'WallFlow 的源代码及相关文件以 MIT 许可发布，版权归 WallFlow 开发者所有（Copyright (c) 2026 WallFlow）。仓库根目录的 LICENSE 文件包含完整许可文本，并适用于整个仓库，包括 wallfull/ 目录下的 React Native 应用。',
        '应用免费提供并使用全部功能：没有激活门槛，没有广告，也没有账号或登录系统。',
      ],
    },
    {
      h: '源代码仓库',
      p: [
        'GitHub：https://github.com/reaiwaris/wallflow',
        'Gitee：https://gitee.com/warisablimit/wallflow',
        '两个仓库包含完整源代码、问题反馈入口和发布记录。上面的地址可以直接长按选择并复制。',
      ],
    },
    {
      h: 'APK 下载与问题反馈',
      p: [
        '正式 APK 发布在 GitHub Releases（https://github.com/reaiwaris/wallflow/releases）；Gitee 仓库提供镜像源码和发布信息。',
        '欢迎通过仓库的 Issues 提交问题或建议，也可以发送邮件至 waris.ablimit@qq.com 与我们联系。',
      ],
    },
    {
      h: '第三方组件与默认壁纸',
      p: [
        'WallFlow 使用 React Native（MIT 许可）与 AndroidX（Apache 2.0 许可）等开源组件构建，并使用了 AsyncStorage、React Navigation、react-native-svg 等库；它们各自遵循自己的许可。',
        '界面图标使用 MingCute Icon（MIT 许可）。应用内置的默认示例壁纸来自 Pexels，按 Pexels License 使用；Pexels 与 WallFlow 没有关联。',
        '这些第三方组件的版权和许可归各自作者所有。应用不收集个人数据，也不包含广告或追踪 SDK。',
      ],
    },
  ],
};

export const LEGAL: Record<LegalDocId, LegalDoc> = {
  manual,
  privacy,
  terms,
  opensource,
};

/* ---------------------------------------------------------------- English */

const manualEn: LegalDoc = {
  title: 'User Guide',
  updated: 'For WallFlow 1.0.6',
  lede: 'WallFlow is a local-first Android wallpaper manager: import photos into a library, let rules rotate the lock screen and home screen for you, and use a gyroscope parallax wallpaper or Live Photo playback for motion. This guide covers install, import, browsing, rules, backup and the most common troubleshooting steps. No account is required; wallpapers, rules and settings stay on your device unless you choose to sync them.',
  sections: [
    {
      h: 'Install and update',
      p: [
        'WallFlow is distributed as an Android APK. Download the latest release from GitHub Releases; the in-app update check uses the Gitee mirror for the Chinese UI. The app targets Android 8.0 and newer (the manifest minimum is API 24; some background features need newer releases).',
        'On first install, allow your browser or file manager to install unknown apps, then return and install. Installing a newer APK over the old one normally keeps your library and rules, but export a ZIP backup before upgrading.',
        'Settings → Check for updates checks manually. When a newer version is found, read the notes and tap Update now; if Android blocks the installer, allow installation from WallFlow and tap again. The check does not run in the background.',
      ],
    },
    {
      h: 'Onboarding and first launch',
      p: [
        'The five-page guide covers import, albums, rules, live wallpapers and permissions. Swipe or tap Next, then Start on the last page; Configure opens the permissions screen directly.',
        'Short coach marks point at the carousel, current-wallpaper card, tab bar, albums, rules, backup and preview apply controls. They appear once and can return after clearing app data or restoring an older backup.',
        'A fresh install ships with 8 bundled example wallpapers (from Pexels), all saved in My favourites, plus two demo rules — gyroscope wallpaper and unlock — both off by default.',
      ],
    },
    {
      h: 'Import, albums and All photos',
      p: [
        'Tap + and choose Import photos to open the system picker; select as many photos as you like. Importing from inside an album also adds them to that album. The app records the picked URI, title, dimensions and time without recompressing the original.',
        'Title comes from the file name when available. A batch reports how many succeeded and how many failed; readable items are still kept.',
        'The free tier keeps at most 30 photos; imports beyond that are refused with a message until a licence is activated.',
        'Albums can be created, renamed and deleted; deleting an album does not delete its wallpapers. The heart on the preview adds or removes the current wallpaper from My favourites.',
        'All photos offers source filters (all, favourites, live, last 7 days, ungrouped), sorting (newest, oldest, name, size) and album filters. Long-press to multi-select, then delete or add to an album. Deleting removes the app record from the library, albums and rules; it does not delete the original from the system gallery.',
      ],
    },
    {
      h: 'Home, preview and applying',
      p: [
        'The home carousel scrolls sideways and wraps around; the centre card is enlarged and side cards peek in. Swipe up for albums, down for home. Tap the centre card to preview; tap a side card to centre it first.',
        'The current-wallpaper card shows the lock and home thumbnails; the round buttons apply the next or a random library image to both screens.',
        'In preview, pinch to zoom from 1× to 4×, drag to pan, and double-tap to reset. Tap the phone button to choose Lock screen, Home screen or Both. Preview text colour is estimated from the top of the photo.',
        'Previews are simulated. Vendors may crop differently, and lock-screen effects such as ColorOS depth blur can change the final colours. The system wallpaper picker and wallpaper manager decide the actual result.',
      ],
    },
    {
      h: 'Framing memory',
      p: [
        'The zoom and offset you set in preview are saved per wallpaper (scale, position and the preview-box size at the time). Later applies from home, albums, manual rule runs and scheduled background rules reuse that framing instead of centre-cropping again.',
        'The framing is stored in app-private AsyncStorage and travels with ZIP backups. Invalid or unreadable framing is ignored with a warning during restore.',
        'If the native decoder cannot open a URI, the app falls back to a screenshot of the preview frame, which may be lower quality than the original file.',
      ],
    },
    {
      h: 'Live Photos and dynamic wallpapers',
      p: [
        'Android has no direct Live Photo API, so WallFlow treats a live item as a still plus an optional short clip. On import it detects Motion Photos (JPEG with an embedded MP4) used by Pixel and Samsung cameras and extracts the clip into app storage.',
        'When a clip exists, a live badge appears in preview. Tap it to loop or stop the clip inside the preview; the lock clock and controls stay visible while it plays.',
        'The apply menu gains a Dynamic wallpaper row. It saves the clip and opens the system live-wallpaper picker; the wallpaper is not active until you confirm there. The normal Lock/Home/Both entries always write the still image, because the static wallpaper API cannot animate.',
        'A video live wallpaper takes over and the app deactivates other rules so a scheduled still image cannot replace it. Re-enable a normal rule when you want still rotation again. Live clips are included in backups.',
      ],
    },
    {
      h: 'Rules and triggers',
      p: [
        'A rule combines a trigger, per-screen image lists, rotation mode and an on/off switch. The Rules tab shows the active rule, a manual next button, execution logs and per-card switches; Stop all turns every rule off.',
        'In rule details you can rename the rule, edit its trigger, add images to Lock screen and Home screen separately, reorder them by dragging, and remove them with long-press selection. Order modes are Sequence (the nth lock image pairs with the nth home image), Random and Shuffle. Image lists wrap forever, and the cursor only advances after a successful write.',
        'The free tier keeps at most 2 rules; creating another is refused with a message until a licence is activated.',
        'The onboarding groups eight common triggers: daily, interval, screen, weekday, battery, Wi-Fi, unlock and sunrise/sunset. The editor also offers Bluetooth and gyroscope wallpaper. The supported types are:',
        'Interval: every N minutes or hours, from 1 to 99,999 minutes, measured from the last successful run.',
        'Daily: once a day at the chosen time (HH:MM), using the system time picker.',
        'Weekdays: at the chosen time on selected days; Workdays, Weekend and Everyday presets are available, and at least one day is required.',
        'Screen: fires when the display turns off, so the new image is ready when you unlock. Simply turning the screen on or opening the app does not rotate it.',
        'Battery: once when the level falls below the threshold (1–100%); it re-arms only after rising 5% above the threshold. Charging state is ignored.',
        'Wi-Fi: once when the device connects to the chosen SSID, and again after a disconnect and reconnect. Reading the current name needs location permission and location switched on.',
        'Bluetooth: once when the chosen Bluetooth device connects. Reading the current device name needs the Nearby devices permission.',
        'Sunrise / sunset: at the local solar time. Without coordinates the app falls back to 06:30 and 18:30; with stored coordinates it computes the real event and re-plans at local midnight.',
        'Gyroscope wallpaper: does not rotate still images. It applies the parallax live wallpaper and closes other active rules. See the next section.',
        'Unlock: switches once each time the device is unlocked. It is driven by Android\'s ACTION_USER_PRESENT broadcast, has no time or weekday config, and does not fire merely on screen-off or on waking the lock screen without unlocking. It is a different trigger from screen (screen-off), even though both are event driven.',
      ],
    },
    {
      h: 'Gyroscope wallpaper rule',
      p: [
        'Create a rule with the Gyroscope wallpaper trigger, open its detail page and add images. Only the first 6 images in the list (in your order) are written to the live wallpaper. The first is the resting base image; later images form deeper layers, and tilting the phone dissolves between adjacent layers.',
        'Tap Set as wallpaper. The app stores the ordered layers and opens the system live-wallpaper preview. Android does not let a third-party app bind its own WallpaperService, so you must select WallFlow in the system panel and confirm Apply/Set wallpaper. A message reminds you to confirm there.',
        'After confirmation this rule owns the live wallpaper and other active rules are switched off. App start, rule save and wallpaper changes re-apply the stack. An eye button opens a sensor-driven preview (about 90% sensitivity) that does not write to the system.',
        'System limits: one live wallpaper applies to both home and lock screens, so it cannot target only one. Without a gyroscope the engine tries the accelerometer; with neither it keeps the first image. Continuous sensor use and redraws can cost more battery and may be throttled in power saving.',
      ],
    },
    {
      h: 'Background operation and permissions',
      p: [
        'Rules run in the background through a foreground service that ticks every 15 seconds, with AlarmManager as a fallback after the process dies, and re-arm after reboot or app update. Swiping the task away normally keeps the service trying to run.',
        'Settings → Permissions lists the relevant switches: Write wallpaper, Ignore battery optimisation, Exact alarms, Background running, Auto-start, Location (Wi-Fi name), Bluetooth, Photo access and Notifications (optional). Pills read Granted or Open settings; returning from a system page refreshes them.',
        'Location, Bluetooth, photos and notifications can show a system dialog when tapped. Special-access switches such as battery optimisation, exact alarms, background running and auto-start require their own settings pages; unknown states are shown as Open settings rather than claimed as granted.',
        'Notifications are optional. Without the grant the schedule still runs, although some ROMs hide the foreground-service notification. Check Rules → Execution log when a rule is not firing.',
      ],
    },
    {
      h: 'Backup, restore and WebDAV',
      p: [
        'Settings → Backup & restore → Export as ZIP writes a ZIP into Downloads/WallFlow containing backup.json and media files: wallpapers, clips, albums, rules, settings, licence, onboarding progress, current wallpapers, cursors and fire records. Missing referenced media is reported.',
        'Restore accepts a .zip or an older .json backup. The app validates and counts the contents, then asks for confirmation; confirming replaces the current library, albums, rules and settings. Media is copied into app storage and URIs are rewritten; missing media is listed. Export a backup before changing phones or reinstalling.',
        'WebDAV sync uses the backup file URL, username and password you enter. A URL without .zip is treated as a folder and /backup.zip is appended. Upload and download send the same ZIP using HTTP Basic authentication; the Auto sync switch stores your preference while the actual transfer is run by Upload now / Download now.',
        'A download replaces local data and then re-applies the WebDAV settings you just typed. Credentials are stored locally and are also inside the backup archive. Sync only contacts the server you configure.',
      ],
    },
    {
      h: 'Licence',
      p: [
        'Settings → Licence accepts a code in the form WF-XXXX-XXXX-XXXX. The 12 symbols use Crockford Base32 without I, L, O or U. Case, spaces and hyphens are ignored, I/L fold to 1 and O folds to 0, and the code is stored in canonical uppercase.',
        'Validation is completely offline: the first 8 symbols are the payload and the last 4 are an FNV-1a checksum. Empty, malformed and checksum-failed input produce separate messages. A valid code stores the Pro state, code and activation time; Deactivate clears it.',
        'The licence page compares the two tiers: the free tier keeps at most 30 photos and 2 rules, while activation removes both ceilings and unlocks Pro features such as Live and dynamic wallpapers. Deactivating does not delete saved photos or rules, but the free add limits apply again.',
        'The record lives in local settings and is included in backups. Every read re-checks it, so an edited or corrupted value reports inactive. The code is not tied to an account or device, and this version has no server-side revocation. Activation needs no login and does not upload the code.',
      ],
    },
    {
      h: 'FAQ',
      p: [
        'The rule did not switch. Check that it is on, its image list is not empty, the target screen is right, the condition is met (Wi-Fi connected, battery below threshold, and so on), the app has not been force-stopped and its permissions are granted. Gyroscope rules are exclusive: enabling one turns other rules off, enabling a normal rule releases a gyroscope rule, and a video live wallpaper pauses still rules.',
        'Is rotation finished when the app is killed? Normally the foreground service, AlarmManager and boot receiver recover it. Some OEM battery policies still freeze or kill background work. Grant Ignore battery optimisation, Auto-start and Background running, and lock WallFlow in Recents. A force-stop from system settings cancels alarms and the service until the app is opened again.',
        'The Wi-Fi name cannot be read. Android only gives the SSID to apps with location permission, and system location must be on. Grant Location (Wi-Fi name), enable location, stay connected and try Use current Wi-Fi; otherwise type the SSID exactly, including case and spaces. WallFlow reads the name only and does not collect location.',
        'Exact alarms are off. Android 12+ grants Alarms & reminders separately. Settings → Permissions → Exact alarms → Open settings and allow it. Without it, clock triggers fall back to inexact alarms plus the 15-second service tick and may be late; battery, Wi-Fi, screen, Bluetooth and gyroscope triggers do not need exact alarms.',
        'Deleting a photo in WallFlow does not remove it from the system gallery. Delete the original in your gallery if you want it gone there.',
      ],
    },
  ],
};

const privacyEn: LegalDoc = {
  title: 'Privacy Policy',
  updated: 'Last updated: December 2026',
  lede: 'WallFlow is a local-first app. We have no account system, collect no personal data and include no advertising, analytics or crash-reporting SDK. Your wallpapers, albums, rules and settings stay on this device unless you choose WebDAV sync. The app accesses the network only when you start WebDAV sync or check for updates manually.',
  sections: [
    {
      h: 'What we do not collect',
      p: [
        'We do not collect device identifiers, advertising IDs, contacts, clipboard contents, messages or call logs, and we do not read photos you did not select.',
        'There is no sign-up or login. Location permission is used only to read the current Wi-Fi SSID; the app does not collect, store or upload coordinates. Bluetooth is used only to read the connected device name.',
      ],
    },
    {
      h: 'What is stored on the device',
      p: [
        'Wallpaper records: the picker URI, title, dimensions, favourite flag, added time, live flag and clip URI. Originals are not recompressed; extracted live clips are copied into app storage.',
        'Albums and memberships; rules with their trigger settings, per-screen image lists, rotation modes and last-fire records; settings such as language, accent, default screen, WebDAV URL/username/password, auto-sync preference, last sync time and licence record (code, activation time and Pro tier).',
        'Framing per wallpaper (scale, position and preview-box size), onboarding and coach progress, gyroscope layer selection, current wallpaper IDs, rotation cursors and trigger deduplication records.',
        'Storage is Android app-private storage (AsyncStorage for records and settings; private files for live clips, gyroscope layer copies and restored media). WebDAV credentials are stored without extra encryption. ZIP backups and WebDAV archives also contain photos, settings, credentials and the licence, so keep them secure.',
      ],
    },
    {
      h: 'Network access and sharing',
      p: [
        'The app does not upload data in the background and has no telemetry. The only user-triggered network actions are:',
        'WebDAV sync: when you tap Upload now or Download now, the app sends or fetches the backup ZIP at the server URL you entered. That server is chosen and controlled by you; we do not receive its contents.',
        'Update check: when you tap Check for updates, the app requests the public release endpoint of Gitee (Chinese UI) or GitHub (English UI) for version information and an APK link. Those platforms may see standard request data such as your IP address under their own privacy policies.',
        'Licence validation is entirely local. We do not operate a cloud server and do not hold a copy of your library.',
      ],
    },
    {
      h: 'Permissions and purposes',
      p: [
        'Set wallpaper / query wallpaper: write the lock, home or both surfaces and detect whether a live wallpaper is active.',
        'Photos (READ_MEDIA_IMAGES, selected-photo access, and READ_EXTERNAL_STORAGE on older Android): import images you pick.',
        'Location: read the current Wi-Fi SSID for Wi-Fi rules; no location tracking.',
        'Bluetooth: read the connected device name for Bluetooth rules.',
        'Notifications (optional): show the foreground-service status; scheduling works without it.',
        'Foreground service, wake lock, boot completed, ignore battery optimisation, exact alarms and auto-start access: keep scheduled rules running after backgrounding, reboot or process death.',
        'Internet and network state; vibration; write storage on Android 9 and below for ZIP exports; sensors for the gyroscope wallpaper; install unknown apps for in-app APK updates.',
      ],
    },
    {
      h: 'Third-party components',
      p: [
        'The app is built with React Native (MIT) and AndroidX (Apache 2.0), plus AsyncStorage, React Navigation, react-native-svg, react-native-image-picker, react-native-view-shot, react-native-gesture-handler, react-native-screens, react-native-safe-area-context, react-native-datetimepicker and zustand, each under its own licence.',
        'Icons use MingCute Icon (MIT). The 8 bundled default wallpapers (all saved in My favourites) come from Pexels under the Pexels License. None of these components adds advertising or user tracking.',
      ],
    },
    {
      h: 'Export, deletion and retention',
      p: [
        'Settings → Backup & restore exports a ZIP you can copy anywhere. Review backup files before sharing; they contain photos, rules, credentials and the licence.',
        'You can delete photo records from All photos (this removes them from albums and rule lists but not from the system gallery), delete albums and rules, and deactivate the licence. Settings → Clean cache removes only unreferenced records.',
        'Uninstalling the app or clearing its data in Android Settings → Apps → WallFlow removes all local app data, including live clips and the licence. Copies uploaded to your WebDAV server must be deleted by you. There is no remote-deletion service because we do not hold your data.',
      ],
    },
    {
      h: 'Changes and contact',
      p: [
        'We may update this policy when features or data handling change; the current version and date are shown in the app.',
        'For privacy questions or deletion requests, email waris.ablimit@qq.com. We will reply within a reasonable time.',
      ],
    },
  ],
};

const termsEn: LegalDoc = {
  title: 'Disclaimer',
  updated: 'Last updated: December 2026',
  lede: 'WallFlow provides local wallpaper management, rule-based rotation, Live Photo preview and a gyroscope live wallpaper. By using the app you accept the limits described below; verify them on your own device before relying on automation.',
  sections: [
    {
      h: 'Purpose and system limits',
      p: [
        'The app is for local import, organisation, preview and automatic switching of wallpapers. It is not an online wallpaper service or a social platform, and it has no cloud account.',
        'Writing a wallpaper requires system authorisation, and the final crop, scale and colours are controlled by the system wallpaper manager and the vendor. Background rotation depends on the foreground service, AlarmManager, boot recovery and your permissions; OEM battery policies, auto-start limits and a system force-stop can delay or cancel it. Exact alarms on Android 12+ need a separate grant, and without it clock rules fall back to inexact alarms plus the 15-second service tick.',
        'Charging, rebooting, system updates, app updates or clearing data can change scheduled timings. Check permissions and the execution log regularly.',
      ],
    },
    {
      h: 'Live and gyroscope wallpapers',
      p: [
        'Android requires the user to confirm a third-party live wallpaper in the system preview before it becomes active. The app cannot bind the service directly, and one live wallpaper applies to both home and lock screens.',
        'The gyroscope wallpaper uses the gyroscope, or the accelerometer as a fallback, and redraws continuously; battery use may be higher, and power saving may throttle it. Devices without either sensor can only keep the first image. Other wallpapers, themes or system settings may replace it.',
        'Live Photo detection depends on the camera-written embedded clip and cannot support every file format. Normal static wallpaper writes always show the still frame; motion appears in the in-app preview or through the system live-wallpaper picker.',
      ],
    },
    {
      h: 'Preview, assets and third-party licences',
      p: [
        'Previews are simulated; fonts, clocks, crops and colours can differ on the real device. Clock text colour is estimated from the top of the photo and may lack contrast in extreme cases. Vendor effects such as ColorOS lock-screen depth blur may alter the result.',
        'The 8 bundled default wallpapers (all saved in My favourites on first launch) come from Pexels and are free to use under the Pexels License, which does not require attribution; we credit them anyway. Pexels is not affiliated with WallFlow and does not endorse it. The images remain the property of their authors; check the current Pexels terms before commercial use or redistribution.',
        'Icons use MingCute Icon (MIT); React Native, AndroidX and other libraries are used under their respective licences (MIT, Apache 2.0 and others).',
      ],
    },
    {
      h: 'Your photos and copyright',
      p: [
        'You are responsible for the photos and videos you import and for having the rights or permission to use them. Check portrait, trademark, artwork and other third-party rights before use. The developer is not responsible for claims arising from content you supply.',
        'The app provides no public sharing or content review; you must comply with the laws of your jurisdiction.',
      ],
    },
    {
      h: 'Data, backups and third-party services',
      p: [
        'Uninstalling, clearing app data, deleting records, restoring an old backup or changing phones can lose local data. The app keeps no cloud copy; export a ZIP regularly. Backups contain photos, rules, settings and WebDAV credentials, so store and share them carefully.',
        'WebDAV servers are chosen and controlled by you; we do not operate or guarantee them. Update checks and APK downloads rely on Gitee/GitHub, whose availability and content are outside our control.',
      ],
    },
    {
      h: 'No warranty and limitation of liability',
      p: [
        'The app is provided “as is” and “as available”, without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, non-infringement, uninterrupted operation or any particular result.',
        'To the maximum extent permitted by law, the developer is not liable for direct, indirect, incidental, special, punitive or consequential damages, including lost data, device or system problems, missed switches, battery drain, display differences, third-party service outages or content-rights disputes, even if advised of the possibility.',
        'Where the law does not allow such exclusions, mandatory liability and non-waivable consumer rights are unaffected.',
      ],
    },
    {
      h: 'Changes and contact',
      p: [
        'This disclaimer may be updated with the app; the current version and date are shown in the app. Continued use after an update means acceptance. For questions, email waris.ablimit@qq.com.',
      ],
    },
  ],
};

const opensourceEn: LegalDoc = {
  title: 'Open Source',
  updated: 'Last updated: December 2026',
  lede: 'WallFlow is open source under the MIT License, with its source code hosted on GitHub and Gitee. The app is free with every feature available: there is no activation, no advertising and no account.',
  sections: [
    {
      h: 'Open-source license',
      p: [
        'WallFlow and its source files are released under the MIT License, copyright (c) 2026 WallFlow. The LICENSE file at the repository root contains the full license text and covers the whole repository, including the wallfull/ React Native app.',
        'The app is free and all features are available without activation. It has no ads and no account or login system.',
      ],
    },
    {
      h: 'Source code repositories',
      p: [
        'GitHub: https://github.com/reaiwaris/wallflow',
        'Gitee: https://gitee.com/warisablimit/wallflow',
        'Both repositories contain the full source code, an issue tracker and release notes. You can long-press the addresses above to select and copy them.',
      ],
    },
    {
      h: 'APK downloads and feedback',
      p: [
        'Official APK builds are published under GitHub Releases (https://github.com/reaiwaris/wallflow/releases); the Gitee repository carries the mirror source and release information.',
        'Please report issues or suggestions through the repository Issues, or email waris.ablimit@qq.com.',
      ],
    },
    {
      h: 'Third-party components and default wallpapers',
      p: [
        'WallFlow is built with React Native (MIT) and AndroidX (Apache 2.0), plus libraries such as AsyncStorage, React Navigation and react-native-svg, each used under its own license.',
        'Icons use MingCute Icon (MIT). The bundled default wallpapers come from Pexels and are used under the Pexels License; Pexels is not affiliated with WallFlow.',
        'These third-party components remain the property of their respective authors. The app collects no personal data and includes no advertising or tracking SDK.',
      ],
    },
  ],
};

/** English fallback used by the Legal screen when the app language is English. */
export const LEGAL_EN: Record<LegalDocId, LegalDoc> = {
  manual: manualEn,
  privacy: privacyEn,
  terms: termsEn,
  opensource: opensourceEn,
};
