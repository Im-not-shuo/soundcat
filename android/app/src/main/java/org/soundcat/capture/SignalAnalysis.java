package org.soundcat.capture;

/** PCM diagnostics independent of Android. All state belongs to the capture thread. */
final class SignalAnalysis {
    static final int FFT_SIZE = 2048;
    private final int channels;
    private final double[][] ring;
    private final double[] window = new double[FFT_SIZE];
    private final double windowSum;
    private int cursor, pendingChannel, filled;
    private long sampleCount, zeroRun, clipped;

    SignalAnalysis(int channels) {
        if (channels < 1 || channels > 2) throw new IllegalArgumentException("channels");
        this.channels = channels;
        ring = new double[channels][FFT_SIZE];
        double sum = 0;
        for (int i = 0; i < FFT_SIZE; i++) {
            window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1));
            sum += window[i];
        }
        windowSum = sum;
    }

    void push(short[] samples, int length) {
        for (int i = 0; i < length; i++) {
            short value = samples[i];
            sampleCount++;
            zeroRun = value == 0 ? zeroRun + 1 : 0;
            if (value == Short.MAX_VALUE || value == Short.MIN_VALUE) clipped++;
            ring[pendingChannel][cursor] = value / 32768.0;
            if (++pendingChannel == channels) {
                pendingChannel = 0;
                cursor = (cursor + 1) % FFT_SIZE;
                filled = Math.min(FFT_SIZE, filled + 1);
            }
        }
    }

    Frame snapshot(int sampleRate) {
        float[][] bins = new float[channels][FFT_SIZE / 2 + 1];
        double[] rmsDb = new double[channels], peakDb = new double[channels], peakHz = new double[channels];
        for (int channel = 0; channel < channels; channel++) {
            double[] re = new double[FFT_SIZE], im = new double[FFT_SIZE];
            double square = 0, peak = 0;
            int start = filled == FFT_SIZE ? cursor : 0;
            for (int i = 0; i < filled; i++) {
                double v = ring[channel][(start + i) % FFT_SIZE];
                re[i] = v * window[i];
                square += v * v;
                peak = Math.max(peak, Math.abs(v));
            }
            rmsDb[channel] = db(Math.sqrt(square / Math.max(1, filled)));
            peakDb[channel] = db(peak);
            fft(re, im);
            int maxBin = 0;
            for (int i = 0; i < bins[channel].length; i++) {
                double factor = i == 0 || i == FFT_SIZE / 2 ? 1 : 2;
                bins[channel][i] = (float) db(Math.hypot(re[i], im[i]) * factor / windowSum);
                if (i > 0 && (maxBin == 0 || bins[channel][i] > bins[channel][maxBin])) maxBin = i;
            }
            peakHz[channel] = peak > 0 ? maxBin * (double) sampleRate / FFT_SIZE : 0;
        }
        return new Frame(sampleRate, bins, rmsDb, peakDb, peakHz,
                sampleCount / channels, zeroRun / (double) (sampleRate * channels), clipped);
    }

    static double db(double amplitude) { return 20 * Math.log10(Math.max(1e-6, amplitude)); }

    private static void fft(double[] re, double[] im) {
        int n = re.length;
        for (int i = 1, j = 0; i < n; i++) {
            int bit = n >> 1;
            for (; (j & bit) != 0; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) { double t = re[i]; re[i] = re[j]; re[j] = t; }
        }
        for (int size = 2; size <= n; size <<= 1) {
            double step = -2 * Math.PI / size;
            for (int start = 0; start < n; start += size) {
                for (int j = 0; j < size / 2; j++) {
                    double c = Math.cos(step * j), s = Math.sin(step * j);
                    int a = start + j, b = a + size / 2;
                    double vr = re[b] * c - im[b] * s, vi = re[b] * s + im[b] * c;
                    re[b] = re[a] - vr; im[b] = im[a] - vi;
                    re[a] += vr; im[a] += vi;
                }
            }
        }
    }

    static final class Frame {
        final int sampleRate;
        final float[][] bins;
        final double[] rmsDb, peakDb, peakHz;
        final long frames, clipped;
        final double zeroSeconds;
        Frame(int sampleRate, float[][] bins, double[] rmsDb, double[] peakDb,
              double[] peakHz, long frames, double zeroSeconds, long clipped) {
            this.sampleRate = sampleRate; this.bins = bins; this.rmsDb = rmsDb;
            this.peakDb = peakDb; this.peakHz = peakHz; this.frames = frames;
            this.zeroSeconds = zeroSeconds; this.clipped = clipped;
        }
    }
}
