package com.margelo.nitro.app.t3platform

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Base64
import android.util.Log
import androidx.core.content.pm.PackageInfoCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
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
 * (scripts/ota-release.ts). A build without that file never asks. A downloaded bundle has to
 * confirm its first start; one that does not is dropped for good and the APK's own bundle runs.
 */
object ForkUpdates {
  private const val TAG = "T3ForkUpdates"
  private const val CONFIRM_TIMEOUT_MS = 30_000L

  private const val INSTALL = "install"
  private const val READY = "ready"
  private const val STARTING = "starting"
  private const val CONFIRMED = "confirmed"
  private const val REJECTED = "rejected"

  private val updateId = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
  private val mainHandler = Handler(Looper.getMainLooper())
  private val client by lazy {
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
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

  private class Update(val id: String, val version: String, val versionCode: Long, val size: Long)

  private class Offer(val manifest: JSONObject, val extensions: JSONObject)

  @Volatile private var installed: Installed? = null
  @Volatile private var running: Update? = null
  private var watchdog: Runnable? = null

  fun runningVersion(): String? = running?.version

  /** The downloaded bundle to start, or null for the APK's own. */
  fun bundleToStart(context: Context): File? {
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
    if (prefs.getString(STARTING, null) == update.id) {
      reject(context, update.id, "its last start never finished")
      return null
    }
    val bundle = bundle(context, update.id)
    if (bundle.length() != update.size) {
      reject(context, update.id, "its file is incomplete")
      return null
    }
    directory(context).listFiles()?.forEach { if (it != bundle) it.delete() }
    if (prefs.getString(CONFIRMED, null) != update.id) {
      // On disk before the bundle runs, so a crash that takes the process down still counts.
      prefs.edit().putString(STARTING, update.id).commit()
      watchStart(context, update)
    }
    running = update
    Log.i(TAG, "starts update ${update.id} (${update.version})")
    return bundle
  }

  fun onStartFailed(context: Context, error: Throwable) {
    running?.let { reject(context, it.id, "it threw while starting: ${error.message}") }
  }

  fun confirmStart(context: Context) {
    val update = running ?: return
    stopWatching()
    val prefs = prefs(context)
    if (prefs.getString(CONFIRMED, null) == update.id) return
    prefs.edit().putString(CONFIRMED, update.id).remove(STARTING).commit()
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
    val offer = fetchOffer(app)
    if (offer == null) Log.i(TAG, "no update on ${app.channel} for runtime ${app.runtimeVersion}")
    else take(context, app, prefs, offer)
    return ready(prefs)?.takeIf { it.id != running?.id }?.version
  }

  private fun take(context: Context, app: Installed, prefs: SharedPreferences, offer: Offer) {
    val manifest = offer.manifest
    val id = manifest.getString("id")
    val release = manifest.getJSONObject("extra").getJSONObject("expoClient")
    val version = release.getString("version")
    val versionCode = release.getJSONObject("android").getLong("versionCode")
    val newest = maxOf(app.versionCode, ready(prefs)?.versionCode ?: 0, running?.versionCode ?: 0)
    val refusal = when {
      !updateId.matches(id) -> "its id is malformed"
      manifest.getString("runtimeVersion") != app.runtimeVersion -> "it is for another runtime version"
      // The renderer finds images and fonts only among the APK's own resources.
      manifest.getJSONArray("assets").length() > 0 -> "it carries files this app cannot load"
      id in rejected(prefs) -> "it failed before"
      versionCode <= newest -> "it is not newer than $newest"
      else -> null
    }
    if (refusal != null) {
      Log.i(TAG, "leaves update $id ($version): $refusal")
      return
    }
    val asset = manifest.getJSONObject("launchAsset")
    val headers = offer.extensions.optJSONObject("assetRequestHeaders")?.optJSONObject(asset.getString("key"))
    val bundle = bundle(context, id)
    val partial = File(bundle.path + ".part")
    val hash = download(asset.getString("url"), headers, partial)
    if (hash != asset.getString("hash")) {
      partial.delete()
      reject(context, id, "its download has hash $hash instead of ${asset.getString("hash")}")
      return
    }
    if (!partial.renameTo(bundle)) throw IOException("Could not store update $id")
    val update = JSONObject()
      .put("id", id)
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
      val parts = HashMap<String, JSONObject>()
      MultipartReader(response.body!!).use { reader ->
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
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
        }
        output.fd.sync()
      }
    }
    return Base64.encodeToString(digest.digest(), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
  }

  /** Goes back to the APK's bundle when [update] shows no working app: a hang throws nothing. */
  private fun watchStart(context: Context, update: Update) {
    stopWatching()
    val check = object : Runnable {
      override fun run() {
        // JavaScript pauses in the background, so only time in front counts.
        if (!ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          mainHandler.postDelayed(this, CONFIRM_TIMEOUT_MS)
          return
        }
        reject(context, update.id, "it did not show the app within ${CONFIRM_TIMEOUT_MS / 1000} s")
        restart(context)
      }
    }
    watchdog = check
    mainHandler.postDelayed(check, CONFIRM_TIMEOUT_MS)
  }

  private fun stopWatching() {
    watchdog?.let { mainHandler.removeCallbacks(it) }
    watchdog = null
  }

  private fun reject(context: Context, id: String, reason: String) {
    Log.w(TAG, "drops update $id: $reason")
    val prefs = prefs(context)
    val edit = prefs.edit().putStringSet(REJECTED, rejected(prefs) + id)
    if (ready(prefs)?.id == id) edit.remove(READY)
    if (prefs.getString(STARTING, null) == id) edit.remove(STARTING)
    edit.commit()
    bundle(context, id).delete()
    if (running?.id == id) {
      stopWatching()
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
