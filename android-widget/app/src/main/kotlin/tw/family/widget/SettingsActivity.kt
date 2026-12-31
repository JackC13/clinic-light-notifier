package tw.family.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * 設定畫面。平常從安裝頁的「自動設定小工具」帶著網址打開，自動存好；
 * 下面的欄位是備用，連結打不開時可以手動貼上。
 */
class SettingsActivity : Activity() {
    private val scope = MainScope()
    private val store by lazy { Store.get(this) }
    private lateinit var input: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (20 * resources.displayMetrics.density).toInt()

        val status = TextView(this).apply { textSize = 22f }
        val pin = Button(this).apply {
            text = "加到桌面"
            textSize = 20f
            setOnClickListener {
                getSystemService(AppWidgetManager::class.java)
                    .requestPinAppWidget(ComponentName(this@SettingsActivity, FamilyWidgetReceiver::class.java), null, null)
            }
        }
        val pinHint = TextView(this).apply { text = "或是在桌面空白處長按 → 小工具 → 家庭小工具" }
        val manual = TextView(this).apply {
            text = "備用：自動設定沒反應時，複製 LINE 裡的連結貼到這裡"
            setPadding(0, pad * 2, 0, 0)
        }
        input = EditText(this).apply {
            hint = "https://…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setText(store.state.value.url.orEmpty())
        }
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
                if (url == null) input.error = "這不是小工具連結，請整個複製再貼一次" else connect(url)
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
            listOf(status, pin, pinHint, manual, input, paste, save, clear).forEach { addView(it) }
        }
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true     // Android 15 起畫面會延伸到狀態列底下
            addView(column)
        })

        val canPin = getSystemService(AppWidgetManager::class.java)?.isRequestPinAppWidgetSupported == true
        scope.launch {
            store.state.collect { s ->
                status.text = when {
                    s.url == null -> "還沒設定\n請回到剛才的網頁，按「2. 自動設定小工具」"
                    s.refreshing -> "連線中…"
                    s.error != null -> "⚠ ${s.error}"
                    s.data != null -> "✅ 已連上「${s.data.chatName}」\n最後一步：把小工具加到桌面"
                    else -> "已儲存"
                }
                val connected = s.data != null
                pin.visibility = if (connected && canPin) View.VISIBLE else View.GONE
                pinHint.visibility = if (connected) View.VISIBLE else View.GONE
            }
        }
        // 轉螢幕、從最近使用的 App 回來時，系統會再給一次舊的連結，不能重設
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) openLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    /** 任何網頁都能開這種連結，所以已經設定過、又是別台伺服器時不自動換，只填好等使用者按儲存 */
    private fun openLink(intent: Intent) {
        val link = intent.data?.takeIf { intent.action == Intent.ACTION_VIEW && it.isHierarchical } ?: return
        val url = WidgetData.findUrl(link.getQueryParameter("u").orEmpty())
        if (url == null) {
            input.error = "連結不完整，請回網頁再按一次"
            return
        }
        val current = store.state.value.url
        if (current == null || Uri.parse(current).host == Uri.parse(url).host) {
            connect(url)
        } else {
            input.setText(url)
            input.error = "這是另一台伺服器的連結，確定要換再按「儲存」"
        }
    }

    private fun connect(url: String) {
        input.setText(url)
        input.error = null
        if (url != store.state.value.url) store.setUrl(url)
        Refresh.now(this)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
