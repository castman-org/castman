package org.castman.apps

import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

class AppCatalogManager(private val context: Context) {

    companion object {
        internal fun isPortraitOnly(orientations: List<Int>): Boolean =
            orientations.isNotEmpty() && orientations.all {
                it == ActivityInfo.SCREEN_ORIENTATION_PORTRAIT ||
                    it == ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT ||
                    it == ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT ||
                    it == ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT
            }

        internal fun isExplicitLandscapeOrientation(screenOrientation: Int): Boolean {
            return screenOrientation == ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE ||
                screenOrientation == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE ||
                screenOrientation == ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE ||
                screenOrientation == ActivityInfo.SCREEN_ORIENTATION_USER_LANDSCAPE
        }
    }

    fun listLaunchableApps(): JSONArray {
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
        }
        val activities = pm.queryIntentActivities(intent, 0)
        val carApps = runCatching {
            pm.queryIntentActivities(Intent(CarUi.ACTION).addCategory(CarUi.CATEGORY), 0)
                .mapNotNull { result ->
                    val info = result.activityInfo ?: return@mapNotNull null
                    info.packageName.takeIf {
                        info.enabled && info.exported && info.permission.isNullOrEmpty() &&
                            CarUi.entry(it)?.launcher == info.name
                    }
                }.toSet()
        }.getOrDefault(emptySet())
        val seen = HashSet<String>()
        val result = JSONArray()

        for (ri in activities) {
            val ai = ri.activityInfo ?: continue
            val pkg = ai.packageName ?: continue
            if (pkg == context.packageName || !seen.add(pkg)) continue
            val label = ri.loadLabel(pm)?.toString() ?: pkg
            result.put(
                JSONObject().apply {
                    put("name", label)
                    if (pkg in carApps) put("carUi", true)
                    put("packageName", pkg)
                    put("defaultLandscape", isExplicitLandscapeOrientation(ai.screenOrientation))
                    // A portrait launcher can open a rotatable player. Require evidence from every activity.
                    if (isPortraitOnly(listOf(ai.screenOrientation))) {
                        val orientations = try {
                            pm.getPackageInfo(pkg, PackageManager.GET_ACTIVITIES)
                                .activities.orEmpty().filter { it.enabled }.map { it.screenOrientation }
                        } catch (_: PackageManager.NameNotFoundException) {
                            emptyList()
                        } catch (_: SecurityException) {
                            emptyList()
                        }
                        if (isPortraitOnly(orientations)) put("portraitOnly", true)
                    }
                },
            )
        }
        return result
    }

    fun getAppIconDataUrl(packageName: String): String? {
        return try {
            val drawable = context.packageManager.getApplicationIcon(packageName)
            val size = 64
            val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            drawable.setBounds(0, 0, size, size)
            drawable.draw(canvas)
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 85, out)
            bmp.recycle()
            "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } catch (_: Throwable) {
            null
        }
    }
}
