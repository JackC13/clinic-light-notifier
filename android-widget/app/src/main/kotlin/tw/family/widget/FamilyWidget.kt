package tw.family.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.ActionParameters
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.appWidgetBackground
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.updateAll
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class FamilyWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val store = Store.get(context)
        val widgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
        provideContent {
            val state by store.state.collectAsState()
            GlanceTheme { WidgetContent(state, widgetId) }
        }
    }
}

class FamilyWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = FamilyWidget()

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        Refresh.schedule(context)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        Store.get(context).unbind(appWidgetIds.toList())
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        Refresh.cancel(context)
    }
}

fun widgetIds(context: Context): List<Int> =
    AppWidgetManager.getInstance(context)?.getAppWidgetIds(ComponentName(context, FamilyWidgetReceiver::class.java))?.toList().orEmpty()

/** App 裡按「加到桌面」後，桌面程式告訴我們新小工具的編號：記下它要看哪個聊天室 */
class PinnedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val widgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val chatId = intent.getIntExtra(EXTRA_CHAT, 0)
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID || chatId == 0) return
        Store.get(context).bind(widgetId, chatId)
        Refresh.now(context)
    }

    companion object {
        private const val EXTRA_CHAT = "chat"

        /** MUTABLE：小工具編號要由系統填進來 */
        fun callback(context: Context, chatId: Int): PendingIntent = PendingIntent.getBroadcast(
            context, chatId, Intent(context, PinnedReceiver::class.java).putExtra(EXTRA_CHAT, chatId),
            PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0),
        )
    }
}

class RefreshAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        Refresh.now(context)
        FamilyWidget().updateAll(context)
    }
}

@Composable
fun WidgetContent(state: State, widgetId: Int) {
    val context = LocalContext.current
    val chat = state.chatFor(widgetId)
    val data = chat?.data
    val open = when {
        data?.appUrl != null -> Intent(Intent.ACTION_VIEW, Uri.parse(data.appUrl))
        chat == null && state.chats.isNotEmpty() ->
            Intent(context, PickActivity::class.java).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
        else -> Intent(context, SettingsActivity::class.java)
    }
    Box(
        GlanceModifier.fillMaxSize().appWidgetBackground().cornerRadius(20.dp)
            .background(GlanceTheme.colors.widgetBackground).clickable(actionStartActivity(open)).padding(12.dp),
    ) {
        when {
            state.chats.isEmpty() -> Message("還沒設定\n在 LINE 輸入「小工具」拿連結")
            chat == null -> Message("點這裡選聊天室")
            data == null -> Message(listOfNotNull(chat.name, chat.error?.let { "⚠ $it" } ?: "讀取中…").joinToString("\n"))
            else -> Loaded(chat, data)
        }
    }
}

@Composable
private fun Message(text: String) {
    Box(GlanceModifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Label(text, GlanceTheme.colors.onSurface, maxLines = 3)
    }
}

/** 標題約 32dp、花費 20dp、更新時間 16dp、間距 6dp、外框 24dp；剩下的高度放待辦 */
fun todoRows(heightDp: Float): Int = ((heightDp - 98) / 20).toInt().coerceIn(1, 5)

@Composable
private fun Loaded(chat: Chat, data: WidgetData) {
    val colors = GlanceTheme.colors
    Column(GlanceModifier.fillMaxSize()) {
        Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            // 名稱太長只截名稱，待辦數量一定看得到
            Label(data.chatName, colors.primary, GlanceModifier.defaultWeight(), size = 15, bold = true)
            Label("待辦 ${data.todoCount}", colors.primary, size = 13, bold = true)
            Box(GlanceModifier.size(32.dp).clickable(actionRunCallback<RefreshAction>()), contentAlignment = Alignment.Center) {
                Label(if (chat.refreshing) "…" else "↻", colors.primary, size = 18, bold = true)
            }
        }
        Column(GlanceModifier.fillMaxWidth().defaultWeight()) {
            if (data.todos.isEmpty()) Label("沒有待辦 🎉", colors.onSurfaceVariant)
            data.todos.take(todoRows(LocalSize.current.height.value)).forEach { Label(it, colors.onSurface) }
        }
        Spacer(GlanceModifier.height(6.dp))
        // 窄的小工具：字小一點、放不下就換行，每個幣別都要看得到
        val narrow = LocalSize.current.width < 240.dp
        Label(
            "${if (narrow) "" else "💰 "}${data.monthLabel} ${data.totals.joinToString("｜").ifEmpty { "還沒有花費" }}",
            colors.onSurface, size = if (narrow) 12 else 14, bold = true, maxLines = 2,
        )
        val time = TIME.format(Instant.ofEpochMilli(chat.fetchedAt).atZone(ZoneId.systemDefault()))
        Label(
            if (chat.error == null) "$time 更新" else "⚠ ${chat.error}・$time 的資料",
            if (chat.error == null) colors.onSurfaceVariant else colors.error,
            size = 11,
        )
    }
}

private val TIME = DateTimeFormatter.ofPattern("M/d HH:mm")

@Composable
private fun Label(
    text: String,
    color: ColorProvider,
    modifier: GlanceModifier = GlanceModifier,
    size: Int = 14,
    bold: Boolean = false,
    maxLines: Int = 1,
) = Text(text, modifier, TextStyle(color = color, fontSize = size.sp, fontWeight = if (bold) FontWeight.Bold else null), maxLines)
