package expo.modules.t3nativecontrols

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

private const val SAMPLE_RATE = 44_100
private const val VOLUME = 0.35
private const val FADE_SAMPLES = SAMPLE_RATE / 200
private const val RELEASE_MARGIN_MS = 150L

class T3Tone : Record {
  @Field
  val hz: Double = 0.0

  @Field
  val ms: Double = 0.0
}

/** Plays without audio focus, so a running recording and other apps' music are left alone. */
internal suspend fun playTones(tones: List<T3Tone>) = withContext(Dispatchers.IO) {
  val samples = toneSamples(tones)
  if (samples.isEmpty()) return@withContext
  val track = AudioTrack.Builder()
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()
    )
    .setAudioFormat(
      AudioFormat.Builder()
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(SAMPLE_RATE)
        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .build()
    )
    .setTransferMode(AudioTrack.MODE_STATIC)
    .setBufferSizeInBytes(samples.size * Short.SIZE_BYTES)
    .build()
  try {
    track.write(samples, 0, samples.size)
    track.play()
    delay(samples.size * 1_000L / SAMPLE_RATE + RELEASE_MARGIN_MS)
  } finally {
    track.release()
  }
}

// Each tone fades in and out, because a wave cut off mid-cycle clicks.
internal fun toneSamples(tones: List<T3Tone>): ShortArray =
  tones.flatMap { tone ->
    val count = (tone.ms * SAMPLE_RATE / 1_000).toInt()
    List(count) { index ->
      val fade = min(1.0, min(index, count - 1 - index).toDouble() / FADE_SAMPLES)
      val wave = sin(2 * PI * tone.hz * index / SAMPLE_RATE)
      (wave * fade * VOLUME * Short.MAX_VALUE).toInt().toShort()
    }
  }.toShortArray()
