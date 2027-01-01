package com.prime.app.download

import android.content.Context
import android.os.StatFs
import android.util.Log
import androidx.work.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

/**
 * Persistent, resumable GGUF download worker.
 *
 * Data is streamed to `<destination>.part` and only atomically renamed to the final path after
 * the transfer is complete, the expected byte count matches, and the GGUF header is valid. The
 * partial file survives pauses/retries and is resumed with HTTP Range requests.
 */
class DownloadWorker(
    context: Context,
    params: WorkerParameters
) : CoroutineWorker(context, params) {

    private val downloadDao = DownloadDatabase.getInstance(context).downloadDao()
    private val client = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()
    private var lastProgressUpdate = 0L
    @Volatile
    private var currentCall: Call? = null

    private fun validateGgufHeader(file: File): Boolean {
        if (!file.exists() || file.length() < 24) return false
        return try {
            val header = ByteArray(24)
            file.inputStream().use { input ->
                var read = 0
                while (read < header.size) {
                    val n = input.read(header, read, header.size - read)
                    if (n < 0) break
                    read += n
                }
                if (read < header.size) return false
            }
            val magic = String(header, 0, 4, Charsets.US_ASCII)
            val version = ByteBuffer.wrap(header, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
            magic == "GGUF" && version in 1..3
        } catch (e: Exception) {
            false
        }
    }

    private suspend fun currentStatus(downloadId: String): DownloadStatus? =
        downloadDao.getDownload(downloadId)?.status

    private fun deleteQuietly(file: File) {
        if (file.exists()) {
            try { file.delete() } catch (_: Exception) { }
        }
    }

    /**
     * Marks the row FAILED only while the attempt is still active. A download that was paused,
     * cancelled or completed while the failure was being detected keeps its status.
     */
    private suspend fun failOrStop(downloadId: String, message: String): Result {
        if (downloadDao.markFailedIfActive(downloadId, message) > 0) return Result.failure()
        return when (currentStatus(downloadId)) {
            DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
            else -> Result.failure()
        }
    }

    /**
     * Moves an active row back to QUEUED for a WorkManager retry without overriding a concurrent
     * pause, cancel or completion.
     */
    private suspend fun queueForRetry(downloadId: String, error: String?): Result {
        if (downloadDao.markQueuedForRetry(downloadId, error) > 0) return Result.retry()
        return when (currentStatus(downloadId)) {
            DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
            DownloadStatus.CANCELLED -> Result.failure()
            else -> Result.retry()
        }
    }

    /**
     * Handles a retryable response/network failure without overwriting a pause or cancel that
     * raced with it. The database is moved to QUEUED only while the attempt is still active.
     */
    private suspend fun retryOrFail(downloadId: String, failureMessage: String): Result {
        when (currentStatus(downloadId)) {
            DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> return Result.success()
            DownloadStatus.CANCELLED -> return Result.failure()
            else -> Unit
        }
        if (runAttemptCount < MAX_ATTEMPTS - 1) {
            return queueForRetry(downloadId, failureMessage)
        }
        return failOrStop(downloadId, failureMessage)
    }

    /**
     * Atomically promotes a fully validated `.part` file to its final path and records completion.
     * Runs in NonCancellable + the per-download coordinator lock so a pause/cancel racing with the
     * rename cannot leave a finalized file paired with a stale PAUSED/CANCELLED row. Pause loses
     * to completion once finalization begins; cancel always wins and cleans up the destination.
     */
    private suspend fun finalizePartFile(
        downloadId: String,
        part: File,
        destination: File,
        finalSize: Long,
    ): Result = withContext(NonCancellable) {
        DownloadStateCoordinator.withLock(downloadId) {
            when (currentStatus(downloadId)) {
                DownloadStatus.CANCELLED -> {
                    deleteQuietly(part)
                    return@withLock Result.failure()
                }
                DownloadStatus.PAUSED -> return@withLock Result.success()
                else -> Unit
            }
            if (destination.exists()) deleteQuietly(destination)
            if (!part.renameTo(destination)) {
                val marked = downloadDao.markFailedIfActive(downloadId, "Could not finalize the downloaded model file")
                return@withLock if (marked > 0) {
                    Result.failure()
                } else {
                    when (currentStatus(downloadId)) {
                        DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                        else -> Result.failure()
                    }
                }
            }
            val updated = downloadDao.markCompletedUnlessCancelled(downloadId, finalSize, finalSize)
            if (updated == 0) {
                // Cancel won after the rename: never leave an orphaned finalized model file behind.
                deleteQuietly(destination)
                Result.failure()
            } else {
                setProgress(workDataOf(KEY_PROGRESS to finalSize, KEY_TOTAL to finalSize))
                Result.success()
            }
        }
    }

    /** Upgrade path for downloads written directly to the final path by older app versions. */
    private suspend fun finalizeExistingFile(
        downloadId: String,
        destination: File,
        finalSize: Long,
    ): Result = withContext(NonCancellable) {
        DownloadStateCoordinator.withLock(downloadId) {
            when (currentStatus(downloadId)) {
                DownloadStatus.CANCELLED -> {
                    deleteQuietly(destination)
                    return@withLock Result.failure()
                }
                DownloadStatus.PAUSED -> return@withLock Result.success()
                else -> Unit
            }
            val completed = downloadDao.markCompletedUnlessCancelled(downloadId, finalSize, finalSize)
            if (completed == 0) {
                deleteQuietly(destination)
                Result.failure()
            } else {
                setProgress(workDataOf(KEY_PROGRESS to finalSize, KEY_TOTAL to finalSize))
                Result.success()
            }
        }
    }

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val downloadId = inputData.getString(KEY_DOWNLOAD_ID) ?: return@withContext Result.failure()
        val progressInterval = inputData.getLong(KEY_PROGRESS_INTERVAL, DEFAULT_PROGRESS_INTERVAL)
        val expectedSize = inputData.getLong(KEY_EXPECTED_SIZE, 0L)
        var partFile: File? = null

        try {
            val download = downloadDao.getDownload(downloadId) ?: return@withContext Result.failure()

            when (download.status) {
                DownloadStatus.PAUSED -> return@withContext Result.success()
                DownloadStatus.CANCELLED -> return@withContext Result.failure()
                DownloadStatus.COMPLETED -> return@withContext Result.success()
                else -> Unit
            }
            val claimed = downloadDao.markRunning(downloadId, download.downloadedBytes, download.totalBytes)
            if (claimed == 0) {
                return@withContext when (currentStatus(downloadId)) {
                    DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                    DownloadStatus.CANCELLED -> Result.failure()
                    else -> Result.retry()
                }
            }

            val destination = File(download.destination)
            val part = File("${download.destination}.part")
            partFile = part
            destination.parentFile?.let { parent ->
                if (!parent.exists() && !parent.mkdirs()) {
                    throw IOException("Could not create model directory")
                }
            }

            // Upgrade path from the old downloader that wrote directly to the final path.
            if (!part.exists() && destination.exists()) {
                val expected = when {
                    expectedSize > 0 -> expectedSize
                    download.totalBytes > 0 -> download.totalBytes
                    else -> -1L
                }
                val validSize = if (expected > 0) destination.length() == expected else destination.length() > 24
                if (validSize && validateGgufHeader(destination)) {
                    return@withContext finalizeExistingFile(downloadId, destination, destination.length())
                }
                if (!destination.renameTo(part)) deleteQuietly(destination)
            }

            val declaredTotal = when {
                expectedSize > 0 -> expectedSize
                download.totalBytes > 0 -> download.totalBytes
                else -> 0L
            }

            // A pause can land right after the last byte was written but before the rename. If the
            // partial file already holds the expected bytes, finalize it instead of issuing a Range
            // request past EOF (which the server would answer with HTTP 416).
            if (part.exists()) {
                val partSize = part.length()
                if (declaredTotal > 0 && partSize == declaredTotal) {
                    if (validateGgufHeader(part)) {
                        return@withContext finalizePartFile(downloadId, part, destination, partSize)
                    }
                    deleteQuietly(part)
                } else if (declaredTotal > 0 && partSize > declaredTotal) {
                    deleteQuietly(part)
                }
            }

            val existingBytes = if (part.exists()) part.length() else 0L
            if (declaredTotal > 0) {
                val needed = maxOf(0L, declaredTotal - existingBytes)
                val available = StatFs(part.parentFile?.absolutePath ?: destination.parentFile?.absolutePath ?: ".").availableBytes
                if (needed > available) {
                    return@withContext failOrStop(downloadId, "Not enough free storage to download this model")
                }
            }

            val requestBuilder = Request.Builder()
                .url(download.url)
                .header("Accept-Encoding", "identity")
            if (existingBytes > 0) {
                requestBuilder.header("Range", "bytes=$existingBytes-")
            }
            download.authToken?.let { token ->
                requestBuilder.header("Authorization", "Bearer $token")
            }

            Log.d(TAG, "Downloading $downloadId from ${download.url}, existing=$existingBytes")

            val response = executeRequest(requestBuilder.build())
            response.use { res ->
                if (!res.isSuccessful) {
                    when {
                        res.code == 416 -> {
                            // The server may already have every byte (pause before rename) - try to
                            // finalize that complete partial file before discarding it.
                            val rangeTotal = Regex("bytes\\s+\\*/(\\d+)", RegexOption.IGNORE_CASE)
                                .find(res.header("Content-Range") ?: "")
                                ?.groupValues?.getOrNull(1)?.toLongOrNull()
                            val completeTotal = when {
                                rangeTotal != null && rangeTotal > 0 -> rangeTotal
                                expectedSize > 0 -> expectedSize
                                declaredTotal > 0 -> declaredTotal
                                else -> 0L
                            }
                            if (existingBytes > 0 && completeTotal > 0 && part.exists() &&
                                part.length() == completeTotal && validateGgufHeader(part)) {
                                return@withContext finalizePartFile(downloadId, part, destination, completeTotal)
                            }
                            deleteQuietly(part)
                            return@withContext retryOrFail(downloadId, "The partial download could not be resumed")
                        }
                        res.code in 400..499 -> {
                            return@withContext failOrStop(downloadId, "Download failed: HTTP ${res.code}")
                        }
                        res.code >= 500 -> {
                            return@withContext retryOrFail(downloadId, "Server error: HTTP ${res.code}")
                        }
                        else -> {
                            return@withContext failOrStop(downloadId, "Download failed: HTTP ${res.code}")
                        }
                    }
                }

                val body = res.body ?: return@withContext failOrStop(downloadId, "Download returned no data")

                val contentLength = body.contentLength()
                var startOffset = 0L
                var totalBytes: Long
                val append: Boolean
                if (res.code == 206 && existingBytes > 0) {
                    val rangeHeader = res.header("Content-Range") ?: ""
                    val match = Regex("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)", RegexOption.IGNORE_CASE).find(rangeHeader)
                    val rangeStart = match?.groupValues?.getOrNull(1)?.toLongOrNull()
                    if (rangeStart != existingBytes) {
                        // Unexpected range response: discard and retry from scratch.
                        deleteQuietly(part)
                        return@withContext retryOrFail(downloadId, "Server returned an invalid range response")
                    }
                    startOffset = existingBytes
                    val rangeTotal = match?.groupValues?.getOrNull(3)?.toLongOrNull()
                    totalBytes = when {
                        rangeTotal != null && rangeTotal > 0 -> rangeTotal
                        contentLength >= 0 -> existingBytes + contentLength
                        declaredTotal > 0 -> declaredTotal
                        else -> 0L
                    }
                    append = true
                } else {
                    // 200 (server ignored Range or fresh download) - start from byte zero.
                    startOffset = 0L
                    totalBytes = when {
                        contentLength >= 0 -> contentLength
                        declaredTotal > 0 -> declaredTotal
                        else -> 0L
                    }
                    append = false
                }

                if (totalBytes > 0) {
                    val needed = maxOf(0L, totalBytes - startOffset)
                    val available = StatFs(part.parentFile?.absolutePath ?: ".").availableBytes
                    if (needed > available) {
                        return@withContext failOrStop(downloadId, "Not enough free storage to download this model")
                    }
                }

                val running = downloadDao.markRunning(downloadId, startOffset, totalBytes)
                if (running == 0) {
                    return@withContext when (currentStatus(downloadId)) {
                        DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                        DownloadStatus.CANCELLED -> Result.failure()
                        else -> Result.retry()
                    }
                }
                setProgress(workDataOf(KEY_PROGRESS to startOffset, KEY_TOTAL to totalBytes))

                var bytesWritten = startOffset
                FileOutputStream(part, append).use { fileOutput ->
                    val output = fileOutput.buffered()
                    body.byteStream().buffered().use { input ->
                        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                        while (true) {
                            when (currentStatus(downloadId)) {
                                DownloadStatus.PAUSED -> {
                                    output.flush()
                                    return@withContext Result.success()
                                }
                                DownloadStatus.CANCELLED -> {
                                    output.flush()
                                    return@withContext Result.failure()
                                }
                                else -> Unit
                            }
                            if (isStopped) {
                                output.flush()
                                return@withContext when (currentStatus(downloadId)) {
                                    DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                                    DownloadStatus.CANCELLED -> Result.failure()
                                    else -> queueForRetry(downloadId, null)
                                }
                            }
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            bytesWritten += read
                            val now = System.currentTimeMillis()
                            if (now - lastProgressUpdate >= progressInterval) {
                                lastProgressUpdate = now
                                val updated = downloadDao.updateProgressWhileRunning(downloadId, bytesWritten, totalBytes)
                                if (updated == 0) {
                                    output.flush()
                                    return@withContext when (currentStatus(downloadId)) {
                                        DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                                        DownloadStatus.CANCELLED -> Result.failure()
                                        else -> queueForRetry(downloadId, null)
                                    }
                                }
                                setProgress(workDataOf(KEY_PROGRESS to bytesWritten, KEY_TOTAL to totalBytes))
                            }
                        }
                        output.flush()
                        fileOutput.fd.sync()
                    }
                }

                // Re-check pause/cancel that arrived right at the end.
                when (currentStatus(downloadId)) {
                    DownloadStatus.PAUSED -> return@withContext Result.success()
                    DownloadStatus.CANCELLED -> return@withContext Result.failure()
                    else -> Unit
                }

                val finalSize = part.length()
                if (totalBytes > 0 && finalSize != totalBytes) {
                    return@withContext failOrStop(
                        downloadId,
                        "Download incomplete: received $finalSize of $totalBytes bytes"
                    )
                }
                if (expectedSize > 0 && finalSize != expectedSize) {
                    return@withContext failOrStop(
                        downloadId,
                        "Download size did not match the model metadata"
                    )
                }
                if (!validateGgufHeader(part)) {
                    deleteQuietly(part)
                    return@withContext failOrStop(downloadId, "Downloaded file is not a valid GGUF model")
                }

                finalizePartFile(downloadId, part, destination, finalSize)
            }
        } catch (e: CancellationException) {
            handleInterrupted(downloadId, partFile)
            throw e
        } catch (e: IOException) {
            val status = currentStatus(downloadId)
            when (status) {
                DownloadStatus.PAUSED -> Result.success()
                DownloadStatus.CANCELLED -> {
                    partFile?.let { deleteQuietly(it) }
                    Result.failure()
                }
                DownloadStatus.COMPLETED -> Result.success()
                else -> if (isStopped) {
                    queueForRetry(downloadId, e.message)
                } else {
                    Log.w(TAG, "Transient download error for $downloadId, will retry", e)
                    retryOrFail(downloadId, e.message ?: "Network error")
                }
            }
        } catch (e: Exception) {
            val status = currentStatus(downloadId)
            when (status) {
                DownloadStatus.PAUSED, DownloadStatus.COMPLETED -> Result.success()
                DownloadStatus.CANCELLED -> Result.failure()
                else -> {
                    Log.e(TAG, "Download failed for $downloadId", e)
                    failOrStop(downloadId, e.message ?: "Download failed")
                }
            }
        }
    }

    private suspend fun handleInterrupted(downloadId: String, partFile: File?) {
        when (currentStatus(downloadId)) {
            DownloadStatus.CANCELLED -> partFile?.let { deleteQuietly(it) }
            else -> Unit
        }
    }

    private suspend fun executeRequest(request: Request): Response = suspendCancellableCoroutine { continuation ->
        val call = client.newCall(request)
        currentCall = call
        continuation.invokeOnCancellation {
            call.cancel()
            if (currentCall === call) currentCall = null
        }
        call.enqueue(object : okhttp3.Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (currentCall === call) currentCall = null
                if (continuation.isActive) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                if (currentCall === call) currentCall = null
                if (continuation.isActive) {
                    continuation.resume(response)
                } else {
                    response.close()
                }
            }
        })
    }

    companion object {
        private const val TAG = "DownloadWorker"
        const val KEY_DOWNLOAD_ID = "download_id"
        const val KEY_PROGRESS = "progress"
        const val KEY_TOTAL = "total"
        const val KEY_PROGRESS_INTERVAL = "progress_interval"
        const val KEY_EXPECTED_SIZE = "expected_size"
        const val DEFAULT_PROGRESS_INTERVAL = 1000L
        private const val MAX_ATTEMPTS = 5

        fun createWorkRequest(
            downloadId: String,
            progressInterval: Long = DEFAULT_PROGRESS_INTERVAL,
            expectedSize: Long = 0L,
        ): OneTimeWorkRequest {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(androidx.work.NetworkType.CONNECTED)
                .build()

            return OneTimeWorkRequestBuilder<DownloadWorker>()
                .setConstraints(constraints)
                .setInputData(workDataOf(
                    KEY_DOWNLOAD_ID to downloadId,
                    KEY_PROGRESS_INTERVAL to progressInterval,
                    KEY_EXPECTED_SIZE to expectedSize,
                ))
                .setBackoffCriteria(
                    BackoffPolicy.EXPONENTIAL,
                    WorkRequest.MIN_BACKOFF_MILLIS,
                    TimeUnit.MILLISECONDS,
                )
                .build()
        }
    }
}
