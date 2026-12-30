package com.projx.app

internal sealed interface NeighbourEvent {
    /** A link opened to a speaker that proved it is in this party. */
    class Connected(val id: String) : NeighbourEvent
    class Disconnected(val id: String) : NeighbourEvent
    class Received(val message: ByteArray, val from: String) : NeighbourEvent
}

/**
 * Carries messages between speakers of one party, whole and in order (PROTOCOL §10.9). No Bluetooth implementation
 * exists yet. The transport experiment simulates one for the iOS sources.
 */
internal interface NeighbourRadio {
    /** Calls [event] from any thread until [stop]. */
    fun start(event: (NeighbourEvent) -> Unit)
    fun stop()

    /** Bytes the link takes now without queueing more than a few connection events of audio. */
    fun room(id: String): Int
    fun send(message: ByteArray, id: String)
}
