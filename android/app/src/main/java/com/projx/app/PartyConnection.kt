package com.projx.app

import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.util.Log
import com.projx.core.HelperLink
import com.projx.core.HelperSocket
import com.projx.core.PartyLink
import com.projx.core.ProgramStream
import com.projx.core.SpeakerSession
import org.json.JSONException
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import kotlin.concurrent.thread

/**
 * Connects this phone to a party's LAN helper and plays its program (`docs/PROTOCOL.md` §10.8). [PartyLink] decides
 * what to send. This class owns the two sockets and the playback worker, on one thread. Each socket has a reading
 * thread, which also dates what arrives.
 */
internal class PartyConnection(private val helper: HelperLink, private val radio: NeighbourRadio? = null) : Closeable {
    private class Player(val stream: ProgramStream, val worker: ProgramPlaybackWorker)

    private val thread = HandlerThread("projx-party", Process.THREAD_PRIORITY_URGENT_AUDIO).apply { start() }
    private val handler = Handler(thread.looper)
    private var link: PartyLink? = null

    /** The current attempt. Work of an older one is dropped. */
    private var attempt = Any()
    private var control: HelperSocket? = null
    private var datagrams: DatagramSocket? = null
    private var player: Player? = null
    private var status: ProgramPlaybackStatus? = null
    private var ticks = 0
    private val neighbours = mutableSetOf<String>()
    private var joining: ((String?) -> Unit)? = null

    /** Joins a party and stays in it, reconnecting when the network drops. [done] gets an error code if it cannot. */
    fun join(sessionCode: String, done: (String?) -> Unit) {
        handler.post {
            if (SpeakerSession.start(sessionCode, usesLanReference = true) == null) return@post done("invalid_params")
            leaveNow()
            joining = done
            radio?.start { event ->
                val now = System.nanoTime()
                handler.post { follow(event, now) }
            }
            connect(sessionCode)
        }
    }

    fun leave() {
        handler.post(::leaveNow)
    }

    override fun close() {
        handler.post {
            leaveNow()
            thread.quitSafely()
        }
    }

    /** The `party.nearby` result, on this connection's thread. Without discovery (§8) it lists no other party. */
    fun nearby(done: (Map<String, Any?>) -> Unit) {
        handler.post {
            done(mapOf("location" to "ready", "sets" to emptyList<Any>(), "joined" to link?.snapshot(status?.isPlaying == true, status?.delivery)))
        }
    }

    private fun leaveNow() {
        val socket = control
        val message = link?.session?.leave()
        if (socket != null && message != null) send(socket, message)
        disconnect()
        link = null
        radio?.stop()
        neighbours.clear()
        finishJoining("cancelled")
    }

    private fun connect(sessionCode: String) {
        val session = SpeakerSession.start(sessionCode, usesLanReference = true) ?: return
        link = PartyLink(session, helper.stageNanos).also { neighbours.forEach(it::connectNeighbour) }
        val current = Any()
        attempt = current
        thread(name = "projx-control") {
            try {
                HelperSocket.connect(helper.host, helper.port, CONNECT_TIMEOUT_MILLIS).use { socket ->
                    onAttempt(current) {
                        control = socket
                        tick(current)
                    }
                    while (true) {
                        val message = socket.read() ?: break
                        val now = System.nanoTime()
                        onAttempt(current) { receive(message, now) }
                    }
                }
            } catch (error: IOException) {
                Log.i(TAG, "Helper connection: ${error.message}")
            }
            onAttempt(current) { lost(sessionCode) }
        }
    }

    private fun onAttempt(current: Any, work: () -> Unit) {
        handler.post { if (attempt === current) work() }
    }

    private fun receive(message: HelperSocket.Message, now: Long) {
        val link = link ?: return
        when (message) {
            is HelperSocket.Message.Text -> {
                val fields = try {
                    JsonMaps.toMap(JSONObject(message.text))
                } catch (_: JSONException) {
                    return
                }
                perform(link.receiveControl(fields, now))
                followSession(link)
            }
            is HelperSocket.Message.Binary -> perform(link.receiveFrame(message.bytes, now))
        }
    }

    private fun follow(event: NeighbourEvent, now: Long) {
        when (event) {
            is NeighbourEvent.Connected -> if (neighbours.add(event.id)) link?.connectNeighbour(event.id)
            is NeighbourEvent.Disconnected -> {
                neighbours.remove(event.id)
                link?.disconnectNeighbour(event.id)
            }
            is NeighbourEvent.Received -> link?.let { perform(it.receiveNeighbour(event.message, event.from, now)) }
        }
    }

    /** Acts on what a control message did to the session: joined, refused, or a new or ended program. */
    private fun followSession(link: PartyLink) {
        val session = link.session
        if (session.phase == SpeakerSession.Phase.JOINED) finishJoining(null)
        if (session.phase == SpeakerSession.Phase.CLOSED) {
            val code = session.joinErrorCode ?: "session_closed"
            Log.i(TAG, "Left the party: $code")
            disconnect()
            this.link = null
            finishJoining(code)
            return
        }
        if (player?.stream !== session.programStream) stopPlayer()
    }

    private fun perform(effects: List<PartyLink.Effect>) {
        for (effect in effects) {
            when (effect) {
                is PartyLink.Effect.Control -> control?.let { send(it, effect.message) }
                is PartyLink.Effect.OpenDatagrams -> openDatagrams(effect.offer.port)
                is PartyLink.Effect.Datagram -> datagrams?.let { socket ->
                    // The network may be away for a moment. The next probe tries again.
                    try {
                        socket.send(DatagramPacket(effect.bytes, effect.bytes.size))
                    } catch (_: IOException) {
                    }
                }
                is PartyLink.Effect.Neighbour -> radio?.send(effect.message, effect.id)
                is PartyLink.Effect.Play -> {
                    val arrival = effect.arrival
                    workerFor(effect.stream, arrival.sequence)?.offer(arrival.frame, arrival.atNanos, effect.clock)
                }
            }
        }
    }

    private fun openDatagrams(port: Int) {
        val current = attempt
        val socket = try {
            DatagramSocket().apply { connect(control?.address ?: return, port) }
        } catch (error: IOException) {
            Log.w(TAG, "No datagram socket", error)
            return
        }
        datagrams = socket
        thread(name = "projx-datagrams") {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val packet = DatagramPacket(ByteArray(MAX_DATAGRAM_BYTES), MAX_DATAGRAM_BYTES)
            while (!socket.isClosed) {
                try {
                    packet.length = MAX_DATAGRAM_BYTES
                    socket.receive(packet)
                } catch (_: IOException) {
                    // Closed, or a helper that is not listening right now.
                    continue
                }
                val now = System.nanoTime()
                val bytes = packet.data.copyOf(packet.length)
                onAttempt(current) { link?.let { perform(it.receiveDatagram(bytes, now)) } }
            }
        }
    }

    private fun workerFor(stream: ProgramStream, sequence: Long): ProgramPlaybackWorker? {
        player?.let { if (it.stream === stream) return it.worker }
        stopPlayer()
        val worker = ProgramPlaybackWorker.create(stream, sequence) ?: return null
        player = Player(stream, worker)
        worker.start()
        Log.i(TAG, "Playing epoch ${stream.epoch} from frame $sequence")
        return worker
    }

    private fun tick(current: Any) {
        val link = link ?: return
        val now = System.nanoTime()
        perform(link.tick(now, status?.minimumDelayNanos) { radio?.room(it) ?: 0 })
        ticks++
        if (ticks % FOLLOW_TICKS == 0) player?.let { player ->
            val clock = link.clock(now)
            player.worker.follow(link.session.playablePlan, clock)
            player.worker.finalizeDueDeliverySlots(link.repairDeadlines(clock))
            if (ticks % STATUS_TICKS == 0) {
                player.worker.status(player.stream.paLatencyNanos) { next ->
                    handler.post { if (this.player === player) follow(next) }
                }
            }
        }
        handler.postDelayed({ if (attempt === current) tick(current) }, TICK_MILLIS)
    }

    private fun follow(next: ProgramPlaybackStatus) {
        if (next.isPlaying != (status?.isPlaying == true)) Log.i(TAG, if (next.isPlaying) "In step with the party" else "Silent")
        status = next
    }

    private fun send(socket: HelperSocket, message: Map<String, Any?>) {
        try {
            socket.sendText(JsonMaps.toJson(message).toString())
        } catch (_: IOException) {
            // The reading thread sees the same failure and reconnects.
        }
    }

    /** The control connection dropped: stop, then try the same party again until it is gone or the person leaves. */
    private fun lost(sessionCode: String) {
        disconnect()
        finishJoining("helper_unreachable")
        // A link without a connection reads "joining" until the next attempt.
        link = SpeakerSession.start(sessionCode, usesLanReference = true)?.let { PartyLink(it, helper.stageNanos) }
        val current = attempt
        handler.postDelayed({ if (attempt === current) connect(sessionCode) }, RECONNECT_MILLIS)
    }

    private fun disconnect() {
        attempt = Any()
        stopPlayer()
        control?.close()
        control = null
        datagrams?.close()
        datagrams = null
    }

    private fun stopPlayer() {
        player?.worker?.close()
        player = null
        status = null
    }

    private fun finishJoining(code: String?) {
        joining?.invoke(code)
        joining = null
    }

    companion object {
        private const val TAG = "PartyConnection"

        /** Fine enough for the 5 ms repair tolerance. Playback never waits for it. */
        private const val TICK_MILLIS = 5L

        /** Plan, clock and delivery reach the worker every 10 ticks, its status comes back every 40. */
        private const val FOLLOW_TICKS = 10
        private const val STATUS_TICKS = 40
        private const val RECONNECT_MILLIS = 2_000L
        private const val CONNECT_TIMEOUT_MILLIS = 5_000
        private const val MAX_DATAGRAM_BYTES = 1_500
    }
}
