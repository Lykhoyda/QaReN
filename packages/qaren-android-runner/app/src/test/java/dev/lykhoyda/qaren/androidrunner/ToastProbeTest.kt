/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.InputStream

// ANDROID_TOAST_V1: parses NotificationManagerService toast queues and WindowManager TYPE_TOAST tokens across Android 10+.
class ToastProbeTest {
    private val app = "com.rndevagent.testapp"
    private val other = "com.other.app"

    private val shownToastTokens = """
        WINDOW MANAGER TOKENS (dumpsys window tokens)
          Display #0
            mInTouchMode=true
          WindowToken{4b9c210 type=2005 android.os.Binder@8a1f32e}:
            windows=[Window{9d8e712 u0 Toast}]
            windowType=2005
    """.trimIndent()

    private val pendingToastTokens = """
        WINDOW MANAGER TOKENS (dumpsys window tokens)
          Display #0
            mInTouchMode=true
          WindowToken{4b9c210 type=2005 android.os.Binder@8a1f32e}:
            windows=[]
            windowType=2005
    """.trimIndent()

    private val noToastTokens = """
        WINDOW MANAGER TOKENS (dumpsys window tokens)
          Display #0
            mInTouchMode=true
          WindowToken{1122334 type=2011 android.os.Binder@5566778}:
            windows=[Window{aabbccd u0 InputMethod}]
            windowType=2011
    """.trimIndent()

    private val legacyAndroid10ShownTokens = """
        WINDOW MANAGER TOKENS (dumpsys window tokens)
          Display #0
            mInTouchMode=true
          WindowToken{4b9c210 android.os.Binder@8a1f32e}:
            windows=[Window{9d8e712 u0 Toast}]
            windowType=2005 hidden=false hasVisible=true
    """.trimIndent()

    @Test
    fun parsesAndroid11And16TextToastsWithUnseenMarksAndMultilineText() {
        val dump16 = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{a1b2c3d 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@111 text=Poppy \u2068total\u2069 duration=1}\n" +
            "    TextToastRecord{e4f5a6b 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@222 text=First line\n  Notification List:\nvalue duration=0} still toast duration=0}\n" +
            "  \n" +
            "  Notification List:\n" +
            "    NotificationRecord(0x999: pkg=$app)\n"
        val queue = ToastProbe.parseToastQueue(dump16)
        assertEquals(
            listOf(
                ToastProbe.QueuedToast(app, "Poppy \u2068total\u2069"),
                ToastProbe.QueuedToast(app, "First line\n  Notification List:\nvalue duration=0} still toast"),
            ),
            queue,
        )
        assertEquals(
            ToastProbe.State.Shown(
                text = "Poppy \u2068total\u2069",
                queuedTexts = listOf("First line\n  Notification List:\nvalue duration=0} still toast"),
                queuedUnreadable = false,
            ),
            ToastProbe.evaluate(app, queue, recentOwnToast = false, checkFadingWindow = true) {
                ToastProbe.hasShownToastWindow(shownToastTokens)
            },
        )

        val dump11 = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{a1b2c3d 12345:$app/u0a214 token=android.os.BinderProxy@111 text=Tulip total duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        val queue11 = ToastProbe.parseToastQueue(dump11)
        assertEquals(
            ToastProbe.State.Pending("Tulip total"),
            ToastProbe.evaluate(app, queue11, recentOwnToast = false, checkFadingWindow = true) {
                ToastProbe.hasShownToastWindow(pendingToastTokens)
            },
        )
    }

    @Test
    fun reportsCustomViewAndAndroid10ToastsAsUnreadable() {
        val customDump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    CustomToastRecord{f00ba7 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@333 callback=android.app.ITransientNotification\$Stub\$Proxy@444 duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        val customQueue = ToastProbe.parseToastQueue(customDump)
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, customQueue, recentOwnToast = false, checkFadingWindow = true) { true },
        )

        // Android 10 omits the closing brace in ToastRecord.toString().
        val android10Dump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    ToastRecord{c0ffee pkg=$app callback=android.app.ITransientNotification\$Stub\$Proxy@555 duration=0\n" +
            "  \n" +
            "  Notification List:\n"
        val android10Queue = ToastProbe.parseToastQueue(android10Dump)
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, android10Queue, recentOwnToast = false, checkFadingWindow = true) {
                ToastProbe.hasShownToastWindow(legacyAndroid10ShownTokens)
            },
        )
        assertEquals(true, ToastProbe.hasShownToastWindow(legacyAndroid10ShownTokens))
    }

    @Test
    fun distinguishesFadingWindowsAndOtherPackagesFromAbsentToasts() {
        val emptyDump = "Current Notification Manager state:\n  mMaxPackageEnqueueRate=5.0\n"
        val emptyQueue = ToastProbe.parseToastQueue(emptyDump)
        assertEquals(emptyList<ToastProbe.QueuedToast>(), emptyQueue)
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.FADING),
            ToastProbe.evaluate(app, emptyQueue, recentOwnToast = true, checkFadingWindow = true) {
                ToastProbe.hasShownToastWindow(shownToastTokens)
            },
        )
        assertEquals(
            ToastProbe.State.Absent,
            ToastProbe.evaluate(app, emptyQueue, recentOwnToast = false, checkFadingWindow = true) {
                ToastProbe.hasShownToastWindow(noToastTokens)
            },
        )

        val otherFront = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{111 999:$other/u0a999 isSystemToast=false token=android.os.BinderProxy@1 text=Foreign toast duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        val otherQueue = ToastProbe.parseToastQueue(otherFront)
        assertEquals(
            ToastProbe.State.Absent,
            ToastProbe.evaluate(app, otherQueue, recentOwnToast = false, checkFadingWindow = true) { true },
        )
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.FADING),
            ToastProbe.evaluate(app, otherQueue, recentOwnToast = true, checkFadingWindow = true) { true },
        )

        val queuedBehindOther = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{111 999:$other/u0a999 isSystemToast=false token=android.os.BinderProxy@1 text=Foreign toast duration=1}\n" +
            "    TextToastRecord{222 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@2 text=Tulip total duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(
            ToastProbe.State.Pending("Tulip total"),
            ToastProbe.evaluate(
                app,
                ToastProbe.parseToastQueue(queuedBehindOther),
                recentOwnToast = false,
                checkFadingWindow = true,
            ) { true },
        )
    }

    @Test
    fun boundedStreamReaderStopsAfterToastSectionAndFailsClosedOnStallOrCorruption() {
        val archiveTail = "    NotificationRecord(0x1)\n".repeat(4_000)
        val streamText = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 text=Poppy \u2068total\u2069 duration=1}\n" +
            "  \n" +
            "  Notification List:\n" +
            archiveTail
        var now = 0L
        val slice = ToastProbe.readNotificationHeader(
            streamText.byteInputStream(Charsets.UTF_8),
            deadline = 1_000L,
            now = { now },
            sleep = { now += it },
        )
        assertTrue(slice != null && slice.length < 512)
        assertEquals(
            listOf(ToastProbe.QueuedToast(app, "Poppy \u2068total\u2069")),
            ToastProbe.parseToastQueue(slice!!),
        )

        val stalled = object : InputStream() {
            override fun read(): Int = throw AssertionError("blocking read")
            override fun available(): Int = 0
        }
        now = 0L
        assertNull(ToastProbe.readNotificationHeader(stalled, 250L, { now }, { now += it }))
        assertTrue(now >= 250L)

        val malformed = "Current Notification Manager state:\n  Toast Queue:\n    MysteryLine without package\n  \n"
        assertNull(ToastProbe.parseToastQueue(malformed))
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.PROBE_UNAVAILABLE),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(malformed), recentOwnToast = false, checkFadingWindow = true) { false },
        )
        assertFalse(ToastProbe.hasShownToastWindow("not a token dump") ?: false)
        assertNull(ToastProbe.hasShownToastWindow("not a token dump"))
    }
}
