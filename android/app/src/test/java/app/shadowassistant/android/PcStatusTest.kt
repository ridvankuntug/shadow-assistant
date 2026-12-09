package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PcStatusTest {
    @Test
    fun onlyTheFourProtocolStatesAreKept() {
        for (s in listOf("off", "no_session", "full", "dev")) assertEquals(s, PcStatus.parse(s))
        for (s in listOf(null, "", "OFF", "asleep", " full")) assertNull(s, PcStatus.parse(s))
    }

    @Test
    fun theWaitEndsOnlyWhenThePcAnswers() {
        assertTrue(PcStatus.up("full"))
        assertTrue(PcStatus.up("no_session"))
        // dev: the PC service is on the development Core; the Pi cannot tell whether the PC is up.
        for (s in listOf("off", "dev", null, "x")) assertFalse(s, PcStatus.up(s))
    }
}
