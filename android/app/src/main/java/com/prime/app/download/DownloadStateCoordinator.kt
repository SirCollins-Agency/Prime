package com.prime.app.download

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.ConcurrentHashMap

/**
 * Serializes terminal state transitions (completion finalization, pause and cancel) for one
 * download. Progress ticks stay lock-free because their DAO update is already conditional.
 *
 * Without this, a pause that lands right after the worker has written the last byte could be
 * reported to JS as paused while the worker is still finalizing the file and about to mark the
 * row COMPLETED (or vice versa). The lock makes one of those two outcomes win cleanly.
 */
object DownloadStateCoordinator {
    private val locks = ConcurrentHashMap<String, Mutex>()

    suspend fun <T> withLock(downloadId: String, block: suspend () -> T): T {
        val mutex = locks.computeIfAbsent(downloadId) { Mutex() }
        return mutex.withLock { block() }
    }
}
