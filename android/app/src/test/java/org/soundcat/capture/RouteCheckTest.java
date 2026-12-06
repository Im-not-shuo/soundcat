package org.soundcat.capture;

import org.junit.Test;
import static org.junit.Assert.*;

public class RouteCheckTest {
    @Test public void mismatchedStartupGetsOnlyOneLiveRetryWithoutExtendingDeadline() {
        RouteCheck check = new RouteCheck(42);
        assertTrue(check.retryAfterStart(1));
        assertFalse(check.retryAfterStart(1));
        assertFalse(check.retryAfterStart(null));
        assertNull(check.failure(1, 1900));
        assertNotNull(check.failure(1, 2000));
    }
    @Test public void defaultAndAlreadyMatchingRoutesNeverTriggerRetry() {
        assertFalse(new RouteCheck(0).retryAfterStart(null));
        assertFalse(new RouteCheck(0).retryAfterStart(17));
        RouteCheck check = new RouteCheck(42);
        assertFalse(check.retryAfterStart(42));
        assertNull(check.failure(42, 0));
        assertFalse(check.retryAfterStart(17));
        assertNotNull(check.failure(17, 100));
    }
    @Test public void retryMayConfirmUsbButCannotHideLaterRouteLoss() {
        RouteCheck check = new RouteCheck(42);
        assertTrue(check.retryAfterStart(null));
        assertNull(check.failure(42, 100));
        assertTrue(check.confirmed());
        assertFalse(check.retryAfterStart(17));
        assertNotNull(check.failure(17, 500));
    }
    @Test public void routeMaySettleButWrongDeviceMustNotPass() {
        RouteCheck check = new RouteCheck(42);
        assertNull(check.failure(1, 0)); assertFalse(check.confirmed());
        assertNull(check.failure(null, 1900));
        assertNotNull(check.failure(1, 2000));
        assertNotNull(check.failure(null, 2100));
    }
    @Test public void matchingThenUnpluggingStopsImmediately() {
        RouteCheck check = new RouteCheck(42);
        assertNull(check.failure(42, 100)); assertTrue(check.confirmed());
        assertNotNull(check.failure(1, 200));
        assertNotNull(check.failure(null, 300));
    }
    @Test public void defaultStillNeedsAnActualReportedRoute() {
        RouteCheck check = new RouteCheck(0);
        assertNull(check.failure(null, 0)); assertFalse(check.confirmed());
        assertNotNull(check.failure(null, 2000));
        assertNull(check.failure(7, 2100)); assertTrue(check.confirmed());
        assertNull(check.failure(8, 2200));
    }
}
