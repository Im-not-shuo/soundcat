package org.soundcat.capture;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;
import java.util.ArrayList;
import java.util.List;

public final class MainActivity extends Activity {
    private static final int RECORD_PERMISSION = 10;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final List<DeviceChoice> choices = new ArrayList<>();
    private AudioManager manager;
    private Spinner devices, sources, rates, channels;
    private Button start, stop, refresh;
    private TextView status, details;
    private SpectrumView spectrum;
    private CaptureSession session;
    private boolean foreground, permissionPending, initializedDevices;
    private String lastReport = "尚未开始采集。";
    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { refreshDevices(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            DeviceChoice selected = selectedDevice();
            if (session != null && selected != null && selected.id != 0) {
                for (AudioDeviceInfo device : removed) if (device.getId() == selected.id) {
                    status.setText("所选设备已断开，正在停止采集。"); stopCapture(); break;
                }
            }
            refreshDevices();
        }
    };

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        manager = (AudioManager) getSystemService(AUDIO_SERVICE);
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this); body.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(18); body.setPadding(pad, pad, pad, pad);
        scroll.addView(body);
        // targetSdk 35 uses edge-to-edge. Keep controls clear of system bars and cutouts.
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        setContentView(scroll);
        text(body, "Soundcat 原生采集测试", 24);
        text(body, "验证安卓是否真正接通 USB 输入。使用原生录音；本测试不播放声音、不传输文件，也不保存录音。", 15);
        text(body, "先退出其他录音应用，再连接 USB 设备。开始后向 USB 输入信号，并轻敲手机麦克风作对照。", 15);
        text(body, "音频输入设备", 16);
        devices = new Spinner(this); body.addView(devices);
        refresh = button(body, "刷新输入设备", this::refreshDevices);
        text(body, "录音源（没有信号时，停止后逐项对照）", 16);
        sources = spinner(body, new String[]{"VOICE_COMMUNICATION · 语音通信", "UNPROCESSED · 原始采集", "DEFAULT · 系统默认", "VOICE_RECOGNITION · 语音识别"});
        text(body, "语音通信源用于对照 Spectroid。系统可能处理音频，频谱正常后仍需验证数据解码。", 14);
        text(body, "采样率", 16);
        rates = spinner(body, new String[]{"48000 Hz", "44100 Hz"});
        text(body, "声道", 16);
        channels = spinner(body, new String[]{"单声道", "立体声（分别显示左右声道）"});
        LinearLayout buttons = new LinearLayout(this); body.addView(buttons);
        start = button(buttons, "开始采集", this::requestStart);
        stop = button(buttons, "停止", this::stopCapture);
        status = text(body, "尚未开始采集。", 16);
        spectrum = new SpectrumView(this); body.addView(spectrum, new LinearLayout.LayoutParams(-1, dp(225)));
        text(body, "系统路由与输入诊断", 18);
        details = text(body, lastReport, 13); details.setTextIsSelectable(true);
        button(body, "复制诊断结果", () -> {
            ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            clipboard.setPrimaryClip(ClipData.newPlainText("Soundcat 采集诊断", "Soundcat 采集测试 0.3.0\n" +
                    status.getText() + "\n" + lastReport));
            Toast.makeText(this, "诊断结果已复制", Toast.LENGTH_SHORT).show();
        });
        refreshDevices(); renderControls();
        manager.registerAudioDeviceCallback(deviceCallback, main);
    }

    private void refreshDevices() {
        if (devices == null) return;
        DeviceChoice previous = selectedDevice();
        choices.clear(); choices.add(new DeviceChoice(0, "系统默认（用于对照）"));
        int selectedIndex = 0, firstUsb = -1;
        boolean foundPrevious = previous == null || previous.id == 0;
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (firstUsb < 0 && CaptureSession.isUsb(device)) firstUsb = choices.size();
            if (previous != null && device.getId() == previous.id) { selectedIndex = choices.size(); foundPrevious = true; }
            choices.add(new DeviceChoice(device.getId(), CaptureSession.deviceName(device)));
        }
        if (!foundPrevious) {
            selectedIndex = choices.size();
            choices.add(new DeviceChoice(previous.id, previous.name, true));
        }
        if (!initializedDevices && firstUsb >= 0) selectedIndex = firstUsb;
        initializedDevices = true;
        ArrayAdapter<DeviceChoice> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, new ArrayList<>(choices));
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        devices.setAdapter(adapter); devices.setSelection(selectedIndex);
    }

    private DeviceChoice selectedDevice() {
        return devices == null ? null : (DeviceChoice) devices.getSelectedItem();
    }

    private void requestStart() {
        if (session != null || !foreground) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionPending = true; renderControls();
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, RECORD_PERMISSION);
            return;
        }
        startCapture();
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (request != RECORD_PERMISSION) return;
        permissionPending = false; renderControls();
        if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) {
            if (foreground) startCapture();
            else status.setText("已授权，请回到应用后点击开始采集。");
        } else status.setText("未获得麦克风权限，请在系统设置中允许本应用录音后重试。");
    }

    private void startCapture() {
        if (session != null || !foreground) return;
        DeviceChoice selected = selectedDevice();
        if (selected == null) return;
        AudioDeviceInfo requested = null;
        if (selected.id != 0) {
            for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_INPUTS))
                if (device.getId() == selected.id) requested = device;
            if (requested == null) { status.setText("所选设备已断开，请重新选择输入。"); return; }
        }
        int[] sourceIds = {MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.UNPROCESSED,
                MediaRecorder.AudioSource.DEFAULT, MediaRecorder.AudioSource.VOICE_RECOGNITION};
        String sourceName = sources.getSelectedItem().toString();
        int rate = rates.getSelectedItemPosition() == 0 ? 48000 : 44100;
        int count = channels.getSelectedItemPosition() + 1;
        lastReport = "选择输入：" + CaptureSession.deviceName(requested) + "\n录音源：" + sourceName +
                "\n请求格式：" + rate + " Hz / " + count + " 声道";
        details.setText(lastReport); spectrum.setFrame(null);
        status.setTextColor(Color.DKGRAY); status.setText("正在启动原生采集，等待系统路由确认……");
        final CaptureSession[] identity = new CaptureSession[1];
        session = new CaptureSession(manager, requested, sourceIds[sources.getSelectedItemPosition()], sourceName,
                rate, count, new CaptureSession.Listener() {
            @Override public void update(String report, SignalAnalysis.Frame frame, boolean matched) {
                main.post(() -> {
                    if (session != identity[0] || isDestroyed()) return;
                    lastReport = report; details.setText(report); spectrum.setFrame(frame);
                    status.setTextColor(matched ? Color.rgb(0, 105, 92) : Color.rgb(160, 55, 25));
                    status.setText(matched ? frame.zeroSeconds >= 1 ? "路由已匹配，但当前 PCM 全为零。" :
                            "采集中：系统报告路由匹配，请核对实际信号。" : "实际路由尚未匹配，正在确认……");
                });
            }
            @Override public void stopped(String reason) {
                main.post(() -> {
                    if (session != identity[0] || isDestroyed()) return;
                    session = null; status.setText(reason + " 下方保留最后一次测量。");
                    status.setTextColor(Color.DKGRAY);
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    renderControls(); refreshDevices();
                });
            }
        });
        identity[0] = session;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        renderControls(); session.start();
    }

    private void stopCapture() {
        if (session != null) { stop.setEnabled(false); session.stop(); }
    }
    private void renderControls() {
        boolean active = session != null || permissionPending;
        start.setEnabled(!active); stop.setEnabled(session != null);
        devices.setEnabled(!active); sources.setEnabled(!active); rates.setEnabled(!active);
        channels.setEnabled(!active); refresh.setEnabled(!active);
    }
    @Override protected void onStart() { super.onStart(); foreground = true; }
    @Override protected void onStop() {
        foreground = false; stopCapture();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        super.onStop();
    }
    @Override protected void onDestroy() {
        stopCapture(); manager.unregisterAudioDeviceCallback(deviceCallback);
        main.removeCallbacksAndMessages(null); super.onDestroy();
    }
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private TextView text(LinearLayout parent, String content, int size) {
        TextView view = new TextView(this); view.setText(content); view.setTextSize(size);
        view.setTextColor(Color.rgb(25, 45, 50)); view.setPadding(0, dp(8), 0, dp(6)); parent.addView(view); return view;
    }
    private Spinner spinner(LinearLayout parent, String[] items) {
        Spinner view = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, items);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        view.setAdapter(adapter); parent.addView(view); return view;
    }
    private Button button(LinearLayout parent, String title, Runnable action) {
        Button view = new Button(this); view.setText(title); view.setOnClickListener(v -> action.run()); parent.addView(view); return view;
    }
    private static final class DeviceChoice {
        final int id; final String name; final boolean missing;
        DeviceChoice(int id, String name) { this(id, name, false); }
        DeviceChoice(int id, String name, boolean missing) { this.id = id; this.name = name; this.missing = missing; }
        @Override public String toString() { return name + (missing ? "（已断开）" : ""); }
    }
}
