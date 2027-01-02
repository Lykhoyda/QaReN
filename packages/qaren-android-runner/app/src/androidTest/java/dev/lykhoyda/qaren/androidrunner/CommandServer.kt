/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.os.SystemClock
import fi.iki.elonen.NanoHTTPD
import org.json.JSONArray
import org.json.JSONObject

object RunnerRuntime {
    lateinit var dispatcher: CommandDispatcher
    val journal: CommandJournal = CommandJournal()
}

data class RunnerAuthority(
    val capability: String,
    val instanceId: String,
    val sessionId: String,
    val claimEpoch: Long,
    val deviceId: String,
    val appId: String,
)

class CommandServer(
    port: Int,
    private val pluginVersion: String? = null,
    private val authority: RunnerAuthority,
) : NanoHTTPD(port) {
    @Volatile private var accepting = true

    override fun stop() {
        accepting = false
        super.stop()
    }

    override fun serve(session: IHTTPSession): Response {
        val dispatcher = RunnerRuntime.dispatcher
        val authorized = session.headers["authorization"] == "Bearer ${authority.capability}"
        val reply = ReaderReply(dispatcher.gate, authorized, SystemClock::elapsedRealtimeNanos)
        val response = if (authorized) {
            serveAuthorized(session, dispatcher)
        } else {
            json(
                Response.Status.UNAUTHORIZED,
                JSONObject()
                    .put("ok", false)
                    .put("error", JSONObject().put("code", "RUNNER_OWNERSHIP_MISMATCH").put("message", "invalid runner capability"))
            )
        }
        reply.finish(response::addHeader)
        return response
    }

    private fun serveAuthorized(session: IHTTPSession, dispatcher: CommandDispatcher): Response {
        if (session.method == Method.GET && session.uri == "/health") {
            val body = JSONObject()
                .put("ok", true)
                .put("protocolVersion", RunnerProtocol.VERSION)
                .put("capabilities", JSONArray(listOf("WINDOW_UPDATE", "HONEST_HITTABLE", "APP_SCOPED_EXACT_INTERACTION", "QA_READ_ONLY_V1", "FILL_EVIDENCE_V1", "DISPATCH_OCCLUSION_GUARD_V1", "SYSTEM_ALERT_TAP_V1", "A11Y_PRESENCE_V2", "FOCUSED_HIDDEN_INPUT_V1", "SCROLLABLE_FACT_V1", PlayProtectPrompt.CAPABILITY, "QA_BACK_GUARD_V1", KeyboardHidePolicy.CAPABILITY, "ACTION_RECEIPT_V1", "COVER_SCREENSHOT_OPT_IN_V1", "DRAWING_ORDER_V1", ToastProbe.CAPABILITY, "IDENTIFIER_IS_LABEL_V1", "FILL_CAUSE_V1", "QA_TEXT_PAINT_V1", "OWN_TEXT_V1")))
                .put("commands", JSONArray(CommandDispatcher.SUPPORTED_COMMANDS))
                .put("instanceId", authority.instanceId)
                .put("sessionId", authority.sessionId)
                .put("claimEpoch", authority.claimEpoch)
                .put("deviceId", authority.deviceId)
                .put("appId", authority.appId)
            if (pluginVersion != null) body.put("runnerVersion", pluginVersion)
            return json(Response.Status.OK, body)
        }

        if (session.method != Method.POST || session.uri != "/command") {
            return json(
                Response.Status.NOT_FOUND,
                JSONObject()
                    .put("ok", false)
                    .put("error", JSONObject().put("code", "NOT_FOUND").put("message", "Use POST /command"))
            )
        }

        // Story 14 (#407): hoist the parsed request above the try so every catch
        // can journal the outcome — the "executed-and-failed, response lost" case
        // only recovers if failures journal too. A body that fails to parse stays
        // null and simply skips journaling.
        var command: JSONObject? = null
        return try {
            val files = HashMap<String, String>()
            session.parseBody(files)
            val raw = files["postData"] ?: "{}"
            val parsed = try {
                JSONObject(raw)
            } catch (e: Exception) {
                if (raw.contains(PlayProtectPrompt.COMMAND)) return decline(null, dispatcher)
                throw e
            }
            if (parsed.opt("command") == PlayProtectPrompt.COMMAND) return decline(parsed, dispatcher)
            command = parsed
            if (parsed.has("qaFrontEdge") &&
                (parsed.opt("qaFrontEdge") != true || parsed.opt("appBundleId") != authority.appId)
            ) {
                return errorResponse(parsed, "INVALID_ARGUMENT", "qaFrontEdge must be true for the bound app", Response.Status.OK)
            }
            val verb = parsed.optString("command")
            if ((verb == KeyboardHidePolicy.STATE_COMMAND || verb == KeyboardHidePolicy.HIDE_COMMAND) &&
                !KeyboardHidePolicy.ownedTarget(
                    parsed.opt("appBundleId") as? String,
                    parsed.opt("deviceId") as? String,
                    authority.appId,
                    authority.deviceId,
                )
            ) {
                return errorResponse(
                    command,
                    KeyboardHidePolicy.CONTEXT_CHANGED,
                    "the keyboard request names another app or device; nothing was sent",
                    Response.Status.OK,
                    MutationDisposition.NONE.wire,
                )
            }
            val body = dispatcher.dispatch(parsed)
            record(parsed, body)
            json(Response.Status.OK, body)
        } catch (e: RecoveryGate.Sealed) {
            errorResponse(command, "RUNNER_FIXTURE_SEALED", "reader is sealed", Response.Status.OK)
        } catch (e: TypedRunnerException) {
            errorResponse(
                command,
                e.code,
                e.message ?: e.code,
                Response.Status.OK,
                e.mutation.wire,
                backGuard = (e as? BackGuardRefusal)?.guard,
                cover = (e as? FocusTargetOccludedException)?.cover,
            )
        } catch (e: ExactPressException) {
            errorResponse(
                command,
                e.pressCode,
                e.message ?: "exact interaction failed",
                Response.Status.OK,
                mutation = e.mutation,
                reason = e.reason,
            )
        } catch (e: AccessibilityUnavailableException) {
            errorResponse(command, "ACCESSIBILITY_UNAVAILABLE", e.message ?: "accessibility unavailable", Response.Status.OK)
        } catch (t: Throwable) {
            errorResponse(command, "RUNNER_ERROR", t.message ?: t.javaClass.name, Response.Status.INTERNAL_ERROR)
        }
    }

    // Fixed replies only: no request text, prompt text or native message reaches the reply or journal.
    private fun decline(cmd: JSONObject?, dispatcher: CommandDispatcher): Response {
        var validated = false
        val code = try {
            val budget = cmd?.opt("budgetMs")
            val token = cmd?.opt("token")
            val id = cmd?.opt("commandId")
            when {
                cmd == null || cmd.keys().asSequence().toSet() != DECLINE_KEYS -> UNPROVEN
                cmd.opt("appBundleId") != authority.appId -> "RUNNER_OWNERSHIP_MISMATCH"
                budget !is Int || budget !in 1..4_000 -> UNPROVEN
                token !is String || !DECLINE_TOKEN.matches(token) -> UNPROVEN
                id !is String || !COMMAND_ID.matches(id) -> UNPROVEN
                else -> {
                    validated = true
                    dispatcher.playProtectDecline(token, budget) { accepting }.code
                }
            }
        } catch (_: Throwable) {
            UNPROVEN
        }
        val body = if (code == null) {
            JSONObject().put("ok", true).put("data", JSONObject().put("status", "closed"))
        } else {
            JSONObject().put("ok", false).put("error", JSONObject().put("code", code))
        }
        // Only a validated request is journaled; a rejected id never overwrites an earlier outcome.
        if (validated) record(cmd, body)
        return json(Response.Status.OK, body)
    }

    private companion object {
        val UNPROVEN = PlayProtectDecline.Result.UNPROVEN.code
        val DECLINE_KEYS = setOf("command", "appBundleId", "token", "budgetMs", "commandId")
        val DECLINE_TOKEN = Regex("[0-9a-f]{1,32}")
        val COMMAND_ID = Regex("c-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
    }

    // Story 14 (#407): every /command outcome — success and failure — is journaled
    // before the response leaves, so a client that lost the reply can probe `status`.
    private fun errorResponse(
        command: JSONObject?,
        code: String,
        message: String,
        status: Response.Status,
        mutation: String? = null,
        reason: String? = null,
        backGuard: JSONObject? = null,
        cover: JSONObject? = null,
    ): Response {
        val error = JSONObject().put("code", code).put("message", message)
        if (mutation != null) error.put("mutation", mutation)
        if (reason != null) error.put("reason", reason)
        if (backGuard != null) error.put("backGuard", backGuard)
        if (cover != null) error.put("cover", cover)
        val body = JSONObject()
            .put("ok", false)
            .put("error", error)
        record(command, body)
        return json(status, body)
    }

    private fun record(command: JSONObject?, body: JSONObject) {
        val cmd = command ?: return
        RunnerRuntime.journal.record(
            cmd.optString("commandId").ifBlank { null },
            cmd.optString("command").ifBlank { null },
            body.optBoolean("ok", false),
            body.toString(),
        )
    }

    private fun json(status: Response.Status, body: JSONObject): Response {
        if (!body.has("v")) body.put("v", RunnerProtocol.VERSION)
        // Without a charset NanoHTTPD answers in ASCII when Android's encoder says that every character fits. It says
        // so for characters nobody sees, such as direction marks, and then writes a question mark for each of them.
        return newFixedLengthResponse(status, "application/json; charset=UTF-8", body.toString())
    }
}
