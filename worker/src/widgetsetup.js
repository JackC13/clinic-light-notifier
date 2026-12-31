// Android 小工具的安裝頁（/widget/setup）。純 HTML，沒有 JavaScript、不載入任何外部資源；金鑰檢查在 widget.js

export const APK_URL = "https://github.com/JackC13/clinic-light-notifier/releases/download/widget-latest/family-widget.apk";

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // 網址裡有金鑰：按下載時不要把網址帶給 GitHub，也不要被搜尋引擎收錄或被別的網頁嵌入
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (status, body) => new Response(`<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>家庭小工具安裝</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--ink:#1c2333;--sub:#5b6478;--blue:#2f6fed;--warn:#fff3d6;--warnink:#6b4a00}
@media(prefers-color-scheme:dark){:root{--bg:#11151d;--card:#1c2230;--ink:#eef1f8;--sub:#a9b2c6;--warn:#4a3a10;--warnink:#ffe5a3}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.6 system-ui,sans-serif}
main{max-width:480px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:24px;margin:4px 0 16px}
section,.note{background:var(--card);border-radius:16px;padding:18px;margin-bottom:16px}
.note{background:var(--warn);color:var(--warnink)}
.btn{display:block;background:var(--blue);color:#fff;text-align:center;text-decoration:none;font-size:22px;font-weight:700;padding:18px 12px;border-radius:14px}
ul{margin:14px 0 0;padding-left:1.2em;color:var(--sub);font-size:16px}
b{color:var(--ink)}
</style></head><body><main>${body}</main></body></html>`, { status, headers: HEADERS });

/**
 * 「自動設定」用 intent://，指名只有我們的 App 能接（別的 App 攔不到金鑰）。
 * 還沒安裝時 Chrome 會改開 browser_fallback_url：同一頁加上 missing=1，提示先安裝。
 */
export function intentUrl(origin, token) {
  const api = `${origin}/widget/v1?t=${token}`;
  const fallback = `${origin}/widget/setup?t=${token}&missing=1`;
  return `intent://setup?u=${encodeURIComponent(api)}#Intent;scheme=familywidget;package=tw.family.widget;S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

export function setupPage({ origin, token, userAgent, missing }) {
  const notes = [];
  if (!/Android/i.test(userAgent)) notes.push("這個小工具只能裝在 Android 手機，請用 Android 手機打開這個連結。");
  else if (/\bLine\//i.test(userAgent)) notes.push("在 LINE 裡面可能沒辦法下載。請按右上角選單，選「用預設瀏覽器開啟」。");
  if (missing) notes.push("手機上找不到新版 App。請先按第 1 步安裝，裝好再回來按第 2 步。");
  return page(200, `
<h1>📱 家庭小工具</h1>
${notes.map((n) => `<p class="note">⚠️ ${n}</p>`).join("\n")}
<section>
<a class="btn" href="${APK_URL}">1. 下載安裝 App</a>
<ul>
<li>下載完，點通知或「開啟」來安裝。</li>
<li>問到<b>安裝不明應用程式</b>：按「設定」→ 打開「允許」→ 返回。</li>
<li>跳出 Play 安全防護的警告：選<b>仍要安裝</b>（可能要先點「更多詳細資料」）。</li>
<li>顯示「未安裝應用程式」：先移除手機上舊的「家庭小工具」再裝。</li>
</ul>
</section>
<section>
<a class="btn" href="${esc(intentUrl(origin, token))}">2. 自動設定小工具</a>
<ul>
<li>裝好後回到這一頁按這個，會打開 App 並自動設定。</li>
<li>看到<b>✅ 已連上</b>後，照畫面把小工具加到桌面就完成了。</li>
<li>要看<b>好幾個聊天室</b>：在 LINE 拿另一個聊天室的連結，再按一次這個按鈕。</li>
</ul>
</section>`);
}

const ERRORS = {
  401: "這個連結已經失效（換過新的，或是被撤銷了）。",
  403: "這個連結不能再使用了。",
  429: "開太多次了，請等一分鐘再試。",
};

export const setupErrorPage = (status) => page(status, `
<h1>📱 家庭小工具</h1>
<p class="note">❌ ${ERRORS[status] ?? "現在暫時打不開，請稍後再試一次。"}</p>
${status === 401 || status === 403 ? "<section>到 LINE 跟機器人的一對一聊天，輸入「小工具」重新拿一個連結。</section>" : ""}`);
