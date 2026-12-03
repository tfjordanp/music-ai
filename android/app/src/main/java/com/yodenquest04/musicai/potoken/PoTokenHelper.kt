package com.yodenquest04.musicai.potoken

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.future.future
import java.util.concurrent.CompletableFuture

/**
 * Java-friendly bridge for generating YouTube PoTokens from the worker thread
 * without ever using runBlocking (which deadlocks the WebView message loop).
 */
object PoTokenHelper {

    private const val TAG = "PoTokenHelper"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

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
     * Asynchronously generate a PoToken. Returns a [CompletableFuture] that the
     * Java worker thread can `.get()` without blocking the main Looper (the
     * suspended work runs on Dispatchers.Main.immediate internally).
     */
    @JvmStatic
    fun getPoTokenAsync(context: Context, url: String): CompletableFuture<PoTokenBundle?> {
        val videoId = extractVideoId(url)
        if (videoId == null) {
            Log.d(TAG, "getPoTokenAsync: could not extract videoId from url=$url")
            return CompletableFuture.completedFuture(null)
        }
        Log.d(TAG, "getPoTokenAsync: extracted videoId=$videoId")

        return scope.future {
            NewPipeInitializer.ensureInitialized()
            val gen = getGenerator(context)
            val result = gen.getPoTokenSuspend(videoId)
            PoTokenBundle(
                visitorData = result.visitorData,
                poToken = result.playerRequestPoToken,
                streamingPoToken = result.streamingDataPoToken,
            )
        }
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
