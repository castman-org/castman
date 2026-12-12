package com.niocast.service

import android.app.Notification
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CastNotificationFilterTest {

    @Test
    fun filtersOngoingForegroundGroupSummarySelfAndBlankNotifications() {
        assertFalse(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.niocast.cloud",
                flags = 0,
                title = "NIO Cast",
                text = "待机中",
            ),
        )
        assertFalse(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.tencent.mm",
                flags = Notification.FLAG_ONGOING_EVENT,
                title = "微信",
                text = "语音通话中",
            ),
        )
        assertFalse(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.netease.cloudmusic",
                flags = Notification.FLAG_FOREGROUND_SERVICE,
                title = "正在播放",
                text = "歌曲",
            ),
        )
        assertFalse(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.tencent.mm",
                flags = Notification.FLAG_GROUP_SUMMARY,
                title = "3 条新消息",
                text = "",
            ),
        )
        assertFalse(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.tencent.mm",
                flags = 0,
                title = "   ",
                text = "",
            ),
        )
    }

    @Test
    fun forwardsNormalUserMessagesAndTrimsStoreCapacity() {
        assertTrue(
            CastNotificationFilter.shouldForwardNotification(
                packageName = "com.tencent.mm",
                flags = 0,
                title = "林晓雨",
                text = "我已经到地库 B2 出口了",
            ),
        )

        val store = LinkedHashMap<String, CastNotificationPayload>()
        for (i in 1..35) {
            store["k$i"] = CastNotificationPayload(
                key = "k$i",
                packageName = "com.tencent.mm",
                appName = "微信",
                title = "联系人$i",
                text = "消息$i",
                postTime = i.toLong(),
                category = "msg",
                hasContentIntent = true,
            )
        }
        CastNotificationFilter.trimStore(store, maxSize = 30)
        assertEquals(30, store.size)
        assertFalse(store.containsKey("k1"))
        assertTrue(store.containsKey("k35"))
    }

    @Test
    fun normalizeDismissKeysTrimsDropsBlanksAndDeduplicatesInOrder() {
        assertEquals(
            listOf("k1", "k2", "k3"),
            CastNotificationFilter.normalizeDismissKeys(
                singleKey = "  k1  ",
                batchKeys = listOf("", "  ", "k2", "k1", " k3 ", "k2"),
            ),
        )
        assertEquals(
            emptyList<String>(),
            CastNotificationFilter.normalizeDismissKeys(
                singleKey = "   ",
                batchKeys = listOf("", "  "),
            ),
        )
    }

    @Test
    fun removeKeysRemovesOnlyTargetedEntriesAndReturnsRemovedKeys() {
        val store = LinkedHashMap<String, CastNotificationPayload>()
        for (key in listOf("k1", "k2", "k3")) {
            store[key] = CastNotificationPayload(
                key = key,
                packageName = "com.tencent.mm",
                appName = "微信",
                title = "联系人",
                text = "消息 $key",
                postTime = 100L,
                category = "msg",
                hasContentIntent = true,
            )
        }

        val removed = CastNotificationFilter.removeKeys(store, listOf("k2", "missing", "k3"))
        assertEquals(listOf("k2", "k3"), removed)
        assertEquals(setOf("k1"), store.keys)
    }

    @Test
    fun dispatchCancelHandlesSingleBatchFallbackAndEmpty() {
        assertFalse(
            CastNotificationFilter.dispatchCancel(
                keys = emptyList(),
                cancelSingle = { error("should not be called") },
                cancelBatch = { error("should not be called") },
            ),
        )

        val singleCalls = mutableListOf<String>()
        assertTrue(
            CastNotificationFilter.dispatchCancel(
                keys = listOf("k1"),
                cancelSingle = { singleCalls.add(it) },
                cancelBatch = { error("batch should not be used for single key") },
            ),
        )
        assertEquals(listOf("k1"), singleCalls)

        val batchCalls = mutableListOf<List<String>>()
        assertTrue(
            CastNotificationFilter.dispatchCancel(
                keys = listOf("k1", "k2"),
                cancelSingle = { error("single should not be called when batch succeeds") },
                cancelBatch = { batchCalls.add(it.toList()) },
            ),
        )
        assertEquals(listOf(listOf("k1", "k2")), batchCalls)

        val fallbackCalls = mutableListOf<String>()
        assertTrue(
            CastNotificationFilter.dispatchCancel(
                keys = listOf("k1", "k2"),
                cancelSingle = { fallbackCalls.add(it) },
                cancelBatch = { throw IllegalStateException("batch failed") },
            ),
        )
        assertEquals(listOf("k1", "k2"), fallbackCalls)
    }
}
