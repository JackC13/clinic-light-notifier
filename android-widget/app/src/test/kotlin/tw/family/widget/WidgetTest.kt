package tw.family.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.glance.appwidget.ExperimentalGlanceRemoteViewsApi
import androidx.glance.appwidget.GlanceRemoteViews
import androidx.glance.GlanceTheme
import androidx.work.Configuration
import androidx.work.WorkManager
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
import org.robolectric.Shadows.shadowOf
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

    private fun other(name: String, key: String? = null, etag: String = "e2") = json.replace("王家", name)
        .let { if (key == null) it else it.replaceFirst("{", "{\"chatKey\":\"$key\",") }
        .let { FetchResult.Fresh(it, WidgetData.parse(it), etag) }

    private val prefs get() = context.getSharedPreferences("test", Context.MODE_PRIVATE)
    private fun url(c: String) = url.replace("a1", c)

    @Before fun reset() {
        // 測試環境不會自動啟動 WorkManager；給不做事的 executor，更新結果由測試自己給
        if (!WorkManager.isInitialized()) WorkManager.initialize(context, Configuration.Builder().setExecutor { }.setTaskExecutor { }.build())
        Store.get(context).run {
            state.value.chats.forEach { remove(it.id) }
            unbind(state.value.widgets.keys.toList())
        }
    }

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
        assertEquals(url, WidgetData.findUrl(url.replace("/v1", "/setup") + "&openExternalBrowser=1"))
        assertNull(WidgetData.findUrl(url.replace("https", "http")))
        assertNull(WidgetData.findUrl("https://liff.line.me/1234?c=x"))
    }

    @Test fun offlineKeepsLastData_deniedClearsIt() {
        val store = Store(prefs)
        store.add(url, emptyList())
        store.apply(url, fresh, now)
        store.apply(url, FetchResult.Failed("離線"), now + 1000)
        fun chat() = store.state.value.chats.single()
        assertEquals("王家", chat().data?.chatName)
        assertEquals(now, chat().fetchedAt)
        assertEquals("離線", chat().error)
        assertEquals(store.state.value, Store(prefs).state.value)     // App 重開後一樣
        store.apply(url, FetchResult.NotModified, now + 2000)
        assertNull(chat().error)
        assertEquals(now + 2000, chat().fetchedAt)
        store.apply(url("ff"), FetchResult.Denied, now)               // 移除前送出的請求晚到：不理
        assertNotNull(chat().data)
        store.apply(url, FetchResult.Denied, now)
        assertNull(chat().data)
        assertEquals("王家", chat().name)
        assertTrue("牛奶" !in prefs.getString("state", "")!!)
        assertEquals(store.state.value, Store(prefs).state.value)
    }

    @Test fun upgradeKeepsTheOldSingleChat() {
        prefs.edit().putString("url", url).putString("json", json).putString("etag", "\"e1\"").putLong("fetchedAt", now).commit()
        val store = Store(prefs)
        val chat = store.state.value.chats.single()
        assertEquals(listOf(url, "王家", "\"e1\"", now), listOf(chat.url, chat.name, chat.etag, chat.fetchedAt))
        assertEquals("王家", store.state.value.chatFor(7)?.name)      // 桌面上原有的小工具不用重設
        assertEquals(setOf("state"), prefs.all.keys)
        assertEquals(store.state.value, Store(prefs).state.value)

        prefs.edit().clear().putString("url", url).putString("error", "網址已失效，請重新設定").commit()
        assertTrue(Store(prefs).state.value.chats.single().denied)
        prefs.edit().clear().commit()
        assertEquals(State(), Store(prefs).state.value)
    }

    @Test fun eachWidgetShowsItsOwnChat() {
        val store = Store(prefs)
        fun name(widget: Int) = store.state.value.chatFor(widget)?.name
        store.add(url, listOf(7))
        store.apply(url, fresh, now)
        assertEquals("王家", name(7))
        store.add(url("b2"), listOf(7))
        store.apply(url("b2"), other("朋友群"), now)
        assertEquals("王家", name(7))                                 // 加第二個聊天室，原本的小工具不變
        assertNull(name(8))                                           // 新的小工具要選
        store.bind(8, store.state.value.chats[1].id)
        assertEquals("朋友群", name(8))

        store.apply(url("b2"), FetchResult.Denied, now)               // 一個失效，只影響看它的小工具
        assertEquals(Store.DENIED, store.state.value.chatFor(8)?.error)
        assertNull(store.state.value.chatFor(7)?.error)
        assertNotNull(store.state.value.chatFor(7)?.data)

        store.remove(store.state.value.chats[1].id)
        assertNull(store.state.value.chatFor(8))                      // 不會自己換成別的聊天室
        store.add(url("c3"), listOf(7, 8))
        assertNull(store.state.value.chatFor(8))                      // 編號不重用
        store.unbind(listOf(8))
        assertEquals(setOf(7), store.state.value.widgets.keys)
        repeat(20) { store.add(url("%02x".format(it)), emptyList()) }
        assertEquals(Store.MAX_CHATS, store.state.value.chats.size)
    }

    @Test fun renewedLinkReplacesTheSameChat() {
        val store = Store(prefs)
        store.add(url, listOf(7))
        store.apply(url, other("王家", "k1"), now)
        store.add(url("b2"), listOf(7))
        store.apply(url("b2"), other("朋友群", "k2"), now)
        store.add(url("c3"), listOf(7))
        store.bind(9, store.state.value.chats[2].id)
        store.apply(url("c3"), other("王家改名", "k1"), now)
        assertEquals(listOf("王家改名", "朋友群"), store.state.value.chats.map { it.name })
        assertEquals(url("c3"), store.state.value.chatFor(7)?.url)
        assertEquals(url("c3"), store.state.value.chatFor(9)?.url)
    }

    @Test fun renewedLinkAfterUpgrade_eitherOrder() {
        for (deniedFirst in listOf(true, false)) {
            prefs.edit().clear().putString("url", url).putString("json", json).commit()     // 舊版留下來的，沒有識別碼
            val store = Store(prefs)
            store.add(url("b2"), listOf(7))
            val steps = listOf({ store.apply(url, FetchResult.Denied, now) }, { store.apply(url("b2"), other("王家", "k1"), now) })
            (if (deniedFirst) steps else steps.reversed()).forEach { it() }
            assertEquals(url("b2"), store.state.value.chats.single().url)
            assertNotNull(store.state.value.chatFor(7)?.data)
        }
    }

    @Test fun sameNameButStillValidChatsStaySeparate() {
        val store = Store(prefs)
        store.add(url, emptyList())
        store.apply(url, other("聊天室"), now)
        store.add(url("b2"), emptyList())
        store.apply(url("b2"), other("聊天室"), now)
        assertEquals(2, store.state.value.chats.size)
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
        assertTrue(texts(activity.window.decorView).any { it.startsWith("還沒設定") })
    }

    private fun link(u: String) = Intent(Intent.ACTION_VIEW, Uri.parse("familywidget://setup?u=" + Uri.encode(u)))

    @Test fun setupLinksAddChats() {
        val store = Store.get(context)
        fun urls() = store.state.value.chats.map { it.url }
        // 系統真的會把安裝頁的連結交給這個畫面
        val target = context.packageManager.resolveActivity(link(url).addCategory(Intent.CATEGORY_BROWSABLE), PackageManager.MATCH_DEFAULT_ONLY)
        assertEquals(SettingsActivity::class.java.name, target?.activityInfo?.name)

        shadowOf(AppWidgetManager.getInstance(context)).setRequestPinAppWidgetSupported(true)
        val screen = Robolectric.buildActivity(SettingsActivity::class.java, link(url)).setup()
        store.apply(url, other("王家", "k1"), now)
        screen.newIntent(link(url("b2")))
        assertEquals(listOf(url, url("b2")), urls())
        store.apply(url("b2"), other("朋友群", "k2"), now)
        store.apply(url, other("王家", "k1"), now)
        shadowOf(Looper.getMainLooper()).idle()
        val shown = texts(screen.get().window.decorView)
        assertTrue(shown.toString(), shown.any { it.startsWith("✅ 已連上「朋友群」") } && "王家" in shown)
        assertEquals(2, shown.count { it == "加到桌面" })
        save(screen.get().window.decorView, "settings", 400, 760)

        // 同一個連結再按一次、別台伺服器、亂填：都不會多一個
        for (u in listOf(url, url("c3").replace("bot.example", "evil.example"), "https://evil.example/")) screen.newIntent(link(u))
        assertEquals(listOf(url, url("b2")), urls())
    }

    @Test fun pickingAChatForANewWidget() {
        val store = Store.get(context)
        fun open(widget: Int) = Robolectric.buildActivity(
            PickActivity::class.java, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widget),
        ).setup().get()
        store.add(url, emptyList())
        store.apply(url, fresh, now)
        open(7).let { assertTrue(it.isFinishing); assertEquals(Activity.RESULT_OK, shadowOf(it).resultCode) }     // 只有一個就不問
        store.add(url("b2"), emptyList())
        store.apply(url("b2"), other("朋友群"), now)

        val pick = open(8)
        assertEquals(Activity.RESULT_CANCELED, shadowOf(pick).resultCode)
        save(pick.window.decorView, "pick", 400, 400)
        views(pick.window.decorView).first { (it as? TextView)?.text == "朋友群" }.performClick()
        assertEquals(Activity.RESULT_OK, shadowOf(pick).resultCode)
        assertEquals(8, shadowOf(pick).resultIntent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0))
        assertEquals(listOf("王家", "朋友群"), listOf(7, 8).map { store.state.value.chatFor(it)?.name })

        // 「加到桌面」：桌面程式把小工具編號填進回呼
        val chat = store.state.value.chats[1].id
        PinnedReceiver.callback(context, chat).send(context, 0, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 9))
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("朋友群", store.state.value.chatFor(9)?.name)
    }

    @Test fun rendersWidget() {
        val a = Chat(1, url, name = "王家", data = WidgetData.parse(json), fetchedAt = now)
        val b = a.copy(id = 2, name = "名字很長很長很長的朋友群組", data = other("名字很長很長很長的朋友群組").data)
        val denied = Chat(3, url("c3"), name = "媽媽", error = Store.DENIED)
        val state = State(listOf(a, b, denied), mapOf(11 to 1, 12 to 2, 13 to 3, 14 to 99))

        val loaded = render("widget", state, 11, 280, 180)
        assertTrue(loaded.toString(), loaded.containsAll(listOf("王家", "待辦 7", "🛒 牛奶", "✅ 繳停車費", "💰 12 月 NT$1,234.5｜NZ$30", "↻")))
        assertTrue("名字很長很長很長的朋友群組" in render("widget-second", state, 12, 180, 120))
        assertEquals(listOf("媽媽\n⚠ ${Store.DENIED}"), render("widget-denied", state, 13, 180, 120))
        assertEquals(listOf("點這裡選聊天室"), render("widget-removed", state, 14, 180, 120))
        val small = render("widget-offline", State(listOf(a.copy(error = "離線"))), 11, 180, 120)
        assertTrue(small.toString(), small.any { it.startsWith("⚠ 離線") } && "✅ 繳停車費" !in small)
        assertTrue(render("widget-empty", State(), 11, 180, 120).single().startsWith("還沒設定"))
    }

    /** 把 Glance 畫面轉成真的 RemoteViews、套用、存成 PNG（build/screenshots），回傳畫面上的文字 */
    @OptIn(ExperimentalGlanceRemoteViewsApi::class)
    private fun render(name: String, state: State, widgetId: Int, w: Int, h: Int): List<String> {
        val rv = runBlocking {
            GlanceRemoteViews().compose(context, DpSize(w.dp, h.dp)) { GlanceTheme { WidgetContent(state, widgetId) } }.remoteViews
        }
        val parent = FrameLayout(context)
        val view = rv.apply(context, parent)
        parent.addView(view)
        save(parent, name, w, h)
        return texts(parent)
    }

    private fun save(parent: View, name: String, w: Int, h: Int) {
        val d = context.resources.displayMetrics.density
        val pw = (w * d).toInt()
        val ph = (h * d).toInt()
        parent.measure(View.MeasureSpec.makeMeasureSpec(pw, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(ph, View.MeasureSpec.EXACTLY))
        parent.layout(0, 0, pw, ph)
        val bitmap = Bitmap.createBitmap(pw, ph, Bitmap.Config.ARGB_8888)
        parent.draw(Canvas(bitmap))
        val out = File("build/screenshots/$name.png").apply { parentFile!!.mkdirs() }
        out.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun views(v: View): List<View> =
        listOf(v) + if (v is ViewGroup) (0 until v.childCount).flatMap { views(v.getChildAt(it)) } else emptyList()

    private fun texts(v: View): List<String> = views(v).filterIsInstance<TextView>().map { it.text.toString() }
}
