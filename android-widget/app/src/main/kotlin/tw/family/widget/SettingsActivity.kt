package tw.family.widget

import android.app.Activity
import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * 聊天室清單。平常從安裝頁的「自動設定小工具」帶著連結打開，自動加進來；
 * 最下面的欄位是備用，連結打不開時可以手動貼上。
 */
class SettingsActivity : Activity() {
    private val scope = MainScope()
    private val store by lazy { Store.get(this) }
    private val pad by lazy { (20 * resources.displayMetrics.density).toInt() }
    private lateinit var status: TextView
    private lateinit var list: LinearLayout
    private lateinit var input: EditText

    /** 這次剛加的連結：上面的大字顯示它的結果 */
    private var added: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        added = savedInstanceState?.getString("added")

        status = TextView(this).apply { textSize = 22f }
        list = column()
        val more = TextView(this).apply {
            text = "要再加一個聊天室：在 LINE 輸入「小工具」拿那個聊天室的連結，打開後按「2. 自動設定小工具」。"
            setPadding(0, pad, 0, 0)
        }
        val manual = TextView(this).apply {
            text = "備用：自動設定沒反應時，複製 LINE 裡的連結貼到這裡"
            setPadding(0, pad * 2, 0, 0)
        }
        input = EditText(this).apply {
            hint = "https://…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        val paste = button("貼上") {
            val clip = getSystemService(ClipboardManager::class.java).primaryClip
            clip?.getItemAt(0)?.coerceToText(this)?.let { input.setText(it) }
        }
        val save = button("加入") {
            val url = WidgetData.findUrl(input.text.toString())
            if (url == null) input.error = "這不是小工具連結，請整個複製再貼一次" else connect(url)
        }

        val content = column().apply {
            setPadding(pad, pad, pad, pad)
            listOf(status, list, more, manual, input, paste, save).forEach { addView(it) }
        }
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true     // Android 15 起畫面會延伸到狀態列底下
            addView(content)
        })

        // 轉螢幕、從最近使用的 App 回來時，系統會再給一次舊的連結，不能再加一次
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) openLink(intent)
        scope.launch { store.state.collect(::show) }
    }

    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        setOnClickListener { onClick() }
    }

    private fun show(state: State) {
        val new = state.chats.find { it.url == added }
        status.text = when {
            state.chats.isEmpty() -> "還沒設定\n請回到剛才的網頁，按「2. 自動設定小工具」"
            new == null -> "已設定 ${state.chats.size} 個聊天室"
            new.refreshing -> "連線中…"
            new.error != null -> "⚠ ${new.error}"
            else -> "✅ 已連上「${new.label}」\n最後一步：把它加到桌面"
        }
        list.removeAllViews()
        val canPin = getSystemService(AppWidgetManager::class.java)?.isRequestPinAppWidgetSupported == true
        state.chats.forEach { list.addView(chatRow(it, canPin)) }
        if (state.chats.isNotEmpty()) {
            list.addView(TextView(this).apply { text = "也可以在桌面空白處長按 → 小工具 → 家庭小工具，再選聊天室。" })
        }
    }

    private fun chatRow(chat: Chat, canPin: Boolean): View = column().apply {
        setPadding(0, pad, 0, 0)
        addView(TextView(context).apply {
            text = chat.label
            textSize = 20f
        })
        addView(TextView(context).apply {
            text = when {
                chat.refreshing -> "更新中…"
                chat.error != null -> "⚠ ${chat.error}"
                chat.data != null -> "待辦 ${chat.data.todoCount} 項"
                else -> ""
            }
        })
        addView(LinearLayout(context).apply {
            if (canPin && chat.data != null) addView(button("加到桌面") { pin(chat) })
            addView(button("移除") { confirmRemove(chat) })
        })
    }

    private fun pin(chat: Chat) {
        getSystemService(AppWidgetManager::class.java).requestPinAppWidget(
            ComponentName(this, FamilyWidgetReceiver::class.java), null, PinnedReceiver.callback(this, chat.id),
        )
    }

    private fun confirmRemove(chat: Chat) {
        AlertDialog.Builder(this)
            .setMessage("要從手機移除「${chat.label}」嗎？LINE 裡的資料不會變。")
            .setPositiveButton("移除") { _, _ ->
                store.remove(chat.id)
                Refresh.now(this)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    /** 任何網頁都能開這種連結，所以已經設定過、又是別台伺服器時不自動加，只填好等使用者按「加入」 */
    private fun openLink(intent: Intent) {
        val link = intent.data?.takeIf { intent.action == Intent.ACTION_VIEW && it.isHierarchical } ?: return
        val url = WidgetData.findUrl(link.getQueryParameter("u").orEmpty())
        if (url == null) {
            input.error = "連結不完整，請回網頁再按一次"
            return
        }
        val chats = store.state.value.chats
        if (chats.isEmpty() || chats.any { Store.host(it.url) == Store.host(url) }) {
            connect(url)
        } else {
            input.setText(url)
            input.error = "這是另一台伺服器的連結，確定要加再按「加入」"
        }
    }

    private fun connect(url: String) {
        if (!store.add(url, widgetIds(this))) {
            input.setText(url)
            input.error = "最多 ${Store.MAX_CHATS} 個聊天室，請先移除一個"
            return
        }
        added = url
        input.setText("")
        input.error = null
        Refresh.now(this)     // 會把狀態改成「連線中」，畫面跟著更新
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("added", added)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
