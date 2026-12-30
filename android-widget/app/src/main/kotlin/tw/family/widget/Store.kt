package tw.family.widget

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

data class Snapshot(
    val url: String? = null,
    val data: WidgetData? = null,
    val etag: String? = null,
    /** 最後一次成功向伺服器確認的時間 */
    val fetchedAt: Long = 0,
    /** 上一次更新失敗的原因；成功就清掉 */
    val error: String? = null,
    val refreshing: Boolean = false,
)

/**
 * 設定和上次的資料。用 SharedPreferences 存（離線、重開機後還在），
 * 同時放一份在 StateFlow：小工具畫面還開著的時候，資料一變就跟著重畫。
 */
class Store internal constructor(private val prefs: SharedPreferences) {
    private val _state = MutableStateFlow(load())
    val state: StateFlow<Snapshot> = _state.asStateFlow()

    private fun load(): Snapshot {
        val data = prefs.getString("json", null)?.let { runCatching { WidgetData.parse(it) }.getOrNull() }
        return Snapshot(
            url = prefs.getString("url", null),
            data = data,
            etag = if (data == null) null else prefs.getString("etag", null),
            fetchedAt = prefs.getLong("fetchedAt", 0),
            error = prefs.getString("error", null),
        )
    }

    /** 換網址＝換聊天室，舊聊天室的資料不能留著 */
    @Synchronized
    fun setUrl(url: String?) {
        prefs.edit().clear().putString("url", url).apply()
        _state.value = Snapshot(url = url)
    }

    @Synchronized
    fun refreshing() {
        _state.value = _state.value.copy(refreshing = true)
    }

    /** url：這次更新用的網址。更新途中使用者換了網址，結果就丟掉 */
    @Synchronized
    fun apply(url: String, result: FetchResult, now: Long) {
        val old = _state.value
        if (old.url != url) return
        when (result) {
            is FetchResult.Fresh -> {
                prefs.edit().putString("json", result.json).putString("etag", result.etag).putLong("fetchedAt", now).remove("error").apply()
                _state.value = Snapshot(url, result.data, result.etag, now)
            }
            FetchResult.NotModified -> {
                prefs.edit().putLong("fetchedAt", now).remove("error").apply()
                _state.value = old.copy(fetchedAt = now, error = null, refreshing = false)
            }
            // 金鑰失效或已經不能看這個聊天室：手機上的舊資料也清掉
            FetchResult.Denied -> {
                prefs.edit().clear().putString("url", url).putString("error", DENIED).apply()
                _state.value = Snapshot(url = url, error = DENIED)
            }
            is FetchResult.Failed -> {
                prefs.edit().putString("error", result.reason).apply()
                _state.value = old.copy(error = result.reason, refreshing = false)
            }
        }
    }

    companion object {
        const val DENIED = "網址已失效，請重新設定"

        @Volatile private var instance: Store? = null

        fun get(context: Context): Store = instance ?: synchronized(this) {
            instance ?: Store(context.applicationContext.getSharedPreferences("widget", Context.MODE_PRIVATE)).also { instance = it }
        }
    }
}
