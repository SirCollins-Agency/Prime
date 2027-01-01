package com.prime.app.download

import android.util.Log
import androidx.lifecycle.LiveData
import androidx.lifecycle.Observer
import androidx.work.*
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import java.io.File
import java.util.*
import androidx.work.await

class DownloadModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val downloadDao = DownloadDatabase.getInstance(reactContext).downloadDao()
    private val workManager = WorkManager.getInstance(reactContext)
    private class WorkObserverBinding(
        val liveData: LiveData<List<WorkInfo>>,
        val observer: Observer<List<WorkInfo>>,
    )
    // Map to store work observers by download ID together with the LiveData they were attached to.
    private val workObservers = mutableMapOf<String, WorkObserverBinding>()

    init {
        Log.d(TAG, "Initializing DownloadModule")

        scope.launch {
            Log.d(TAG, "Logging initial download database state")
            logEntireDownloadDatabase()
        }
    }

    override fun getName() = "DownloadModule"

    @ReactMethod
    fun addListener(eventName: String) {
        Log.d(TAG, "Adding listener for event: $eventName")
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        Log.d(TAG, "Removing $count listeners")
    }

    private fun sendEvent(eventName: String, params: WritableMap) {
        Log.d(TAG, "Sending event: $eventName with params: $params")
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(eventName, params)
    }

    private fun removeWorkObserver(downloadId: String, expected: Observer<List<WorkInfo>>? = null) {
        val binding = workObservers[downloadId] ?: return
        if (expected != null && binding.observer !== expected) return
        workObservers.remove(downloadId)
        Log.d(TAG, "Removing work observer for download: $downloadId")
        binding.liveData.removeObserver(binding.observer)
    }

    @ReactMethod
    fun startDownload(url: String, config: ReadableMap, promise: Promise) {
        Log.d(TAG, "Starting download with config: $config")
        scope.launch {
            try {
                val downloadId = UUID.randomUUID().toString()
                Log.d(TAG, "Generated download ID: $downloadId")

                val destination = config.getString("destination")
                    ?: throw IllegalArgumentException("Destination path is required")
                Log.d(TAG, "Destination path: $destination")

                // Extract authorization token if provided
                val authToken = if (config.hasKey("authToken")) config.getString("authToken") else null
                if (authToken != null) {
                    Log.d(TAG, "Authorization token provided for download")
                }

                val networkType = when (config.getString("networkType")) {
                    "WIFI" -> NetworkType.WIFI
                    else -> NetworkType.ANY
                }
                Log.d(TAG, "Network type: $networkType")

                val progressInterval = if (config.hasKey("progressInterval")) {
                    config.getDouble("progressInterval").toLong()
                } else {
                    DownloadWorker.DEFAULT_PROGRESS_INTERVAL
                }
                Log.d(TAG, "Progress interval: $progressInterval ms")
                val expectedSize = if (config.hasKey("expectedSize")) {
                    maxOf(0L, config.getDouble("expectedSize").toLong())
                } else {
                    0L
                }
                Log.d(TAG, "Expected size: $expectedSize bytes")

                val download = DownloadEntity(
                    id = downloadId,
                    url = url,
                    destination = destination,
                    totalBytes = expectedSize,
                    downloadedBytes = 0,
                    status = DownloadStatus.QUEUED,
                    priority = config.getInt("priority") ?: 0,
                    networkType = networkType,
                    createdAt = System.currentTimeMillis(),
                    authToken = authToken
                )

                withContext(Dispatchers.IO) {
                    Log.d(TAG, "Inserting download into database: $download")
                    downloadDao.insertDownload(download)
                }

                val workRequest = DownloadWorker.createWorkRequest(downloadId, progressInterval, expectedSize)
                Log.d(TAG, "Created work request: ${workRequest.id}")

                createAndRegisterObserver(downloadId)

                // Enqueue the work
                workManager.enqueueUniqueWork(
                    getWorkName(downloadId),
                    androidx.work.ExistingWorkPolicy.REPLACE,
                    workRequest
                )

                val response = Arguments.createMap().apply {
                    putString("downloadId", downloadId)
                }
                Log.d(TAG, "Resolving promise with download ID: $downloadId")
                promise.resolve(response)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to start download", e)
                promise.reject("DOWNLOAD_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun reattachDownloadObserver(downloadId: String, promise: Promise) {
        Log.d(TAG, "Re-attaching observer for download: $downloadId")
        scope.launch {
            try {
                val download = withContext(Dispatchers.IO) {
                    downloadDao.getDownload(downloadId)
                }

                if (download == null) {
                    Log.w(TAG, "No download found to re-attach observer: $downloadId")
                    promise.reject("DOWNLOAD_NOT_FOUND", "Download not found")
                    return@launch
                }

                createAndRegisterObserver(downloadId)

                Log.d(TAG, "Successfully re-attached observer for download: $downloadId")
                promise.resolve(true)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to re-attach observer for download: $downloadId", e)
                promise.reject("REATTACH_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun getActiveDownloads(promise: Promise) {
        Log.d(TAG, "Getting active downloads")
        scope.launch {
            try {
                val downloads = withContext(Dispatchers.IO) {
                    Log.d(TAG, "Fetching downloads from database")
                    downloadDao.getAllDownloads().first()
                        .filter {
                            it.status == DownloadStatus.QUEUED ||
                            it.status == DownloadStatus.RUNNING ||
                            it.status == DownloadStatus.PAUSED
                        }
                }
                Log.d(TAG, "Found ${downloads.size} active downloads")

                val result = Arguments.createArray()
                downloads.forEach { download ->
                    Log.d(TAG, "Processing download: ${download.id}")
                    result.pushMap(Arguments.createMap().apply {
                        putString("id", download.id)
                        putString("url", download.url)
                        putString("destination", download.destination)
                        putDouble("progress",
                            if (download.totalBytes > 0)
                                (download.downloadedBytes.toDouble() / download.totalBytes.toDouble()) * 100
                            else 0.0
                        )
                        putDouble("bytesWritten", download.downloadedBytes.toDouble())
                        putDouble("totalBytes", download.totalBytes.toDouble())
                        putString("status", download.status.name)
                    })
                }
                Log.d(TAG, "Resolving promise with ${downloads.size} downloads")
                promise.resolve(result)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to get active downloads", e)
                promise.reject("FETCH_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun logDownloadDatabase(promise: Promise) {
        Log.d(TAG, "Logging download database state (requested from JS)")
        scope.launch {
            try {
                logEntireDownloadDatabase()
                promise.resolve(true)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to log download database", e)
                promise.reject("LOG_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun pauseDownload(downloadId: String, promise: Promise) {
        Log.d(TAG, "Pausing download: $downloadId")
        scope.launch {
            try {
                // Serialize the state transition with worker finalization. If the worker already
                // owns the coordinator lock it finishes and marks COMPLETED; otherwise this
                // atomically marks PAUSED and the worker will leave the `.part` file untouched.
                val paused = DownloadStateCoordinator.withLock(downloadId) {
                    withContext(Dispatchers.IO) {
                        downloadDao.pauseIfActive(downloadId) > 0
                    }
                }
                if (!paused) {
                    Log.d(TAG, "Download $downloadId is no longer active; not pausing")
                    promise.resolve(false)
                    return@launch
                }

                // Stop the active coroutine outside the lock; the worker preserves `.part`.
                val operation = workManager.cancelUniqueWork(getWorkName(downloadId))
                withContext(Dispatchers.IO) {
                    try { operation.result.await() } catch (e: Exception) {
                        Log.e(TAG, "Error stopping work for pause: $downloadId", e)
                    }
                }

                removeWorkObserver(downloadId)
                promise.resolve(true)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to pause download: $downloadId", e)
                promise.reject("PAUSE_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun resumeDownload(downloadId: String, promise: Promise) {
        Log.d(TAG, "Resuming download: $downloadId")
        scope.launch {
            try {
                val resumed = withContext(Dispatchers.IO) {
                    val download = downloadDao.getDownload(downloadId) ?: return@withContext false
                    val status = download.status
                    val queued = when (status) {
                        DownloadStatus.PAUSED -> downloadDao.requeuePaused(downloadId)
                        DownloadStatus.QUEUED, DownloadStatus.RUNNING -> 1
                        else -> 0
                    }
                    if (queued == 0) {
                        Log.w(TAG, "Download $downloadId is not resumable (status=$status)")
                        return@withContext false
                    }

                    // Re-enqueue when the previous work finished (paused/cancelled) or when the row
                    // was left queued/running without active WorkManager work (eg. process death).
                    val workName = getWorkName(downloadId)
                    val workInfo = workManager.getWorkInfosForUniqueWork(workName).await().firstOrNull()
                    if (status == DownloadStatus.PAUSED || workInfo == null || workInfo.state.isFinished) {
                        Log.d(TAG, "Creating new work request for: $downloadId")
                        val workRequest = DownloadWorker.createWorkRequest(
                            downloadId,
                            DownloadWorker.DEFAULT_PROGRESS_INTERVAL,
                            download.totalBytes
                        )
                        workManager.enqueueUniqueWork(
                            workName,
                            androidx.work.ExistingWorkPolicy.REPLACE,
                            workRequest
                        )
                    } else {
                        Log.d(TAG, "Work is already running for: $downloadId")
                    }
                    true
                }
                // LiveData observers must be attached on the main thread. Attach after enqueue so
                // a just-finished work immediately replays its terminal state instead of being
                // observed as the old cancelled work.
                if (resumed) createAndRegisterObserver(downloadId)
                promise.resolve(resumed)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to resume download: $downloadId", e)
                promise.reject("RESUME_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun retryDownload(downloadId: String, promise: Promise) {
        Log.d(TAG, "Retrying download: $downloadId")
        scope.launch {
            try {
                val retried = withContext(Dispatchers.IO) {
                    val download = downloadDao.getDownload(downloadId) ?: return@withContext false
                    if (downloadDao.requeueForRetry(downloadId) == 0) {
                        Log.w(TAG, "Download $downloadId cannot be retried (status=${download.status})")
                        return@withContext false
                    }
                    Log.d(TAG, "Creating new work request for: $downloadId")
                    val workRequest = DownloadWorker.createWorkRequest(
                        downloadId,
                        DownloadWorker.DEFAULT_PROGRESS_INTERVAL,
                        download.totalBytes
                    )
                    workManager.enqueueUniqueWork(
                        getWorkName(downloadId),
                        androidx.work.ExistingWorkPolicy.REPLACE,
                        workRequest
                    )
                    true
                }
                // LiveData observers must be attached on the main thread.
                if (retried) createAndRegisterObserver(downloadId)
                promise.resolve(retried)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to retry download: $downloadId", e)
                promise.reject("RETRY_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    fun cancelDownload(downloadId: String, promise: Promise) {
        Log.d(TAG, "Cancelling download: $downloadId")
        scope.launch {
            try {
                // Serialize with worker finalization so a completed download can never be
                // overwritten or have its finalized file deleted by a racing cancel.
                var destinationToDelete: String? = null
                val cancelled = DownloadStateCoordinator.withLock(downloadId) {
                    val download = withContext(Dispatchers.IO) {
                        downloadDao.getDownload(downloadId)
                    }
                    if (download == null) {
                        Log.w(TAG, "No download found to cancel: $downloadId")
                        return@withLock true
                    }

                    // Atomic conditional update: a completed download is never cancelled, so its
                    // completion event and finalized file remain intact.
                    val updated = withContext(Dispatchers.IO) {
                        Log.d(TAG, "Updating status to CANCELLED for download: $downloadId")
                        downloadDao.cancelUnlessCompleted(downloadId, "Download cancelled by user") > 0
                    }
                    if (!updated) {
                        Log.d(TAG, "Download already completed, ignoring cancel: $downloadId")
                        return@withLock false
                    }
                    destinationToDelete = download.destination
                    true
                }

                if (!cancelled) {
                    promise.resolve(false)
                    return@launch
                }

                // Cancel and clean up outside the lock so a worker waiting on the coordinator
                // cannot deadlock with the cancellation operation.
                val operation = workManager.cancelUniqueWork(getWorkName(downloadId))
                withContext(Dispatchers.IO) {
                    try {
                        operation.result.await()
                    } catch (e: Exception) {
                        Log.e(TAG, "Error waiting for work cancellation", e)
                    }
                }

                // Delete files after the worker stopped so it cannot recreate them after cleanup.
                destinationToDelete?.let { destination ->
                    withContext(Dispatchers.IO) {
                        val file = File(destination)
                        val part = File("$destination.part")
                        if (part.exists()) {
                            Log.d(TAG, "Deleting partial download file: ${part.absolutePath}")
                            part.delete()
                        }
                        if (file.exists()) file.delete()
                    }
                }

                removeWorkObserver(downloadId)
                sendCancellationEvent(downloadId)
                promise.resolve(true)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to cancel download: $downloadId", e)
                promise.reject("CANCEL_ERROR", e.message)
            }
        }
    }

    private fun sendProgressEvent(downloadId: String, bytesWritten: Long, totalBytes: Long) {
        val params = Arguments.createMap().apply {
            putString("downloadId", downloadId)
            putDouble("bytesWritten", bytesWritten.toDouble())
            putDouble("totalBytes", totalBytes.toDouble())
            putDouble("progress", if (totalBytes > 0) (bytesWritten.toDouble() / totalBytes.toDouble()) * 100 else 0.0)
        }
        sendEvent("onDownloadProgress", params)
    }

    private fun sendCompletionEvent(downloadId: String, filePath: String) {
        val params = Arguments.createMap().apply {
            putString("downloadId", downloadId)
            putString("filePath", filePath)
        }
        sendEvent("onDownloadComplete", params)
    }

    private fun sendFailureEvent(downloadId: String, error: String) {
        val params = Arguments.createMap().apply {
            putString("downloadId", downloadId)
            putString("error", error)
        }
        sendEvent("onDownloadFailed", params)
    }

    private fun sendCancellationEvent(downloadId: String) {
        val params = Arguments.createMap().apply {
            putString("downloadId", downloadId)
            putString("message", "Download cancelled by user")
        }
        sendEvent("onDownloadCancelled", params)
    }

    override fun onCatalystInstanceDestroy() {
        Log.d(TAG, "Cleaning up DownloadModule")
        // Clean up all observers
        workObservers.keys.toList().forEach { downloadId ->
            removeWorkObserver(downloadId)
        }
        workObservers.clear()
        super.onCatalystInstanceDestroy()
        scope.cancel()
    }

    // Helper function to log the current state of a download in the database
    private suspend fun logDownloadDatabaseState(downloadId: String) {
        withContext(Dispatchers.IO) {
            try {
                val download = downloadDao.getDownload(downloadId)
                if (download != null) {
                    Log.d(TAG, "DB STATE for $downloadId: " +
                        "status=${download.status}, " +
                        "progress=${download.downloadedBytes}/${download.totalBytes} bytes " +
                        "(${if (download.totalBytes > 0) (download.downloadedBytes.toFloat() / download.totalBytes * 100).toInt() else 0}%), " +
                        "error=${download.error ?: "none"}")
                } else {
                    Log.d(TAG, "DB STATE for $downloadId: No record found in database")
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to log database state for $downloadId", e)
            }
        }
    }

    // Helper function to log the entire download database
    private suspend fun logEntireDownloadDatabase() {
        withContext(Dispatchers.IO) {
            try {
                val allDownloads = downloadDao.getAllDownloads().first()
                if (allDownloads.isEmpty()) {
                    Log.d(TAG, "DOWNLOAD DATABASE: Empty - No downloads found")
                    return@withContext
                }

                Log.d(TAG, "DOWNLOAD DATABASE: Found ${allDownloads.size} downloads")
                Log.d(TAG, "DOWNLOAD DATABASE: ----------------------------------------")

                allDownloads.forEachIndexed { index, download ->
                    val progressPercent = if (download.totalBytes > 0)
                        (download.downloadedBytes.toFloat() / download.totalBytes * 100).toInt()
                    else 0

                    Log.d(TAG, "DOWNLOAD #${index + 1}:")
                    Log.d(TAG, "  ID: ${download.id}")
                    Log.d(TAG, "  URL: ${download.url}")
                    Log.d(TAG, "  Destination: ${download.destination}")
                    Log.d(TAG, "  Status: ${download.status}")
                    Log.d(TAG, "  Progress: ${download.downloadedBytes}/${download.totalBytes} bytes ($progressPercent%)")
                    Log.d(TAG, "  Priority: ${download.priority}")
                    Log.d(TAG, "  Network Type: ${download.networkType}")
                    Log.d(TAG, "  Created At: ${java.util.Date(download.createdAt)}")
                    Log.d(TAG, "  Error: ${download.error ?: "none"}")
                    Log.d(TAG, "  ----------------------------------------")
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to log download database", e)
            }
        }
    }

    private fun handleFinishedWork(downloadId: String, observer: Observer<List<WorkInfo>>) {
        scope.launch {
            // Ignore terminal callbacks from a superseded observer (eg. resume replaced the work).
            if (workObservers[downloadId]?.observer !== observer) return@launch
            val downloadInfo = downloadDao.getDownload(downloadId)
            when (downloadInfo?.status) {
                DownloadStatus.COMPLETED -> {
                    Log.d(TAG, "Sending completion event for ID: $downloadId")
                    sendCompletionEvent(downloadId, downloadInfo.destination)
                }
                DownloadStatus.FAILED -> {
                    Log.e(TAG, "Error details for ID $downloadId: ${downloadInfo.error}")
                    sendFailureEvent(downloadId, downloadInfo.error ?: "Unknown error")
                }
                else -> {
                    // A paused worker finishes its coroutine without completing the file.
                    Log.d(TAG, "Work ended without completion (status=${downloadInfo?.status}) for $downloadId")
                }
            }
            logEntireDownloadDatabase()
            removeWorkObserver(downloadId, observer)
        }
    }

    private fun createAndRegisterObserver(downloadId: String): Observer<List<WorkInfo>> {
        Log.d(TAG, "Creating observer for download: $downloadId")

        // Remove any existing observer so replacements never receive duplicate terminal events.
        removeWorkObserver(downloadId)

        val workName = getWorkName(downloadId)
        val liveData = workManager.getWorkInfosForUniqueWorkLiveData(workName)
        var finishedHandled = false
        var observerRef: Observer<List<WorkInfo>>? = null
        val observer = Observer<List<WorkInfo>> { workInfos ->
            val workInfo = workInfos.firstOrNull() ?: return@Observer
            Log.d(TAG, "Work state changed: ${workInfo.state} for ID: $downloadId")

            when (workInfo.state) {
                WorkInfo.State.RUNNING -> {
                    val progress = workInfo.progress.getLong(DownloadWorker.KEY_PROGRESS, 0)
                    val total = workInfo.progress.getLong(DownloadWorker.KEY_TOTAL, 0)
                    Log.d(TAG, "Download progress: $progress/$total for ID: $downloadId")
                    sendProgressEvent(downloadId, progress, total)
                }
                WorkInfo.State.SUCCEEDED,
                WorkInfo.State.FAILED,
                WorkInfo.State.CANCELLED -> {
                    if (!finishedHandled) {
                        finishedHandled = true
                        observerRef?.let { handleFinishedWork(downloadId, it) }
                    }
                }
                else -> {
                    Log.d(TAG, "Work state: ${workInfo.state} for ID: $downloadId")
                }
            }
        }
        observerRef = observer

        workObservers[downloadId] = WorkObserverBinding(liveData, observer)
        liveData.observeForever(observer)

        return observer
    }

    companion object {
        private const val TAG = "DownloadModule"
        private fun getWorkName(downloadId: String) = "download_$downloadId"
    }
}
