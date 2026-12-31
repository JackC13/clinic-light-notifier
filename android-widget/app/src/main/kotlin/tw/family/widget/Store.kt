package tw.family.widget

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

/** 存起來的一個聊天室 */
data class Chat(
    /** App 自己編的號碼，小工具用它記「看哪個聊天室」；換新連結時不變 */
    val id: Int,
    val url: String,
    /** 伺服器給的識別碼和名稱；連結失效後也留著，才知道是哪個聊天室 */
    val key: String? = null,
    val name: String? = null,
    val json: String? = null,
    val data: WidgetData? = null,
    val etag: String? = null,
    /** 最後一次成功向伺服器確認的時間 */
    val fetchedAt: Long = 0,
    /** 上一次更新失敗的原因；成功就清掉 */
    val error: String? = null,
    val refreshing: Boolean = false,
) {
    val denied get() = error == Store.DENIED
    val label get() = name ?: "（還沒連上的聊天室）"
}

data class State(val chats: List<Chat> = emptyList(), val widgets: Map<Int, Int> = emptyMap()) {
    /**
     * 這個小工具要顯示哪個聊天室。沒選過而且只有一個聊天室：就是它。
     * 選過的聊天室被移除了：回傳 null（請使用者重選），不要自己換成別的聊天室
     */
    fun chatFor(widgetId: Int): Chat? {
        val chosen = widgets[widgetId] ?: return chats.singleOrNull()
        return chats.find { it.id == chosen }
    }
}

/**
 * 聊天室清單、每個小工具看哪一個、上次的資料。用 SharedPreferences 存（離線、重開機後還在），
 * 同時放一份在 StateFlow：小工具畫面還開著的時候，資料一變就跟著重畫。
 */
class Store internal constructor(private val prefs: SharedPreferences) {
    private val _state = MutableStateFlow(load())
    val state: StateFlow<State> = _state.asStateFlow()

    private fun set(new: State) {
        _state.value = new
        prefs.edit().putString("state", toJson(new)).apply()
    }

    /**
     * 加一個聊天室；已經有同樣的連結就不重複加。加滿了回傳 false。
     * widgetIds＝桌面上現有的小工具：只有一個聊天室時它們不用選，要變成兩個之前先記下來，畫面才不會變
     */
    @Synchronized
    fun add(url: String, widgetIds: List<Int>): Boolean {
        val old = _state.value
        if (old.chats.any { it.url == url }) return true
        if (old.chats.size >= MAX_CHATS) return false
        val only = old.chats.singleOrNull()
        val widgets = if (only == null) old.widgets else widgetIds.associateWith { only.id } + old.widgets
        // 移除過的編號不能重用，不然看舊聊天室的小工具會突然變成新的
        val id = ((old.chats.map { it.id } + widgets.values).maxOrNull() ?: 0) + 1
        set(State(old.chats + Chat(id, url), widgets))
        return true
    }

    @Synchronized
    fun remove(chatId: Int) = set(_state.value.let { s -> s.copy(chats = s.chats.filter { it.id != chatId }) })

    @Synchronized
    fun bind(widgetId: Int, chatId: Int) = set(_state.value.let { it.copy(widgets = it.widgets + (widgetId to chatId)) })

    @Synchronized
    fun unbind(widgetIds: List<Int>) = set(_state.value.let { it.copy(widgets = it.widgets - widgetIds.toSet()) })

    @Synchronized
    fun refreshing() {
        _state.value = _state.value.let { s -> s.copy(chats = s.chats.map { it.copy(refreshing = true) }) }
    }

    /** url：這次更新用的連結。更新途中聊天室被移除或換了連結，結果就丟掉 */
    @Synchronized
    fun apply(url: String, result: FetchResult, now: Long) {
        val old = _state.value
        if (old.chats.none { it.url == url }) return
        val chats = old.chats.map { chat ->
            if (chat.url != url) return@map chat
            when (result) {
                is FetchResult.Fresh -> Chat(
                    chat.id, url, result.data.chatKey ?: chat.key, result.data.chatName, result.json, result.data, result.etag, now,
                )
                FetchResult.NotModified -> chat.copy(fetchedAt = now, error = null, refreshing = false)
                // 連結失效或已經不能看這個聊天室：手機上的舊資料也清掉，只留名稱
                FetchResult.Denied -> Chat(chat.id, url, chat.key, chat.name, error = DENIED)
                is FetchResult.Failed -> chat.copy(error = result.reason, refreshing = false)
            }
        }
        set(mergeRenewed(old.copy(chats = chats)))
    }

    /**
     * 同一個聊天室拿了新連結（舊的已失效）：把新連結換進舊的那一筆，看它的小工具就自動恢復，不用重選。
     * 認法：伺服器給的識別碼相同；舊的那筆沒有識別碼（舊版 App 留下來的）就看「已失效＋同名」。
     */
    private fun mergeRenewed(state: State): State {
        for (new in state.chats) {
            if (new.data == null) continue
            val old = state.chats.find {
                it.id < new.id && host(it.url) == host(new.url) &&
                    if (it.key != null) it.key == new.key else it.denied && it.name == new.name
            } ?: continue
            return State(
                state.chats.filter { it.id != new.id }.map { if (it.id == old.id) new.copy(id = old.id) else it },
                state.widgets.mapValues { (_, chat) -> if (chat == new.id) old.id else chat },
            )
        }
        return state
    }

    // ── 存檔 ──

    private fun toJson(s: State) = JSONObject()
        .put("chats", JSONArray(s.chats.map { c ->
            JSONObject().put("id", c.id).put("url", c.url).put("key", c.key).put("name", c.name).put("json", c.json)
                .put("etag", c.etag).put("fetchedAt", c.fetchedAt).put("error", c.error)
        }))
        .put("widgets", JSONObject(s.widgets.mapKeys { it.key.toString() }))
        .toString()

    private fun load(): State {
        val saved = prefs.getString("state", null) ?: return migrate()
        val o = JSONObject(saved)
        val chats = o.getJSONArray("chats")
        val widgets = o.getJSONObject("widgets")
        return State(
            List(chats.length()) { i ->
                val c = chats.getJSONObject(i)
                fun str(k: String) = if (c.isNull(k)) null else c.getString(k)
                chat(c.getInt("id"), c.getString("url"), str("key"), str("name"), str("json"), str("etag"), c.getLong("fetchedAt"), str("error"))
            },
            widgets.keys().asSequence().associate { it.toInt() to widgets.getInt(it) },
        )
    }

    /** 舊版只存一個網址：變成第一個聊天室，連同上次的資料。桌面上原有的小工具照樣看它 */
    private fun migrate(): State {
        val url = prefs.getString("url", null) ?: return State()
        val state = State(listOf(chat(
            1, url, null, null, prefs.getString("json", null), prefs.getString("etag", null), prefs.getLong("fetchedAt", 0),
            // 舊版的文字是「網址已失效，請重新設定」
            prefs.getString("error", null)?.let { if (it.startsWith("網址已失效")) DENIED else it },
        )))
        prefs.edit().clear().putString("state", toJson(state)).apply()
        return state
    }

    private fun chat(id: Int, url: String, key: String?, name: String?, json: String?, etag: String?, fetchedAt: Long, error: String?): Chat {
        val data = json?.let { runCatching { WidgetData.parse(it) }.getOrNull() }
        // 資料讀不出來就連 ETag 一起丟掉，下次才會整份重抓
        return Chat(id, url, key ?: data?.chatKey, name ?: data?.chatName, json.takeIf { data != null }, data, etag.takeIf { data != null }, fetchedAt, error)
    }

    companion object {
        const val DENIED = "連結已失效，請重新設定"
        const val MAX_CHATS = 10

        fun host(url: String): String = url.substringAfter("://").substringBefore('/')

        @Volatile private var instance: Store? = null

        fun get(context: Context): Store = instance ?: synchronized(this) {
            instance ?: Store(context.applicationContext.getSharedPreferences("widget", Context.MODE_PRIVATE)).also { instance = it }
        }
    }
}
