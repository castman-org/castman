import java.io.File
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val keystorePropsFile = rootProject.file("keystore/keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) {
        keystorePropsFile.inputStream().use { load(it) }
    }
}

fun resolveConfig(name: String, defaultValue: String = ""): String {
    return (project.findProperty(name) as? String)
        ?: System.getenv(name)
        ?: keystoreProps.getProperty(name)
        ?: defaultValue
}

val releaseStorePath = resolveConfig("ANDROID_KEYSTORE_PATH")
val releaseStoreBase64 = resolveConfig("ANDROID_KEYSTORE_BASE64")
val releaseStoreFile = when {
    releaseStorePath.isNotBlank() -> {
        val raw = File(releaseStorePath)
        if (raw.isAbsolute) raw else rootProject.file(releaseStorePath)
    }
    releaseStoreBase64.isNotBlank() -> {
        val decodedFile = layout.buildDirectory.file("tmp/signing/release.jks").get().asFile
        decodedFile.parentFile.mkdirs()
        decodedFile.writeBytes(
            Base64.getDecoder().decode(releaseStoreBase64.replace(Regex("\\s+"), "")),
        )
        decodedFile
    }
    else -> rootProject.file("keystore/release.jks")
}
val releaseStorePassword = resolveConfig("ANDROID_KEYSTORE_PASSWORD")
val releaseKeyAlias = resolveConfig("ANDROID_KEY_ALIAS")
val releaseKeyPassword = resolveConfig("ANDROID_KEY_PASSWORD")
val hasReleaseSigning = releaseStoreFile.exists() &&
    releaseStorePassword.isNotBlank() &&
    releaseKeyAlias.isNotBlank() &&
    releaseKeyPassword.isNotBlank()

println("[Castman] Release signing config: ${if (hasReleaseSigning) "RELEASE (${releaseStoreFile.name})" else "DEBUG FALLBACK"}")

val isPreview = resolveConfig("CASTMAN_CHANNEL", "stable") == "preview"
val defaultServerUrl = if (isPreview) "https://preview.castman.org" else resolveConfig("DEFAULT_SERVER_URL", "https://go.castman.org").trim().trimEnd('/')
val versionPropsFile = rootProject.file("version.properties")
val versionProps = Properties().apply {
    if (versionPropsFile.exists()) {
        versionPropsFile.inputStream().use { load(it) }
    }
}
val repoVersionName = versionProps.getProperty("versionName")?.trim().orEmpty()
val repoVersionCode = versionProps.getProperty("versionCode")?.trim().orEmpty()
if (versionPropsFile.exists()) {
    require(repoVersionName.matches(Regex("^[0-9]+\\.[0-9]+\\.[0-9]+$"))) {
        "Invalid versionName '$repoVersionName' in android/version.properties"
    }
    require((repoVersionCode.toIntOrNull() ?: 0) > 0) {
        "Invalid versionCode '$repoVersionCode' in android/version.properties"
    }
}
val appVersionCode = resolveConfig("APP_VERSION_CODE", repoVersionCode.ifBlank { "1" }).toIntOrNull()
    ?.takeIf { it > 0 }
    ?: error("Invalid APP_VERSION_CODE")
val appVersionName = resolveConfig("APP_VERSION_NAME", repoVersionName.ifBlank { "1.0.0" }).trim()
    .ifBlank { error("Invalid APP_VERSION_NAME") }

// Use the checked-out revision for local builds and the workflow revision in CI.
val revision = providers.environmentVariable("GITHUB_SHA").orNull ?: runCatching {
    providers.exec {
        workingDir(rootProject.projectDir)
        commandLine("git", "rev-parse", "HEAD")
        isIgnoreExitValue = true
    }.standardOutput.asText.get().trim()
}.getOrNull()
val buildCommit = revision?.takeIf { it.matches(Regex("[0-9a-f]{40}")) } ?: "unknown"
val buildTime = Instant.now().truncatedTo(ChronoUnit.SECONDS)

android {
    namespace = "org.castman"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.castman"
        val channel = if (isPreview) "preview" else "stable"
        buildConfigField("String", "CHANNEL", "\"$channel\"")
        manifestPlaceholders["releaseChannel"] = channel
        manifestPlaceholders["appLabel"] = if (isPreview) "castman 预览版" else "castman"
        manifestPlaceholders["launcherIcon"] = if (isPreview) "@mipmap/ic_preview" else "@mipmap/ic_launcher"
        manifestPlaceholders["roundIcon"] = if (isPreview) "@mipmap/ic_preview" else "@mipmap/ic_launcher_round"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "GIT_COMMIT", "\"$buildCommit\"")
        buildConfigField("String", "BUILD_TIME", "\"$buildTime\"")

        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a")
        }

        buildConfigField(
            "String",
            "DEFAULT_SERVER_URL",
            "\"${defaultServerUrl.replace("\\", "\\\\").replace("\"", "\\\"")}\"",
        )
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseStoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        jniLibs {
            // Compress native .so libraries inside sideloaded APKs (~50% smaller download)
            useLegacyPackaging = true
        }
    }
}

dependencies {
    // Core & Compose
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation(platform("androidx.compose:compose-bom:2025.02.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")

    // Coroutines & Networking (Cloudflare Worker WebSocket + REST)
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // WebRTC Android SDK (host-only car-hotspot LAN DataChannel transport)
    implementation("io.getstream:stream-webrtc-android:1.3.8")

    // Conscrypt for TLSv1.3 exportKeyingMaterial (Android 11+ Wireless Debugging pairing, 16KB-aligned)
    implementation("org.conscrypt:conscrypt-android:2.10.0")

    // QR Code Scanner (ZXing Embedded)
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    testImplementation("junit:junit:4.13.2")
}
