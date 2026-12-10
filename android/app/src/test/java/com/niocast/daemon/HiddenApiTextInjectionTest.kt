package com.niocast.daemon

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HiddenApiTextInjectionTest {

    @Test
    fun buildSetPrimaryClipArgsSupportsAndroid8ThroughAndroid17Signatures() {
        val fakeClip = Any()

        // Android 8-9: (ClipData, String callingPackage)
        val argsApi28 = HiddenApi.buildSetPrimaryClipArgs(
            arrayOf(Any::class.java, String::class.java),
            fakeClip,
        )
        assertNotNull(argsApi28)
        assertArrayEquals(arrayOf(fakeClip, "com.android.shell"), argsApi28)

        // Android 10-12: (ClipData, String callingPackage, int userId)
        val argsApi30 = HiddenApi.buildSetPrimaryClipArgs(
            arrayOf(Any::class.java, String::class.java, Int::class.javaPrimitiveType!!),
            fakeClip,
        )
        assertNotNull(argsApi30)
        assertArrayEquals(arrayOf(fakeClip, "com.android.shell", 0), argsApi30)

        // Android 13: (ClipData, String callingPackage, String attributionTag, int userId)
        val argsApi33 = HiddenApi.buildSetPrimaryClipArgs(
            arrayOf(
                Any::class.java,
                String::class.java,
                String::class.java,
                Int::class.javaPrimitiveType!!,
            ),
            fakeClip,
        )
        assertNotNull(argsApi33)
        assertArrayEquals(arrayOf(fakeClip, "com.android.shell", null, 0), argsApi33)

        // Android 14-16: (ClipData, String callingPackage, String attributionTag, int userId, int deviceId)
        val argsApi34 = HiddenApi.buildSetPrimaryClipArgs(
            arrayOf(
                Any::class.java,
                String::class.java,
                String::class.java,
                Int::class.javaPrimitiveType!!,
                Int::class.javaPrimitiveType!!,
            ),
            fakeClip,
        )
        assertNotNull(argsApi34)
        assertArrayEquals(arrayOf(fakeClip, "com.android.shell", null, 0, 0), argsApi34)

        // OEM 6-arg variant with trailing boolean
        val argsOem = HiddenApi.buildSetPrimaryClipArgs(
            arrayOf(
                Any::class.java,
                String::class.java,
                String::class.java,
                Int::class.javaPrimitiveType!!,
                Int::class.javaPrimitiveType!!,
                Boolean::class.javaPrimitiveType!!,
            ),
            fakeClip,
        )
        assertNotNull(argsOem)
        assertArrayEquals(arrayOf(fakeClip, "com.android.shell", null, 0, 0, false), argsOem)
    }

    @Test
    fun buildSetPrimaryClipAsPackageArgsPopulatesSourcePackage() {
        val fakeClip = Any()
        val args = HiddenApi.buildSetPrimaryClipAsPackageArgs(
            arrayOf(
                Any::class.java,
                String::class.java,
                String::class.java,
                Int::class.javaPrimitiveType!!,
                String::class.java,
            ),
            fakeClip,
        )
        assertNotNull(args)
        assertArrayEquals(
            arrayOf(fakeClip, "com.android.shell", null, 0, "com.android.shell"),
            args,
        )
    }

    @Test
    fun pureAsciiCheckRejectsChineseAndEmojiWhileAllowingAsciiAndNewlines() {
        assertTrue(HiddenApi.isPureAsciiInjectable("Hello, NIO Cast 123!"))
        assertTrue(HiddenApi.isPureAsciiInjectable("line1\nline2 'quoted' \"test\""))
        assertFalse(HiddenApi.isPureAsciiInjectable(""))
        assertFalse(HiddenApi.isPureAsciiInjectable("你好世界"))
        assertFalse(HiddenApi.isPureAsciiInjectable("hello 中文"))
        assertFalse(HiddenApi.isPureAsciiInjectable("NIO 🚗"))
    }

    @Test
    fun setDisplayIdTargetsMainDisplayZeroAsWellAsVirtualDisplays() {
        assertFalse(HiddenApi.shouldApplyDisplayId(-1))
        assertTrue(HiddenApi.shouldApplyDisplayId(0))
        assertTrue(HiddenApi.shouldApplyDisplayId(1))
        assertTrue(HiddenApi.shouldApplyDisplayId(5))
    }

    @Test
    fun resolveTargetDisplayIdMapsActiveSlotsAndBlocksClosedVirtualSlots() {
        val active = mapOf(
            "stage-0" to 0,
            "stage-1" to 4,
        )
        assertEquals(0, DisplayHostDaemon.resolveTargetDisplayId("stage-0", active))
        assertEquals(4, DisplayHostDaemon.resolveTargetDisplayId("stage-1", active))
        assertNull(DisplayHostDaemon.resolveTargetDisplayId("stage-2", active))
        // stage-0 still resolves to main display 0 even before mirror session opens
        assertEquals(0, DisplayHostDaemon.resolveTargetDisplayId("stage-0", emptyMap()))
    }
}
