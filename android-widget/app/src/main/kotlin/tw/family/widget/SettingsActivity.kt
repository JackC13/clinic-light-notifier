package tw.family.widget

import android.app.Activity
import android.content.ClipboardManager
import android.os.Bundle
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** 只有一個欄位的設定畫面：貼上機器人給的小工具網址 */
class SettingsActivity : Activity() {
    private val scope = MainScope()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = Store.get(this)
        val pad = (20 * resources.displayMetrics.density).toInt()

        val help = TextView(this).apply {
            text = "1. 在 LINE 跟機器人的一對一聊天輸入「小工具」，再輸入「小工具 編號」\n" +
                "2. 長按機器人回的網址 → 複製\n3. 回到這裡貼上，按「儲存」\n4. 在桌面長按 → 小工具 → 家庭小工具"
        }
        val input = EditText(this).apply {
            hint = "https://…/widget/v1?t=…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setText(store.state.value.url.orEmpty())
        }
        val status = TextView(this)
        val paste = Button(this).apply {
            text = "貼上"
            setOnClickListener {
                val clip = getSystemService(ClipboardManager::class.java).primaryClip
                clip?.getItemAt(0)?.coerceToText(this@SettingsActivity)?.let { input.setText(it) }
            }
        }
        val save = Button(this).apply {
            text = "儲存"
            setOnClickListener {
                val url = WidgetData.findUrl(input.text.toString())
                if (url == null) {
                    input.error = "這不是小工具網址，請整則複製再貼一次"
                } else {
                    input.setText(url)
                    if (url != store.state.value.url) store.setUrl(url)
                    Refresh.now(this@SettingsActivity)
                }
            }
        }
        val clear = Button(this).apply {
            text = "清除設定"
            setOnClickListener {
                input.setText("")
                store.setUrl(null)
                scope.launch { FamilyWidget().updateAll(applicationContext) }
            }
        }

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            listOf(help, input, paste, save, status, clear).forEach { addView(it) }
        }
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true     // Android 15 起畫面會延伸到狀態列底下
            addView(column)
        })

        scope.launch {
            store.state.collect { s ->
                status.text = when {
                    s.url == null -> "還沒設定"
                    s.refreshing -> "更新中…"
                    s.error != null -> "⚠ ${s.error}"
                    s.data != null -> "✅ 已連上「${s.data.chatName}」：待辦 ${s.data.todoCount} 項"
                    else -> "已儲存"
                }
            }
        }
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
