package com.projx.core

import java.io.Closeable
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * A WebSocket client (RFC 6455) for a helper on the local network, which speaks plain `ws`. It takes text and binary
 * messages up to the helper's frame limit and answers pings. Read on one thread; [sendText] may be called from another.
 */
class HelperSocket private constructor(private val socket: Socket, private val input: DataInputStream) : Closeable {
    sealed interface Message {
        data class Text(val text: String) : Message
        class Binary(val bytes: ByteArray) : Message
    }

    private val random = SecureRandom()

    /** Where the helper answered, for its datagram port. */
    val address: InetAddress get() = socket.inetAddress

    /** Waits for the next message. Null once the helper closed the connection. */
    @Throws(IOException::class)
    fun read(): Message? {
        var opcode = 0
        var message = ByteArray(0)
        while (true) {
            val head = try {
                input.readUnsignedByte()
            } catch (_: EOFException) {
                return null
            }
            val length = input.readUnsignedByte().let {
                // A server never masks. 64-bit lengths are beyond the limit.
                if (it >= 127) throw IOException("unsupported frame length")
                if (it == 126) input.readUnsignedShort() else it
            }
            if (head and RESERVED != 0) throw IOException("unsupported frame")
            val payload = ByteArray(length).also(input::readFully)
            when (val type = head and 0x0f) {
                CLOSE -> return null
                PING -> send(PONG, payload)
                PONG -> Unit
                CONTINUATION, TEXT, BINARY -> {
                    if ((type == CONTINUATION) != (opcode != 0)) throw IOException("frame out of order")
                    if (type != CONTINUATION) opcode = type
                    if (message.size + length > MAX_MESSAGE_BYTES) throw IOException("message too long")
                    message += payload
                    if (head and FINAL != 0) return if (opcode == TEXT) Message.Text(message.decodeToString()) else Message.Binary(message)
                }
                else -> throw IOException("unknown frame")
            }
        }
    }

    @Throws(IOException::class)
    fun sendText(text: String) = send(TEXT, text.toByteArray())

    override fun close() = socket.close()

    private fun send(opcode: Int, payload: ByteArray) {
        val mask = ByteArray(4).also(random::nextBytes)
        val frame = ByteBuffer.allocate(8 + payload.size).put((FINAL or opcode).toByte())
        if (payload.size < 126) frame.put((MASKED or payload.size).toByte())
        else if (payload.size <= 0xffff) frame.put((MASKED or 126).toByte()).putShort(payload.size.toShort())
        else throw IOException("message too long")
        frame.put(mask)
        for ((index, byte) in payload.withIndex()) frame.put((byte.toInt() xor mask[index % 4].toInt()).toByte())
        synchronized(socket) {
            socket.getOutputStream().run {
                write(frame.array(), 0, frame.position())
                flush()
            }
        }
    }

    companion object {
        private const val MAX_MESSAGE_BYTES = 65_536
        private const val MAX_HEADER_BYTES = 8_192
        private const val FINAL = 0x80
        private const val MASKED = 0x80
        private const val RESERVED = 0x70
        private const val CONTINUATION = 0
        private const val TEXT = 1
        private const val BINARY = 2
        private const val CLOSE = 8
        private const val PING = 9
        private const val PONG = 10
        private const val ACCEPT_SUFFIX = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

        @Throws(IOException::class)
        fun connect(host: String, port: Int, timeoutMillis: Int): HelperSocket {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress(host, port), timeoutMillis)
                socket.soTimeout = timeoutMillis
                val key = Base64.getEncoder().encodeToString(ByteArray(16).also(SecureRandom()::nextBytes))
                socket.getOutputStream().write(
                    ("GET /ws HTTP/1.1\r\nHost: $host:$port\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                        "Sec-WebSocket-Key: $key\r\nSec-WebSocket-Version: 13\r\n\r\n").toByteArray(),
                )
                val input = DataInputStream(socket.getInputStream().buffered())
                val head = StringBuilder()
                while (!head.endsWith("\r\n\r\n")) {
                    if (head.length >= MAX_HEADER_BYTES) throw IOException("handshake too long")
                    head.append(input.readUnsignedByte().toChar())
                }
                val lines = head.split("\r\n")
                val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + ACCEPT_SUFFIX).toByteArray()))
                val accepted = lines.any { it.substringBefore(':').equals("Sec-WebSocket-Accept", ignoreCase = true) && it.substringAfter(':').trim() == accept }
                if (!lines[0].startsWith("HTTP/1.1 101 ") || !accepted) throw IOException("not a projX helper")
                socket.soTimeout = 0
                return HelperSocket(socket, input)
            } catch (error: IOException) {
                socket.close()
                throw error
            }
        }
    }
}
