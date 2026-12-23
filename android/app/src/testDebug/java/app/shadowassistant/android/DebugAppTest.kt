package app.shadowassistant.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DebugAppTest {
    /** The debug build is its own app and is never updated from the releases. */
    @Test
    fun debugBuildIsNotTheReleaseApp() {
        assertEquals("${UpdateRules.RELEASE_PACKAGE}.debug", BuildConfig.APPLICATION_ID)
        val e = assertThrows(UpdateRules.UpdateException::class.java) { UpdateRules.checkUpdatable(BuildConfig.APPLICATION_ID) }
        assertEquals(UpdateRules.Failure.WRONG_PACKAGE, e.failure)
    }
}
