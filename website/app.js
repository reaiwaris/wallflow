/* WallFlow website — bilingual toggle (zh default), reveal animations, header state. */
(function () {
  'use strict';

  var LINKS = {
    zh: 'https://gitee.com/warisablimit/wallflow/releases/download/v1.0.6/WallFlow-RN.apk',
    en: 'https://github.com/reaiwaris/wallflow/releases/download/v1.0.6/WallFlow-1.0.6.apk',
  };

  var I18N = {
    zh: {
      'nav.features': '功能', 'nav.shots': '截图', 'nav.rules': '规则', 'nav.download': '下载', 'nav.getApp': '下载',

      'hero.eyebrow': 'Android · 完全离线 · 无广告',
      'hero.title': '让壁纸<br><span class="accent">自己换。</span>',
      'hero.lead': 'WallFlow 只做一件事：替你可靠地换壁纸。导入自己的照片，描述「什么时候该换」，剩下的交给它。',
      'hero.download': '下载 APK · v1.0.6',
      'hero.more': '看看功能',
      'hero.p1': '无需账号 · 不联网 · 无广告', 'hero.p2': 'Android 8.0+', 'hero.p3': '内置 8 张默认壁纸',
      'hero.bubble.triggers': '8 种触发方式',
      'hero.bubble.framing': '位置记忆',
      'hero.bubble.wallpapers': '内置 8 张默认壁纸',

      'marquee.1': '自动换壁纸', 'marquee.2': '锁屏 + 主屏', 'marquee.3': '位置记忆',
      'marquee.4': '实况图', 'marquee.5': '陀螺仪动态壁纸', 'marquee.6': 'WebDAV 同步',

      'features.eyebrow': '核心能力', 'features.title': '不只是随手换一张',
      'features.lead': '每个细节都为「真的能长期用下去」而设计。',
      'f.automation.t': '八种自动化触发',
      'f.automation.d': '间隔、每天、工作日、熄屏、Wi-Fi、电量、日出日落、陀螺仪壁纸。规则在重启、划掉后台、进程被杀后都能恢复。',
      'f.albums.t': '专辑与全部照片',
      'f.albums.d': '导入原图画质，不压缩。按专辑整理，或进入「全部照片」多选、筛选、排序、删除、移入专辑。',
      'f.framing.t': '位置记忆',
      'f.framing.d': '每张照片记住你调好的缩放与位移。以后无论手动、随机还是定时切换，都用你调整过的构图。',
      'f.live.t': '实况图',
      'f.live.d': '支持运动照片（内嵌视频的 JPEG），在原预览框内循环播放，锁屏时钟与按钮保持可见。',
      'f.gyro.t': '陀螺仪动态壁纸',
      'f.gyro.d': '最多 6 张照片随倾斜缓慢渐变溶解，由真正的系统动态壁纸服务以 60fps 绘制。',
      'f.privacy.t': '离线优先 · 隐私',
      'f.privacy.d': '没有账号，没有埋点，不发起联网请求。唯一的联网功能是 WebDAV 同步——同步到你自己的服务器。',

      'shots.eyebrow': '界面', 'shots.title': '克制，但有细节',
      'shots.lead': '往下滑，每滚一屏认识一个页面。',
      'story.home.t': '首页轮播',
      'story.home.d': '中间一张、两侧露出边缘，滑动吸附。当前壁纸卡显示锁屏、主屏与下一张的缩略图，点按即可切换。',
      'story.preview.t': '预览与位置记忆',
      'story.preview.d': '双指缩放与拖动调整构图，位置会被记住。以后无论哪种方式切到这张照片，都复用它。',
      'story.albums.t': '专辑与全部照片',
      'story.albums.d': '我的喜欢与自定义专辑，卡片内四格封面。全部照片页支持多选、筛选、排序与移入专辑。',
      'story.rules.t': '规则中心',
      'story.rules.d': '正在使用的规则与其余规则一览，卡片角落直接开关。编辑页支持八种触发、锁屏/主屏各自排序。',
      'story.settings.t': '设置与权限',
      'story.settings.d': '备份恢复、WebDAV 同步、许可证，以及一页搞定电池优化与精准闹钟的权限配置。',

      'rules.eyebrow': '自动化', 'rules.title': '八种触发方式',
      'rules.lead': '所有触发共用同一个执行入口：去重、按槽位触发、成功才推进游标。',
      'r.interval.t': '间隔切换', 'r.interval.d': '每 N 分钟或 N 小时换一张',
      'r.daily.t': '每天 / 工作日', 'r.daily.d': '每天或指定星期在某个时刻切换',
      'r.screen.t': '每次亮屏', 'r.screen.d': '熄屏时静默换好，点亮即可看到新图',
      'r.wifi.t': 'Wi-Fi', 'r.wifi.d': '连接指定网络时切换',
      'r.sun.t': '日出 / 日落', 'r.sun.d': '按经纬度在日出或日落时切换',
      'r.gyro.t': '陀螺仪壁纸', 'r.gyro.d': '随倾斜在最多 6 张照片间渐变切换',
      'rules.note': '锁屏与主屏各自维护图片列表；顺序模式下第 n 张锁屏配第 n 张主屏，配对由你决定。播放模式支持顺序、随机、洗牌。',

      'dl.eyebrow': '安装', 'dl.title': '下载 WallFlow',
      'dl.lead': '支持 Android 8.0 及以上。安装后建议在权限页开启「忽略电池优化」与「精准闹钟」，后台切换更稳定。',
      'dl.version': 'WallFlow v1.0.6', 'dl.meta': 'Android 8.0+ · 83 MB · 完全离线',
      'dl.download': '下载 APK',
      'dl.hint': '按钮会按当前语言从对应来源直接下载 APK：中文走 Gitee，English 走 GitHub。',
      'dl.site': '官网',

      'about.title': 'WallFlow',
      'about.d': '一款完全离线的 Android 壁纸应用，用 React Native 与 Kotlin 写成。没有账号，没有广告，没有跟踪。',
      'about.contact': '联系作者',
      'footer.note': '专有软件，保留所有权利。演示包内置壁纸仅用于本地测试。壁纸来自 Pexels。',

      title: 'WallFlow · 让壁纸自己换',
      desc: 'WallFlow 是一款离线优先的 Android 壁纸应用：自动换壁纸规则、专辑整理、位置记忆、实况图，以及陀螺仪驱动的动态壁纸。',
    },

    en: {
      'nav.features': 'Features', 'nav.shots': 'Screens', 'nav.rules': 'Rules', 'nav.download': 'Download', 'nav.getApp': 'Get app',

      'hero.eyebrow': 'Android · Offline first · No ads',
      'hero.title': 'Let your wallpaper<br><span class="accent">change itself.</span>',
      'hero.lead': 'WallFlow does one thing: it changes your wallpaper for you, reliably. Import your own photos, describe when it should change, and forget about it.',
      'hero.download': 'Download APK · v1.0.6',
      'hero.more': 'See features',
      'hero.p1': 'No account · No network · No ads', 'hero.p2': 'Android 8.0+', 'hero.p3': '8 bundled wallpapers',
      'hero.bubble.triggers': '8 triggers',
      'hero.bubble.framing': 'Framing',
      'hero.bubble.wallpapers': '8 wallpapers',

      'marquee.1': 'Auto rotation', 'marquee.2': 'Lock + home screen', 'marquee.3': 'Framing memory',
      'marquee.4': 'Live Photos', 'marquee.5': 'Gyroscope wallpaper', 'marquee.6': 'WebDAV sync',

      'features.eyebrow': 'Capabilities', 'features.title': 'More than a random picker',
      'features.lead': 'Every detail is designed so you can actually keep using it.',
      'f.automation.t': 'Eight automation triggers',
      'f.automation.d': 'Interval, daily, weekdays, screen off, Wi-Fi, battery, sunrise/sunset and gyroscope wallpaper. Rules survive reboots, task swipes and a killed process.',
      'f.albums.t': 'Albums and all photos',
      'f.albums.d': 'Originals, never recompressed. Organise into albums, or filter, sort, multi-select, delete and move from the All photos grid.',
      'f.framing.t': 'Framing memory',
      'f.framing.d': 'Every photo remembers the zoom and offset you set. Later applications reuse that composition instead of the system centre-crop.',
      'f.live.t': 'Live Photos',
      'f.live.d': 'Motion photos (JPEG with an embedded clip) play inline and loop, with the clock and every control still visible.',
      'f.gyro.t': 'Gyroscope wallpaper',
      'f.gyro.d': 'Up to six photos dissolve slowly into each other as you tilt, drawn by a real WallpaperService at 60 fps.',
      'f.privacy.t': 'Offline first · Private',
      'f.privacy.d': 'No account, no analytics, no network calls. The only online feature is WebDAV sync — to your own server.',

      'shots.eyebrow': 'Interface', 'shots.title': 'Quiet, with details',
      'shots.lead': 'Scroll down: one screen per scroll.',
      'story.home.t': 'Home carousel',
      'story.home.d': 'One centred card with its neighbours peeking, snapping on release. The current card shows lock, home and the next thumbnail.',
      'story.preview.t': 'Preview & framing memory',
      'story.preview.d': 'Pinch and drag to frame the photo; the position is remembered and reused every time that photo is applied.',
      'story.albums.t': 'Albums and all photos',
      'story.albums.d': 'Favourites and custom albums with a four-up cover. The All photos grid supports multi-select, filters, sorting and moving.',
      'story.rules.t': 'Rules centre',
      'story.rules.d': 'The active rule and the rest at a glance, with a corner switch. The editor supports eight triggers and per-screen ordering.',
      'story.settings.t': 'Settings & permissions',
      'story.settings.d': 'Backup and restore, WebDAV sync, licence, and one page for battery optimisation and exact alarms.',

      'rules.eyebrow': 'Automation', 'rules.title': 'Eight ways to trigger a change',
      'rules.lead': 'Every trigger goes through one execution path: dedupe by slot, and advance the cursor only on success.',
      'r.interval.t': 'Interval', 'r.interval.d': 'Every N minutes or hours',
      'r.daily.t': 'Daily / weekdays', 'r.daily.d': 'A chosen time, every day or on selected days',
      'r.screen.t': 'Screen off', 'r.screen.d': 'Changes silently when the screen turns off, ready when you light it up',
      'r.wifi.t': 'Wi-Fi', 'r.wifi.d': 'Changes when you connect to a chosen network',
      'r.sun.t': 'Sunrise / sunset', 'r.sun.d': 'At local sunrise or sunset from your coordinates',
      'r.gyro.t': 'Gyroscope wallpaper', 'r.gyro.d': 'Dissolves through up to six photos as you tilt',
      'rules.note': 'Lock and home screens keep independent lists; in sequence mode the n-th lock photo pairs with the n-th home photo. Play modes: sequence, random, shuffle.',

      'dl.eyebrow': 'Install', 'dl.title': 'Download WallFlow',
      'dl.lead': 'Android 8.0 and above. Enable “Ignore battery optimisation” and “Exact alarms” in the permissions page for reliable background switching.',
      'dl.version': 'WallFlow v1.0.6', 'dl.meta': 'Android 8.0+ · 83 MB · Fully offline',
      'dl.download': 'Download APK',
      'dl.hint': 'The button downloads the APK directly from the matching source: Gitee for Chinese, GitHub for English.',
      'dl.site': 'Website',

      'about.title': 'WallFlow',
      'about.d': 'An offline-first Android wallpaper app, written in React Native and Kotlin. No account, no ads, no tracking.',
      'about.contact': 'Contact',
      'footer.note': 'Proprietary. All rights reserved. Bundled demo wallpapers are for local testing only. Wallpapers from Pexels.',

      title: 'WallFlow · Your wallpaper, on autopilot',
      desc: 'WallFlow is an offline-first Android wallpaper manager: automated rotation rules, albums, framing memory, Live Photos and a gyroscope parallax live wallpaper.',
    },
  };

  var STORAGE_KEY = 'wallflow-site-lang';

  function getInitialLang() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch (e) { /* ignore */ }
    return 'zh';
  }

  var lang = getInitialLang();

  function applyLang(next) {
    lang = next;
    var dict = I18N[lang];

    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title = dict.title;

    var meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute('content', dict.desc);

    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var key = el.getAttribute('data-i18n');
      if (dict[key] !== undefined) el.innerHTML = dict[key];
    });

    var label = document.getElementById('langLabel');
    if (label) label.textContent = lang === 'zh' ? 'EN' : '中文';

    var url = LINKS[lang];
    ['heroDownload', 'topDownload', 'mainDownload'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.setAttribute('href', url);
    });

    try { localStorage.setItem(STORAGE_KEY, lang); } catch (e) { /* ignore */ }
  }

  var toggle = document.getElementById('langToggle');
  if (toggle) {
    toggle.addEventListener('click', function () {
      applyLang(lang === 'zh' ? 'en' : 'zh');
    });
  }

  applyLang(lang);

  /* ---------------------------------------------------------------- header */
  var header = document.getElementById('header');
  var onScroll = function () {
    if (!header) return;
    header.classList.toggle('scrolled', window.scrollY > 8);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ---------------------------------------------------------------- reveal */
  var revealEls = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('in');
          io.unobserve(entry.target);
        });
      },
      { rootMargin: '0px 0px -10% 0px', threshold: 0.1 }
    );
    revealEls.forEach(function (el) { io.observe(el); });
    document.querySelectorAll('.grid-3 .card').forEach(function (el, i) {
      el.style.setProperty('--d', (i % 3) * 80 + 'ms');
    });
    document.querySelectorAll('.rules-list .rule-row').forEach(function (el, i) {
      el.style.setProperty('--d', (i % 2) * 60 + 'ms');
    });
  } else {
    revealEls.forEach(function (el) { el.classList.add('in'); });
  }

  /* ------------------------------------------------- hero device parallax */
  var device = document.getElementById('heroDevice');
  if (device) {
    var phone = device.querySelector('.phone');
    var base = 'perspective(1500px) rotateY(-8deg) rotateX(2deg)';

    var applyParallax = function () {
      if (!phone) return;
      var rect = device.getBoundingClientRect();
      var center = rect.top + rect.height / 2;
      var ratio = (window.innerHeight / 2 - center) / (window.innerHeight / 2);
      var clamped = Math.max(-1, Math.min(1, ratio));
      phone.style.transform =
        'perspective(1500px) rotateY(' + (-8 + clamped * 2).toFixed(2) + 'deg) rotateX(' +
        (2 + clamped * 2.4).toFixed(2) + 'deg) translateY(' + (clamped * 12).toFixed(1) + 'px)';
    };

    var rafPending = false;
    window.addEventListener(
      'scroll',
      function () {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(function () {
          applyParallax();
          rafPending = false;
        });
      },
      { passive: true }
    );
    applyParallax();

    device.addEventListener('pointermove', function (event) {
      if (window.innerWidth < 980 || !phone) return;
      var rect = device.getBoundingClientRect();
      var dx = (event.clientX - (rect.left + rect.width / 2)) / rect.width;
      var dy = (event.clientY - (rect.top + rect.height / 2)) / rect.height;
      phone.style.transform =
        'perspective(1500px) rotateY(' + (-8 + dx * 5).toFixed(2) + 'deg) rotateX(' + (2 - dy * 4).toFixed(2) + 'deg)';
    });
    device.addEventListener('pointerleave', function () {
      if (phone) phone.style.transform = base;
    });
  }

  /* ------------------------------------------------ card spotlight + tilt */
  document.querySelectorAll('.card, .rule-row').forEach(function (card) {
    card.addEventListener('pointermove', function (event) {
      var rect = card.getBoundingClientRect();
      card.style.setProperty('--mx', event.clientX - rect.left + 'px');
      card.style.setProperty('--my', event.clientY - rect.top + 'px');
    });
  });

  /* --------------------------------------------------- story phone tilt-in */
  document.querySelectorAll('.story-row').forEach(function (row) {
    var phone = row.querySelector('.story-phone .phone');
    if (!phone) return;
    row.addEventListener('pointermove', function (event) {
      var rect = row.getBoundingClientRect();
      var dx = (event.clientX - (rect.left + rect.width / 2)) / rect.width;
      phone.style.transform = 'translateY(-6px) rotate(' + (dx * 2).toFixed(2) + 'deg)';
    });
    row.addEventListener('pointerleave', function () {
      phone.style.transform = '';
    });
  });
})();
