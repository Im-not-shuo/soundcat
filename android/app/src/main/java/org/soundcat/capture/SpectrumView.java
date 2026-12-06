package org.soundcat.capture;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.view.View;
import java.util.Locale;

final class SpectrumView extends View {
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path = new Path();
    private SignalAnalysis.Frame frame;
    SpectrumView(Context context) { super(context); setContentDescription("原生输入频谱，横轴频率，纵轴 dBFS"); }
    void setFrame(SignalAnalysis.Frame value) { frame = value; invalidate(); }
    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float density = getResources().getDisplayMetrics().density;
        float left = 40 * density, top = 25 * density, width = getWidth() - left - 14 * density;
        float height = getHeight() - top - 28 * density;
        if (width <= 0 || height <= 0) return;
        canvas.drawColor(Color.rgb(16, 37, 45));
        paint.setTextSize(11 * density); paint.setStrokeWidth(density); paint.setStyle(Paint.Style.FILL);
        for (int db = 0; db >= -120; db -= 30) {
            float y = top - db / 120f * height;
            paint.setColor(Color.rgb(48, 69, 77)); canvas.drawLine(left, y, left + width, y, paint);
            paint.setColor(Color.LTGRAY); paint.setTextAlign(Paint.Align.RIGHT);
            canvas.drawText(Integer.toString(db), left - 5 * density, y + 4 * density, paint);
        }
        float maxHz = frame == null ? 24000 : frame.sampleRate / 2f;
        paint.setTextAlign(Paint.Align.CENTER);
        for (int i = 0; i <= 4; i++) {
            float x = left + width * i / 4;
            canvas.drawText(String.format(Locale.ROOT, "%.0fk", maxHz * i / 4000), x, top + height + 18 * density, paint);
        }
        paint.setTextAlign(Paint.Align.LEFT);
        canvas.drawText("dBFS", left, 16 * density, paint);
        paint.setTextAlign(Paint.Align.RIGHT);
        canvas.drawText(frame == null ? "等待采集" : frame.bins.length == 1 ? "青色：单声道" : "青色：左声道  黄色：右声道",
                left + width, 16 * density, paint);
        if (frame == null) return;
        paint.setStyle(Paint.Style.STROKE); paint.setStrokeWidth(1.5f * density);
        for (int channel = 0; channel < frame.bins.length; channel++) {
            float[] bins = frame.bins[channel];
            paint.setColor(channel == 0 ? Color.rgb(78, 212, 197) : Color.rgb(255, 189, 105));
            path.reset();
            int columns = Math.max(1, (int) width);
            for (int x = 0; x <= columns; x++) {
                int first = Math.min(bins.length - 1, x * bins.length / (columns + 1));
                int end = Math.min(bins.length, Math.max(first + 1, (x + 1) * bins.length / (columns + 1)));
                float db = -120;
                for (int i = first; i < end; i++) db = Math.max(db, bins[i]);
                float y = top + Math.max(0, Math.min(120, -db)) / 120 * height;
                float px = left + width * x / columns;
                if (x == 0) path.moveTo(px, y); else path.lineTo(px, y);
            }
            canvas.drawPath(path, paint);
        }
        paint.setStyle(Paint.Style.FILL);
    }
}
