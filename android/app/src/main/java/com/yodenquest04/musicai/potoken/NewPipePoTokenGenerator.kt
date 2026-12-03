package com.yodenquest04.musicai.potoken

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.services.youtube.InnertubeClientRequestInfo
import org.schabi.newpipe.extractor.services.youtube.PoTokenProvider
import org.schabi.newpipe.extractor.services.youtube.PoTokenResult
import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper

class NewPipePoTokenGenerator(
    private val appContext: Context,
) : PoTokenProvider {

    val TAG = NewPipePoTokenGenerator::class.simpleName

    private val supportsWebView by lazy {
        runCatching { CookieManager.getInstance() }.isSuccess
    }

    private object WebPoTokenGenLock

    private var webPoTokenVisitorData: String? = null
    private var webPoTokenStreamingPot: String? = null
    private var webPoTokenGenerator: PoTokenWebView? = null

    /**
     * Blocking (interface-required) entry point. NewPipe's own extractor may call
     * this; our app path always goes through [getPoTokenSuspend] to avoid
     * deadlocking the WebView message loop with runBlocking.
     */
    override fun getWebClientPoToken(videoId: String): PoTokenResult? {
        if (!supportsWebView) {
            Log.w(TAG, "getWebClientPoToken: WebView unsupported, returning null")
            return null
        }
        return kotlin.runCatching {
            kotlinx.coroutines.runBlocking {
                getPoTokenSuspend(videoId, forceRecreate = false)
            }
        }.onFailure {
            Log.e(TAG, "getWebClientPoToken failed for videoId=$videoId", it)
        }.getOrNull()
    }

    /**
     * Suspending, non-blocking PoToken generator. The WebView handshake runs on
     * the Main dispatcher so the WebView's message loop is pumped correctly; no
     * runBlocking is used anywhere in the app path.
     */
    suspend fun getPoTokenSuspend(videoId: String, forceRecreate: Boolean = false): PoTokenResult =
        withContext(Dispatchers.Main) {
            ensureGenerator(forceRecreate = forceRecreate)
            val generator = webPoTokenGenerator
                ?: throw IllegalStateException("PoTokenWebView was not initialized")
            val visitorData = webPoTokenVisitorData
                ?: throw IllegalStateException("visitorData missing")
            val streamingPot = webPoTokenStreamingPot
                ?: throw IllegalStateException("streamingPot missing")

            // The player PoToken is per-video, generated fresh each call (cheap).
            val playerPot = generatePlayerToken(generator, videoId)

            PoTokenResult(visitorData, playerPot, streamingPot)
        }

    /**
     * (Re)creates the cached WebView + visitorData + streamingPoToken when needed.
     * Suspension points (getNewPoTokenGenerator / generatePoToken) are performed
     * OUTSIDE the synchronized block so the WebView's main-thread message loop is
     * never blocked while holding the lock.
     */
    private suspend fun ensureGenerator(forceRecreate: Boolean) {
        val needsRecreate = synchronized(WebPoTokenGenLock) {
            webPoTokenGenerator == null || forceRecreate || webPoTokenGenerator!!.isExpired()
        }

        if (!needsRecreate) return

        // Close the old generator (fire-and-forget on main).
        synchronized(WebPoTokenGenLock) {
            webPoTokenGenerator?.let { old -> Handler(Looper.getMainLooper()).post { old.close() } }
        }

        // (Re)create on the Main dispatcher, outside any lock so the WebView can
        // pump its own message queue.
        val (newGenerator, visitorData, streamingPot) = createGenerator()

        synchronized(WebPoTokenGenLock) {
            webPoTokenGenerator = newGenerator
            webPoTokenVisitorData = visitorData
            webPoTokenStreamingPot = streamingPot
        }
    }

    private suspend fun createGenerator(): Triple<PoTokenWebView, String, String> {
        // Network I/O (client version + visitor data) MUST run off the main
        // thread. Android's StrictMode forbids network on Dispatchers.Main.
        val (innertubeClientRequestInfo, visitorData) = withContext(Dispatchers.IO) {
            val requestInfo = InnertubeClientRequestInfo.ofWebClient()
            requestInfo.clientInfo.clientVersion =
                YoutubeParsingHelper.getClientVersion()

            val vd = YoutubeParsingHelper.getVisitorDataFromInnertube(
                requestInfo,
                NewPipe.getPreferredLocalization(),
                NewPipe.getPreferredContentCountry(),
                YoutubeParsingHelper.getYouTubeHeaders(),
                YoutubeParsingHelper.YOUTUBEI_V1_URL,
                null,
                false
            )
            requestInfo to vd
        }

        // WebView creation + BotGuard handshake MUST run on the main thread.
        val generator = withContext(Dispatchers.Main) {
            PoTokenWebView.getNewPoTokenGenerator(appContext)
        }
        val streamingPot = generator.generatePoToken(visitorData)

        return Triple(generator, visitorData, streamingPot)
    }

    private suspend fun generatePlayerToken(generator: PoTokenWebView, videoId: String): String {
        return try {
            generator.generatePoToken(videoId)
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to obtain player poToken, recreating and retrying", t)
            // Recreate the generator once and retry.
            ensureGenerator(forceRecreate = true)
            val freshGenerator = webPoTokenGenerator
                ?: throw IllegalStateException("PoTokenWebView was not initialized after recreate")
            freshGenerator.generatePoToken(videoId)
        }
    }
}
