package com.prime.app.storage

import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.os.Handler
import android.os.Looper
import android.os.StatFs
import android.provider.OpenableColumns
import android.util.Log
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class StorageModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    companion object {
        private const val TAG = "StorageModule"
        private const val GGUF_HEADER_BYTES = 24
        private const val IMPORT_BUFFER_BYTES = 256 * 1024
        private const val PROGRESS_INTERVAL_MS = 120L
    }

    private val importExecutor = Executors.newCachedThreadPool()
    private val importCancellations = ConcurrentHashMap<String, AtomicBoolean>()
    private val mainHandler = Handler(Looper.getMainLooper())

    private class ImportFailure(val code: String, message: String) : Exception(message)

    override fun getName(): String = "StorageModule"

    @ReactMethod
    fun addListener(eventName: String) {
        Log.d(TAG, "Adding listener for event: $eventName")
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        Log.d(TAG, "Removing $count listeners")
    }

    /**
     * Copies a GGUF model from any document provider URI (SAF content://, Downloads, cloud
     * providers, etc.) into the app's private model directory. The source is streamed, never loaded
     * in memory, and only becomes visible at the final path after its GGUF header and byte count
     * have been validated. Progress is emitted on `onModelImportProgress`.
     */
    @ReactMethod
    fun importModelFromUri(
        uriString: String,
        destinationDir: String,
        fileName: String,
        importId: String,
        expectedSize: Double,
        promise: Promise
    ) {
        val cancelled = AtomicBoolean(false)
        importCancellations[importId] = cancelled
        importExecutor.execute {
            var tempFile: File? = null
            try {
                val uri = Uri.parse(uriString)
                val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "model.gguf" }
                if (!safeName.lowercase().endsWith(".gguf")) {
                    throw ImportFailure("INVALID_GGUF", "The selected file must be a .gguf model")
                }
                val directory = File(destinationDir)
                if (!directory.exists() && !directory.mkdirs()) {
                    throw ImportFailure("IMPORT_FAILED", "Could not create destination directory")
                }
                val finalFile = File(directory, safeName)
                val temp = File(directory, ".$safeName.${System.nanoTime()}.part")
                tempFile = temp

                val resolver = reactApplicationContext.contentResolver
                var declaredSize = if (expectedSize > 0) expectedSize.toLong() else -1L
                resolver.query(uri, arrayOf(OpenableColumns.SIZE, OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                            val providerSize = cursor.getLong(sizeIndex)
                            if (providerSize > 0) declaredSize = providerSize
                        }
                        val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                            Log.d(TAG, "Importing ${cursor.getString(nameIndex)} from $uriString")
                        }
                    }
                }

                if (declaredSize > 0) {
                    val available = StatFs(directory.absolutePath).availableBytes
                    // Keep a small working reserve for the temp file and filesystem overhead.
                    val required = declaredSize + 16L * 1024 * 1024
                    if (required > available) {
                        throw ImportFailure("INSUFFICIENT_STORAGE", "Not enough free storage to import this model")
                    }
                }

                val input = resolver.openInputStream(uri)
                    ?: throw ImportFailure("IMPORT_FAILED", "Could not open the selected file")
                input.use { source ->
                    // 0 means "unknown size" to the JS progress UI (indeterminate).
                    var totalBytes = if (declaredSize > 0) declaredSize else 0L
                    FileOutputStream(temp).use { output ->
                        val header = ByteArray(GGUF_HEADER_BYTES)
                        var headerRead = 0
                        while (headerRead < GGUF_HEADER_BYTES) {
                            if (cancelled.get()) throw ImportFailure("IMPORT_CANCELLED", "Import cancelled")
                            val read = source.read(header, headerRead, GGUF_HEADER_BYTES - headerRead)
                            if (read < 0) break
                            headerRead += read
                        }
                        if (headerRead < GGUF_HEADER_BYTES) {
                            throw ImportFailure("INVALID_GGUF", "The selected file is not a valid GGUF model")
                        }
                        val magic = String(header, 0, 4, Charsets.US_ASCII)
                        val version = ByteBuffer.wrap(header, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
                        if (magic != "GGUF" || version !in 1..3) {
                            throw ImportFailure("INVALID_GGUF", "The selected file is not a valid GGUF model")
                        }
                        // Keep totalBytes at 0 when the provider does not report a size so the UI
                        // shows an indeterminate progress indicator instead of a bogus percentage.
                        output.write(header, 0, headerRead)
                        var bytesRead = headerRead.toLong()
                        sendImportProgress(importId, bytesRead, totalBytes)
                        var lastProgressAt = System.currentTimeMillis()
                        val buffer = ByteArray(IMPORT_BUFFER_BYTES)
                        while (true) {
                            if (cancelled.get()) throw ImportFailure("IMPORT_CANCELLED", "Import cancelled")
                            val read = source.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            bytesRead += read
                            val now = System.currentTimeMillis()
                            if (now - lastProgressAt >= PROGRESS_INTERVAL_MS || bytesRead == totalBytes) {
                                lastProgressAt = now
                                sendImportProgress(importId, bytesRead, totalBytes)
                            }
                        }
                        output.flush()
                        output.fd.sync()
                        if (declaredSize > 0 && bytesRead != declaredSize) {
                            throw ImportFailure(
                                "INCOMPLETE_FILE",
                                "Import ended early: received $bytesRead of $declaredSize bytes"
                            )
                        }
                        // Final path only appears after the complete, validated file is on disk.
                        if (finalFile.exists() && !finalFile.delete()) {
                            throw ImportFailure("IMPORT_FAILED", "Could not replace the existing model file")
                        }
                        if (!temp.renameTo(finalFile)) {
                            throw ImportFailure("IMPORT_FAILED", "Could not finalize the imported model")
                        }
                        sendImportProgress(importId, bytesRead, bytesRead)
                        val result = Arguments.createMap().apply {
                            putString("path", finalFile.absolutePath)
                            putString("fileName", safeName)
                            putDouble("size", bytesRead.toDouble())
                        }
                        resolveOnMain { promise.resolve(result) }
                    }
                }
            } catch (e: ImportFailure) {
                tempFile?.let { if (it.exists()) it.delete() }
                Log.w(TAG, "Model import failed (${e.code}): ${e.message}")
                rejectOnMain(promise, e.code, e.message ?: "Import failed")
            } catch (e: Exception) {
                tempFile?.let { if (it.exists()) it.delete() }
                Log.e(TAG, "Model import failed", e)
                rejectOnMain(promise, "IMPORT_FAILED", e.message ?: "Import failed")
            } finally {
                importCancellations.remove(importId)
            }
        }
    }

    @ReactMethod
    fun cancelModelImport(importId: String, promise: Promise) {
        importCancellations[importId]?.set(true)
        promise.resolve(true)
    }

    private fun sendImportProgress(importId: String, bytesRead: Long, totalBytes: Long) {
        val payload = Arguments.createMap().apply {
            putString("importId", importId)
            putDouble("bytesRead", bytesRead.toDouble())
            putDouble("totalBytes", totalBytes.toDouble())
            putDouble("progress", if (totalBytes > 0) (bytesRead.toDouble() / totalBytes.toDouble()) * 100.0 else 0.0)
        }
        mainHandler.post {
            try {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("onModelImportProgress", payload)
            } catch (e: Exception) {
                Log.w(TAG, "Could not emit import progress", e)
            }
        }
    }

    private fun resolveOnMain(block: () -> Unit) {
        mainHandler.post { block() }
    }

    private fun rejectOnMain(promise: Promise, code: String, message: String) {
        mainHandler.post { promise.reject(code, message) }
    }

    override fun invalidate() {
        importCancellations.values.forEach { it.set(true) }
        importCancellations.clear()
        importExecutor.shutdownNow()
        super.invalidate()
    }

    @ReactMethod
    fun getRealPathFromUri(uriString: String, promise: Promise) {
        Log.d(TAG, "getRealPathFromUri: $uriString")
        var realPath = ""
        try {
            val uri = Uri.parse(uriString)
            realPath = getPath(reactApplicationContext, uri) ?: ""
            if (realPath.isNotEmpty()) promise.resolve(realPath)
            else promise.reject("ERROR", "Could not get real path for URI: $uriString")
        } catch (e: Exception) {
            Log.e(TAG, "Error getting real path", e)
            promise.reject("ERROR", e.message)
        } finally {
            Log.d(TAG, "getRealPathFromUri result: $realPath")
        }
    }

    /**
     * Get a file path from a Uri. This will get the the path for Storage Access
     * Framework Documents, as well as the _data field for the MediaStore and
     * other file-based ContentProviders.
     */
    private fun getPath(context: Context, uri: Uri): String? {
        val isKitKat = Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT

        // DocumentProvider
        if (isKitKat && DocumentsContract.isDocumentUri(context, uri)) {
            // ExternalStorageProvider
            if (isExternalStorageDocument(uri)) {
                val docId = DocumentsContract.getDocumentId(uri)
                val split = docId.split(":")
                val type = split[0]
                if ("primary".equals(type, ignoreCase = true)) return Environment.getExternalStorageDirectory().toString() + "/" + split[1]
            }

            // DownloadsProvider
            else if (isDownloadsDocument(uri)) {
                val id = DocumentsContract.getDocumentId(uri)
                val contentUri = ContentUris.withAppendedId(Uri.parse("content://downloads/public_downloads"), id.toLong())
                return getDataColumn(context, contentUri, null, null)
            }

            // MediaProvider
            else if (isMediaDocument(uri)) {
                val docId = DocumentsContract.getDocumentId(uri)
                val decodedDocId = java.net.URLDecoder.decode(docId, "UTF-8")
                val split = decodedDocId.split(":")
                val type = split[0]
                val contentUri = when (type) {
                    "image" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                    "video" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                    "audio" -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
                    "document" -> MediaStore.Files.getContentUri("external")
                    else -> null
                }

                val selection = "_id=?"
                val selectionArgs = arrayOf(split[1])

                // If the type is document and the split size is greater than 1 (document ID is idx 1), return the content URI
                if(type == "document" && split.size > 1) {
                    Log.d(TAG, "Document ID: ${split[1]} -> ${contentUri}/${split[1]}")
                    return "${contentUri}/${split[1]}"
                }

                Log.d(TAG, "Querying content URI: $contentUri")
                Log.d(TAG, "Selection: $selection")
                Log.d(TAG, "Selection args: ${selectionArgs.joinToString(", ")}")
                return contentUri?.let { nonNullUri ->
                    getDataColumn(context, nonNullUri, selection, selectionArgs)
                }
            }
        }

        // MediaStore (and general)
        else if ("content".equals(uri.scheme, ignoreCase = true)) {
            if (isGooglePhotosUri(uri)) return uri.lastPathSegment
            return getDataColumn(context, uri, null, null)
        }
        // Generic File
        else if ("file".equals(uri.scheme, ignoreCase = true)) return uri.path
        return null
    }

    /**
     * Get the value of the data column for this Uri. This is useful for
     * MediaStore Uris, and other file-based ContentProviders.
     */
    private fun getDataColumn(
        context: Context,
        uri: Uri,
        selection: String?,
        selectionArgs: Array<String>?
    ): String? {
        var cursor: Cursor? = null
        val column = "_data"
        val projection = arrayOf(column)

        try {
            Log.d(TAG, "getDataColumn: $uri")
            Log.d(TAG, "selection: $selection")
            Log.d(TAG, "selectionArgs: $selectionArgs")
            Log.d(TAG, "projection: ${projection.joinToString(", ")}")

            cursor = context.contentResolver.query(uri, projection, selection, selectionArgs, null)
            if (cursor?.moveToFirst() == true) {
                val index = cursor.getColumnIndexOrThrow(column)
                return cursor.getString(index)
            }
        } finally {
            cursor?.close()
        }
        return null
    }

    private fun isExternalStorageDocument(uri: Uri): Boolean {
        return "com.android.externalstorage.documents" == uri.authority
    }

    private fun isDownloadsDocument(uri: Uri): Boolean {
        return "com.android.providers.downloads.documents" == uri.authority
    }

    private fun isMediaDocument(uri: Uri): Boolean {
        return "com.android.providers.media.documents" == uri.authority
    }

    private fun isGooglePhotosUri(uri: Uri): Boolean {
        return "com.google.android.apps.photos.content" == uri.authority
    }
}
