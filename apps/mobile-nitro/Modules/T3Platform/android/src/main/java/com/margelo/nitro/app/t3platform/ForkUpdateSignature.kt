package com.margelo.nitro.app.t3platform

import android.content.Context
import android.util.Base64
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/**
 * Proof that an update comes from the fork's release job. Expo's answer alone is not enough: pull
 * request runs hold a token for the same Expo project (.github/fork/publish-ota.cjs signs).
 */
internal object ForkUpdateSignature {
  /** Its private half is the secret of the GitHub environment nitro-ota, which only main can use. */
  private const val RELEASE_KEY =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEuJPrRP+KnBep8Ti/AM+d/X8AuHUAxBVSectbUOk+UL169yZxUTIyYe++j+ogRd0N5lEUcKOfnjOnlgxXYw4+4g=="

  /** The only channel on which an app takes the throwaway key of fork-nitro-ota-proof.yml. */
  private const val TEST_CHANNEL = "nitro-ota-test"

  class Signed(
    val bundleHash: String,
    val assetHashes: List<String>,
    val runtimeVersion: String,
    val channel: String,
    val version: String,
    val versionCode: Long,
  ) {
    fun text(): String =
      (
        listOf("t3code-ota-v1", "bundle $bundleHash") +
          assetHashes.map { "asset $it" } +
          listOf("runtime $runtimeVersion", "channel $channel", "version $version", "version-code $versionCode")
      ).joinToString("\n")
  }

  fun isValid(context: Context, signed: Signed, signature: String): Boolean =
    try {
      val key = X509EncodedKeySpec(Base64.decode(publicKey(context, signed.channel), Base64.DEFAULT))
      Signature.getInstance("SHA256withECDSA").run {
        initVerify(KeyFactory.getInstance("EC").generatePublic(key))
        update(signed.text().toByteArray())
        verify(Base64.decode(signature, Base64.DEFAULT))
      }
    } catch (_: GeneralSecurityException) {
      false
    } catch (_: IllegalArgumentException) {
      false
    }

  private fun publicKey(context: Context, channel: String): String {
    if (channel != TEST_CHANNEL) return RELEASE_KEY
    // Present only in a build with -PnitroOtaTestKey, which android/app/build.gradle.kts limits too.
    val id = context.resources.getIdentifier("t3_ota_test_key", "string", context.packageName)
    return if (id == 0) RELEASE_KEY else context.getString(id)
  }
}
