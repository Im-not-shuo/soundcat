package org.soundcat.capture;

/** A successful setPreferredDevice call is not proof that the requested route is active. */
final class RouteCheck {
    private final int wantedId;
    private boolean confirmed;
    private boolean retried;
    RouteCheck(int wantedId) { this.wantedId = wantedId; }
    boolean retryAfterStart(Integer actualId) {
        if (wantedId == 0 || confirmed || retried || (actualId != null && actualId == wantedId)) return false;
        retried = true;
        return true;
    }
    String failure(Integer actualId, long elapsedMs) {
        if (actualId != null && (wantedId == 0 || actualId == wantedId)) {
            confirmed = true;
            return null;
        }
        if (!confirmed && elapsedMs < 2000) return null;
        return actualId == null ? "系统未报告实际录音设备，已停止。" :
                "实际录音设备与所选设备不一致，已停止；未继续使用内置麦克风。";
    }
    boolean confirmed() { return confirmed; }
}
