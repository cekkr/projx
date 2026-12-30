package com.projx.core

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class HelperSocketTest {
    @Test
    fun exchangesMessagesPingsAndFragments() {
        val long = "é".repeat(200)
        val received = CompletableFuture<List<Pair<Int, String>>>()
        serve({ accept(it) }) { socket, input ->
            socket.getOutputStream().run {
                write(frame(0x81, "hello".toByteArray()))
                write(frame(0x82, ByteArray(300) { it.toByte() }))
                write(frame(0x01, "one ".toByteArray()) + frame(0x89, byteArrayOf(7)) + frame(0x80, "two".toByteArray()))
                flush()
            }
            received.complete(List(3) { readMasked(input) })
            socket.getOutputStream().write(frame(0x88, ByteArray(0)))
        }.use { client ->
            assertEquals(HelperSocket.Message.Text("hello"), client.read())
            assertArrayEquals(ByteArray(300) { it.toByte() }, (client.read() as HelperSocket.Message.Binary).bytes)
            assertEquals(HelperSocket.Message.Text("one two"), client.read())
            client.sendText("short")
            client.sendText(long)
            assertEquals(listOf(0x8a to "\u0007", 0x81 to "short", 0x81 to long), received.get(5, TimeUnit.SECONDS))
            assertNull(client.read())
        }
    }

    @Test
    fun rejectsStrangeServersAndFrames() {
        assertThrows(IOException::class.java) { serve({ "HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: wrong\r\n\r\n" }) { _, _ -> } }
        assertThrows(IOException::class.java) { serve({ "HTTP/1.1 404 Not Found\r\n\r\n" }) { _, _ -> } }
        val bad = listOf(
            frame(0xc1, ByteArray(1)), // compressed, which nobody agreed on
            frame(0x80, ByteArray(1)), // a continuation of nothing
            frame(0x83, ByteArray(1)),
            byteArrayOf(0x82.toByte(), 127, 0, 0, 0, 0, 0, 1, 0, 0),
            frame(0x02, ByteArray(60_000)) + frame(0x80, ByteArray(6_000)),
        )
        for (bytes in bad) {
            serve({ accept(it) }) { socket, _ -> socket.getOutputStream().write(bytes) }.use { client ->
                assertThrows(IOException::class.java) { client.read() }
            }
        }
    }

    private fun serve(answer: (String) -> String, talk: (Socket, DataInputStream) -> Unit): HelperSocket {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        thread(isDaemon = true) {
            server.use {
                val socket = it.accept()
                val input = DataInputStream(socket.getInputStream())
                val head = StringBuilder()
                while (!head.endsWith("\r\n\r\n")) head.append(input.readUnsignedByte().toChar())
                val key = head.lines().first { line -> line.startsWith("Sec-WebSocket-Key: ") }.substringAfter(": ")
                socket.getOutputStream().write(answer(key).toByteArray())
                talk(socket, input)
                // Leaves the socket open: the client must judge by what it read.
            }
        }
        return HelperSocket.connect("127.0.0.1", server.localPort, 5_000)
    }

    private fun accept(key: String): String {
        val hash = MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray())
        return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nsec-websocket-accept: ${Base64.getEncoder().encodeToString(hash)}\r\n\r\n"
    }

    private fun frame(head: Int, payload: ByteArray): ByteArray = ByteArrayOutputStream().apply {
        write(head)
        if (payload.size < 126) write(payload.size) else {
            write(126)
            write(payload.size shr 8)
            write(payload.size and 0xff)
        }
        write(payload)
    }.toByteArray()

    private fun readMasked(input: DataInputStream): Pair<Int, String> {
        val head = input.readUnsignedByte()
        val second = input.readUnsignedByte()
        check(second and 0x80 != 0) { "a client always masks" }
        val length = if (second and 0x7f == 126) input.readUnsignedShort() else second and 0x7f
        val mask = ByteArray(4).also(input::readFully)
        val payload = ByteArray(length).also(input::readFully)
        return head to ByteArray(length) { (payload[it].toInt() xor mask[it % 4].toInt()).toByte() }.decodeToString()
    }
}
