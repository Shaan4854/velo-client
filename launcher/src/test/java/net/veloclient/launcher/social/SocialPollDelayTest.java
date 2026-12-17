package net.veloclient.launcher.social;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class SocialPollDelayTest {
    @Test void honorsCadenceWithoutAddingDelayToACompletedLongPoll() {
        assertEquals(30_000, LauncherSocial.socialPollDelay(0, 0, false));
        assertEquals(5_000, LauncherSocial.socialPollDelay(8_000, 3_000, false));
        assertEquals(0, LauncherSocial.socialPollDelay(30_000, 35_000, false));
        assertEquals(2_000, LauncherSocial.socialPollDelay(1, 0, false));
        assertEquals(60_000, LauncherSocial.socialPollDelay(Long.MAX_VALUE, 0, false));
    }

    @Test void resetCannotCreateATightStateReloadLoop() {
        assertEquals(8_000, LauncherSocial.socialPollDelay(1, 30_000, true));
        assertEquals(30_000, LauncherSocial.socialPollDelay(0, 0, true));
    }
}
