package org.soundcat.capture;

import org.junit.Test;
import static org.junit.Assert.*;

public class SignalAnalysisTest {
    @Test public void silenceHasFiniteFloorAndCountsFrames() {
        SignalAnalysis analysis = new SignalAnalysis(2);
        analysis.push(new short[96000], 96000);
        SignalAnalysis.Frame frame = analysis.snapshot(48000);
        assertEquals(48000, frame.frames);
        assertEquals(1, frame.zeroSeconds, 1e-10);
        for (float[] channel : frame.bins) for (float db : channel) assertEquals(-120, db, 0);
        assertEquals(-120, frame.rmsDb[0], 0);
    }

    @Test public void stereoSeparatesChannelsEvenAcrossSplitReadsAndRingWrap() {
        int n = SignalAnalysis.FFT_SIZE, rate = 48000;
        short[] stereo = new short[n * 6];
        for (int i = 0; i < stereo.length / 2; i++) {
            stereo[2 * i] = (short) Math.round(16384 * Math.sin(2 * Math.PI * 64 * i / n));
            stereo[2 * i + 1] = (short) Math.round(8192 * Math.sin(2 * Math.PI * 256 * i / n));
        }
        SignalAnalysis analysis = new SignalAnalysis(2);
        for (int offset = 0; offset < stereo.length;) {
            int length = Math.min(177, stereo.length - offset);
            short[] part = new short[length]; System.arraycopy(stereo, offset, part, 0, length);
            analysis.push(part, length); offset += length;
        }
        SignalAnalysis.Frame frame = analysis.snapshot(rate);
        assertEquals(1500, frame.peakHz[0], 1e-10);
        assertEquals(6000, frame.peakHz[1], 1e-10);
        assertEquals(-6.02, frame.bins[0][64], 0.03);
        assertEquals(-12.04, frame.bins[1][256], 0.03);
        assertEquals(-9.03, frame.rmsDb[0], 0.03);
        assertEquals(-15.05, frame.rmsDb[1], 0.03);
        assertTrue(frame.bins[0][256] < -90);
        assertTrue(frame.bins[1][64] < -90);
        assertEquals(n * 3, frame.frames);
    }

    @Test public void frequencyAxisUsesCaptureRateAndClippingCountsBothSigns() {
        int n = SignalAnalysis.FFT_SIZE;
        short[] tone = new short[n];
        for (int i = 0; i < n; i++) tone[i] = (short) (10000 * Math.sin(2 * Math.PI * 100 * i / n));
        SignalAnalysis analysis = new SignalAnalysis(1); analysis.push(tone, n);
        assertEquals(100 * 44100.0 / n, analysis.snapshot(44100).peakHz[0], 1e-10);
        analysis.push(new short[]{Short.MIN_VALUE, Short.MAX_VALUE, 0}, 3);
        assertEquals(2, analysis.snapshot(44100).clipped);
    }

    @Test public void rightOnlySignalDoesNotBecomeAllZeroOrLeakIntoLeft() {
        SignalAnalysis analysis = new SignalAnalysis(2);
        short[] stereo = new short[SignalAnalysis.FFT_SIZE * 2];
        for (int i = 1; i < stereo.length; i += 2) stereo[i] = 1000;
        analysis.push(stereo, stereo.length);
        SignalAnalysis.Frame frame = analysis.snapshot(48000);
        assertEquals(-120, frame.rmsDb[0], 0);
        assertTrue(frame.rmsDb[1] > -40);
        assertEquals(0, frame.zeroSeconds, 0);
        assertEquals(SignalAnalysis.FFT_SIZE, frame.frames);
    }
}
