package tw.family.widget

import org.json.JSONObject

/** 伺服器 /widget/v1 的內容（格式見 worker/src/widget.js） */
data class WidgetData(
    /** 同一個聊天室換了連結也不變；舊版伺服器沒有 */
    val chatKey: String?,
    val chatName: String,
    val todos: List<String>,
    val todoCount: Int,
    val month: String,
    val totals: List<String>,
    val appUrl: String?,
) {
    /** "2026-12" → "12 月" */
    val monthLabel get() = "${month.substringAfter('-').trimStart('0')} 月"

    companion object {
        /** 格式不對會丟 JSONException */
        fun parse(json: String): WidgetData {
            val o = JSONObject(json)
            val todos = o.getJSONArray("todos")
            val totals = o.getJSONArray("totals")
            return WidgetData(
                chatKey = o.optString("chatKey").ifEmpty { null },
                chatName = o.getString("chatName"),
                todos = List(todos.length()) { i -> todos.getJSONObject(i).let { "${it.optString("icon")} ${it.getString("text")}".trim() } },
                todoCount = o.getInt("todoCount"),
                month = o.getString("month"),
                totals = List(totals.length()) { i -> totals.getJSONObject(i).getString("text") },
                // 只開 LINE 小程式，不開伺服器給的其他網址
                appUrl = o.optString("appUrl").takeIf { it.startsWith("https://liff.line.me/") },
            )
        }

        private val URL = Regex("""(https://[^/\s?#@]+)/widget/(?:v1|setup)\?t=([0-9a-f]{64})(?![0-9a-f])""")

        /** 從文字裡找出小工具網址（貼上安裝頁的連結也可以）；找不到回傳 null */
        fun findUrl(text: String): String? = URL.find(text)?.destructured?.let { (host, token) -> "$host/widget/v1?t=$token" }
    }
}
