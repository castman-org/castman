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
}
