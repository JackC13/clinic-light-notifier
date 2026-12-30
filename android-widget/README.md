# 📱 Android 桌面小工具

在桌面直接看一個 LINE 聊天室的待辦（買＋做，最新 5 筆和總數）與這個月的花費（各幣別分開）。
點一下打開 LINE 小程式。自己安裝 APK，不上架。需要 Android 8.0 以上。

- 每 30 分鐘更新一次（省電模式可能會延後）；按右上角 `↻` 馬上更新
- 沒有網路時顯示上次的資料，並標示是幾點的
- 一支手機設定一個聊天室；放好幾個小工具看到的都一樣

## 1. 拿到 APK

### 方法 A：從 GitHub 下載（電腦不用裝任何東西）

GitHub → **Actions** → 「Android 小工具」→ 最新一次成功的執行 → 最下面 **Artifacts** 的 `family-widget`。
解壓縮後是 `apk/debug/app-debug.apk`。沒有可下載的（保留 90 天）就按 **Run workflow** 再跑一次。

> 每次在 GitHub 編譯用的簽章都不同，之後要更新得先移除舊的 App 再裝，網址要重貼一次。不想這樣就用方法 B，固定在同一台電腦編譯。

### 方法 B：在自己電腦編譯

需要 JDK 17 和 Android SDK（`platforms;android-35`、`build-tools;34.0.0`），不需要 Android Studio。
SDK、JDK、Gradle 快取合計大約 3 GB 硬碟，編譯時大約用 2～3 GB 記憶體。先關掉其他吃記憶體的程式（影像模型、轉檔）。

```bash
cd android-widget
export ANDROID_HOME=~/Library/Android/sdk     # SDK 的位置
./gradlew --no-daemon testDebugUnitTest assembleDebug
./gradlew --stop
```

APK 在 `app/build/outputs/apk/debug/app-debug.apk`。

## 2. 安裝到手機

- **傳檔案**：把 APK 傳到手機（雲端硬碟、USB），點開，照提示允許這個來源「安裝不明應用程式」。
- **或用 USB**：開啟 USB 偵錯，執行 `adb install -r app-debug.apk`。

Play 安全防護可能會提醒「不明的開發人員」，確認是自己編譯的檔案就選擇仍要安裝。

## 3. 設定

1. 在 LINE 跟機器人的**一對一聊天**輸入 `小工具`，看聊天室編號，再輸入 `小工具 1`（換成要的編號）。
2. 長按機器人回的網址 → 複製。
3. 打開「家庭小工具」App → **貼上** → **儲存**，看到「✅ 已連上」就好了。
4. 桌面空白處長按 → 小工具 → 家庭小工具 → 拖到桌面。

網址等於鑰匙，不要轉傳。手機遺失或網址外流時輸入 `小工具 撤銷 1`，手機下次更新就會清掉資料。
顯示「網址已失效」時，重新做 1～3。

伺服器端的說明在 [`worker/README.md`](../worker/README.md) 的「Android 桌面小工具」。
