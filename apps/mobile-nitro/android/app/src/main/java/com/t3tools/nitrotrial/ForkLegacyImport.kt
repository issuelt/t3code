package com.t3tools.nitrotrial

import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.io.File
import java.security.KeyStore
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
 * once. The old data stays where it is, and a value Nitro already has is never replaced.
 *
 * The old side is expo-secure-store 58 (SecureStoreModule.kt, AESEncryptor.kt), apps/mobile's
 * settings (persistence/mobile-preferences.ts) and its composer drafts file. The new side repeats
 * AndroidSecureStore in HybridT3Platform.kt, LegacyClientToken in HybridT3Clerk.kt and the
 * documents read by src/state/preferences.logic.ts and src/state/composerDrafts.ts.
 */
internal object ForkLegacyImport {
  private const val TAG = "ForkLegacyImport"
  private const val MARKER_PREFS = "com.t3tools.fork.legacy-import"
  private const val MARKER_KEY = "done.v1"
  private const val ATTEMPTS_KEY = "attempts.v1"
  private const val MAX_ATTEMPTS = 3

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

  // Both apps read these keys with the same format: the connection catalog (targets,
  // profiles, bearer credentials, relay DPoP tokens), the relay DPoP proof key and the
  // device id that relay push registration uses.
  private val SECURE_KEYS = listOf(
    "t3code.connection-catalog.v1",
    "t3code.cloud.dpop-proof-key",
    "t3code.agent-awareness.device-id",
  )

  fun run(context: Context) {
    val marker = context.getSharedPreferences(MARKER_PREFS, Context.MODE_PRIVATE)
    if (marker.getBoolean(MARKER_KEY, false)) return
    val old = context.getSharedPreferences(OLD_PREFS, Context.MODE_PRIVATE)
    var failed = false
    // A transient failure retries on the next launch, at most MAX_ATTEMPTS launches in all;
    // values already copied are skipped then. Unreadable data fails the same way every time.
    fun attempt(what: String, block: () -> Boolean): Boolean = try {
      block()
    } catch (error: Throwable) {
      // The message can quote the stored data, so log only the error class.
      Log.w(TAG, "Could not import $what: ${error.javaClass.simpleName}")
      if (!isPermanent(error)) failed = true
      false
    }
    if (old.all.isNotEmpty() || settingsDatabase(context).isFile) {
      val imported = SECURE_KEYS.filter { key ->
        attempt(key) { importSecure(context, old, key, NEW_PREFS, NEW_ALIAS, key) }
      }
      val signIn = attempt("T3 Connect sign-in") {
        importSecure(context, old, OLD_CLERK_KEY, CLERK_PREFS, CLERK_ALIAS, CLERK_KEY)
      }
      val settings = attempt("settings") { importSettings(context, old) }
      val drafts = attempt("composer drafts") { importDrafts(context) }
      Log.i(
        TAG,
        "Imported from the React Native app: $imported, signIn=$signIn, settings=$settings, " +
          "drafts=$drafts, retry=$failed",
      )
    }
    val attempts = marker.getInt(ATTEMPTS_KEY, 0) + 1
    if (!failed || attempts >= MAX_ATTEMPTS) {
      marker.edit().putBoolean(MARKER_KEY, true).remove(ATTEMPTS_KEY).commit()
    } else {
      marker.edit().putInt(ATTEMPTS_KEY, attempts).commit()
    }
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
    target.edit().putString(key, encryptNew(value, alias)).commit()
    return true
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
    val key = (store.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.secretKey ?: return null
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

  // The same choice as the old app: a fallback saved while the database failed wins when it is
  // newer, and the plain key is from before the database.
  private fun readSettings(context: Context, old: SharedPreferences): JSONObject? {
    val stored = readSettingsDatabase(context)
    val fallback = readOld(old, OLD_SETTINGS_FALLBACK_KEY)?.let {
      try {
        val saved = JSONObject(it)
        SavedSettings(saved.getString("payload"), saved.getLong("updatedAt"))
      } catch (_: JSONException) {
        null
      }
    }
    val newest = if (fallback != null && fallback.updatedAt > (stored?.updatedAt ?: 0)) fallback else stored
    val payload = newest?.payload ?: readOld(old, OLD_SETTINGS_KEY) ?: return null
    return if (payload.isBlank()) null else JSONObject(payload)
  }

  // Nitro reads each setting it knows by the same name and in the same format, checks it, and
  // ignores the rest. Only settings with another name or shape are changed here.
  private fun importSettings(context: Context, old: SharedPreferences): Boolean {
    val target = nitroFile(context, "preferences.json")
    if (target.exists()) return false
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
    write(target, settings)
    return true
  }

  private fun nitroFile(context: Context, name: String) = File(File(context.cacheDir, "t3code"), name)

  private fun write(target: File, document: JSONObject) {
    target.parentFile?.mkdirs()
    val partial = File(target.path + ".import")
    partial.writeText(document.toString())
    check(partial.renameTo(target)) { "rename failed" }
  }

  private fun readOldDrafts(context: Context): JSONObject? {
    val source = File(File(context.filesDir, "composer-drafts"), "drafts.json")
    return if (source.isFile) JSONObject(source.readText()) else null
  }

  // Thread drafts are keyed `<environmentId>:<threadId>` in both apps. Queued-edit drafts have
  // another shape, and attachments live in files Nitro does not know.
  private fun importDrafts(context: Context): Boolean {
    val target = nitroFile(context, "composer-drafts.json")
    if (target.exists()) return false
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
    if (copied.length() == 0) return false
    write(target, JSONObject().put("version", 1).put("drafts", copied))
    return true
  }

  private const val OLD_NEW_CHAT = "new-task:"

  // Nitro files an unsent new chat under the thread id it will get, with its project beside it.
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
