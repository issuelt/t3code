package com.margelo.nitro.app.t3platform

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Base64
import android.util.Log
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import okhttp3.MultipartReader
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/**
 * Newer JavaScript for the installed APK, from the fork's Expo project (Expo Updates protocol 1).
 *
 * The APK's `t3-update.json` names the channel and the runtime version, a hash of everything native
 * (scripts/ota-release.ts). A build without that file never asks. The app runs only bundles signed
 * with the release key (ForkUpdateSignature). Each start has to settle: an update that fails its
 * first start, or two later ones in a row, is dropped for good and the APK's own bundle runs.
 */
object ForkUpdates {
  private const val TAG = "T3ForkUpdates"
  private const val SHOW_TIMEOUT_MS = 30_000L
  /** A crash this soon after the app showed still counts against the update. */
  private const val EARLY_CRASH_MS = 60_000L
  private const val MAX_FAILURES_ONCE_CONFIRMED = 2
  /** An update that hangs must not come back for ever because the user leaves before the timeout. */
  private const val MAX_LEFT_FIRST_STARTS = 3
  private const val MAX_MANIFEST_BYTES = 1L * 1024 * 1024
  private const val MAX_BUNDLE_BYTES = 64L * 1024 * 1024

  private const val INSTALL = "install"
  private const val READY = "ready"
  private const val START = "start"
  private const val CONFIRMED = "confirmed"
  private const val REJECTED = "rejected"

  private val updateId = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
  private val mainHandler = Handler(Looper.getMainLooper())
  private val client by lazy {
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .callTimeout(10, TimeUnit.MINUTES)
      .followSslRedirects(false)
      .build()
  }

  private class Installed(
    val projectId: String,
    val channel: String,
    val runtimeVersion: String,
    val versionCode: Long,
    /** Changes with every install, also of the same version. */
    val install: String,
  )

  private class Update(
    val id: String,
    val hash: String,
    val version: String,
    val versionCode: Long,
    val size: Long,
  )

  /** An update's latest start. [inFront] is false once the user left it, which is no failure. */
  private class Start(val id: String, val failures: Int, val left: Int, val inFront: Boolean)

  private class Offer(val manifest: JSONObject, val extensions: JSONObject)

  @Volatile private var installed: Installed? = null
  @Volatile private var running: Update? = null
  /** The running update's start until it settles. Main thread, like everything about starts. */
  private var settling: Start? = null
  private var isShown = false
  private var inFront = false
  private var watchdog: Runnable? = null

  fun runningVersion(): String? = running?.version

  /** The downloaded bundle to start, or null for the APK's own. */
  fun bundleToStart(context: Context): File? {
    stopWatching()
    // A screen rebuilt in this process starts again without anything having failed.
    val interrupted = settling
    settling = null
    isShown = false
    running = null
    val app = installed(context) ?: return null
    val prefs = prefs(context)
    if (prefs.getString(INSTALL, null) != app.install) {
      // A newly installed APK never runs a bundle downloaded for the one before it.
      directory(context).deleteRecursively()
      prefs.edit().clear().putString(INSTALL, app.install).commit()
      return null
    }
    val update = ready(prefs) ?: return null
    val confirmed = isConfirmed(prefs, update.id)
    val last = lastStart(prefs)?.takeIf { it.id == update.id }
    val isNewProcess = interrupted?.id != update.id
    val failures = (last?.failures ?: 0) + if (isNewProcess && last?.inFront == true) 1 else 0
    val left = (last?.left ?: 0) + if (isNewProcess && last?.inFront == false) 1 else 0
    val bundle = bundle(context, update.id)
    val refusal = when {
      failures >= failureLimit(confirmed) -> "it ended early in its last $failures start(s)"
      !confirmed && left >= MAX_LEFT_FIRST_STARTS -> "it was left $left times before it showed the app"
      bundle.length() != update.size -> "its file is incomplete"
      else -> null
    }
    if (refusal != null) {
      reject(context, update, refusal)
      return null
    }
    directory(context).listFiles()?.forEach { if (it != bundle) it.delete() }
    running = update
    settling = Start(update.id, failures, left, inFront)
    trackStart(context)
    Log.i(TAG, "starts update ${update.id} (${update.version}), failures=$failures, left=$left")
    return bundle
  }

  fun onStartFailed(context: Context, error: Throwable) {
    running?.let { reject(context, it, "it threw while starting: ${error.message}") }
  }

  fun onResume(context: Context) = setInFront(context, true)

  /** Android may end the app from here on without the update being at fault. */
  fun onPause(context: Context) = setInFront(context, false)

  private fun setInFront(context: Context, value: Boolean) {
    inFront = value
    val start = settling ?: return
    if (isShown && !value) return settle(context)
    settling = Start(start.id, start.failures, start.left, value)
    trackStart(context)
  }

  fun confirmStart(context: Context) {
    val update = running ?: return
    if (settling == null || isShown) return
    isShown = true
    prefs(context).edit().putString(CONFIRMED, update.id).commit()
    trackStart(context)
    Log.i(TAG, "keeps update ${update.id} (${update.version})")
  }

  fun restart(context: Context) {
    val launcher = context.packageManager.getLaunchIntentForPackage(context.packageName)?.component ?: return
    context.startActivity(Intent.makeRestartActivityTask(launcher))
    Process.killProcess(Process.myPid())
  }

  /** Downloads a newer update when there is one. Returns the version the next start changes to. */
  @Synchronized
  fun check(context: Context): String? {
    val app = installed(context) ?: return null
    val prefs = prefs(context)
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
    if (connectivity.isActiveNetworkMetered) {
      Log.i(TAG, "waits for an unmetered network")
    } else {
      val offer = fetchOffer(app)
      if (offer == null) Log.i(TAG, "no update on ${app.channel} for runtime ${app.runtimeVersion}")
      else take(context, app, prefs, offer)
    }
    return ready(prefs)?.takeIf { it.id != running?.id }?.version
  }

  private fun take(context: Context, app: Installed, prefs: SharedPreferences, offer: Offer) {
    val manifest = offer.manifest
    val id = manifest.getString("id")
    val release = manifest.getJSONObject("extra").getJSONObject("expoClient")
    val version = release.getString("version")
    val versionCode = release.getJSONObject("android").getLong("versionCode")
    val asset = manifest.getJSONObject("launchAsset")
    val signed = ForkUpdateSignature.Signed(
      bundleHash = asset.getString("hash"),
      assetHashes = manifest.getJSONArray("assets").let { assets ->
        List(assets.length()) { assets.getJSONObject(it).getString("hash") }
      },
      runtimeVersion = manifest.getString("runtimeVersion"),
      channel = app.channel,
      version = version,
      versionCode = versionCode,
    )
    val signature = release.optJSONObject("extra")?.optString("signature").orEmpty()
    val newest = maxOf(app.versionCode, ready(prefs)?.versionCode ?: 0, running?.versionCode ?: 0)
    val refusal = when {
      !updateId.matches(id) -> "its id is malformed"
      signature.isEmpty() -> "it has no signature"
      !ForkUpdateSignature.isValid(context, signed, signature) -> "its signature is not valid"
      signed.runtimeVersion != app.runtimeVersion -> "it is for another runtime version"
      // The renderer finds images and fonts only among the APK's own resources.
      signed.assetHashes.isNotEmpty() -> "it carries files this app cannot load"
      signed.bundleHash in rejected(prefs) -> "it failed before"
      versionCode <= newest -> "it is not newer than $newest"
      else -> null
    }
    if (refusal != null) {
      Log.i(TAG, "leaves update $id ($version): $refusal")
      return
    }
    val headers = offer.extensions.optJSONObject("assetRequestHeaders")?.optJSONObject(asset.getString("key"))
    val bundle = bundle(context, id)
    val partial = File(bundle.path + ".part")
    val hash = download(asset.getString("url"), headers, partial)
    if (hash != signed.bundleHash) {
      // Says nothing about the signed bundle, so the next check may try it again.
      partial.delete()
      Log.w(TAG, "leaves update $id ($version): its download has hash $hash instead of ${signed.bundleHash}")
      return
    }
    if (!partial.renameTo(bundle)) throw IOException("Could not store update $id")
    val update = JSONObject()
      .put("id", id)
      .put("hash", hash)
      .put("version", version)
      .put("versionCode", versionCode)
      .put("size", bundle.length())
    if (!prefs.edit().putString(READY, update.toString()).commit()) throw IOException("Could not record update $id")
    Log.i(TAG, "downloaded update $id ($version), ${bundle.length()} bytes, hash $hash")
  }

  private fun fetchOffer(app: Installed): Offer? {
    val request = Request.Builder()
      .url("https://u.expo.dev/${app.projectId}")
      .header("accept", "multipart/mixed")
      .header("expo-platform", "android")
      .header("expo-protocol-version", "1")
      .header("expo-channel-name", app.channel)
      .header("expo-runtime-version", app.runtimeVersion)
      .build()
    client.newCall(request).execute().use { response ->
      if (response.code == 204) return null
      if (!response.isSuccessful) throw IOException("The update server answered ${response.code}")
      val body = response.body!!
      if (body.source().request(MAX_MANIFEST_BYTES + 1)) throw IOException("The update's manifest is too large")
      val parts = HashMap<String, JSONObject>()
      MultipartReader(body).use { reader ->
        while (true) {
          val part = reader.nextPart() ?: break
          val name = part.headers["content-disposition"]?.let { Regex("name=\"(\\w+)\"").find(it) }
          if (name != null) parts[name.groupValues[1]] = JSONObject(part.body.readUtf8())
        }
      }
      // Without a manifest the server sent a directive, such as "nothing new".
      val manifest = parts["manifest"] ?: return null
      return Offer(manifest, parts["extensions"] ?: JSONObject())
    }
  }

  /** Writes [url] to [file] and returns its SHA-256 the way Expo's manifest spells it. */
  private fun download(url: String, headers: JSONObject?, file: File): String {
    if (!url.startsWith("https://")) throw IOException("The update is not served over HTTPS")
    val request = Request.Builder().url(url)
    headers?.keys()?.forEach { request.header(it, headers.getString(it)) }
    val digest = MessageDigest.getInstance("SHA-256")
    client.newCall(request.build()).execute().use { response ->
      if (!response.isSuccessful) throw IOException("The update's file answered ${response.code}")
      file.parentFile?.mkdirs()
      FileOutputStream(file).use { output ->
        val input = response.body!!.byteStream()
        val buffer = ByteArray(64 * 1024)
        var size = 0L
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          size += count
          if (size > MAX_BUNDLE_BYTES) throw IOException("The update is larger than $MAX_BUNDLE_BYTES bytes")
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
        }
        output.fd.sync()
      }
    }
    return Base64.encodeToString(digest.digest(), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
  }

  /** Records [settling] on disk before anything can crash, and times it while it is in front. */
  private fun trackStart(context: Context) {
    stopWatching()
    val start = settling ?: return
    val prefs = prefs(context)
    val edit = prefs.edit().putString(START, encode(start))
    // An update in daily use has survived a start, so its launches need not wait for the disk.
    if (isConfirmed(prefs, start.id)) edit.apply() else edit.commit()
    if (!start.inFront) return
    val check = Runnable { if (isShown) settle(context) else onShowTimeout(context, start) }
    watchdog = check
    mainHandler.postDelayed(check, if (isShown) EARLY_CRASH_MS else SHOW_TIMEOUT_MS)
  }

  /** The start went well, which also ends a row of failed ones. */
  private fun settle(context: Context) {
    stopWatching()
    settling = null
    prefs(context).edit().remove(START).apply()
  }

  /** A hang throws nothing and ends nothing, so only time tells. */
  private fun onShowTimeout(context: Context, start: Start) {
    val update = running ?: return
    val failures = start.failures + 1
    if (failures >= failureLimit(isConfirmed(prefs(context), start.id))) {
      reject(context, update, "it did not show the app within ${SHOW_TIMEOUT_MS / 1000} s")
    } else {
      val counted = Start(start.id, failures, start.left, inFront = false)
      prefs(context).edit().putString(START, encode(counted)).commit()
    }
    restart(context)
  }

  private fun failureLimit(confirmed: Boolean) = if (confirmed) MAX_FAILURES_ONCE_CONFIRMED else 1

  private fun isConfirmed(prefs: SharedPreferences, id: String) = prefs.getString(CONFIRMED, null) == id

  private fun encode(start: Start) =
    JSONObject()
      .put("id", start.id)
      .put("failures", start.failures)
      .put("left", start.left)
      .put("inFront", start.inFront)
      .toString()

  private fun lastStart(prefs: SharedPreferences): Start? {
    val start = JSONObject(prefs.getString(START, null) ?: return null)
    return Start(start.getString("id"), start.getInt("failures"), start.getInt("left"), start.getBoolean("inFront"))
  }

  private fun stopWatching() {
    watchdog?.let { mainHandler.removeCallbacks(it) }
    watchdog = null
  }

  /** Remembers the bundle itself: the same one can come back from Expo under another id. */
  private fun reject(context: Context, update: Update, reason: String) {
    Log.w(TAG, "drops update ${update.id}: $reason")
    val prefs = prefs(context)
    val edit = prefs.edit().putStringSet(REJECTED, rejected(prefs) + update.hash)
    if (ready(prefs)?.id == update.id) edit.remove(READY)
    if (lastStart(prefs)?.id == update.id) edit.remove(START)
    edit.commit()
    bundle(context, update.id).delete()
    if (running?.id == update.id) {
      stopWatching()
      settling = null
      running = null
    }
  }

  private fun installed(context: Context): Installed? {
    installed?.let { return it }
    val text = try {
      context.assets.open("t3-update.json").use { it.reader().readText() }
    } catch (_: IOException) {
      return null
    }
    val release = JSONObject(text)
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    val versionCode = PackageInfoCompat.getLongVersionCode(info)
    return Installed(
      projectId = release.getString("projectId"),
      channel = release.getString("channel"),
      runtimeVersion = release.getString("runtimeVersion"),
      versionCode = versionCode,
      install = "$versionCode:${info.lastUpdateTime}",
    ).also { installed = it }
  }

  private fun ready(prefs: SharedPreferences): Update? {
    val update = JSONObject(prefs.getString(READY, null) ?: return null)
    return Update(
      id = update.getString("id"),
      hash = update.getString("hash"),
      version = update.getString("version"),
      versionCode = update.getLong("versionCode"),
      size = update.getLong("size"),
    )
  }

  private fun rejected(prefs: SharedPreferences): Set<String> = prefs.getStringSet(REJECTED, null) ?: emptySet()

  private fun prefs(context: Context) = context.getSharedPreferences("t3_fork_updates", Context.MODE_PRIVATE)

  private fun directory(context: Context) = File(context.noBackupFilesDir, "fork-updates")

  private fun bundle(context: Context, id: String) = File(directory(context), "$id.js")
}
