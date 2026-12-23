import Foundation

/// Applies a plan's band controls to the speaker's 48 kHz signal, one slot at a time (`docs/PROTOCOL.md` §9.7).
/// Linear-phase bands that add back to the program exactly: neutral controls only delay it, and no controls
/// amplify any frequency. The `dsp` kernel `bank` is the reference.
public struct BandEqualizer: Sendable {
    /// The program leaves this much later than it enters.
    public static let latencyFrames = 784
    public static let latencyNanos: Int64 = 16_333_333
    /// Frames over which gains and corrections move to a new plan.
    static let rampFrames = 48_000

    private static let slot = ProgramPcmFrame.framesPerSlot
    private static let size = 2_048
    private static let maxCorrection = 144
    private static let bandFrames = maxCorrection + slot

    private struct Target: Sendable, Equatable {
        var gains: [Double]
        var delays: [Int]

        init(_ controls: BandControls) {
            gains = controls.gainsDb.map { gain in gain.map { min(1, pow(10, $0 / 20)) } ?? 0 }
            delays = controls.delaysNanos.map {
                min(BandEqualizer.maxCorrection, max(0, Int((Double($0) * 48 / 1_000_000).rounded())))
            }
        }
    }

    private var from: Target
    private var to: Target
    private var queued: Target?
    private var ramped = Self.rampFrames
    private var started = false
    /// The newest input last.
    private var window = [Double](repeating: 0, count: size)
    /// Each band's past, as far as a correction reaches, then its newest slot.
    private var bands = [[Double]](repeating: [Double](repeating: 0, count: bandFrames), count: FrequencyBands.count)

    /// Pass controls the plan's acceptance has verified.
    public init(_ controls: BandControls) {
        to = Target(controls)
        from = to
    }

    /// Moves to a new plan's controls: at once before any audio, else over one second, after a ramp under way.
    public mutating func retarget(_ controls: BandControls) {
        let next = Target(controls)
        if started {
            queued = next
        } else {
            to = next
        }
    }

    /// Starts over from silence at the latest controls.
    public mutating func reset() {
        to = queued ?? to
        queued = nil
        ramped = Self.rampFrames
        started = false
        window = [Double](repeating: 0, count: Self.size)
        for band in bands.indices { bands[band] = [Double](repeating: 0, count: Self.bandFrames) }
    }

    /// Filters 480 frames. The output holds the program `latencyFrames` earlier.
    mutating func process(_ input: [Float]) -> [Float] {
        precondition(input.count == Self.slot, "one slot")
        started = true
        if ramped == Self.rampFrames, let next = queued {
            queued = nil
            if next != to {
                from = to
                to = next
                ramped = 0
            }
        }
        window.removeFirst(Self.slot)
        window.append(contentsOf: input.lazy.map(Double.init))
        splitBands()

        var output = [Double](repeating: 0, count: Self.slot)
        let ramping = ramped < Self.rampFrames
        for band in bands.indices {
            bands[band].withUnsafeBufferPointer { samples in
                let gain = to.gains[band], at = Self.maxCorrection - to.delays[band]
                let past = from.gains[band], pastAt = Self.maxCorrection - from.delays[band]
                var index = 0
                while index < Self.slot {
                    var value = gain * samples[at + index]
                    if ramping {
                        let blend = Double(min(ramped + index, Self.rampFrames)) / Double(Self.rampFrames)
                        value += (past * samples[pastAt + index] - value) * (1 - blend)
                    }
                    output[index] += value
                    index += 1
                }
            }
        }
        if ramping { ramped = min(Self.rampFrames, ramped + Self.slot) }
        return output.map(Float.init)
    }

    /// Overlap-save with zero-phase responses, two real bands per inverse transform.
    private mutating func splitBands() {
        let filters = BandFilters.shared
        var spectrumRe = window
        var spectrumIm = [Double](repeating: 0, count: Self.size)
        filters.forward(&spectrumRe, &spectrumIm)
        var re = spectrumRe, im = spectrumIm
        for band in stride(from: 0, to: FrequencyBands.count, by: 2) {
            filters.apply(filters.responses[band], filters.responses[band + 1], spectrumRe, spectrumIm, &re, &im)
            filters.inverse(&re, &im)
            for (row, source) in [(band, re), (band + 1, im)] {
                bands[row].removeFirst(Self.slot)
                bands[row].append(contentsOf: source[Self.latencyFrames..<Self.latencyFrames + Self.slot])
            }
        }
    }
}

/// The six bands' responses and the transform they are applied with, shared by every equalizer.
private struct BandFilters: Sendable {
    static let shared = BandFilters()

    /// Per band, in bit-reversed bin order.
    private(set) var responses: [[Double]] = []
    private let size = 2_048
    private let cosines: [Double]
    private let sines: [Double]

    private init() {
        let angles = (0..<1_024).map { 2 * Double.pi * Double($0) / 2_048 }
        cosines = angles.map { cos($0) }
        sines = angles.map { sin($0) }
        // Band b is low-pass b less low-pass b − 1. The last band is everything above the last edge.
        var below = [Double](repeating: 0, count: size)
        for edge in FrequencyBands.edgesHz[1..<FrequencyBands.count] {
            let low = lowPass(cutoff: edge)
            responses.append(zip(low, below).map { $0 - $1 })
            below = low
        }
        responses.append(below.map { 1 - $0 })
    }

    /// A sinc under a Bohman window of three periods of `cutoff` on each side, whose spectrum is never negative.
    private func lowPass(cutoff: Double) -> [Double] {
        let rate = Double(ProgramPcmFrame.sampleRate)
        let half = min(BandEqualizer.latencyFrames, Int((3 * rate / cutoff).rounded()))
        var re = [Double](repeating: 0, count: size)
        var im = re
        var sum = 0.0
        for n in 0...half {
            let x = Double(n) / Double(half + 1)
            let bohman = (1 - x) * cos(Double.pi * x) + sin(Double.pi * x) / Double.pi
            let sinc = n == 0 ? 2 * cutoff / rate : sin(2 * Double.pi * cutoff * Double(n) / rate) / (Double.pi * Double(n))
            let tap = sinc * bohman
            sum += n == 0 ? tap : 2 * tap
            re[n] = tap
            if n > 0 { re[size - n] = tap }
        }
        for n in re.indices { re[n] /= sum }
        forward(&re, &im)
        return re
    }

    /// Decimation in frequency: natural order in, bit-reversed bins out. The loops below stay plain, so a debug
    /// build also keeps up with the audio.
    func forward(_ re: inout [Double], _ im: inout [Double]) {
        butterflies(&re, &im) { re, im, cosines, sines in
            var half = size / 2, step = 1
            while half >= 1 {
                var start = 0
                while start < size {
                    var a = start, turn = 0
                    while a < start + half {
                        let b = a + half, c = cosines[turn], s = sines[turn]
                        let ar = re[a], ai = im[a], br = re[b], bi = im[b]
                        re[a] = ar + br
                        im[a] = ai + bi
                        re[b] = (ar - br) * c + (ai - bi) * s
                        im[b] = (ai - bi) * c - (ar - br) * s
                        a += 1
                        turn += step
                    }
                    start += 2 * half
                }
                half /= 2
                step *= 2
            }
        }
    }

    /// Decimation in time: bit-reversed bins in, natural order out, unscaled.
    func inverse(_ re: inout [Double], _ im: inout [Double]) {
        butterflies(&re, &im) { re, im, cosines, sines in
            var half = 1, step = size / 2
            while half < size {
                var start = 0
                while start < size {
                    var a = start, turn = 0
                    while a < start + half {
                        let b = a + half, c = cosines[turn], s = sines[turn]
                        let ar = re[a], ai = im[a], br = re[b], bi = im[b]
                        let tr = br * c - bi * s, ti = bi * c + br * s
                        re[a] = ar + tr
                        im[a] = ai + ti
                        re[b] = ar - tr
                        im[b] = ai - ti
                        a += 1
                        turn += step
                    }
                    start += 2 * half
                }
                half *= 2
                step /= 2
            }
        }
    }

    /// Two bands of one spectrum, the second times i, so that one inverse transform returns both.
    func apply(
        _ first: [Double], _ second: [Double], _ spectrumRe: [Double], _ spectrumIm: [Double],
        _ re: inout [Double], _ im: inout [Double]
    ) {
        let scale = 1 / Double(size)
        butterflies(&re, &im) { re, im, _, _ in
            first.withUnsafeBufferPointer { first in
                second.withUnsafeBufferPointer { second in
                    spectrumRe.withUnsafeBufferPointer { spectrumRe in
                        spectrumIm.withUnsafeBufferPointer { spectrumIm in
                            var bin = 0
                            while bin < size {
                                let r = spectrumRe[bin] * scale, i = spectrumIm[bin] * scale
                                let f = first[bin], s = second[bin]
                                re[bin] = r * f - i * s
                                im[bin] = i * f + r * s
                                bin += 1
                            }
                        }
                    }
                }
            }
        }
    }

    private typealias Samples = UnsafeMutablePointer<Double>

    private func butterflies(
        _ re: inout [Double], _ im: inout [Double],
        _ run: (Samples, Samples, UnsafePointer<Double>, UnsafePointer<Double>) -> Void
    ) {
        re.withUnsafeMutableBufferPointer { re in
            im.withUnsafeMutableBufferPointer { im in
                cosines.withUnsafeBufferPointer { cosines in
                    sines.withUnsafeBufferPointer { run(re.baseAddress!, im.baseAddress!, cosines.baseAddress!, $0.baseAddress!) }
                }
            }
        }
    }
}
