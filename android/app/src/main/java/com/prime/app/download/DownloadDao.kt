package com.prime.app.download

import androidx.room.*
import kotlinx.coroutines.flow.Flow

@Dao
interface DownloadDao {
    @Query("SELECT * FROM downloads")
    fun getAllDownloads(): Flow<List<DownloadEntity>>

    @Query("SELECT * FROM downloads WHERE id = :downloadId")
    suspend fun getDownload(downloadId: String): DownloadEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertDownload(download: DownloadEntity)

    @Update
    suspend fun updateDownload(download: DownloadEntity)

    @Delete
    suspend fun deleteDownload(download: DownloadEntity)

    /** Atomically pauses an active row. Returns 0 when the download already reached a terminal state. */
    @Query("UPDATE downloads SET status = 'PAUSED', error = NULL WHERE id = :downloadId AND status IN ('QUEUED', 'RUNNING', 'PAUSED')")
    suspend fun pauseIfActive(downloadId: String): Int

    /** Moves a paused download back to the queue for resume. */
    @Query("UPDATE downloads SET status = 'QUEUED', error = NULL WHERE id = :downloadId AND status = 'PAUSED'")
    suspend fun requeuePaused(downloadId: String): Int

    /** Moves a non-completed download back to the queue for retry. */
    @Query("UPDATE downloads SET status = 'QUEUED', error = NULL WHERE id = :downloadId AND status != 'COMPLETED'")
    suspend fun requeueForRetry(downloadId: String): Int

    /** Starts/resumes a queued or already running row and records its initial byte counts. */
    @Query("UPDATE downloads SET status = 'RUNNING', error = NULL, downloadedBytes = :bytes, totalBytes = :total WHERE id = :downloadId AND status IN ('QUEUED', 'RUNNING')")
    suspend fun markRunning(downloadId: String, bytes: Long, total: Long): Int

    /** Progress ticks must never overwrite a concurrent pause/cancel/terminal transition. */
    @Query("UPDATE downloads SET downloadedBytes = :bytes, totalBytes = :total WHERE id = :downloadId AND status = 'RUNNING'")
    suspend fun updateProgressWhileRunning(downloadId: String, bytes: Long, total: Long): Int

    /** Completion wins over a pause that raced with finalization, but never over cancel. */
    @Query("UPDATE downloads SET status = 'COMPLETED', error = NULL, downloadedBytes = :bytes, totalBytes = :total WHERE id = :downloadId AND status != 'CANCELLED'")
    suspend fun markCompletedUnlessCancelled(downloadId: String, bytes: Long, total: Long): Int

    @Query("UPDATE downloads SET status = 'FAILED', error = :error WHERE id = :downloadId AND status IN ('QUEUED', 'RUNNING')")
    suspend fun markFailedIfActive(downloadId: String, error: String?): Int

    @Query("UPDATE downloads SET status = 'QUEUED', error = :error WHERE id = :downloadId AND status IN ('QUEUED', 'RUNNING')")
    suspend fun markQueuedForRetry(downloadId: String, error: String?): Int

    @Query("UPDATE downloads SET status = 'CANCELLED', error = :error WHERE id = :downloadId AND status != 'COMPLETED'")
    suspend fun cancelUnlessCompleted(downloadId: String, error: String?): Int
}
