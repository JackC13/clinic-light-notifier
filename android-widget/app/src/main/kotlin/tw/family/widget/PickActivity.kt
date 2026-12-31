package tw.family.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView

/** 加小工具（或長按 → 設定）時選聊天室。只有一個聊天室就不問 */
class PickActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val widgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
        setResult(RESULT_CANCELED, result)     // 沒選就按返回：桌面不會加上小工具
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()

        val store = Store.get(this)
        val chats = store.state.value.chats
        fun done(chat: Chat?) {
            chat?.let { store.bind(widgetId, it.id) }
            Refresh.now(this)
            setResult(RESULT_OK, result)
            finish()
        }
        // 還沒設定任何聊天室：先讓小工具加上去，畫面會說明怎麼設定
        if (chats.size <= 1) return done(chats.singleOrNull())

        val pad = (20 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            chats.forEach { chat ->
                addView(Button(this@PickActivity).apply {
                    text = chat.label
                    textSize = 20f
                    isAllCaps = false
                    setPadding(pad, pad, pad, pad)
                    setOnClickListener { done(chat) }
                })
            }
        }
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true
            addView(column)
        })
    }
}
