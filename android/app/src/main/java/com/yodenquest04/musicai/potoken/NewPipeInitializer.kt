package com.yodenquest04.musicai.potoken

import android.util.Log
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.localization.ContentCountry
import org.schabi.newpipe.extractor.localization.Localization

/**
 * Lazily initializes the NewPipeExtractor global singleton.
 *
 * NewPipeExtractor must be initialized exactly once (with a Downloader and a
 * preferred Localization/ContentCountry) before any extractor call. This is
 * thread-safe and idempotent so it can be called from the worker thread right
 * before generating a PoToken.
 */
object NewPipeInitializer {

    private const val TAG = "NewPipeInitializer"

    @Volatile
    private var initialized = false

    @Synchronized
    fun ensureInitialized() {
        if (initialized) return
        try {
            NewPipe.init(
                OkHttpDownloader.create(),
                Localization("en", "US"),
                ContentCountry("US"),
            )
            initialized = true
            Log.d(TAG, "NewPipeExtractor initialized")
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to initialize NewPipeExtractor", t)
            throw t
        }
    }
}
