@echo off
chcp 65001 >nul
set ADB=C:\Users\22231\AppData\Local\Android\Sdk\platform-tools\adb.exe
cd /d D:\vibe_coding\wallflow\reactnative

echo [1/4] 检查设备...
"%ADB%" devices
"%ADB%" wait-for-device

echo [2/4] 端口转发 (Metro 8081)...
"%ADB%" reverse tcp:8081 tcp:8081

echo [3/4] 安装 debug 包（首次大约 1 分钟，之后只在原生改动时才需要重装）...
if exist "android\app\build\outputs\apk\debug\app-debug.apk" (
  "%ADB%" install -r "android\app\build\outputs\apk\debug\app-debug.apk"
) else (
  echo 没有 debug 包，正在构建...
  cd android
  call gradlew.bat assembleDebug
  cd ..
  "%ADB%" install -r "android\app\build\outputs\apk\debug\app-debug.apk"
)

echo [4/4] 启动应用...
"%ADB%" shell am start -n com.wallflow/.MainActivity

echo.
echo ============================================
echo  现在改 JS 代码保存即可，手机会自动刷新
echo  Metro 需要保持运行（另开窗口：npm start）
echo ============================================
pause
