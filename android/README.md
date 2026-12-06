# Android 原生采集测试

用于排查浏览器选择 USB 输入后仍录到内置麦克风的问题。应用直接使用 Android `AudioRecord`，不经过 WebView 或 `getUserMedia`。这是独立的采集验证程序；目前不包含 Soundcat 文件传输，也不代表已解决 vivo X90 的实际路由问题。需先在手机确认 USB 波形正确，再将这条采集链路接入现有解码程序。

## 安装与验证

需要 Android 8.0 或更高版本。构建产物是 `app/build/outputs/apk/debug/app-debug.apk`，安装后的名称为 **Soundcat 采集测试**。仅申请麦克风权限，没有联网权限，不保存录音，不回放输入；“复制诊断结果”仅复制文字。

1. 退出 Spectroid、浏览器监听及其他录音应用，接入 USB 声卡，打开本应用并允许录音。
2. 在输入列表中明确选择 USB 设备。初次打开且已连接 USB 时优先选中 USB；以后刷新会保留选择，断开的设备会标注，不能悄悄改用其他输入。
3. 先用页面默认的 `VOICE_COMMUNICATION`、48000 Hz、单声道，点击“开始采集”。这是针对 vivo X90 上 Spectroid 仅在语音通信源下频谱正确的反馈设置的默认值，尚需在本应用核对。检查 **实际输入** 是否为对应 USB 类型和设备 ID。若初始化不支持当前组合，可停止后改为 44100 Hz 或立体声再试。
4. 让对端输出一段已知频率信号（例如 3 kHz）。核对频谱峰值，再停止对端信号、轻敲或对手机麦克风讲话作对照。系统报告路由匹配仍需这个物理来源验证。
5. `UNPROCESSED`、`DEFAULT` 和 `VOICE_RECOGNITION` 仍保留用于其他设备对照；在上述 vivo X90 上，这三种源已反馈为内置麦克风，不必重复尝试。若声卡只在另一声道输入，选择立体声，查看左右声道各自的电平和频谱，避免混音或选错声道掩盖信号。
6. 点击“复制诊断结果”，保留有信号和无信号时的结果。结果包含请求设备、实际路由、启动后重选结果、录音配置报告的设备、设备枚举能力、录音源、采样率、系统静音、PCM 帧数、全零持续时间和各声道电平。

指定设备请求被拒绝时停止；启动后实际设备未匹配时，再指定所选设备一次，以对照启动前后设备选择是否生效，不延长原来的 2 秒启动等待。仍不匹配或未报告则停止；已确认的指定路由变化后立即停止，不重试。USB 拔出后也停止。默认输入仅供对照，允许系统选择设备，不算 USB 已确认。

0.2.0 不再主动创建回声消除、降噪、自动增益音效对象，以减少测试应用对录音路径的干预。未创建应用音效不等于系统或硬件没有处理音频，诊断会明确标注未确认。这个调整和启动后的重选仍需真机验证，不能据此宣称 USB 问题已修复。

0.2.1 修正启动后的重选：先清除旧首选项，再重新指定所选设备，避免重复传入相同 ID 被跳过。清除或重选被拒绝时停止，临时默认路由不会视为 USB 验证成功。依据是 [AOSP `AudioRecord::setInputDevice` 的相同 ID 检查](https://android.googlesource.com/platform/frameworks/av/+/1b80a837079e1831d3f8256f4c01b3b9425b561a/media/libaudioclient/AudioRecord.cpp)；仍不能保证厂商系统最终遵循所选设备。

0.3.0 新增并默认选择 `VOICE_COMMUNICATION`（原生录音源编号 7），诊断同时记录请求的编号与 `AudioRecord` 报告的编号。它只选择录音源，不修改全局音频模式或主动创建音效对象。Android 可能为这个源启用回声消除、增益等语音处理，因此 USB 路由及频谱通过后，仍需另行验证 Soundcat 数据解码和误码率，不能直接视为传输已修复。参见 [Android 语音通信录音源说明](https://developer.android.com/reference/android/media/MediaRecorder.AudioSource#VOICE_COMMUNICATION)。

应用区分“连续 3 秒没有读到 PCM”（停止并报错）和“读到了 PCM，但样本全部为零”（继续显示全零时长和系统静音状态）。诊断不把环境安静、音效接口不可用或系统未报告状态误称为采集正常。Android 10 以下无法查询系统对当前客户端的静音状态。

采集期间保持屏幕常亮；切换到后台、旋转导致 Activity 重建或退出时停止并释放录音。回到前台需手动重新开始。这里只验证前台采集，不实现后台传输。

## 构建

用 Android Studio 打开本目录，或准备 JDK 17、Android SDK Platform 35 和 Build Tools 35.0.0，设置 `ANDROID_HOME`（或本目录 `local.properties` 的 `sdk.dir`），运行：

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

Windows 使用 `gradlew.bat`。Gradle Wrapper 固定为 8.11.1，Android Gradle Plugin 固定为 8.9.2。首次构建需要下载依赖。APK 使用本地调试密钥签名，不包含私钥文件；来自不同构建机器的同包名测试 APK 可能需要卸载旧版后安装。

如果已连接启用 USB 调试的手机，可执行：

```sh
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## 实现与验证边界

- `CaptureSession` 在独立线程管理录音、读 PCM、选择设备及释放资源。请求设备后使用 `getRoutedDevice()` 检查实际路由，不以 `setPreferredDevice()` 返回成功作为验证结果；另外显示活动录音配置中的设备，便于交叉核对。
- `SignalAnalysis` 对每个声道单独做 2048 点 Hann 窗 FFT，按实际应用采集采样率标注频率。显示最近窗口 RMS、峰值、累计满幅样本，左右声道不混合。界面每秒最多更新约 10 次。
- 单元测试覆盖频率刻度、幅度校准、分段立体声输入、环形缓冲回绕、单侧信号、全零及满幅计数，以及路由等待、一次重选、不延长超时、误路由和确认后的路由丢失。
- 本程序走 Android 系统音频框架，没有实现独立 USB Audio 驱动。原生指定设备也不保证厂商驱动一定遵循，因此必须查看实际路由并在真机验证。

Android 官方文档说明：[音频路由的首选设备与实际设备](https://developer.android.com/reference/android/media/AudioRouting)、[原始采集不受支持时可能按默认源处理](https://developer.android.com/reference/android/media/MediaRecorder.AudioSource#UNPROCESSED)、[多个应用同时录音时的系统静音规则](https://developer.android.com/media/platform/sharing-audio-input)。
