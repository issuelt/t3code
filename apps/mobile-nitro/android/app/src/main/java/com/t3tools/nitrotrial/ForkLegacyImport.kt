package com.t3tools.nitrotrial

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.os.SystemClock
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.margelo.nitro.app.t3uikit.HybridT3UIKit
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.KeyStoreException
import java.util.UUID
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * Fork only. When this app installs over the fork's React Native app (same package id and
 * signing key), copies its saved computers, logins, settings and drafts into Nitro's own stores
 * once, before Nitro reads them. The old data stays where it is.
 *
 * A part that fails is tried again at once. If it still fails, the user is told once and the next
 * launches try it again. Nitro has saved files of its own by then, so that later copy adds to them.
 *
 * The old side is expo-secure-store 58 (SecureStoreModule.kt, AESEncryptor.kt), apps/mobile's
 * settings (persistence/mobile-preferences.ts) and its two drafts files. The new side repeats
 * AndroidSecureStore in HybridT3Platform.kt, LegacyClientToken in HybridT3Clerk.kt and the
 * documents read by src/state/preferences.logic.ts, composerDrafts.ts and
 * pullRequestReviewDrafts.ts.
 */
internal object ForkLegacyImport {
  private const val TAG = "ForkLegacyImport"
  private const val MARKER_PREFS = "com.t3tools.fork.legacy-import"
  private const val MARKER_KEY = "done.v1"
  private const val PENDING_KEY = "pending.v1"
  private const val LAUNCHES_KEY = "launches.v1"
  private const val NOTICE_KEY = "notice.v1"
  private const val NOTICE_RETRY_KEY = "notice-retry.v1"
  private const val MAX_LAUNCHES = 5
  private const val MAX_ROUNDS = 3
  private const val ROUND_PAUSE_MS = 200L
  private const val NOTICE_DELAY_MS = 2_000L

  private const val OLD_PREFS = "SecureStore"
  private const val OLD_SERVICE = "key_v1"
  private const val NEW_PREFS = "com.t3tools.nitrotrial.secure-store"
  private const val NEW_ALIAS = "com.t3tools.nitrotrial.secure-store.v1"
  private const val AES_GCM = "AES/GCM/NoPadding"

  // T3 Connect's sign-in. Nitro hands a token stored here to clerk-android, which then restores
  // the session. Both apps use the same Clerk instance.
  private const val OLD_CLERK_KEY = "__clerk_client_jwt"
  private const val CLERK_PREFS = "com.t3tools.nitrotrial.clerk"
  private const val CLERK_ALIAS = "com.t3tools.nitrotrial.clerk.v1"
  private const val CLERK_KEY = "client_token"

  private const val OLD_SETTINGS_KEY = "t3code.preferences"
  private const val OLD_SETTINGS_FALLBACK_KEY = "t3code.preferences.fallback"

  private const val CATALOG_KEY = "t3code.connection-catalog.v1"

  /** What is copied, each on its own. [label] names it for the user; Nitro makes the others anew. */
  private enum class Part(val label: Int? = null) {
    // Both apps read these three with the same format: targets, profiles, bearer credentials and
    // relay DPoP tokens; the relay DPoP proof key; the device id of relay push registration.
    COMPUTERS(R.string.fork_import_computers),
    PROOF_KEY,
    DEVICE_ID,
    SIGN_IN(R.string.fork_import_sign_in),
    SETTINGS(R.string.fork_import_settings),
    DRAFTS(R.string.fork_import_drafts),
    REVIEWS(R.string.fork_import_reviews),
  }

  private var ranInProcess = false

  fun run(context: Context) {
    // The Activity can be created again while Nitro runs, which holds these files in memory.
    if (ranInProcess) return
    ranInProcess = true
    val marker = context.getSharedPreferences(MARKER_PREFS, Context.MODE_PRIVATE)
    if (marker.getBoolean(MARKER_KEY, false)) return
    val old = context.getSharedPreferences(OLD_PREFS, Context.MODE_PRIVATE)
    val pending = marker.getStringSet(PENDING_KEY, null)
    val later = pending != null
    var parts = when {
      pending != null -> Part.entries.filter { it.name in pending }
      hasOldData(context, old) -> Part.entries.toList()
      else -> emptyList()
    }
    val copied = mutableListOf<Part>()
    val lost = mutableListOf<Part>()
    for (round in 1..MAX_ROUNDS) {
      parts = parts.filter { part ->
        try {
          if (copy(context, old, part, later)) copied += part
          false
        } catch (error: Throwable) {
          // The message can quote the stored data, so log only the error class.
          Log.w(TAG, "Could not import $part, round $round: ${error.javaClass.simpleName}")
          // Damaged data fails the same way every time.
          if (isPermanent(error)) lost += part
          !isPermanent(error)
        }
      }
      if (parts.isEmpty()) break
      if (round < MAX_ROUNDS) SystemClock.sleep(ROUND_PAUSE_MS)
    }
    Log.i(TAG, "Imported from the React Native app: $copied, lost=$lost, pending=$parts")

    val launches = marker.getInt(LAUNCHES_KEY, 0) + 1
    val edit = marker.edit().putInt(LAUNCHES_KEY, launches)
    if (parts.isEmpty() || launches >= MAX_LAUNCHES) {
      edit.putBoolean(MARKER_KEY, true).remove(PENDING_KEY)
    } else {
      edit.putStringSet(PENDING_KEY, parts.map { it.name }.toSet())
    }
    val missing = (lost + parts).filter { it.label != null }
    if (!later && missing.isNotEmpty()) {
      edit.putString(NOTICE_KEY, missing.joinToString(",") { it.name })
        .putBoolean(NOTICE_RETRY_KEY, parts.any { it.label != null })
    }
    edit.commit()
  }

  /** Tells the user what did not come along, in Nitro's own dialog, until they close it once. */
  fun showNotice(activity: Activity) {
    val marker = activity.getSharedPreferences(MARKER_PREFS, Context.MODE_PRIVATE)
    val names = marker.getString(NOTICE_KEY, null)?.split(',') ?: return
    val labels = Part.entries.filter { it.name in names }.mapNotNull { it.label }
    val ending =
      if (marker.getBoolean(NOTICE_RETRY_KEY, false)) R.string.fork_import_retry else R.string.fork_import_lost
    val message = activity.getString(
      R.string.fork_import_message,
      labels.joinToString("\n") { label -> "\u2022 " + activity.getString(label) },
      activity.getString(ending),
    )
    val show = object : Runnable {
      override fun run() {
        if (activity.isFinishing || activity.isDestroyed) return
        if (runCatching { AndroidHost.activity }.getOrNull() !== activity) {
          activity.window.decorView.postDelayed(this, NOTICE_DELAY_MS)
          return
        }
        HybridT3UIKit().alert(activity.getString(R.string.fork_import_title), message, emptyArray())
          .then { marker.edit().remove(NOTICE_KEY).apply() }
      }
    }
    // Nitro's look is known only once its first screen is up.
    activity.window.decorView.postDelayed(show, NOTICE_DELAY_MS)
  }

  private fun hasOldData(context: Context, old: SharedPreferences): Boolean =
    old.all.isNotEmpty() || settingsDatabase(context).isFile || oldDraftsFile(context).isFile ||
      oldReviewsFile(context).isFile

  /** Returns whether the old app had anything to copy. [later]: Nitro ran since the first try. */
  private fun copy(context: Context, old: SharedPreferences, part: Part, later: Boolean): Boolean =
    when (part) {
      Part.COMPUTERS -> importComputers(context, old, later)
      Part.PROOF_KEY -> "t3code.cloud.dpop-proof-key".let { importSecure(context, old, it, NEW_PREFS, NEW_ALIAS, it) }
      Part.DEVICE_ID -> "t3code.agent-awareness.device-id".let { importSecure(context, old, it, NEW_PREFS, NEW_ALIAS, it) }
      Part.SIGN_IN -> importSecure(context, old, OLD_CLERK_KEY, CLERK_PREFS, CLERK_ALIAS, CLERK_KEY)
      Part.SETTINGS -> importSettings(context, old, later)
      Part.DRAFTS -> importDrafts(context, later)
      Part.REVIEWS -> importReviews(context, later)
    }

  private fun isPermanent(error: Throwable): Boolean =
    error is JSONException || error is AEADBadTagException ||
      error is KeyPermanentlyInvalidatedException || error is SQLiteDatabaseCorruptException

  private fun importSecure(
    context: Context,
    old: SharedPreferences,
    oldKey: String,
    prefs: String,
    alias: String,
    key: String,
  ): Boolean {
    val target = context.getSharedPreferences(prefs, Context.MODE_PRIVATE)
    if (target.contains(key)) return false
    val value = readOld(old, oldKey) ?: return false
    if (value.isEmpty()) return false
    check(target.edit().putString(key, encryptNew(value, alias)).commit()) { "write failed" }
    return true
  }

  private fun importComputers(context: Context, old: SharedPreferences, later: Boolean): Boolean {
    val target = context.getSharedPreferences(NEW_PREFS, Context.MODE_PRIVATE)
    val current = target.getString(CATALOG_KEY, null)
    if (!later || current == null) {
      return importSecure(context, old, CATALOG_KEY, NEW_PREFS, NEW_ALIAS, CATALOG_KEY)
    }
    val saved = readOld(old, CATALOG_KEY)?.takeIf { it.isNotEmpty() } ?: return false
    val merged = addComputers(JSONObject(decryptNew(current)), JSONObject(saved))
    check(target.edit().putString(CATALOG_KEY, encryptNew(merged.toString(), NEW_ALIAS)).commit()) { "write failed" }
    return true
  }

  // Every list in the catalog holds environment ids, or records with an environment or connection
  // id. A computer paired in Nitro meanwhile keeps its own records. Relay tokens belong to the old
  // proof key, which Nitro has replaced by now, so it asks for new ones.
  private fun addComputers(catalog: JSONObject, saved: JSONObject): JSONObject {
    val known = mutableSetOf<String>()
    fun ids(record: Any): List<String> = when (record) {
      is JSONObject -> listOf("environmentId", "connectionId").map { record.optString(it) }.filter { it.isNotEmpty() }
      else -> listOf(record.toString())
    }
    val targets = catalog.optJSONArray("targets") ?: JSONArray()
    for (index in 0 until targets.length()) known += ids(targets.get(index))
    for (name in saved.keys()) {
      if (name == "remoteDpopTokens" || name == "removedEnvironmentIds") continue
      val records = saved.optJSONArray(name) ?: continue
      val list = catalog.optJSONArray(name) ?: JSONArray().also { catalog.put(name, it) }
      for (index in 0 until records.length()) {
        val record = records.get(index)
        if (ids(record).none { it in known }) list.put(record)
      }
    }
    return catalog
  }

  private fun readOld(old: SharedPreferences, key: String): String? {
    val raw = old.getString("$OLD_SERVICE-$key", null) ?: old.getString(key, null) ?: return null
    return decryptOld(JSONObject(raw))
  }

  private fun decryptOld(item: JSONObject): String? {
    if (item.optString("scheme") != "aes" || item.optBoolean("requireAuthentication", false)) return null
    val alias = if (item.optBoolean("usesKeystoreSuffix", false)) {
      "$AES_GCM:$OLD_SERVICE:keystoreUnauthenticated"
    } else {
      "$AES_GCM:$OLD_SERVICE"
    }
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val key = (store.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.secretKey
      ?: throw KeyStoreException("no key")
    val cipher = Cipher.getInstance(AES_GCM)
    val iv = Base64.decode(item.getString("iv"), Base64.DEFAULT)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(item.getInt("tlen"), iv))
    return String(cipher.doFinal(Base64.decode(item.getString("ct"), Base64.DEFAULT)), Charsets.UTF_8)
  }

  private fun encryptNew(value: String, alias: String): String {
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.ENCRYPT_MODE, newKey(alias))
    val iv = cipher.iv
    val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
    return Base64.encodeToString(iv + encrypted, Base64.NO_WRAP)
  }

  private fun decryptNew(encoded: String): String {
    val payload = Base64.decode(encoded, Base64.NO_WRAP)
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.DECRYPT_MODE, newKey(NEW_ALIAS), GCMParameterSpec(128, payload, 0, 12))
    return String(cipher.doFinal(payload, 12, payload.size - 12), Charsets.UTF_8)
  }

  private fun newKey(alias: String): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(alias, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return generator.generateKey()
  }

  private fun settingsDatabase(context: Context) =
    File(File(context.filesDir, "SQLite"), "t3code-client.db")

  private class SavedSettings(val payload: String, val updatedAt: Long)

  private fun readSettingsDatabase(context: Context): SavedSettings? {
    val file = settingsDatabase(context)
    if (!file.isFile) return null
    // Writable, because SQLite can't read a leftover write-ahead log otherwise. The other flags
    // keep Android from adding a table or changing the journal mode, and the handler keeps it
    // from deleting a damaged file.
    val flags = SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS or
      SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING
    return SQLiteDatabase.openDatabase(file.path, null, flags) { }.use { database ->
      val exists = database
        .rawQuery("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'client_preferences'", null)
        .use { it.moveToFirst() }
      if (!exists) return null
      database.rawQuery("SELECT payload, updated_at FROM client_preferences WHERE singleton = 1", null)
        .use { row -> if (row.moveToFirst()) SavedSettings(row.getString(0), row.getLong(1)) else null }
    }
  }

  // The same choice as the old app: the newer of the database row and the copy it saves while the
  // database fails, then the plain key from before the database. What it cannot read it skips.
  private fun readSettings(context: Context, old: SharedPreferences): JSONObject? {
    var damage: Exception? = null
    fun <T> readable(read: () -> T?): T? = try {
      read()
    } catch (error: SQLiteDatabaseCorruptException) {
      damage = error
      null
    } catch (error: JSONException) {
      damage = error
      null
    }
    val stored = readable { readSettingsDatabase(context) }
    val fallback = try {
      readable {
        readOld(old, OLD_SETTINGS_FALLBACK_KEY)?.takeIf { it.isNotBlank() }?.let {
          val saved = JSONObject(it)
          SavedSettings(saved.getString("payload"), saved.getLong("updatedAt"))
        }
      }
    } catch (error: GeneralSecurityException) {
      if (stored == null) throw error
      null
    }
    for (saved in listOfNotNull(stored, fallback).sortedByDescending { it.updatedAt }) {
      readable { if (saved.payload.isBlank()) null else JSONObject(saved.payload) }?.let { return it }
    }
    val plain = readable { readOld(old, OLD_SETTINGS_KEY)?.takeIf { it.isNotBlank() }?.let { JSONObject(it) } }
    if (plain == null) damage?.let { throw it }
    return plain
  }

  // Nitro reads each setting it knows by the same name and in the same format, checks it, and
  // ignores the rest. Only settings with another name or shape are changed here.
  // Nitro saves all of its settings together, so its file does not tell which ones the user
  // changed. A later copy therefore puts the old settings over them.
  private fun importSettings(context: Context, old: SharedPreferences, later: Boolean): Boolean {
    val target = nitroFile(context, "preferences.json")
    if (target.exists() && !later) return false
    val settings = readSettings(context, old) ?: JSONObject()
    settings.optString("themeMode").takeIf { it.isNotEmpty() }?.let {
      settings.put("theme", if (it == "system") "auto" else it)
    }
    settings.optString("themeId").takeIf { it.isNotEmpty() }?.let { both ->
      for (key in listOf("lightThemeId", "darkThemeId")) if (!settings.has(key)) settings.put(key, both)
    }
    if (!settings.has("baseFontSize") && settings.has("markdownFontSize")) {
      settings.put("baseFontSize", settings.get("markdownFontSize"))
    }
    if (!settings.has("projectGroupingMode") && !settings.optBoolean("projectGroupingEnabled", true)) {
      settings.put("projectGroupingMode", "separate")
    }
    // The old app keeps the last model and its options beside the drafts. A damaged drafts file
    // must not cost the settings.
    runCatching { readOldDrafts(context) }.getOrNull()?.let { drafts ->
      drafts.optJSONObject("stickyModelSelection")?.let { settings.put("lastModelSelection", it) }
      drafts.optJSONObject("modelOptionMemory")?.let { settings.put("modelOptionMemory", it) }
    }
    if (settings.length() == 0) return false
    val merged = if (target.exists()) JSONObject(target.readText()) else JSONObject()
    for (key in settings.keys()) merged.put(key, settings.get(key))
    write(target, merged)
    return true
  }

  private fun nitroFile(context: Context, name: String): File {
    val document = File(context.filesDir, name)
    // Review drafts otherwise stay in cache until the first review screen opens.
    // Move them before a retry merges more drafts and marks the import complete.
    val cached = File(File(context.cacheDir, "t3code"), name)
    if (!document.exists() && cached.isFile) {
      check(cached.renameTo(document)) { "Could not move cached document" }
    }
    return document
  }

  private fun write(target: File, document: JSONObject) {
    target.parentFile?.mkdirs()
    val partial = File(target.path + ".import")
    partial.writeText(document.toString())
    check(partial.renameTo(target)) { "rename failed" }
  }

  private fun oldDraftsFile(context: Context) = File(File(context.filesDir, "composer-drafts"), "drafts.json")

  private fun oldReviewsFile(context: Context) = File(File(context.filesDir, "pull-request-drafts"), "drafts.json")

  private fun readOldDrafts(context: Context): JSONObject? =
    oldDraftsFile(context).takeIf { it.isFile }?.let { JSONObject(it.readText()) }

  /** Writes a drafts document with [drafts], and what [target] already holds for other keys. */
  private fun writeDrafts(target: File, drafts: JSONObject): Boolean {
    if (drafts.length() == 0) return false
    val document = if (target.exists()) JSONObject(target.readText()) else JSONObject().put("version", 1)
    val kept = document.optJSONObject("drafts") ?: JSONObject()
    for (key in drafts.keys()) if (!kept.has(key)) kept.put(key, drafts.get(key))
    write(target, document.put("drafts", kept))
    return true
  }

  // Unsent pull request reviews. Both apps read this document with the same code.
  private fun importReviews(context: Context, later: Boolean): Boolean {
    val source = oldReviewsFile(context)
    val target = nitroFile(context, "pull-request-drafts.json")
    if (!source.isFile || (target.exists() && !later)) return false
    return writeDrafts(target, JSONObject(source.readText()).optJSONObject("drafts") ?: return false)
  }

  // Thread drafts are keyed `<environmentId>:<threadId>` in both apps. Queued-edit drafts have
  // another shape, and attachments live in files Nitro does not know.
  private fun importDrafts(context: Context, later: Boolean): Boolean {
    val target = nitroFile(context, "composer-drafts.json")
    if (target.exists() && !later) return false
    val drafts = readOldDrafts(context)?.optJSONObject("drafts") ?: return false
    val copied = JSONObject()
    for (key in drafts.keys()) {
      if (key.contains("~")) continue
      val draft = drafts.optJSONObject(key) ?: continue
      val text = draft.optString("text")
      if (text.isBlank()) continue
      val entry = JSONObject().put("text", text)
      // Image and file records name attachments whose files stay behind, so drop them.
      draft.optJSONObject("context")?.let { saved ->
        val records = saved.optJSONArray("records") ?: return@let
        val kept = JSONArray()
        for (index in 0 until records.length()) {
          val record = records.optJSONObject(index) ?: continue
          if (!record.has("attachmentId")) kept.put(record)
        }
        if (kept.length() > 0) entry.put("context", JSONObject(saved.toString()).put("records", kept))
      }
      if (key.startsWith(OLD_NEW_CHAT)) {
        copied.put(newChatKey(key, draft, entry) ?: continue, entry)
      } else {
        copied.put(key, entry)
      }
    }
    return writeDrafts(target, copied)
  }

  private const val OLD_NEW_CHAT = "new-task:"

  // Nitro files an unsent new chat under the thread id it will get, with its project beside it. It
  // cannot start one in an existing worktree, so that choice is dropped.
  // The oldest drafts carry the project only in their key.
  private fun newChatKey(key: String, draft: JSONObject, entry: JSONObject): String? {
    val scope = key.removePrefix(OLD_NEW_CHAT)
    val project = draft.optJSONObject("project")
    val environmentId = project?.optString("environmentId") ?: scope.substringBeforeLast(':', "")
    val projectId = project?.optString("projectId") ?: scope.substringAfterLast(':', "")
    if (environmentId.isEmpty() || projectId.isEmpty()) return null
    val threadId = UUID.randomUUID().toString()
    val workspace = draft.optJSONObject("workspaceSelection")
    val newChat = JSONObject()
      .put("threadId", threadId)
      .put("environmentId", environmentId)
      .put("projectId", projectId)
      .put("workspaceMode", workspace?.opt("mode") ?: JSONObject.NULL)
      .put("baseBranch", workspace?.opt("branch") ?: JSONObject.NULL)
      .put("startFromOrigin", workspace?.opt("startFromOrigin") ?: JSONObject.NULL)
      .put("repositories", workspace?.opt("repositories") ?: JSONObject.NULL)
    workspace?.opt("pullRequestReference")?.let { newChat.put("pullRequestReference", it) }
    draft.opt("group")?.let { newChat.put("group", it) }
    val picks = JSONObject().put("attachments", JSONArray())
    for (name in listOf("modelSelection", "runtimeMode")) draft.opt(name)?.let { picks.put(name, it) }
    entry.put("newChat", newChat).put("newChatPicks", picks)
    return "$environmentId:$threadId"
  }
}
