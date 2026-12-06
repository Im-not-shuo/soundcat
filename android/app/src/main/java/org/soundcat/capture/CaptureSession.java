package org.soundcat.capture;

import android.annotation.SuppressLint;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import java.util.Arrays;
import java.util.Locale;

/** One recorder per session; creation, reads, routing and release all run on its worker. */
final class CaptureSession {
    interface Listener {
        void update(String report, SignalAnalysis.Frame frame, boolean routeConfirmed);
        void stopped(String reason);
    }
    private final AudioManager manager;
    private final AudioDeviceInfo requested;
    private final int source, rate, channels;
    private final String sourceName;
    private final Listener listener;
    private volatile boolean stopping;

    CaptureSession(AudioManager manager, AudioDeviceInfo requested, int source, String sourceName,
                   int rate, int channels, Listener listener) {
        this.manager = manager; this.requested = requested; this.source = source;
        this.sourceName = sourceName; this.rate = rate; this.channels = channels; this.listener = listener;
    }
    void start() { new Thread(this::capture, "soundcat-native-capture").start(); }
    void stop() { stopping = true; }

    // MainActivity requests RECORD_AUDIO before creating a session; revocation is caught below.
    @SuppressLint("MissingPermission")
    private void capture() {
        AudioRecord recorder = null;
        String reason = "采集已停止。";
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
            if (stopping) return;
            int mask = channels == 1 ? AudioFormat.CHANNEL_IN_MONO : AudioFormat.CHANNEL_IN_STEREO;
            int minimum = AudioRecord.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException("此采样率或声道组合不受支持，请停止后修改设置。");
            recorder = new AudioRecord.Builder().setAudioSource(source)
                    .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(rate).setChannelMask(mask).build())
                    .setBufferSizeInBytes(Math.max(minimum * 2, 8192 * channels)).build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED)
                throw new IllegalStateException("无法初始化原生录音设备。");
            if (requested != null && !recorder.setPreferredDevice(requested))
                throw new IllegalStateException("系统拒绝指定的输入设备，已停止。");
            // Do not create audio effect objects in this baseline probe. A disabled
            // app effect does not prove that the system or hardware path is unprocessed.
            String routing = requested == null ? "未指定设备，使用系统默认输入" : "启动前指定设备：请求已接受";
            if (stopping) return;
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING)
                throw new IllegalStateException("录音未启动，请检查麦克风权限或其他录音应用。");
            SignalAnalysis analysis = new SignalAnalysis(channels);
            RouteCheck route = new RouteCheck(requested == null ? 0 : requested.getId());
            short[] buffer = new short[2048 * channels];
            long started = SystemClock.elapsedRealtime(), lastData = started, lastUpdate = 0;
            while (!stopping) {
                int count = recorder.read(buffer, 0, buffer.length, AudioRecord.READ_NON_BLOCKING);
                if (count < 0) throw new IllegalStateException("读取 PCM 失败（" + count + "），请重新连接设备。");
                long now = SystemClock.elapsedRealtime();
                if (count > 0) { analysis.push(buffer, count); lastData = now; }
                if (now - lastUpdate >= 100) {
                    AudioDeviceInfo actual = recorder.getRoutedDevice();
                    String retryFailure = null;
                    if (route.retryAfterStart(actual == null ? null : actual.getId())) {
                        routing += "\n启动后初始路由：" + (actual == null ? "未报告" : deviceName(actual));
                        // AOSP AudioRecord::setInputDevice is a no-op for the same
                        // selected ID, even when the actual route is different.
                        // Clear that preference before retrying; never accept the
                        // temporary default route as a successful USB selection.
                        boolean cleared = recorder.setPreferredDevice(null);
                        routing += "\n清除旧设备首选：" + (cleared ? "请求已接受" : "请求被拒绝");
                        boolean accepted = cleared && recorder.setPreferredDevice(requested);
                        routing += "\n重新指定目标设备：" + (accepted ? "请求已接受，仍需验证实际路由" : "未完成，停止采集");
                        if (!accepted) retryFailure = "系统拒绝启动后的设备切换，已停止。";
                        actual = recorder.getRoutedDevice();
                    }
                    String failure = route.failure(actual == null ? null : actual.getId(), now - started);
                    if (retryFailure != null) failure = retryFailure;
                    SignalAnalysis.Frame frame = analysis.snapshot(recorder.getSampleRate());
                    String report = report(recorder, actual, routing, route.confirmed(), frame);
                    listener.update(report, frame, failure == null && route.confirmed());
                    if (failure != null) throw new IllegalStateException(failure);
                    lastUpdate = now;
                }
                if (now - lastData >= 3000)
                    throw new IllegalStateException("录音已启动，但连续 3 秒未读到 PCM 数据，已停止。");
                if (count == 0) Thread.sleep(10);
            }
        } catch (Exception error) {
            reason = "采集失败：" + (error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage());
        } finally {
            if (recorder != null) {
                try { recorder.stop(); } catch (IllegalStateException ignored) { }
                recorder.release();
            }
            listener.stopped(reason);
        }
    }

    private String report(AudioRecord recorder, AudioDeviceInfo actual, String routing,
                          boolean confirmed, SignalAnalysis.Frame frame) {
        String state = actual == null ? "等待系统报告实际设备" :
                requested != null && requested.getId() != actual.getId() ? "不匹配：系统没有使用所选设备" :
                confirmed ? "系统报告路由匹配；请用外接信号验证物理来源" : "等待路由确认";
        String config = "系统静音状态：此 Android 版本不提供查询";
        if (Build.VERSION.SDK_INT >= 29) {
            AudioRecordingConfiguration active = recorder.getActiveRecordingConfiguration();
            if (active == null) config = "系统录音配置：暂未报告";
            else {
                AudioFormat format = active.getFormat();
                AudioDeviceInfo configDevice = active.getAudioDevice();
                config = "系统静音：" + (active.isClientSilenced() ? "是（检查其他录音应用或系统隐私开关）" : "否") +
                        "\n录音配置报告设备：" + (configDevice == null ? "未报告" : deviceName(configDevice)) +
                        "\n设备侧格式：" + format.getSampleRate() + " Hz / " + format.getChannelCount() + " 声道";
            }
        }
        String rawSupport = manager.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED);
        StringBuilder out = new StringBuilder();
        out.append("手机：").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
                .append(" · Android ").append(Build.VERSION.RELEASE).append(" / API ").append(Build.VERSION.SDK_INT)
                .append("\n选择输入：").append(deviceName(requested))
                .append("\n实际输入：").append(actual == null ? "未报告" : deviceName(actual))
                .append("\n路由状态：").append(state)
                .append('\n').append(routing)
                .append("\n录音源：").append(sourceName).append(" · 系统音频模式：").append(manager.getMode())
                .append("\n录音源编号：请求 ").append(source).append(" / AudioRecord ").append(recorder.getAudioSource())
                .append("\n原始采集支持：").append("true".equals(rawSupport) ? "是" : "false".equals(rawSupport) ? "否" : "未报告")
                .append("（不支持时 UNPROCESSED 可能按 DEFAULT 处理）")
                .append("\n请求格式：").append(rate).append(" Hz / ").append(channels).append(" 声道 / PCM16")
                .append("\n应用采集格式：").append(recorder.getSampleRate()).append(" Hz / ").append(recorder.getChannelCount()).append(" 声道")
                .append('\n').append(config)
                .append("\n应用音效：未创建回声消除、降噪或自动增益对象；系统处理状态未确认")
                .append("\n已读 PCM：").append(frame.frames).append(" 帧 · 满幅样本：").append(frame.clipped);
        if (requested != null) out.append("\n所选设备枚举能力：采样率 ").append(Arrays.toString(requested.getSampleRates()))
                .append(" · 声道数 ").append(Arrays.toString(requested.getChannelCounts()));
        for (int i = 0; i < channels; i++) {
            out.append(String.format(Locale.ROOT, "\n%s：RMS %.1f dBFS · 峰值 %.1f dBFS · 频谱峰 %.0f Hz",
                    channels == 1 ? "单声道" : i == 0 ? "左声道" : "右声道", frame.rmsDb[i], frame.peakDb[i], frame.peakHz[i]));
        }
        if (frame.zeroSeconds >= 1) out.append(String.format(Locale.ROOT,
                "\n注意：连续 %.1f 秒 PCM 全为零，尚未收到有效波形。", frame.zeroSeconds));
        return out.toString();
    }

    static String deviceName(AudioDeviceInfo device) {
        if (device == null) return "系统默认（用于对照）";
        String type;
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_USB_DEVICE: type = "USB 设备"; break;
            case AudioDeviceInfo.TYPE_USB_HEADSET: type = "USB 耳机"; break;
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: type = "USB 附件"; break;
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: type = "内置麦克风"; break;
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: type = "有线耳机"; break;
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: type = "蓝牙通话"; break;
            default: type = "类型 " + device.getType();
        }
        return device.getProductName() + " · " + type + " · ID " + device.getId();
    }

    static boolean isUsb(AudioDeviceInfo device) {
        return device.getType() == AudioDeviceInfo.TYPE_USB_DEVICE ||
                device.getType() == AudioDeviceInfo.TYPE_USB_HEADSET || device.getType() == AudioDeviceInfo.TYPE_USB_ACCESSORY;
    }
}
