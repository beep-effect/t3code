internal import AVFoundation
internal import AudioToolbox
internal import Foundation
internal import UIKit

/// Short generated tones and vibrations that say what happened without looking at the screen.
/// System sounds leave the app's audio session alone, so they play whether or not dictation holds it.
@MainActor
enum CuePlayer {
  private static let sampleRate = 44_100
  private static let amplitude = 0.35
  private static var sounds: [String: SystemSoundID] = [:]

  nonisolated static func play(frequencies: [Double], durations: [Double], vibration: [Double]) {
    Task { @MainActor in
      // iOS mutes both while a session records, unless the session asks for them.
      try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
      vibrate(vibration)
      if let soundID = soundID(frequencies: frequencies, durations: durations) {
        AudioServicesPlaySystemSound(soundID)
      }
    }
  }

  private static func vibrate(_ pattern: [Double]) {
    guard !pattern.isEmpty else { return }
    let generator = UIImpactFeedbackGenerator(style: .medium)
    generator.prepare()
    var offset = 0.0
    for (index, milliseconds) in pattern.enumerated() {
      if index.isMultiple(of: 2) {
        DispatchQueue.main.asyncAfter(deadline: .now() + offset / 1_000) {
          generator.impactOccurred()
        }
      }
      offset += milliseconds
    }
  }

  private static func soundID(frequencies: [Double], durations: [Double]) -> SystemSoundID? {
    guard !frequencies.isEmpty else { return nil }
    let key = zip(frequencies, durations).map { "\(Int($0))-\(Int($1))" }.joined(separator: "_")
    if let sound = sounds[key] { return sound }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("cue-\(key).wav")
    var sound: SystemSoundID = 0
    guard (try? wav(frequencies: frequencies, durations: durations).write(to: url)) != nil,
      AudioServicesCreateSystemSoundID(url as CFURL, &sound) == kAudioServicesNoError
    else { return nil }
    sounds[key] = sound
    return sound
  }

  private static func wav(frequencies: [Double], durations: [Double]) -> Data {
    // Ramps each tone in and out, since a hard edge clicks.
    let fadeSamples = Double(sampleRate) / 200
    var samples = Data()
    for (hz, milliseconds) in zip(frequencies, durations) {
      let count = Int(Double(sampleRate) * milliseconds / 1_000)
      for index in 0..<count {
        let fade = min(1, Double(min(index, count - 1 - index)) / fadeSamples)
        let phase = 2 * Double.pi * hz * Double(index) / Double(sampleRate)
        append(Int16(sin(phase) * fade * amplitude * Double(Int16.max)), to: &samples)
      }
    }
    var data = Data("RIFF".utf8)
    append(UInt32(36 + samples.count), to: &data)
    data.append(Data("WAVEfmt ".utf8))
    append(UInt32(16), to: &data)
    append(UInt16(1), to: &data)
    append(UInt16(1), to: &data)
    append(UInt32(sampleRate), to: &data)
    append(UInt32(sampleRate * 2), to: &data)
    append(UInt16(2), to: &data)
    append(UInt16(16), to: &data)
    data.append(Data("data".utf8))
    append(UInt32(samples.count), to: &data)
    data.append(samples)
    return data
  }

  private static func append<Value: FixedWidthInteger>(_ value: Value, to data: inout Data) {
    withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
  }
}
