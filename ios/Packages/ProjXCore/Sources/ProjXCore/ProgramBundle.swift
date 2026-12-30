import Foundation

/// Consecutive program frames under one header (`docs/PROTOCOL.md` §10.8). What comes out is, byte for byte, the
/// program datagrams that went in, so everything behind the transport knows only those.
public enum ProgramBundle {
    private static let format: UInt32 = 0x5058_4201
    private static let headerBytes = 32
    static let maxBytes = 1_200
    static let maxFrames = 8

    /// The frames in a datagram or bundle, in order. Empty when it is neither.
    public static func unpack(_ datagram: Data) -> [Data] {
        if ProgramDatagram.parse(datagram) != nil { return [datagram] }
        guard datagram.count > headerBytes, datagram.count <= maxBytes else { return [] }
        return datagram.withUnsafeBytes { bytes in
            func integer<T: FixedWidthInteger>(_ offset: Int, as type: T.Type) -> T { T(bigEndian: bytes.loadUnaligned(fromByteOffset: offset, as: type)) }
            guard integer(0, as: UInt32.self) == format else { return [] }
            let epoch = integer(4, as: UInt32.self)
            var sequence = integer(8, as: Int64.self), capture = integer(16, as: Int64.self), presentation = integer(24, as: Int64.self)
            var frames: [Data] = [], at = headerBytes
            while at < bytes.count {
                if !frames.isEmpty {
                    guard at + 4 <= bytes.count, sequence < .max, let nextCapture = advanced(capture, by: integer(at, as: Int16.self)),
                          let nextPresentation = advanced(presentation, by: integer(at + 2, as: Int16.self)) else { return [] }
                    (sequence, capture, presentation) = (sequence + 1, nextCapture, nextPresentation)
                    at += 4
                }
                guard at + 2 <= bytes.count else { return [] }
                let payload = at + 2, end = payload + Int(integer(at, as: UInt16.self))
                guard end > payload, end - payload <= ProgramDatagram.maxPayloadBytes, end <= bytes.count, frames.count < maxFrames,
                      epoch > 0, sequence >= 0, presentation >= capture else { return [] }
                frames.append(ProgramDatagram(
                    epoch: epoch, sequence: sequence, captureReferenceNanos: capture, presentationReferenceNanos: presentation,
                    payload: Data(bytes[payload..<end])
                ).encode())
                at = end
            }
            return frames.count >= 2 ? frames : []
        }
    }

    /// Packs valid frames, given in order, into as few datagrams as hold them. Only consecutive frames of one epoch
    /// share a bundle, and one that shares with none stays as it is.
    public static func pack(_ frames: [Data]) -> [Data] {
        var datagrams: [Data] = [], bundle = Data(), first = Data(), last: ProgramDatagram?, count = 0
        func close() { if count > 0 { datagrams.append(count == 1 ? first : bundle) } }
        for data in frames {
            guard let frame = ProgramDatagram.parse(data) else { continue }
            if let last, count < maxFrames, bundle.count + 6 + frame.payload.count <= maxBytes, let steps = steps(from: last, to: frame) {
                append(steps.capture, to: &bundle)
                append(steps.presentation, to: &bundle)
                count += 1
            } else {
                close()
                (first, count, bundle) = (data, 1, Data())
                append(format, to: &bundle)
                bundle.append(data.dropFirst(4).prefix(headerBytes - 4))
            }
            append(UInt16(frame.payload.count), to: &bundle)
            bundle.append(frame.payload)
            last = frame
        }
        close()
        return datagrams
    }

    /// How far the two instants moved beyond one slot, or nil when the frames cannot share a bundle.
    private static func steps(from last: ProgramDatagram, to next: ProgramDatagram) -> (capture: Int16, presentation: Int16)? {
        guard next.epoch == last.epoch, last.sequence < .max, next.sequence == last.sequence + 1,
              let capture = step(from: last.captureReferenceNanos, to: next.captureReferenceNanos),
              let presentation = step(from: last.presentationReferenceNanos, to: next.presentationReferenceNanos) else { return nil }
        return (capture, presentation)
    }

    private static func step(from last: Int64, to next: Int64) -> Int16? {
        let (moved, overflow) = next.subtractingReportingOverflow(last)
        return overflow || moved < 0 ? nil : Int16(exactly: moved - DeliveryWindowEstimator.frameDurationNanos)
    }

    private static func advanced(_ instant: Int64, by step: Int16) -> Int64? {
        let (next, overflow) = instant.addingReportingOverflow(DeliveryWindowEstimator.frameDurationNanos + Int64(step))
        return overflow ? nil : next
    }

    private static func append(_ value: some FixedWidthInteger, to bytes: inout Data) {
        withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) }
    }
}
