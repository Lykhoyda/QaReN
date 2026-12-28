/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import fi.iki.elonen.NanoHTTPD
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetSocketAddress
import java.net.Socket

@LargeTest
@RunWith(AndroidJUnit4::class)
class UnseenCharactersInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val testPackage: String = instrumentation.context.packageName
    private val device = UiDevice.getInstance(instrumentation)
    private lateinit var server: CommandServer

    @Before
    fun serveTheFixture() {
        // Before the fixture launches: its init enables the window list that a QA read needs.
        RunnerRuntime.dispatcher = CommandDispatcher(instrumentation)
        server = CommandServer(0, null, RunnerAuthority(CAPABILITY, "unseen", "unseen", 1L, "unseen", testPackage))
        server.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false)
        instrumentation.context.startActivity(
            Intent()
                .setClassName(testPackage, UnseenCharactersFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        assertTrue(device.wait(Until.hasObject(By.text(UnseenCharactersFixtureActivity.TEXT)), 10_000))
    }

    @After
    fun leaveFixture() {
        server.stop()
        device.pressHome()
    }

    // Intent: a bug this repairs. "Pewter total", drawn with two direction marks nobody sees, reached QaReN as
    // "Pewter ?total?", so a check that the words are not on screen did not find them.
    @Test
    fun aScreenWithNoOtherSpecialCharacterArrivesWithItsUnseenCharacters() {
        val answer = snapshotOverHttp()
        val nodes = JSONObject(answer).getJSONObject("data").getJSONArray("nodes")
        val labels = (0 until nodes.length()).map { nodes.getJSONObject(it).optString("label") }

        assertEquals(answer, listOf("Pewter \u2068total\u2069"), labels.filter { "Pewter" in it })
        // Any other special character would switch the server to UTF-8 by itself and hide the fault.
        assertEquals(setOf('\u2068', '\u2069'), answer.filter { it.code > 127 }.toSet())
    }

    // A plain socket, because the network policy refuses cleartext HttpURLConnection on API 30.
    private fun snapshotOverHttp(): String {
        val body = JSONObject()
            .put("command", "snapshot")
            .put("appBundleId", testPackage)
            .put("qaReadOnly", true)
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
        const val CAPABILITY = "unseen-characters-test"
    }
}
