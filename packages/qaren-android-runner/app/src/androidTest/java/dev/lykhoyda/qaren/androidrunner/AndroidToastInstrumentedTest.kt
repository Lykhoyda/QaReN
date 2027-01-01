/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import fi.iki.elonen.NanoHTTPD
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

// ANDROID_TOAST_V1: verifies HTTP qaReadOnly toast snapshots, real Android pipes, and ICU regex parsing on device.
@LargeTest
@RunWith(AndroidJUnit4::class)
class AndroidToastInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val testPackage: String = instrumentation.context.packageName
    private val device = UiDevice.getInstance(instrumentation)
    private lateinit var dispatcher: CommandDispatcher
    private lateinit var server: CommandServer
    private var commandSeq = 0
    private var looks = 0

    @Before
    fun serveTheFixture() {
        dispatcher = CommandDispatcher(instrumentation)
        RunnerRuntime.dispatcher = dispatcher
        server = CommandServer(0, null, RunnerAuthority(CAPABILITY, "toast", "toast", 1L, "toast", testPackage))
        server.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false)
        commandSeq = 0
        instrumentation.context.startActivity(
            Intent()
                .setClassName(testPackage, AndroidToastFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        assertTrue(device.wait(Until.hasObject(By.text(TOAST_FIXTURE_TITLE)), 10_000))
        awaitToastState("absent", 5_000L)
    }

    @After
    fun leaveFixture() {
        runCatching { sendFixtureCommand(TOAST_ACTION_CANCEL) }
        server.stop()
        device.pressHome()
    }

    // Android 10 and older keep no words for any toast, so the reader can never report one as shown there.
    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.R)
    fun reportsTextToastWordsCustomToastUnreadabilityAndPostDismissalAbsence() {
        val markedWords = "Tulip \u2068total\u2069"

        sendFixtureCommand(TOAST_ACTION_TEXT, markedWords)
        val shown = awaitToastState("shown", 5_000L)
        assertEquals(markedWords, shown.optString("text"))
        // A run with a private list asks this way, also on the plain snapshot that hiding the dev menu takes. A read that is
        // late for its look comes with a later one: here an absence check, which leaves no late read to the next test.
        for ((id, qa) in listOf("qa-look" to true, "plain-look" to false)) {
            var toast = JSONObject(snapshotOverHttp("toastBeside", qaReadOnly = qa, id = id)).getJSONObject("data").getString("toast")
            repeat(50) {
                if ("late" in toast) toast = JSONObject(snapshotOverHttp("toastBeside", "includeToast"))
                    .getJSONObject("data").optJSONObject("earlierToasts")?.optString(id, toast) ?: toast
            }
            assertEquals(shown.toString(), toast)
        }
        assertFalse(JSONObject(snapshotOverHttp()).getJSONObject("data").has("toast"))

        sendFixtureCommand(TOAST_ACTION_CANCEL)
        awaitToastState("absent", 6_000L)

        sendFixtureCommand(TOAST_ACTION_CUSTOM, "Custom toast body")
        val custom = awaitToastState("unreadable", 5_000L)
        assertEquals("custom", custom.optString("reason"))

        sendFixtureCommand(TOAST_ACTION_CANCEL)
        awaitToastState("absent", 6_000L)
    }

    // Source: the README's promises that only a list asks for the toast on every screen read, that it makes no step wait
    // for one, that a later screen read can bring one that was late, and that a clip without a listed text goes in.
    @Test
    fun aSnapshotAnswersWhileTheToastReadBesideItHangsAndOnAQuietScreenNoReadFails() {
        val opened = AtomicInteger()
        val androidsDump = dispatcher.toastDump
        val dump = {
            opened.incrementAndGet()
            androidsDump()
        }
        dispatcher.toastDump = dump
        val brought = HashMap<String, String>()
        fun look(vararg ask: String, qaReadOnly: Boolean = true, id: String = newLook()): JSONObject {
            val data = JSONObject(snapshotOverHttp(*ask, qaReadOnly = qaReadOnly, id = id)).getJSONObject("data")
            data.optJSONObject("earlierToasts")?.let { earlier ->
                for (late in earlier.keys()) {
                    assertNull("$late was brought twice", brought.put(late, earlier.getJSONObject(late).toString()))
                }
            }
            return data
        }
        fun lateLook(id: String, qaReadOnly: Boolean, openedAfterMs: Long) {
            val released = CountDownLatch(1)
            dispatcher.toastDump = {
                released.await()
                dump()
            }
            val started = SystemClock.uptimeMillis()
            try {
                val data = look("toastBeside", qaReadOnly = qaReadOnly, id = id)
                assertTrue(data.getJSONArray("nodes").length() > 0)
                assertEquals("late", data.getJSONObject("toast").optString("reason"))
                SystemClock.sleep(maxOf(0L, started + openedAfterMs - SystemClock.uptimeMillis()))
            } finally {
                released.countDown()
                dispatcher.toastDump = dump
            }
        }
        // A read beside the look can open the queue after the answer, but its thread runs by then.
        fun opensSince(before: Int): Int {
            val deadline = SystemClock.uptimeMillis() + 5_000L
            while (Thread.getAllStackTraces().keys.any { it.name.startsWith("qaren-toast") }) {
                assertTrue("A toast read is still out", SystemClock.uptimeMillis() < deadline)
                SystemClock.sleep(1L)
            }
            return opened.get() - before
        }
        for (qaReadOnly in listOf(true, false)) {
            val before = opened.get()
            assertFalse(look(qaReadOnly = qaReadOnly).has("toast"))
            assertEquals(0, opensSince(before))
            // The count does see a read that no answer shows.
            ToastProbe.beside("extra", testPackage, dispatcher.toastDump)
            assertFalse(look(qaReadOnly = qaReadOnly).has("toast"))
            assertEquals(1, opensSince(before))
        }
        val beforeLate = opened.get()
        lateLook("opened-soon", qaReadOnly = true, openedAfterMs = 0L)
        // A short toast of this look would be gone by then, so the empty queue says nothing about the look.
        lateLook("opened-after-a-toast", qaReadOnly = false, openedAfterMs = 2_000L)
        assertEquals(2, opensSince(beforeLate))
        val deadline = SystemClock.uptimeMillis() + 5_000L
        // An absence check asks for both and is answered with the toast it waited for.
        while (brought.size < 2 && SystemClock.uptimeMillis() < deadline) {
            val before = opened.get()
            val data = look("toastBeside", "includeToast")
            assertEquals("absent", data.getJSONObject("toast").optString("state"))
            assertFalse(data.has("toastStale"))
            assertEquals(1, opensSince(before))
        }
        assertEquals(
            mapOf(
                "opened-soon" to """{"state":"absent"}""",
                "opened-after-a-toast" to """{"state":"unreadable","reason":"probe-unavailable"}""",
            ),
            brought,
        )

        val absent = """{"state":"absent"}"""
        val late = """{"state":"unreadable","reason":"late"}"""
        // What was found but an empty queue. A late result may come with a look up to 5 s later, and is null without one.
        fun notAbsent(answers: Map<String, String>): Map<String, String?> {
            val until = SystemClock.uptimeMillis() + 5_000L
            return answers.mapValues { (id, toast) ->
                while (toast == late && id !in brought && SystemClock.uptimeMillis() < until) look("toastBeside", "includeToast")
                if (toast == late) brought[id] else toast
            }.filterValues { it != absent }
        }
        val quiet = List(QUIET_LOOKS) { newLook() }.associateWith { look("toastBeside", id = it).getString("toast") }
        val lateReads = "${quiet.values.count { it == late }} of $QUIET_LOOKS"
        instrumentation.sendStatus(0, Bundle().apply { putString("late toast reads", lateReads) })
        assertEquals(emptyMap<String, String?>(), notAbsent(quiet))
        // An unreadable late result and one that never comes do show.
        val control = listOf("opened-soon", "opened-after-a-toast", "never-brought").associateWith { late }
        assertEquals(setOf("opened-after-a-toast", "never-brought"), notAbsent(control).keys)
    }

    // Source: the README's promises that a queue which comes more than 1.5 s after its screen read began counts as unread,
    // and that the list changes no verdict.
    @Test
    fun anAbsenceCheckIsAnsweredWithTheSameToastAndToldOnlyWithAListThatTheQueueCameTooLate() {
        val dump = dispatcher.toastDump
        val getChild = dispatcher.childGetter
        fun answer(vararg ask: String): Pair<String, Boolean> =
            JSONObject(snapshotOverHttp(*ask)).getJSONObject("data").run { getString("toast") to has("toastStale") }
        val absent = """{"state":"absent"}"""
        assertEquals(absent to false, answer("includeToast", "toastBeside"))
        val slow = mapOf(
            "queue" to { dispatcher.toastDump = { SystemClock.sleep(2_000L); dump() } },
            "screen" to {
                val waits = AtomicInteger()
                dispatcher.childGetter = { parent, index ->
                    if (waits.getAndIncrement() == 0) SystemClock.sleep(2_000L)
                    getChild(parent, index)
                }
            },
        )
        for ((what, slowDown) in slow) {
            for (list in listOf(true, false)) {
                slowDown()
                try {
                    val ask = if (list) arrayOf("includeToast", "toastBeside") else arrayOf("includeToast")
                    assertEquals("A slow $what", absent to list, answer(*ask))
                } finally {
                    dispatcher.toastDump = dump
                    dispatcher.childGetter = getChild
                }
            }
        }
    }

    @Test
    fun parsesToastQueueFormatsAndRealPipeOnAndroidIcuRuntime() {
        val dump16 = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{a1b2c3d 12345:$testPackage/u0a214 isSystemToast=false token=android.os.BinderProxy@111 text=Poppy \u2068total\u2069 duration=1}\n" +
            "    CustomToastRecord{f00ba7 12345:$testPackage/u0a214 isSystemToast=false token=android.os.BinderProxy@333 callback=android.app.ITransientNotification\$Stub\$Proxy@444 duration=1}\n" +
            "  \n" +
            "  Notification List:\n"
        val pair = ParcelFileDescriptor.createPipe()
        val tail = "    NotificationRecord(0x1)\n".repeat(4_000).toByteArray(Charsets.UTF_8)
        val writerFailed = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
        val writer = Thread {
            try {
                ParcelFileDescriptor.AutoCloseOutputStream(pair[1]).use { out ->
                    out.write(dump16.toByteArray(Charsets.UTF_8))
                    out.write(tail)
                    out.flush()
                }
            } catch (t: Throwable) {
                writerFailed.set(t)
            }
        }.apply { start() }
        val slice = ToastProbe.readNotificationHeader(
            ParcelFileDescriptor.AutoCloseInputStream(pair[0]),
            ToastProbe.READ_BUDGET_MS,
        )
        writer.join(5_000L)
        assertNull("Android pipe writer hit broken pipe: ${writerFailed.get()}", writerFailed.get())
        val parsed16 = slice?.let(ToastProbe::parseToastQueue)
        assertEquals(
            listOf(
                ToastProbe.QueuedToast(testPackage, "Poppy \u2068total\u2069"),
                ToastProbe.QueuedToast(testPackage, null),
            ),
            parsed16,
        )
        assertEquals(
            ToastProbe.State.Shown("Poppy \u2068total\u2069", queuedTexts = emptyList(), queuedUnreadable = true),
            ToastProbe.evaluate(testPackage, parsed16),
        )

        val android10Dump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    ToastRecord{c0ffee pkg=$testPackage callback=android.app.ITransientNotification\$Stub\$Proxy@555 duration=0\n" +
            "  \n"
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(testPackage, ToastProbe.parseToastQueue(android10Dump)),
        )
        assertNull(ToastProbe.parseToastQueue("Current Notification Manager state:\n  Toast Queue:\n    Malformed\n  \n"))
    }

    private fun sendFixtureCommand(action: String, words: String = "") {
        val seq = ++commandSeq
        instrumentation.context.startActivity(
            Intent()
                .setClassName(testPackage, AndroidToastFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(TOAST_EXTRA_ACTION, action)
                .putExtra(TOAST_EXTRA_WORDS, words)
                .putExtra(TOAST_EXTRA_SEQ, seq),
        )
        assertTrue(
            "Timed out waiting for fixture command #$seq ($action)",
            device.wait(Until.hasObject(By.text("$TOAST_FIXTURE_TITLE #$seq")), 5_000),
        )
    }

    private fun awaitToastState(expected: String, budgetMs: Long): JSONObject {
        val deadline = SystemClock.uptimeMillis() + budgetMs
        var last = JSONObject()
        while (SystemClock.uptimeMillis() < deadline) {
            last = JSONObject(snapshotOverHttp("includeToast")).getJSONObject("data").getJSONObject("toast")
            if (last.optString("state") == expected) return last
            SystemClock.sleep(100)
        }
        assertEquals("Timed out waiting for toast state '$expected'; last=$last", expected, last.optString("state"))
        return last
    }

    private fun newLook() = "look-${++looks}"

    // `ask`: the fields that ask for the toast.
    private fun snapshotOverHttp(vararg ask: String, qaReadOnly: Boolean = true, id: String = newLook()): String {
        val body = JSONObject()
            .put("command", "snapshot")
            .put("commandId", id)
            .put("appBundleId", testPackage)
            .put("qaReadOnly", qaReadOnly)
            .apply { ask.forEach { put(it, true) } }
            .toString().toByteArray(Charsets.UTF_8)
        val head = "POST /command HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json; charset=UTF-8\r\n" +
            "Authorization: Bearer $CAPABILITY\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        val reply = Socket().use { socket ->
            socket.connect(InetSocketAddress("127.0.0.1", server.listeningPort), 2_000)
            socket.soTimeout = 15_000
            socket.getOutputStream().run {
                write(head.toByteArray(Charsets.US_ASCII))
                write(body)
                flush()
            }
            socket.getInputStream().readBytes().toString(Charsets.UTF_8)
        }
        assertTrue(reply, reply.startsWith("HTTP/1.1 200 "))
        return reply.substringAfter("\r\n\r\n")
    }

    private companion object {
        const val CAPABILITY = "android-toast-test"
        const val QUIET_LOOKS = 300
    }
}
