package com.projx.core

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

/**
 * Applies a plan's band controls to the speaker's 48 kHz signal, one slot at a time (`docs/PROTOCOL.md` §9.7).
 * Linear-phase bands that add back to the program exactly: neutral controls only delay it, and no controls
 * amplify any frequency. The `dsp` kernel `bank` is the reference. Pass controls the plan's acceptance has verified.
 */
class BandEqualizer(controls: BandControls) {
    private class Target(controls: BandControls) {
        val gains = DoubleArray(FrequencyBands.COUNT) { band ->
            controls.gainsDb[band]?.let { min(1.0, 10.0.pow(it / 20)) } ?: 0.0
        }
        val delays = IntArray(FrequencyBands.COUNT) { band ->
            roundHalfAwayFromZero(controls.delaysNanos[band].toDouble() * 48 / 1_000_000).coerceIn(0, MAX_CORRECTION.toLong()).toInt()
        }

        fun matches(other: Target) = gains.contentEquals(other.gains) && delays.contentEquals(other.delays)
    }

    private var to = Target(controls)
    private var from = to
    private var queued: Target? = null
    private var ramped = RAMP_FRAMES
    private var started = false

    /** The newest input last. */
    private val window = DoubleArray(SIZE)

    /** Each band's past, as far as a correction reaches, then its newest slot. */
    private val bands = Array(FrequencyBands.COUNT) { DoubleArray(BAND_FRAMES) }
    private val spectrumRe = DoubleArray(SIZE)
    private val spectrumIm = DoubleArray(SIZE)
    private val re = DoubleArray(SIZE)
    private val im = DoubleArray(SIZE)

    /** Moves to a new plan's controls: at once before any audio, else over one second, after a ramp under way. */
    fun retarget(controls: BandControls) {
        val next = Target(controls)
        if (started) queued = next else to = next
    }

    /** Starts over from silence at the latest controls. */
    fun reset() {
        to = queued ?: to
        queued = null
        ramped = RAMP_FRAMES
        started = false
        window.fill(0.0)
        bands.forEach { it.fill(0.0) }
    }

    /** Filters 480 frames. The output holds the program [LATENCY_FRAMES] earlier. */
    internal fun process(input: FloatArray): FloatArray {
        require(input.size == SLOT) { "one slot" }
        started = true
        val next = queued
        if (ramped == RAMP_FRAMES && next != null) {
            queued = null
            if (!next.matches(to)) {
                from = to
                to = next
                ramped = 0
            }
        }
        window.copyInto(window, 0, SLOT)
        for (index in input.indices) window[SIZE - SLOT + index] = input[index].toDouble()
        splitBands()

        return FloatArray(SLOT) { index ->
            val moving = ramped < RAMP_FRAMES
            val blend = ramped.toDouble() / RAMP_FRAMES.toDouble()
            var sum = 0.0
            for (band in bands.indices) {
                val at = MAX_CORRECTION + index
                var value = to.gains[band] * bands[band][at - to.delays[band]]
                if (moving) {
                    val past = from.gains[band] * bands[band][at - from.delays[band]]
                    value = past + (value - past) * blend
                }
                sum += value
            }
            if (moving) ramped++
            sum.toFloat()
        }
    }

    /** Overlap-save with zero-phase responses, two real bands per inverse transform. */
    private fun splitBands() {
        window.copyInto(spectrumRe)
        spectrumIm.fill(0.0)
        BandFilters.forward(spectrumRe, spectrumIm)
        for (band in bands.indices step 2) {
            val first = BandFilters.responses[band]
            val second = BandFilters.responses[band + 1]
            for (bin in 0 until SIZE) {
                re[bin] = spectrumRe[bin] * first[bin] - spectrumIm[bin] * second[bin]
                im[bin] = spectrumIm[bin] * first[bin] + spectrumRe[bin] * second[bin]
            }
            BandFilters.inverse(re, im)
            keep(bands[band], re)
            keep(bands[band + 1], im)
        }
    }

    private fun keep(band: DoubleArray, source: DoubleArray) {
        band.copyInto(band, 0, SLOT)
        for (index in 0 until SLOT) band[MAX_CORRECTION + index] = source[LATENCY_FRAMES + index] / SIZE
    }

    companion object {
        /** The program leaves this much later than it enters. */
        const val LATENCY_FRAMES = 784
        const val LATENCY_NANOS = 16_333_333L

        /** Frames over which gains and corrections move to a new plan. */
        internal const val RAMP_FRAMES = 48_000
        internal const val SIZE = 2_048
        private const val SLOT = ProgramPcmFrame.FRAMES_PER_SLOT
        private const val MAX_CORRECTION = 144
        private const val BAND_FRAMES = MAX_CORRECTION + SLOT
    }
}

/** The six bands' responses and the transform they are applied with, shared by every equalizer. */
private object BandFilters {
    private const val SIZE = BandEqualizer.SIZE
    private val cosines = DoubleArray(SIZE / 2) { cos(2 * PI * it / SIZE) }
    private val sines = DoubleArray(SIZE / 2) { sin(2 * PI * it / SIZE) }

    /** Per band, in bit-reversed bin order: low-pass b less low-pass b − 1. The last is everything above the last edge. */
    val responses: List<DoubleArray> = buildList {
        var below = DoubleArray(SIZE)
        for (band in 1 until FrequencyBands.COUNT) {
            val low = lowPass(FrequencyBands.EDGES_HZ[band])
            add(DoubleArray(SIZE) { low[it] - below[it] })
            below = low
        }
        add(DoubleArray(SIZE) { 1 - below[it] })
    }

    /** A sinc under a Bohman window of three periods of [cutoff] on each side, whose spectrum is never negative. */
    private fun lowPass(cutoff: Double): DoubleArray {
        val rate = ProgramPcmFrame.SAMPLE_RATE.toDouble()
        val half = min(BandEqualizer.LATENCY_FRAMES, roundHalfAwayFromZero(3 * rate / cutoff).toInt())
        val re = DoubleArray(SIZE)
        var sum = 0.0
        for (n in 0..half) {
            val x = n.toDouble() / (half + 1)
            val bohman = (1 - x) * cos(PI * x) + sin(PI * x) / PI
            val sinc = if (n == 0) 2 * cutoff / rate else sin(2 * PI * cutoff * n / rate) / (PI * n)
            val tap = sinc * bohman
            sum += if (n == 0) tap else 2 * tap
            re[n] = tap
            if (n > 0) re[SIZE - n] = tap
        }
        for (n in re.indices) re[n] /= sum
        forward(re, DoubleArray(SIZE))
        return re
    }

    /** Decimation in frequency: natural order in, bit-reversed bins out. */
    fun forward(re: DoubleArray, im: DoubleArray) {
        var length = SIZE
        while (length >= 2) {
            val half = length / 2
            val step = SIZE / length
            for (start in 0 until SIZE step length) {
                for (j in 0 until half) {
                    val c = cosines[j * step]
                    val s = sines[j * step]
                    val a = start + j
                    val b = a + half
                    val dr = re[a] - re[b]
                    val di = im[a] - im[b]
                    re[a] += re[b]
                    im[a] += im[b]
                    re[b] = dr * c + di * s
                    im[b] = di * c - dr * s
                }
            }
            length = half
        }
    }

    /** Decimation in time: bit-reversed bins in, natural order out, scaled by the size. */
    fun inverse(re: DoubleArray, im: DoubleArray) {
        var length = 2
        while (length <= SIZE) {
            val half = length / 2
            val step = SIZE / length
            for (start in 0 until SIZE step length) {
                for (j in 0 until half) {
                    val c = cosines[j * step]
                    val s = sines[j * step]
                    val a = start + j
                    val b = a + half
                    val tr = re[b] * c - im[b] * s
                    val ti = im[b] * c + re[b] * s
                    re[b] = re[a] - tr
                    im[b] = im[a] - ti
                    re[a] += tr
                    im[a] += ti
                }
            }
            length *= 2
        }
    }
}
