package com.yodenquest04.musicai.potoken

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.annotation.MainThread
import com.yodenquest04.musicai.BuildConfig
import com.yodenquest04.musicai.potoken.JavascriptUtil.parseChallengeData
import com.yodenquest04.musicai.potoken.JavascriptUtil.parseIntegrityTokenData
import com.yodenquest04.musicai.potoken.JavascriptUtil.stringToU8
import com.yodenquest04.musicai.potoken.JavascriptUtil.u8ToBase64
import com.google.gson.Gson
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Headers.Companion.toHeaders
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import kotlin.coroutines.Continuation
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class PoTokenWebView private constructor(
    context: Context,
    private val generatorContinuation: Continuation<PoTokenWebView>,
) {
    private val webView = WebView(context)
    private val poTokenContinuations = mutableMapOf<String, Continuation<String>>()
    private val exceptionHandler = CoroutineExceptionHandler { _, exception ->
        onInitializationError(exception)
    }
    private var expirationEpochMillis: Long = 0L

    init {
        webView.settings.apply {
            javaScriptEnabled = true
            if (Build.VERSION.SDK_INT >= 26) {
                safeBrowsingEnabled = false
            }
            userAgentString = USER_AGENT
            // NOTE: keep network loads enabled. The BotGuard program is fetched
            // from a remote trustedResourceUrl obtained from the Create/GenerateIT
            // endpoints, so a fully-offline WebView never initializes the VM and
            // downloadAndRunBotguard() never completes.
            blockNetworkLoads = false
        }

        // Instrument the WebView so failures are visible in logcat instead of
        // hanging silently for minutes.
        webView.webChromeClient = object : android.webkit.WebChromeClient() {
            override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
                Log.d(TAG, "[JS] ${message.message()} (${message.lineNumber()})")
                return super.onConsoleMessage(message)
            }
        }
        webView.webViewClient = object : android.webkit.WebViewClient() {
            private var botguardStarted = false

            override fun onPageFinished(view: WebView?, url: String?) {
                Log.d(TAG, "onPageFinished: $url")
                super.onPageFinished(view, url)
                // Deterministically kick off the BotGuard handshake once the page
                // (and its <head> JS) has loaded. The injected <script> approach is
                // unreliable through loadDataWithBaseURL and was leaving the
                // generator stalled. Call it directly here: onPageFinished already
                // runs on the main thread, and downloadAndRunBotguard() immediately
                // dispatches its network work to Dispatchers.IO, so it won't block.
                if (!botguardStarted) {
                    botguardStarted = true
                    Log.d(TAG, "onPageFinished -> invoking downloadAndRunBotguard()")
                    downloadAndRunBotguard()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: android.webkit.WebResourceRequest,
                error: android.webkit.WebResourceError,
            ) {
                Log.e(TAG, "onReceivedError: ${error.description} for ${request.url}")
                super.onReceivedError(view, request, error)
            }
        }

        webView.addJavascriptInterface(this, JS_INTERFACE)
    }

    private fun loadHtmlAndObtainBotguard(context: Context) {
        if (BuildConfig.DEBUG) {
            Log.d(TAG, "loadHtmlAndObtainBotguard() called")
        }

        CoroutineScope(Dispatchers.IO).launch(exceptionHandler) {
            try {
                val html = context.assets.open("po_token.html").bufferedReader().use { it.readText() }

                withContext(Dispatchers.Main) {
                    // The WebViewClient set in init() invokes
                    // downloadAndRunBotguard() from onPageFinished(). Load the raw
                    // HTML here (no injected <script>) so the BotGuard handshake is
                    // driven deterministically from that callback.
                    webView.loadDataWithBaseURL(
                        "https://www.youtube.com",
                        html,
                        "text/html",
                        "utf-8",
                        null,
                    )
                }
            } catch (e: Exception) {
                onInitializationError(e)
            }
        }
    }

    @JavascriptInterface
    fun downloadAndRunBotguard() {
        if (BuildConfig.DEBUG) {
            Log.d(TAG, "downloadAndRunBotguard() called")
        }

        CoroutineScope(Dispatchers.IO).launch(exceptionHandler) {
            val responseBody = makeBotguardServiceRequest(
                "https://www.youtube.com/api/jnn/v1/Create",
                listOf(REQUEST_KEY)
            )
            val parsedChallengeData = parseChallengeData(responseBody)

            withContext(Dispatchers.Main) {
                webView.evaluateJavascript(
                    """try {
                        data = $parsedChallengeData
                        runBotGuard(data).then(function (result) {
                            this.webPoSignalOutput = result.webPoSignalOutput
                            $JS_INTERFACE.onRunBotguardResult(result.botguardResponse)
                        }, function (error) {
                            $JS_INTERFACE.onJsInitializationError(error + "\n" + error.stack)
                        })
                    } catch (error) {
                        $JS_INTERFACE.onJsInitializationError(error + "\n" + error.stack)
                    }""",
                    null
                )
            }
        }
    }

    @JavascriptInterface
    fun onJsInitializationError(error: String) {
        if (BuildConfig.DEBUG) {
            Log.e(TAG, "Initialization error from JavaScript: $error")
        }
        onInitializationError(Exception(error))
    }

    @JavascriptInterface
    fun onRunBotguardResult(botguardResponse: String) {
        CoroutineScope(Dispatchers.IO).launch(exceptionHandler) {
            val response = makeBotguardServiceRequest(
                "https://www.youtube.com/api/jnn/v1/GenerateIT",
                listOf(REQUEST_KEY, botguardResponse)
            )
            val (integrityToken, expirationTimeInSeconds) = parseIntegrityTokenData(response)

            expirationEpochMillis = System.currentTimeMillis() + (expirationTimeInSeconds - 600) * 1000

            withContext(Dispatchers.Main) {
                webView.evaluateJavascript(
                    "this.integrityToken = $integrityToken"
                ) {
                    if (BuildConfig.DEBUG) {
                        Log.d(TAG, "initialization finished, expiration=${expirationTimeInSeconds}s")
                    }

                    generatorContinuation.resume(this@PoTokenWebView)
                }
            }
        }
    }

    suspend fun generatePoToken(identifier: String): String {
        if (BuildConfig.DEBUG) {
            Log.d(TAG, "generatePoToken() called with identifier $identifier")
        }

        return suspendCancellableCoroutine { continuation ->
            poTokenContinuations[identifier] = continuation
            val u8Identifier = stringToU8(identifier)

            Handler(Looper.getMainLooper()).post {
                webView.evaluateJavascript(
                    """try {
                        identifier = "$identifier"
                        u8Identifier = $u8Identifier
                        poTokenU8 = obtainPoToken(webPoSignalOutput, integrityToken, u8Identifier)
                        poTokenU8String = ""
                        for (i = 0; i < poTokenU8.length; i++) {
                            if (i != 0) poTokenU8String += ","
                            poTokenU8String += poTokenU8[i]
                        }
                        $JS_INTERFACE.onObtainPoTokenResult(identifier, poTokenU8String)
                    } catch (error) {
                        $JS_INTERFACE.onObtainPoTokenError(identifier, error + "\n" + error.stack)
                    }""",
                ) {}
            }
        }
    }

    @JavascriptInterface
    fun onObtainPoTokenError(identifier: String, error: String) {
        if (BuildConfig.DEBUG) {
            Log.e(TAG, "obtainPoToken error from JavaScript: $error")
        }
        poTokenContinuations.remove(identifier)?.resumeWithException(Exception(error))
    }

    @JavascriptInterface
    fun onObtainPoTokenResult(identifier: String, poTokenU8: String) {
        if (BuildConfig.DEBUG) {
            Log.d(TAG, "Generated poToken (before decoding): identifier=$identifier poTokenU8=$poTokenU8")
        }

        val poToken = try {
            u8ToBase64(poTokenU8)
        } catch (t: Throwable) {
            poTokenContinuations.remove(identifier)?.resumeWithException(t)
            return
        }

        if (BuildConfig.DEBUG) {
            Log.d(TAG, "Generated poToken: identifier=$identifier poToken=$poToken")
        }

        poTokenContinuations.remove(identifier)?.resume(poToken)
    }

    fun isExpired(): Boolean {
        return System.currentTimeMillis() > expirationEpochMillis
    }

    private suspend fun makeBotguardServiceRequest(url: String, data: List<String>): String =
        withContext(Dispatchers.IO) {
            val requestBuilder = okhttp3.Request.Builder()
                .post(Gson().toJson(data).toRequestBody())
                .headers(
                    mapOf(
                        "User-Agent" to USER_AGENT,
                        "Accept" to "application/json",
                        "Content-Type" to "application/json+protobuf",
                        "x-goog-api-key" to GOOGLE_API_KEY,
                        "x-user-agent" to "grpc-web-javascript/0.1",
                    ).toHeaders()
                )
                .url(url)

            val response = withContext(Dispatchers.IO) {
                httpClient.newCall(requestBuilder.build()).execute()
            }

            val httpCode = response.code
            if (httpCode != 200) {
                throw Exception("Invalid response code: $httpCode")
            } else {
                withContext(Dispatchers.IO) { response.body.string() }
            }
        }

    private fun onInitializationError(error: Throwable) {
        CoroutineScope(Dispatchers.Main).launch {
            close()
            generatorContinuation.resumeWithException(error)
        }
    }

    @MainThread
    fun close() = with(webView) {
        clearHistory()
        clearCache(true)
        loadUrl("about:blank")
        onPause()
        removeAllViews()
        destroy()
    }

    companion object {
        private const val TAG = "PoTokenWebView"
        private var GOOGLE_API_KEY = "AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw"
        private const val REQUEST_KEY = "O43z0dpjhgX20SCx4KAo"
        private const val USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.3"

        private const val JS_INTERFACE = "PoTokenWebView"

        private val httpClient = OkHttpClient.Builder()
            .build()

        suspend fun getNewPoTokenGenerator(context: Context): PoTokenWebView {
            return withContext(Dispatchers.Main) {
                suspendCancellableCoroutine { cont ->
                    val potWv = PoTokenWebView(context, cont)
                    potWv.loadHtmlAndObtainBotguard(context)
                }
            }
        }
    }
}
