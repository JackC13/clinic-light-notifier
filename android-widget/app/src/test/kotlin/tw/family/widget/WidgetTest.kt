package tw.family.widget

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.glance.appwidget.ExperimentalGlanceRemoteViewsApi
import androidx.glance.appwidget.GlanceRemoteViews
import androidx.glance.GlanceTheme
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WidgetTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val url = "https://bot.example.workers.dev/widget/v1?t=" + "a1".repeat(32)
    private val json = """{"chatName":"王家","todos":[{"text":"牛奶","icon":"🛒"},{"text":"繳停車費","icon":"✅"},{"text":"尿布","icon":"🛒"}],
        "todoCount":7,"month":"2026-12","totals":[{"currency":"TWD","amount":1234.5,"text":"NT$1,234.5"},{"currency":"NZD","amount":30,"text":"NZ$30"}],
        "appUrl":"https://liff.line.me/1234-abcd?c=x.y&v=notes"}"""
    private val fresh get() = FetchResult.Fresh(json, WidgetData.parse(json), "\"e1\"")
    private val now = 1_796_616_000_000L

    @Before fun reset() = Store.get(context).setUrl(null)

    @Test fun parse() {
        val d = WidgetData.parse(json)
        assertEquals(listOf("🛒 牛奶", "✅ 繳停車費", "🛒 尿布"), d.todos)
        assertEquals("12 月", d.monthLabel)
        assertEquals(listOf("NT$1,234.5", "NZ$30"), d.totals)
        assertEquals("https://liff.line.me/1234-abcd?c=x.y&v=notes", d.appUrl)
        assertNull(WidgetData.parse(json.replace("https://liff.line.me", "https://evil.example")).appUrl)
        assertNull(WidgetData.parse(json.replace(Regex("\"appUrl\":.*\""), "\"appUrl\":null")).appUrl)
    }

    @Test fun findUrl() {
        assertEquals(url, WidgetData.findUrl("  網址：$url\n"))
        assertNull(WidgetData.findUrl(url.replace("https", "http")))
        assertNull(WidgetData.findUrl("https://liff.line.me/1234?c=x"))
    }

    @Test fun offlineKeepsLastData_deniedClearsIt() {
        val prefs = context.getSharedPreferences("test", Context.MODE_PRIVATE)
        val store = Store(prefs)
        store.setUrl(url)
        store.apply(url, fresh, now)
        store.apply(url, FetchResult.Failed("離線"), now + 1000)
        assertEquals("王家", store.state.value.data?.chatName)
        assertEquals(now, store.state.value.fetchedAt)
        assertEquals("離線", store.state.value.error)
        assertEquals(store.state.value, Store(prefs).state.value)     // App 重開後一樣
        store.apply(url, FetchResult.NotModified, now + 2000)
        assertNull(store.state.value.error)
        assertEquals(now + 2000, store.state.value.fetchedAt)
        store.apply("$url-old", FetchResult.Denied, now)          // 換網址前送出的請求晚到：不理
        assertNotNull(store.state.value.data)
        store.apply(url, FetchResult.Denied, now)
        assertNull(store.state.value.data)
        assertEquals(setOf("url", "error"), prefs.all.keys)
    }

    @Test fun fetchHandlesServerAnswers() {
        val body = json.toByteArray()
        assertEquals(fresh, serve("200 OK\r\nETag: \"e1\"\r\nContent-Length: ${body.size}", body) { fetch(it, null) })
        assertEquals(FetchResult.NotModified, serve("304 Not Modified") { fetch(it, "\"e1\"") })
        assertTrue(lastRequest, lastRequest.contains("If-None-Match: \"e1\""))
        assertEquals(FetchResult.Denied, serve("401 Unauthorized\r\nContent-Length: 0") { fetch(it, null) })
        assertTrue(serve("503 Unavailable\r\nContent-Length: 0") { fetch(it, null) } is FetchResult.Failed)
        assertEquals(FetchResult.Failed("資料格式不對"), serve("200 OK\r\nContent-Length: 2", "{}".toByteArray()) { fetch(it, null) })
        assertEquals(FetchResult.Failed("離線"), fetch("http://127.0.0.1:1/", null))
    }

    private var lastRequest = ""

    /** 只回答一次的迷你 HTTP 伺服器 */
    private fun serve(head: String, body: ByteArray = ByteArray(0), call: (String) -> FetchResult): FetchResult =
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            val t = thread {
                server.accept().use { s ->
                    lastRequest = s.getInputStream().bufferedReader().lineSequence().takeWhile { it.isNotEmpty() }.joinToString("\n")
                    s.getOutputStream().run { write("HTTP/1.1 $head\r\nConnection: close\r\n\r\n".toByteArray()); write(body); flush() }
                }
            }
            call("http://127.0.0.1:${server.localPort}/").also { t.join() }
        }

    @Test fun settingsScreenOpens() {
        val activity = Robolectric.buildActivity(SettingsActivity::class.java).setup().get()
        assertTrue(texts(activity.window.decorView).contains("還沒設定"))
    }

    @Test fun rendersWidget() {
        val data = WidgetData.parse(json)
        val loaded = render("widget", Snapshot(url, data, "e", now), 280, 180)
        assertTrue(loaded.toString(), loaded.containsAll(listOf("王家・待辦 7", "🛒 牛奶", "✅ 繳停車費", "💰 12 月 NT$1,234.5｜NZ$30", "↻")))
        val small = render("widget-offline", Snapshot(url, data, "e", now, error = "離線"), 180, 120)
        assertTrue(small.toString(), small.any { it.startsWith("⚠ 離線") } && "✅ 繳停車費" !in small)
        assertTrue(render("widget-empty", Snapshot(), 180, 120).single().startsWith("還沒設定"))
    }

    /** 把 Glance 畫面轉成真的 RemoteViews、套用、存成 PNG（build/screenshots），回傳畫面上的文字 */
    @OptIn(ExperimentalGlanceRemoteViewsApi::class)
    private fun render(name: String, snap: Snapshot, w: Int, h: Int): List<String> {
        val rv = runBlocking {
            GlanceRemoteViews().compose(context, DpSize(w.dp, h.dp)) { GlanceTheme { WidgetContent(snap) } }.remoteViews
        }
        val parent = FrameLayout(context)
        val view = rv.apply(context, parent)
        parent.addView(view)
        val d = context.resources.displayMetrics.density
        val pw = (w * d).toInt()
        val ph = (h * d).toInt()
        parent.measure(View.MeasureSpec.makeMeasureSpec(pw, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(ph, View.MeasureSpec.EXACTLY))
        parent.layout(0, 0, pw, ph)
        val bitmap = Bitmap.createBitmap(pw, ph, Bitmap.Config.ARGB_8888)
        parent.draw(Canvas(bitmap))
        val out = File("build/screenshots/$name.png").apply { parentFile!!.mkdirs() }
        out.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        return texts(parent)
    }

    private fun texts(v: View): List<String> = when (v) {
        is TextView -> listOf(v.text.toString())
        is android.view.ViewGroup -> (0 until v.childCount).flatMap { texts(v.getChildAt(it)) }
        else -> emptyList()
    }
}
