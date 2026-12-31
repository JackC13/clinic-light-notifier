# 📱 Android 桌面小工具

在桌面直接看一個 LINE 聊天室的待辦（買＋做，最新 5 筆和總數）與這個月的花費（各幣別分開）。
點一下打開 LINE 小程式。自己安裝 APK，不上架。需要 Android 8.0 以上。

## 安裝

1. 在 LINE 跟機器人的**一對一聊天**輸入 `小工具`，看聊天室編號，再輸入 `小工具 1`（換成要的編號）。
2. 用手機點機器人回的連結，會打開一個有兩個按鈕的網頁：
   - **1. 下載安裝 App**：問到「安裝不明應用程式」就允許；Play 安全防護警告時選「仍要安裝」。
   - **2. 自動設定小工具**：裝好後回到網頁按這個，App 會打開並顯示「✅ 已連上」。
3. 在 App 按 **加到桌面**（或在桌面空白處長按 → 小工具 → 家庭小工具）。

連結等於鑰匙，不要轉傳。手機遺失或連結外流時輸入 `小工具 撤銷 1`，手機下次更新就會清掉資料。

## 使用

- 每 30 分鐘更新一次（省電模式可能會延後）；按右上角 `↻` 馬上更新
- 沒有網路時顯示上次的資料，並標示是幾點的
- 一支手機設定一個聊天室；要換聊天室，用另一個編號的連結再按一次「自動設定小工具」

| 狀況 | 怎麼辦 |
|---|---|
| 顯示「未安裝應用程式」 | 先移除手機上舊的「家庭小工具」再裝（見下面「固定簽章」） |
| 顯示「網址已失效」 | 重新輸入 `小工具 1` 拿新連結，按「自動設定小工具」 |
| 按「自動設定小工具」沒反應 | 複製 LINE 裡的連結，打開 App → **貼上** → **儲存** |

## 發佈

`android-widget/` 的變更合併到 main 後，GitHub Actions「Android 小工具」會測試、編譯，再把 APK 放到固定網址（約 3～5 分鐘）：

<https://github.com/JackC13/clinic-light-notifier/releases/download/widget-latest/family-widget.apk>

也可以在 Actions 頁面選 main 按 **Run workflow** 重新發佈。

### 固定簽章（建議做一次，以後更新才能直接蓋過舊版）

Android 只允許同一把簽章的 App 互相覆蓋。沒設定時每次發佈都用臨時簽章，更新前得先移除舊的 App 並重新設定。
在自己的電腦做一次就好（不用裝 Java）：

```bash
cd android-widget
./make-keystore.sh ~/family-widget.p12
base64 < ~/family-widget.p12 | gh secret set WIDGET_KEYSTORE_BASE64
gh workflow run android-widget.yml --ref main       # 用新簽章重新發佈
```

- `family-widget.p12` 要自己備份，不要放進 git。弄丟的話只能換一把，手機要移除重裝一次。
- 簽章只在 main 使用，PR 的編譯拿不到。

## 在自己電腦編譯（選用）

需要 JDK 17 和 Android SDK（`platforms;android-35`、`build-tools;34.0.0`），不需要 Android Studio。
合計大約 3 GB 硬碟、編譯時 2～3 GB 記憶體，先關掉其他吃記憶體的程式。

```bash
cd android-widget
export ANDROID_HOME=~/Library/Android/sdk
./gradlew --no-daemon testDebugUnitTest assembleRelease     # APK 在 app/build/outputs/apk/release/
```

伺服器端的說明在 [`worker/README.md`](../worker/README.md) 的「Android 桌面小工具」。
