package com.yodenquest04.musicai.potoken

import android.content.Context
import android.util.Log

/**
 * Bridge for the Java `YtdlPlugin` to access PoToken generation from Kotlin.
 */
object PoTokenHelper {

    private const val TAG = "PoTokenHelper"

    private var generator: NewPipePoTokenGenerator? = null

    private fun getGenerator(context: Context): NewPipePoTokenGenerator {
        val ctx = context.applicationContext
        var gen = generator
        if (gen == null) {
            gen = NewPipePoTokenGenerator(ctx)
            generator = gen
        }
        return gen
    }

    /**
     * Resolves the YouTube video ID from a URL, then attempts to obtain a
     * web-client PoToken. Returns null if it cannot be generated.
     */
    @JvmStatic
    fun getPoToken(context: Context, url: String): PoTokenBundle? {
        return runCatching {
            val videoId = extractVideoId(url) ?: return@runCatching null

            val gen = getGenerator(context)
            val result = gen.getWebClientPoToken(videoId) ?: return@runCatching null

            PoTokenBundle(
                visitorData = result.visitorData,
                poToken = result.playerRequestPoToken,
                streamingPoToken = result.streamingDataPoToken,
            )
        }.onFailure {
            Log.e(TAG, "Failed to generate poToken", it)
        }.getOrNull()
    }

    private fun extractVideoId(url: String): String? {
        val patterns = listOf(
            Regex("""[?&]v=([A-Za-z0-9_-]{11})"""),
            Regex("""youtu\.be/([A-Za-z0-9_-]{11})"""),
            Regex("""/shorts/([A-Za-z0-9_-]{11})"""),
        )
        for (p in patterns) {
            p.find(url)?.groupValues?.getOrNull(1)?.let { return it }
        }
        return null
    }
}

data class PoTokenBundle(
    val visitorData: String,
    val poToken: String,
    val streamingPoToken: String?,
)
