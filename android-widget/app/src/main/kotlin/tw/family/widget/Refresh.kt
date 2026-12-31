package tw.family.widget

import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import org.json.JSONException
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

sealed interface FetchResult {
    data class Fresh(val json: String, val data: WidgetData, val etag: String?) : FetchResult
    data object NotModified : FetchResult
    data object Denied : FetchResult
    data class Failed(val reason: String) : FetchResult
}

private const val TIMEOUT_MS = 15_000

fun fetch(url: String, etag: String?): FetchResult {
    val conn = URL(url).openConnection() as HttpURLConnection
    return try {
        conn.connectTimeout = TIMEOUT_MS
        conn.readTimeout = TIMEOUT_MS
        conn.instanceFollowRedirects = false
        etag?.let { conn.setRequestProperty("If-None-Match", it) }
        when (val code = conn.responseCode) {
            200 -> {
                val json = conn.inputStream.bufferedReader().use { it.readText() }
                FetchResult.Fresh(json, WidgetData.parse(json), conn.getHeaderField("ETag"))
            }
            304 -> FetchResult.NotModified
            401, 403 -> FetchResult.Denied
            429 -> FetchResult.Failed("更新太頻繁，請稍後再試")
            else -> FetchResult.Failed("伺服器暫時沒有回應（$code）")
        }
    } catch (_: IOException) {
        FetchResult.Failed("離線")
    } catch (_: JSONException) {
        FetchResult.Failed("資料格式不對")
    } finally {
        conn.disconnect()
    }
}

class RefreshWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val store = Store.get(applicationContext)
        // 每個聊天室各抓各的：一個失敗不影響其他的
        coroutineScope {
            store.state.value.chats.forEach { chat ->
                launch(Dispatchers.IO) { store.apply(chat.url, fetch(chat.url, chat.etag), System.currentTimeMillis()) }
            }
        }
        FamilyWidget().updateAll(applicationContext)
        return Result.success()     // 失敗也不重試：畫面會標示，下一次排程再更新
    }
}

object Refresh {
    private const val PERIODIC = "refresh"
    private const val NOW = "refresh-now"

    /** 每 30 分鐘（要有網路）；已經排過就沿用 */
    fun schedule(context: Context) {
        val request = PeriodicWorkRequestBuilder<RefreshWorker>(30, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request)
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
    }

    /** 馬上更新所有聊天室並重畫小工具。不等網路：離線時要立刻讓人知道，而不是按了沒反應 */
    fun now(context: Context) {
        val store = Store.get(context)
        store.refreshing()
        WorkManager.getInstance(context)
            .enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<RefreshWorker>().build())
    }
}
