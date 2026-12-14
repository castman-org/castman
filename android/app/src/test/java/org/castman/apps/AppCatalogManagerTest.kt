package org.castman.apps

import android.content.pm.ActivityInfo.*
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppCatalogManagerTest {
    @Test fun requiresEveryActivityToDeclarePortrait() {
        val portrait = listOf(SCREEN_ORIENTATION_PORTRAIT, SCREEN_ORIENTATION_SENSOR_PORTRAIT,
            SCREEN_ORIENTATION_USER_PORTRAIT, SCREEN_ORIENTATION_REVERSE_PORTRAIT)
        assertTrue(AppCatalogManager.isPortraitOnly(portrait))
        assertFalse(AppCatalogManager.isPortraitOnly(emptyList()))
        assertFalse(AppCatalogManager.isPortraitOnly(portrait + SCREEN_ORIENTATION_UNSPECIFIED))
        assertFalse(AppCatalogManager.isPortraitOnly(portrait + SCREEN_ORIENTATION_LANDSCAPE))
    }
}
