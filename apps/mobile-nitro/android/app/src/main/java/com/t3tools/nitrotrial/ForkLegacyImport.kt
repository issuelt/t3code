package com.t3tools.nitrotrial

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.io.File
import java.security.KeyStore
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
 * signing key), copies its saved computers, logins and thread drafts into Nitro's own stores
 * once. The old data stays where it is, and a value Nitro already has is never replaced.
 *
 * The old side is expo-secure-store 58 (SecureStoreModule.kt, AESEncryptor.kt) and
 * apps/mobile's composer drafts file. The new side repeats AndroidSecureStore in
 * HybridT3Platform.kt and the document read by src/state/composerDrafts.ts.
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
    if (old.all.isNotEmpty()) {
      val imported = SECURE_KEYS.filter { key -> attempt(key) { importSecure(context, old, key) } }
      val drafts = attempt("composer drafts") { importDrafts(context) }
      Log.i(TAG, "Imported from the React Native app: $imported, drafts=$drafts, retry=$failed")
    }
    val attempts = marker.getInt(ATTEMPTS_KEY, 0) + 1
    if (!failed || attempts >= MAX_ATTEMPTS) {
      marker.edit().putBoolean(MARKER_KEY, true).remove(ATTEMPTS_KEY).commit()
    } else {
      marker.edit().putInt(ATTEMPTS_KEY, attempts).commit()
    }
  }

  private fun isPermanent(error: Throwable): Boolean =
    error is JSONException || error is AEADBadTagException || error is KeyPermanentlyInvalidatedException

  private fun importSecure(context: Context, old: SharedPreferences, key: String): Boolean {
    val target = context.getSharedPreferences(NEW_PREFS, Context.MODE_PRIVATE)
    if (target.contains(key)) return false
    val raw = old.getString("$OLD_SERVICE-$key", null) ?: old.getString(key, null) ?: return false
    val value = decryptOld(JSONObject(raw)) ?: return false
    target.edit().putString(key, encryptNew(value)).commit()
    return true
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

  private fun encryptNew(value: String): String {
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.ENCRYPT_MODE, newKey())
    val iv = cipher.iv
    val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
    return Base64.encodeToString(iv + encrypted, Base64.NO_WRAP)
  }

  private fun newKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(NEW_ALIAS, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(NEW_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return generator.generateKey()
  }

  // Thread drafts only, keyed `<environmentId>:<threadId>` in both apps. New-chat and queued-edit
  // drafts have other shapes, and attachments live in files Nitro does not know.
  private fun importDrafts(context: Context): Boolean {
    val source = File(File(context.filesDir, "composer-drafts"), "drafts.json")
    val target = File(File(context.cacheDir, "t3code"), "composer-drafts.json")
    if (target.exists() || !source.isFile) return false
    val drafts = JSONObject(source.readText()).optJSONObject("drafts") ?: return false
    val copied = JSONObject()
    for (key in drafts.keys()) {
      if (key.startsWith("new-task:") || key.contains("~")) continue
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
      copied.put(key, entry)
    }
    if (copied.length() == 0) return false
    target.parentFile?.mkdirs()
    target.writeText(JSONObject().put("version", 1).put("drafts", copied).toString())
    return true
  }
}
