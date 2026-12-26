package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/** Short generated tones and vibrations that say what happened without looking at the screen. */
internal object CuePlayer {
  private const val SAMPLE_RATE = 44_100
  private const val AMPLITUDE = 0.35
  // Ramps each tone in and out, since a hard edge clicks.
  private const val FADE_SAMPLES = SAMPLE_RATE / 200
  private const val RELEASE_DELAY_MS = 500L

  private val handler = Handler(Looper.getMainLooper())

  fun play(context: Context, frequencies: DoubleArray, durations: DoubleArray, vibration: DoubleArray) {
    // Feedback must never fail the action it reports.
    runCatching { vibrate(context, vibration) }
    runCatching { playTones(frequencies, durations) }
  }

  private fun vibrate(context: Context, pattern: DoubleArray) {
    if (pattern.isEmpty()) return
    val vibrator = context.getSystemService(Vibrator::class.java) ?: return
    // Android's waveform starts with a wait.
    val timings = longArrayOf(0) + pattern.map { it.toLong() }
    vibrator.vibrate(VibrationEffect.createWaveform(timings, -1))
  }

  private fun playTones(frequencies: DoubleArray, durations: DoubleArray) {
    val samples = renderTones(frequencies, durations)
    if (samples.isEmpty()) return
    val track = AudioTrack.Builder()
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build(),
      )
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(SAMPLE_RATE)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build(),
      )
      .setTransferMode(AudioTrack.MODE_STATIC)
      .setBufferSizeInBytes(samples.size * Short.SIZE_BYTES)
      .build()
    try {
      track.write(samples, 0, samples.size)
      track.play()
    } finally {
      handler.postDelayed({ track.release() }, samples.size * 1_000L / SAMPLE_RATE + RELEASE_DELAY_MS)
    }
  }

  private fun renderTones(frequencies: DoubleArray, durations: DoubleArray): ShortArray {
    val tones = frequencies.zip(durations)
    return tones.flatMap { (hz, ms) ->
      val count = (SAMPLE_RATE * ms / 1_000).toInt()
      List(count) { index ->
        val fade = min(1.0, min(index, count - 1 - index).toDouble() / FADE_SAMPLES)
        (sin(2 * PI * hz * index / SAMPLE_RATE) * fade * AMPLITUDE * Short.MAX_VALUE).toInt().toShort()
      }
    }.toShortArray()
  }
}
