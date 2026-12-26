import AVFoundation
import AudioToolbox
import ExpoModulesCore

struct T3Tone: Record {
  @Field var hz: Double = 0
  @Field var ms: Double = 0
}

/// Plays short tone sequences as system sounds, which never activate or reconfigure the app's
/// audio session, so a recording and other apps' music are left alone.
final class T3TonePlayer {
  static let shared = T3TonePlayer()

  private static let sampleRate = 44_100.0
  private static let volume = 0.35
  private static let fadeSamples = 220.0
  private var sounds: [String: SystemSoundID] = [:]

  func play(_ tones: [T3Tone]) throws {
    // iOS mutes haptics and system sounds during a recording unless the session allows them, so an
    // empty sequence still prepares the session for a haptic.
    try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
    guard !tones.isEmpty else { return }
    AudioServicesPlaySystemSound(try sound(for: tones))
  }

  private func sound(for tones: [T3Tone]) throws -> SystemSoundID {
    let key = tones.map { "\(Int($0.hz))x\(Int($0.ms))" }.joined(separator: "-")
    if let sound = sounds[key] { return sound }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("t3-tone-\(key).wav")
    try Self.wave(Self.samples(tones)).write(to: url, options: .atomic)
    var sound: SystemSoundID = 0
    let status = AudioServicesCreateSystemSoundID(url as CFURL, &sound)
    guard status == kAudioServicesNoError else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    sounds[key] = sound
    return sound
  }

  // Each tone fades in and out, because a wave cut off mid-cycle clicks.
  private static func samples(_ tones: [T3Tone]) -> [Int16] {
    tones.flatMap { tone -> [Int16] in
      let count = Int(tone.ms * sampleRate / 1_000)
      return (0..<max(0, count)).map { index in
        let fade = min(1, Double(min(index, count - 1 - index)) / fadeSamples)
        let wave = sin(2 * Double.pi * tone.hz * Double(index) / sampleRate)
        return Int16(wave * fade * volume * Double(Int16.max))
      }
    }
  }

  private static func wave(_ samples: [Int16]) -> Data {
    var data = Data()
    func append<Value: FixedWidthInteger>(_ value: Value) {
      withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    let byteCount = UInt32(samples.count * 2)
    data.append(contentsOf: Array("RIFF".utf8))
    append(36 + byteCount)
    data.append(contentsOf: Array("WAVEfmt ".utf8))
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(UInt32(sampleRate))
    append(UInt32(sampleRate) * 2)
    append(UInt16(2))
    append(UInt16(16))
    data.append(contentsOf: Array("data".utf8))
    append(byteCount)
    samples.forEach(append)
    return data
  }
}
