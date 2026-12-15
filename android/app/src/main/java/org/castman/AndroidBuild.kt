package org.castman

object AndroidBuild {
    val details = mapOf(
        "versionName" to BuildConfig.VERSION_NAME,
        "versionCode" to BuildConfig.VERSION_CODE,
        "commit" to BuildConfig.GIT_COMMIT,
        "buildTime" to BuildConfig.BUILD_TIME,
        "type" to BuildConfig.BUILD_TYPE,
    )
}
