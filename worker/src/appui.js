// LINE 小程式（LIFF）的畫面：一頁 HTML，CSS 與 JS 都內嵌，沒有 build 步驟
// 注意：這是 String.raw 樣板字串，裡面的 JS 不要用反引號和 ${}，字串一律用 + 串接

import { LOGIC } from "./applogic.js";

const LIFF_SDK = "https://static.line-scdn.net/liff/edge/2/sdk.js";

/** 回傳整頁 HTML；LIFF_ID 沒設定時 liffId 是空字串，頁面會顯示「還沒設定」 */
export function appHtml(env) {
  const liffId = String(env.LIFF_ID ?? "").replace(/[^\w-]/g, "");
  const ready = Boolean(liffId && env.LINE_LOGIN_CHANNEL_ID);
  return PAGE.replace("__LOGIC__", () => LOGIC).replace("__LIFF_ID__", ready ? liffId : "").replaceAll("__SDK__", LIFF_SDK);
}

/**
 * /app 的回應。no-cache＝手機可以存，但每次都要帶 ETag 回來問：沒變回 304，部署後內容變了馬上拿到新頁面。
 * ETag 是整頁內容的雜湊，不用另外記版本號。
 */
export async function appPage(request, env) {
  const html = appHtml(env);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(html)));
  const etag = `"${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const headers = {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-cache", ETag: etag,
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  };
  // Cloudflare 壓縮後可能把 ETag 改成弱驗證 W/"..."
  const seen = (request.headers.get("if-none-match") ?? "").split(",").map((s) => s.trim().replace(/^W\//, ""));
  return seen.includes(etag) ? new Response(null, { status: 304, headers }) : new Response(html, { headers });
}

const PAGE = String.raw`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>辦事小弟</title>
<link rel="preload" href="__SDK__" as="script">
<style>
:root{
  color-scheme:light dark;
  --bg:#f6f8f7;--card:#fff;--fg:#17231f;--muted:#66736e;--line:#e3e8e6;--chip:#e8eeeb;--chip-fg:#45524d;
  --accent:#06a35a;--accent-soft:#e6f6ee;--accent-fg:#0b5c33;--on-accent:#fff;--danger:#d64545;--input:#fff;
  --shadow:0 4px 12px rgba(0,0,0,.22);
  --toast-bg:#222d28;--toast-fg:#fff;--toast-line:transparent;--toast-act:#7ff0b4;
  --toast-err-bg:#7a1f1f;--toast-err-line:transparent;--toast-err-act:#ffd9d9;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#0f1513;--card:#18201d;--fg:#e4ece8;--muted:#9aa8a3;--line:#2a3430;--chip:#232d29;--chip-fg:#c1cdc8;
  --accent:#16b56a;--accent-soft:#16352a;--accent-fg:#8fe0b6;--danger:#ff7a7a;--input:#121917;--shadow:0 4px 12px rgba(0,0,0,.5);
  --toast-bg:#2e3b36;--toast-fg:#f2f7f4;--toast-line:#4a5a54;--toast-act:#8fe0b6;
  --toast-err-bg:#5c2323;--toast-err-line:#a04848;--toast-err-act:#ffc9c9;
}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;background:var(--bg);color:var(--fg)}
body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif;
  padding-bottom:calc(72px + env(safe-area-inset-bottom,0px));min-height:100vh}
button,input{font:inherit;color:inherit}
button{cursor:pointer}
[hidden]{display:none!important}
.head{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line);
  padding:calc(10px + env(safe-area-inset-top,0px)) 16px 10px;display:flex;align-items:baseline;gap:8px}
.head h1{font-size:18px;margin:0;font-weight:700}
.head small{color:var(--muted);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.head .reload{border:0;background:none;color:var(--muted);min-width:44px;min-height:44px;margin:-10px -12px -10px 0;font-size:18px}
main{padding:12px 16px;max-width:560px;margin:0 auto}
.tabs{display:flex;gap:6px;overflow-x:auto;padding:12px 16px 4px;max-width:592px;margin:0 auto;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tab{flex:none;min-height:40px;padding:0 14px;border-radius:999px;border:0;background:var(--chip);color:var(--chip-fg);font-size:15px}
.tab[aria-selected=true]{background:var(--accent);color:var(--on-accent);font-weight:700}
.tab small{opacity:.75;margin-left:3px}
.cat{font-size:13px;font-weight:700;color:var(--muted);margin:14px 2px 6px}
.item{display:flex;align-items:stretch;background:var(--card);border:1px solid var(--line);border-radius:12px;margin-bottom:6px;min-height:52px;transition:opacity .3s}
.item.gone{opacity:.35}
.check{flex:none;width:64px;min-height:56px;border:0;border-right:1px solid var(--line);margin-right:12px;background:none;display:grid;place-items:center;border-radius:12px 0 0 12px;touch-action:manipulation}
.check i{width:28px;height:28px;border-radius:7px;border:2px solid #aab6b1;display:grid;place-items:center;color:transparent;font-style:normal;font-size:15px;font-weight:700;transition:background .15s}
.check[aria-checked=true] i{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.txt{flex:1 1 0;min-width:96px;text-align:left;border:0;background:none;padding:10px 12px 10px 0;min-height:52px;display:block;word-break:break-word;cursor:default}
.txt small{display:block;color:var(--muted);font-size:13px}
.gone .txt>span{text-decoration:line-through;color:var(--muted)}
.pen{flex:none;width:44px;height:44px;min-width:44px;align-self:center;border:0;background:none;color:var(--muted);border-radius:10px;display:grid;place-items:center;padding:0;touch-action:manipulation}
.pen svg{width:20px;height:20px;display:block;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.pen:active{background:var(--chip)}
.pen[disabled]{opacity:.4}
.editor{background:var(--card);border:1px solid var(--accent);border-radius:12px;padding:12px;margin-bottom:6px;display:flex;flex-direction:column;gap:10px}
.empty{text-align:center;color:var(--muted);padding:48px 0}
.empty b{display:block;font-size:40px;margin-bottom:6px}
input[type=text],input[type=date],input[inputmode]{width:100%;min-height:48px;border:1px solid var(--line);border-radius:10px;background:var(--input);padding:8px 12px;outline:none}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.seg{display:flex;gap:8px;flex-wrap:wrap}
.seg button{min-height:44px;padding:0 14px;border-radius:10px;border:1px solid var(--line);background:var(--card)}
.seg button[aria-checked=true]{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-fg);font-weight:700}
.row{display:flex;gap:8px}
.btn{min-height:48px;padding:0 18px;border-radius:12px;border:0;background:var(--accent);color:var(--on-accent);font-weight:700}
.btn.ghost{background:var(--chip);color:var(--chip-fg);font-weight:400}
.btn[disabled]{opacity:.5}
.btn.wide{width:100%;margin-top:6px;min-height:52px;font-size:17px}
.fab{position:fixed;right:max(16px,env(safe-area-inset-right,0px));bottom:calc(76px + env(safe-area-inset-bottom,0px));width:56px;height:56px;
  border-radius:50%;border:0;background:var(--accent);color:var(--on-accent);font-size:30px;line-height:1;box-shadow:var(--shadow);z-index:6}
.nav{position:fixed;left:0;right:0;bottom:0;z-index:7;background:var(--card);border-top:1px solid var(--line);display:flex;
  padding-bottom:env(safe-area-inset-bottom,0px)}
.nav button{flex:1;min-height:56px;border:0;background:none;color:var(--muted);font-size:13px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0}
.nav button span{font-size:20px;line-height:1.1}
.nav button[aria-current=page]{color:var(--accent);font-weight:700}
label.f{display:block;font-size:13px;color:var(--muted);margin:14px 2px 6px}
.amount{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:6px 14px}
.amount span{font-size:20px;color:var(--muted);flex:none}
.amount input{border:0;box-shadow:none!important;background:none;font-size:32px;font-weight:700;padding:4px 0;min-height:56px;font-variant-numeric:tabular-nums}
.err{color:var(--danger);font-size:14px;margin:8px 2px 0;min-height:20px}
.sum{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin:18px 0 8px;display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.sum b{font-size:18px;font-variant-numeric:tabular-nums}
.sum small{color:var(--muted)}
.exp{display:flex;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:12px;margin-bottom:6px;padding:4px 4px 4px 14px;min-height:56px}
.exp .m{flex:1;min-width:0}
.exp .m small{display:block;color:var(--muted);font-size:13px}
.exp b{font-variant-numeric:tabular-nums;margin:0 6px 0 10px;white-space:nowrap}
.exp .del{flex:none;min-width:48px;min-height:48px;border:0;background:none;color:var(--muted);border-radius:10px;font-size:15px}
.exp .del.sure{background:var(--danger);color:#fff;padding:0 10px}
.sheet{position:fixed;inset:0;z-index:20;background:rgba(0,0,0,.4);display:flex;align-items:flex-end}
.sheet>div{width:100%;max-width:560px;margin:0 auto;background:var(--card);border-radius:18px 18px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px));display:flex;flex-direction:column;gap:12px}
.sheet h2{margin:0;font-size:17px}
.toasts{position:fixed;left:0;right:0;top:calc(58px + env(safe-area-inset-top,0px));z-index:50;display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none;max-height:45vh;overflow:hidden;justify-content:flex-start}   /* 在標題列（含「更新中」）下面，往下疊 */
.toast{pointer-events:auto;max-width:calc(100% - 32px);flex:none;
  background:var(--toast-bg);color:var(--toast-fg);border:1px solid var(--toast-line);border-radius:12px;padding:6px 6px 6px 16px;display:flex;align-items:center;gap:6px;box-shadow:var(--shadow);font-size:15px}
@keyframes toastin{from{transform:translateY(-16px);opacity:0}to{transform:none;opacity:1}}
.toast{animation:toastin .22s ease-out}
.toast.err{background:var(--toast-err-bg);border-color:var(--toast-err-line)}
.toast button{border:0;background:none;color:var(--toast-act);font-weight:700;min-width:48px;min-height:44px;border-radius:8px;flex:none}
.toast.err button{color:var(--toast-err-act)}
.toast span{min-width:0;overflow-wrap:anywhere;padding:4px 0}
.exp.gone,.ph.gone{opacity:.35}
.exp.gone .m>span{text-decoration:line-through}
.recent{padding-bottom:84px}     /* 捲到底時右下角的 ＋ 不要蓋住「放回」 */
.recent .item{align-items:center;padding:4px 6px 4px 14px}
.recent .item div{flex:1;min-width:0;word-break:break-word}
.recent .item small{display:block;color:var(--muted);font-size:13px}
.screen{padding:56px 24px;text-align:center;max-width:420px;margin:0 auto}
.screen b{font-size:44px;display:block;margin-bottom:8px}
.screen h2{margin:0 0 8px;font-size:20px}
.screen p{color:var(--muted);margin:6px 0}
.spin{width:30px;height:30px;border:3px solid var(--line);border-top-color:var(--accent);border-radius:50%;margin:24px auto;animation:sp .8s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.toast,.toast i.tspin{animation:none}.spin,.btn.busy::before,.link.busy::before,.reload.busy{animation:none}.item{transition:none}.ph:not(.ld),.thumb:not(.ld){animation:none}}
.sheet>div{max-height:92vh;overflow:auto}
.mbar{display:flex;align-items:center;justify-content:space-between;margin:2px 0 10px}
.mbar b{font-size:17px}
.mnav{min-width:48px;min-height:48px;border:0;border-radius:12px;background:var(--chip);color:var(--chip-fg);font-size:24px;line-height:1}
.mnav[disabled]{opacity:.35}
.box{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}
.box h3{margin:0 0 8px;font-size:13px;color:var(--muted);font-weight:700}
.big{font-size:30px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.2}
.dim{color:var(--muted);font-size:13px}
.curs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.curs button{min-height:44px;padding:0 14px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-variant-numeric:tabular-nums}
.curs button[aria-checked=true]{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-fg);font-weight:700}
.donut{display:flex;gap:14px;align-items:center;flex-wrap:wrap;justify-content:center}
.donut svg{flex:none;width:132px;height:132px}
.legend{flex:1;min-width:190px;display:flex;flex-direction:column;gap:2px;font-size:14px;font-variant-numeric:tabular-nums}
.legend button{display:flex;align-items:center;gap:8px;width:100%;min-height:44px;padding:0 10px;border:1px solid transparent;border-radius:10px;background:none;text-align:left;touch-action:manipulation}
.legend button[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-fg);font-weight:700}
.legend span{flex:1;min-width:0}
.legend i{flex:none;width:22px;height:22px;border-radius:6px;border:2px solid var(--dot);display:grid;place-items:center;color:transparent;font-style:normal;font-size:14px;line-height:1;font-weight:700}
.legend i.all{--dot:var(--accent);border-radius:50%}
.legend button[aria-pressed=true] i{background:var(--dot);color:#fff}
.legend small{color:var(--muted)}
.legend b{text-align:right;font-weight:600}
.chart{touch-action:manipulation;cursor:pointer;outline:none;border-radius:8px}
.chart:focus-visible{box-shadow:0 0 0 3px var(--accent-soft)}
.chart svg{display:block;width:100%;height:110px}
.axis{display:flex;justify-content:space-between;color:var(--muted);font-size:11px;margin-top:2px;font-variant-numeric:tabular-nums}
.readout{min-height:22px;margin-top:6px;font-size:14px;font-variant-numeric:tabular-nums}
.person{margin:6px 0}
.person div{display:flex;justify-content:space-between;gap:8px;font-size:14px;font-variant-numeric:tabular-nums}
.person i{display:block;height:6px;border-radius:3px;background:var(--accent);margin-top:3px;min-width:3px}
.daybox{border-color:var(--accent)}
.daybox .row{align-items:center;justify-content:space-between;margin-top:6px}
.link{border:0;background:var(--accent-soft);color:var(--accent-fg);min-height:44px;padding:0 14px;border-radius:10px;font-weight:700}
.more{width:100%;min-height:48px;border:1px dashed var(--line);border-radius:12px;background:none;color:var(--muted);margin-bottom:10px}
.danger{background:none;border:1px solid var(--danger);color:var(--danger);font-weight:700}
.btn.dangerfill{background:var(--danger)}
.dayhead{display:flex;align-items:center;gap:8px;margin:16px 2px 6px}
.dayhead b{font-size:14px}
.dayhead small{flex:1;color:var(--muted);font-variant-numeric:tabular-nums}
.dayhead button{min-width:44px;min-height:44px;border:0;border-radius:10px;background:var(--chip);color:var(--chip-fg);font-size:18px}
.pvbox{display:flex;align-items:center;gap:12px}
.pvbox img{width:84px;height:84px;object-fit:cover;border-radius:10px;background:var(--chip)}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.ph{position:relative;aspect-ratio:3/4;border:0;padding:0;border-radius:8px;background:var(--chip);overflow:hidden;display:block;width:100%}
.ph img{width:100%;height:100%;object-fit:cover;display:block}
.ph span{position:absolute;left:4px;top:4px;font-size:11px;background:rgba(0,0,0,.6);color:#fff;border-radius:5px;padding:0 5px}
.ph em{position:absolute;left:0;right:0;bottom:0;font-style:normal;font-size:11px;background:rgba(255,255,255,.88);color:#222;padding:2px 5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}
.ph em.none{color:#888}
.lb{position:fixed;inset:0;z-index:40;background:rgba(0,0,0,.94);display:flex;flex-direction:column;color:#fff}
.lb-top{display:flex;align-items:center;gap:8px;padding:calc(6px + env(safe-area-inset-top,0px)) 8px 6px;font-size:15px}
.lb-top span{flex:1;text-align:center}
.lb-top button,.lb-nav{min-width:48px;min-height:48px;border:0;border-radius:12px;background:rgba(255,255,255,.14);color:#fff;font-size:20px}
.lb-img{flex:1;min-height:0;position:relative;display:grid;place-items:center}
.lb-img img{max-width:100%;max-height:100%;object-fit:contain}
.lb-nav{position:absolute;top:50%;transform:translateY(-50%)}
.lb-nav[disabled]{opacity:.25}
.lb-info{background:var(--card);color:var(--fg);padding:12px 16px calc(12px + env(safe-area-inset-bottom,0px));display:flex;flex-direction:column;gap:10px}
.lb-info .row{align-items:center}
.lb-info input{flex:1}
.lb-info p{margin:0;font-size:14px}
.lb-info small{color:var(--muted)}
.fail{background:var(--card);border:1px solid var(--danger);border-radius:12px;padding:16px;margin-bottom:12px;text-align:center}
.fail p{margin:0 0 10px}
.thumb{flex:none;width:56px;height:56px;align-self:center;margin:0 6px 0 auto;padding:0;border:0;border-radius:8px;overflow:hidden;background:var(--chip)}
.thumb img{width:100%;height:100%;object-fit:cover;display:block}
.curline{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}
.curline button{flex:none;padding:0 12px}
.catgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.catgrid button{padding:0 2px;font-size:14px;white-space:nowrap}
.expense main{padding-bottom:104px}
.savebar{position:fixed;left:0;right:0;bottom:calc(57px + env(safe-area-inset-bottom,0px));z-index:8;background:var(--bg);border-top:1px solid var(--line);padding:6px 16px 8px}
.savebar>div{max-width:528px;margin:0 auto}
.savebar .err{margin:0 2px;min-height:0}
.savebar .btn.wide{margin-top:0}
/* 鍵盤打開：收起底部導覽，把按鈕和視窗頂到鍵盤上面（--kb 是被鍵盤蓋住的高度） */
.kb .nav,.kb .fab{display:none}
.kb .savebar{bottom:var(--kb,0px);padding-bottom:8px}
.sheet{bottom:var(--kb,0px)}
.sheet>div{max-height:100%}
.sheet>div>.row:last-child{position:sticky;bottom:calc(-16px - env(safe-area-inset-bottom,0px));background:var(--card);padding:4px 0;flex:none}
.remind{display:flex;flex-direction:column;gap:8px}
.remind input{width:100%;min-height:48px;border:1px solid var(--line);border-radius:10px;background:var(--input);padding:8px 12px}
.added{font-size:14px;color:var(--accent-fg);min-height:21px;word-break:break-word}
.stale{pointer-events:none}
[hidden]{display:none!important}
.btn.busy::before,.link.busy::before{content:"";display:inline-block;width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;margin-right:8px;vertical-align:-2px;animation:sp .8s linear infinite}
.locked{opacity:.6;pointer-events:none}
.reload[disabled],.mnav[data-loadoff][disabled]{opacity:.45}
.reload.busy{animation:sp .8s linear infinite}
@keyframes pulse{50%{opacity:.5}}
.ph:not(.ld),.thumb:not(.ld){animation:pulse 1.2s ease-in-out infinite}
.lbspin{position:absolute;left:50%;top:50%;margin:-15px 0 0 -15px;border-color:rgba(255,255,255,.3);border-top-color:#fff}
.toast i.tspin{flex:none;width:16px;height:16px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:sp .8s linear infinite;opacity:.85}
</style>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  "use strict";
  var LIFF_ID = "__LIFF_ID__";
  var SDK = "__SDK__";
  var root = document.getElementById("root");
__LOGIC__

  // ── 小工具 ──
  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else if (k === "text") el.textContent = v;
      else el.setAttribute(k, v === true ? "" : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { add(el, x); });
    else el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  function mount(node) { root.textContent = ""; root.appendChild(node); }

  // ── 送出中的鎖 ──
  // 寫入動作一律走 locks.run(key, fn)：進行中再按直接忽略，成功或失敗都會放鎖（失敗照舊顯示失敗提示條）。
  // 畫面上的按鈕帶 data-lock＝鎖名稱（進行中就停用、顯示轉圈和「…中」），重畫之後也會依鎖的狀態補回。
  var locks = createLocks(function () { paintLocks(); });
  var rids = createRids(function () {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) + "-" + Math.random().toString(36).slice(2, 12);
  });
  function paintLocks() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-lock]"), function (el) {
      var on = locks.busy(el.getAttribute("data-lock"));
      el.disabled = on; el.classList.toggle("busy", on);
      if (el.hasAttribute("data-label")) el.textContent = on ? el.getAttribute("data-busy") : el.getAttribute("data-label");
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lockbox]"), function (el) {
      var on = locks.busy(el.getAttribute("data-lockbox"));
      el.classList.toggle("locked", on); if (on) el.setAttribute("aria-busy", "true"); else el.removeAttribute("aria-busy");
    });
  }
  function lockBtn(key, cls, label, busy, onclick, extra) {
    var props = { class: cls, "data-lock": key, "data-label": label, "data-busy": busy, onclick: onclick, text: label };
    Object.keys(extra || {}).forEach(function (k) { props[k] = extra[k]; });
    return h("button", props);
  }
  // 讀取中：標題列的「更新中」、↻ 和月份切換在讀取期間停用，避免連點重複讀
  var loading = 0;
  function paintLoading() {
    var on = loading > 0;
    paintStatus();
    Array.prototype.forEach.call(document.querySelectorAll("[data-loadoff]"), function (el) {
      el.disabled = on || el.hasAttribute("data-edge"); el.classList.toggle("busy", on && el.classList.contains("reload"));
    });
  }
  function screen(icon, title, lines, action) {
    mount(h("div", { class: "screen" }, h("b", { text: icon }), h("h2", { text: title }),
      lines.map(function (t) { return h("p", { text: t }); }), action || null));
  }

  var qs = new URLSearchParams(location.search);
  var state = qs.get("liff.state");           // 從 LINE 外部瀏覽器登入回來時，原本的參數會包在這裡
  if (state) { try { var inner = new URLSearchParams(state.replace(/^[^?]*\?/, "")); inner.forEach(function (v, k) { if (!qs.has(k)) qs.set(k, v); }); } catch (e) {} }
  var chatToken = qs.get("c") || "";
  var VIEWS = { notes: 1, expense: 1, report: 1, photos: 1 };
  var view = VIEWS[qs.get("v")] ? qs.get("v") : "notes";

  var idToken = null, cfg = null;
  var S = { notes: null, tab: "all", editing: null, expenses: null, sheet: false,
    report: null, rm: null, edit: null, photos: null, pm: null, upload: null, scrollDay: null,
    recentOpen: false, recent: null, failed: null };
  var R = { cur: null, day: null, cats: [], more: false };      // 月報：選到的幣別、點到的那天、只看哪些分類（可複選，空的＝全部；換月份、換幣別都留著）

  // ── API ──
  var ERR = {
    expired: ["⌛", "連結過期了", "請回到聊天室，輸入「小程式」重新拿一個連結。"],
    bad_token: ["🔗", "連結不正確", "請回到聊天室，按選單裡的按鈕，或輸入「小程式」。"],
    forbidden: ["🔒", "這個聊天室還沒有授權", "請管理者先把這個聊天室加到授權名單。"],
    not_member: ["🔒", "只有聊天室裡的人可以使用", "請用你所在聊天室的按鈕開啟。"],
    member_check_failed: ["⏳", "暫時確認不了身分", "請稍後再開一次。"],
    not_configured: ["🛠", "小程式還沒設定好", "管理者需要先設定 LIFF（LIFF_ID、LINE_LOGIN_CHANNEL_ID）。"],
    rate_limited: ["🐢", "操作太頻繁了", "休息一分鐘再試。"]
  };
  var OFFLINE_READ = "連不上網路，請檢查網路後再試一次";
  var OFFLINE_WRITE = "連不上網路，沒收到回應。連上網後請先看看有沒有存到，再試一次";
  function offline(method) { var e = new Error(method === "GET" ? OFFLINE_READ : OFFLINE_WRITE); e.code = "offline"; return e; }
  // 瀏覽器、LINE 元件丟出來的是英文，畫面上不要直接顯示
  function msgOf(e) { return e && /[\u4e00-\u9fff]/.test(e.message || "") ? e.message : "發生錯誤，請稍後再試"; }
  function api(method, path, body, keepalive) {
    var form = typeof FormData !== "undefined" && body instanceof FormData;    // 傳檔案：Content-Type 讓瀏覽器自己帶 boundary
    var headers = { "Authorization": "Bearer " + idToken, "X-Chat-Token": chatToken };
    if (!form) headers["Content-Type"] = "application/json";
    return fetch("/app/api/" + path, {
      method: method,
      headers: headers,
      keepalive: Boolean(keepalive),      // 關掉頁面時請求也要送得出去（sendBeacon 帶不了登入標頭）
      body: body ? (form ? body : JSON.stringify(body)) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 403) dropCache();
        var e = new Error(data.message || "發生錯誤，請稍後再試");
        e.code = data.error || "error"; e.status = res.status;
        throw e;
      });
    }, function () { throw offline(method); });
  }
  function fatal(e) {
    if (e.code === "no_login" && relogin()) return;
    var x = ERR[e.code];
    // 畫面上是上次的清單、只是這次沒更新成功：清單留著（仍然不能操作），下面加一條重試
    var temporary = !x || e.code === "member_check_failed" || e.code === "rate_limited";
    if (stale && temporary && e.code !== "no_login") return staleFailed(e);
    // 換成說明畫面時，上次的清單不能再被重畫出來
    if (stale || denied) { cfg = null; S.notes = null; S.expenses = null; }
    setStale(false);
    if (x) return screen(x[0], x[1], [x[2]]);
    bootFailed = !cfg && e.code === "offline";       // 只有網路問題才自動重試
    screen("⚠️", e.code === "offline" || navigator.onLine === false ? "連不上網路" : "出了點問題", [msgOf(e)],
      h("button", { class: "btn wide", onclick: boot, text: "再試一次" }));
  }
  // ── 上次的清單：每個聊天室各存一份在手機上，開啟時先顯示（標「更新中」、不能操作） ──
  var stale = false, denied = false, staleEl = null;
  var CACHE_MAX_AGE = 14 * 86400000;
  function cacheKey() { var c = chatId(); return c ? "cache:" + c : null; }
  function readCache() {
    try {
      var c = JSON.parse(localStorage.getItem(cacheKey()));
      return c && c.me && Date.now() - c.at < CACHE_MAX_AGE ? c : null;
    } catch (e) { return null; }
  }
  // 每次重畫都存：畫面上看到什麼，下次開啟就先看到什麼
  function remember() {
    if (!cfg || stale || denied || !cacheKey()) return;
    try {
      var old = readCache() || {};
      localStorage.setItem(cacheKey(), JSON.stringify({ at: Date.now(), me: cfg, notes: S.notes || old.notes, expenses: S.expenses || old.expenses }));
    } catch (e) {}
  }
  // 沒有權限了（退出群組、授權被移除）：手機上存的也清掉
  function dropCache() {
    denied = true;
    try { localStorage.removeItem(cacheKey()); } catch (e) {}
  }
  function setStale(on, ok) {
    stale = on;
    root.inert = on;
    root.classList.toggle("stale", on);
    if (staleEl) { staleEl.remove(); staleEl = null; }
    if (!on) { statusDone(ok === true); }
    else paintStatus();
  }
  function showCached() {
    var c = readCache();
    if (!c || !(view === "notes" ? c.notes : view === "expense" && c.expenses)) return false;
    var waitingDelete = {};
    saved().forEach(function (x) { waitingDelete[x.key] = true; });     // 上次已經按完成／刪除、還沒送出的不要再顯示
    cfg = c.me;
    S.notes = c.notes ? c.notes.filter(function (n) { return !waitingDelete["note:" + n.id]; }) : null;
    S.expenses = c.expenses || null;
    if (S.expenses) S.expenses.expenses = S.expenses.expenses.filter(function (x) { return !waitingDelete["expense:" + x.id]; });
    setStale(true);
    render();
    return true;
  }
  function staleFailed(e) {
    bootFailed = e.code === "offline";
    clearTimeout(statusTimer); statusTimer = null;
    // 停著不會自己消失（畫面還鎖著，一定要讓人能再試）
    toast("還沒更新成功，這是上次的內容。" + msgOf(e), { label: "再試一次", run: boot }, "err", true);
    staleEl = document.getElementById("toast");
  }
  // ID token 約一小時過期：重新登入拿新的（用旗標避免無限迴圈）
  function relogin() {
    try {
      if (sessionStorage.getItem("relogin")) { sessionStorage.removeItem("relogin"); return false; }
      sessionStorage.setItem("relogin", "1");
    } catch (e) { return false; }
    if (!window.liff) return false;
    window.liff.login({ redirectUri: location.href });
    return true;
  }
  // 操作失敗：顯示提示，不整頁換掉；過期之類的才換成說明畫面
  function oops(e, retry) {
    if (ERR[e.code] || e.code === "no_login") return fatal(e);
    fail(e, null, retry);
  }

  // ── 提示條（全部操作共用）──
  // 一個容器、同一種樣式：成功 3 秒、失敗 8 秒（可以按「再試一次」）、有按鈕的 7 秒。
  // 一般提示一次只留一則（新的取代舊的）；等待送出的「復原」另外算，最多顯示最新 2 筆，所以最多 3 則。
  // 容器是 aria-live，螢幕報讀會念出來；失敗的用 role=alert 立刻念。
  var TOAST_MS = 3000, TOAST_ACT_MS = 7000, TOAST_ERR_MS = 8000, UNDO_SHOWN = 2;
  var toastTimer = null;
  function toasts() {
    var box = document.getElementById("toasts");
    if (!box) {
      box = h("div", { class: "toasts", id: "toasts", role: "status", "aria-live": "polite" },
        h("div", { id: "pending-toasts", style: "display:contents" }), h("div", { id: "toast-slot", style: "display:contents" }));
      document.body.appendChild(box);
    }
    return box;
  }
  function toast(msg, action, kind, sticky) {
    toasts();
    var slot = document.getElementById("toast-slot");
    clearTimeout(toastTimer);
    slot.textContent = "";
    staleEl = null;
    var err = kind === "err";
    var el = h("div", { class: "toast" + (err ? " err" : ""), id: "toast", role: err ? "alert" : "status" }, kind === "info" ? h("i", { class: "tspin", "aria-hidden": "true" }) : null, h("span", { text: msg }));
    if (action) el.appendChild(h("button", { text: action.label, onclick: function () { clearTimeout(toastTimer); el.remove(); action.run(); } }));
    slot.appendChild(el);
    if (!sticky) toastTimer = setTimeout(function () { el.remove(); }, err ? TOAST_ERR_MS : action ? TOAST_ACT_MS : TOAST_MS);
    return el;
  }
  // 讀取中：超過 0.3 秒才在上方顯示「更新中…」（很快讀完就不閃一下）；讀完由結果提示條取代。
  // 同時只會有這一則；提示條位置被別的提示佔著時不搶。
  var STATUS_DELAY = 300, statusEl = null, statusTimer = null;
  function statusShown() { return Boolean(statusEl && statusEl.parentNode); }
  function statusWanted() { return loading > 0 || stale; }
  function paintStatus() {
    if (statusWanted()) {
      if (statusTimer || statusShown()) return;
      statusTimer = setTimeout(function () {
        statusTimer = null;
        var slot = document.getElementById("toast-slot");
        if (!statusWanted() || (slot && slot.children.length)) return;
        statusEl = toast("更新中…", null, "info", true);
      }, STATUS_DELAY);
    } else {
      clearTimeout(statusTimer); statusTimer = null;
    }
  }
  // 讀完：若「更新中…」正顯示著，換成結果（成功＝已更新；失敗由呼叫的人顯示）
  function statusDone(ok) {
    paintStatus();
    if (!statusShown()) return;
    statusEl.remove();
    if (ok) good("已更新");
  }
  function good(msg, action) { toast(msg, action || null); }
  // 失敗：沒網路就用網路的說明，否則用伺服器說的；伺服器沒說清楚時用 fallback（例如「刪除失敗，請再試一次」）
  function fail(e, fallback, retry) {
    var said = e && e.code && e.code !== "error" && /[\u4e00-\u9fff]/.test(e.message || "");
    var m = e && e.code === "offline" ? e.message : said ? e.message : (fallback || msgOf(e));
    toast(m, retry ? { label: "再試一次", run: retry } : null, "err");
  }

  // ── 防誤觸 ──
  var guard = createTapGuard();
  document.addEventListener("pointerdown", function (e) { guard.down(e.clientX, e.clientY, Date.now()); }, true);
  document.addEventListener("pointermove", function (e) { guard.move(e.clientX, e.clientY); }, true);
  document.addEventListener("pointercancel", function () { guard.cancel(); }, true);
  document.addEventListener("scroll", function () { guard.scroll(Date.now()); }, { capture: true, passive: true });
  function tap(fn) { return function (e) { if (e.detail === 0 || guard.allow()) fn(e); }; }

  // ── 完成／刪除：先劃掉、提示條可復原，5 秒後（或離開頁面時）才送到伺服器 ──
  var COMMIT_DELAY = 5000;
  var gone = {};          // 已經送出成功的：晚到的舊清單不要讓它又冒出來
  var KINDS = {
    note: { done: "已完成：", failed: "完成失敗，請再試一次", send: function (id, ka) { return api("POST", "notes/" + id + "/done", null, ka); } },
    expense: { done: "已刪除：", failed: "刪除失敗，請再試一次", send: function (id, ka) { return api("DELETE", "expenses/" + id, null, ka); } },
    photo: { done: "已刪除：", failed: "刪除失敗，請再試一次", send: function (id, ka) { return api("DELETE", "photos/" + id, null, ka); } }
  };
  // 頁面可能還沒送出就被系統關掉：待送的也記在手機上，下次開啟補送
  // 聊天室 token 裡的聊天室 ID（只用來分開手機上的暫存，權限仍由伺服器檢查）
  function chatId() {
    try { return JSON.parse(atob(chatToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))).c || ""; } catch (e) { return ""; }
  }
  function storeKey() { return "pending:" + chatId(); }
  function saved() { try { return JSON.parse(localStorage.getItem(storeKey())) || []; } catch (e) { return []; } }
  function save(list) { try { localStorage.setItem(storeKey(), JSON.stringify(list)); } catch (e) {} }
  function forget(key) { save(saved().filter(function (x) { return x.key !== key; })); }
  var leaving = false;
  var pend = createPending({
    delay: COMMIT_DELAY,
    setTimer: function (fn, ms) { return setTimeout(fn, ms); },
    clearTimer: function (t) { clearTimeout(t); },
    commit: function (item) {
      return KINDS[item.type].send(item.id, true).catch(function (e) { if (e.status !== 404) throw e; });   // 404＝別人已經處理掉了
    },
    onChange: function () { drawPending(); },
    onDone: function (item) {
      gone[item.key] = true; forget(item.key); prune();
      if (item.type === "note" && S.recentOpen) loadRecent();
      if (item.type !== "note" && !leaving) reread();
    },
    // 離開頁面時送失敗的留在手機上，下次開啟再送；停在畫面上失敗就恢復原狀並告知
    onFail: function (item, e) {
      if (leaving) return; forget(item.key); refresh(); reread();
      if (ERR[e.code] || e.code === "no_login") return fatal(e);
      fail(e, KINDS[item.type].failed, function () { later(item.type, item.id, item.label); });
    }
  });
  function later(type, id, label) {
    if (pend.has(type + ":" + id)) return;       // 已經在等著送出或送出中
    var item = { key: type + ":" + id, type: type, id: id, label: label, at: Date.now() };
    forget(item.key); save(saved().concat([item]));
    pend.add(item);
    refresh();
    if (type === "expense") reread();
  }
  function unlater(key) { if (pend.cancel(key)) { forget(key); refresh(); if (key.indexOf("expense:") === 0) reread(); } }
  // 重抓目前畫面的數字；打字中或開著視窗時只換資料，關掉時重畫就是新的
  function reread() {
    var v = view;
    if (v !== "notes") fetchView().then(function () { if (view !== v) return; S.failed = null; refresh(); })
      .catch(function (e) { loadFailed(v, e); });
  }
  var undoEls = {};      // 已經在畫面上的復原條留著不重建（不然每次更新都會重播滑入動畫）
  function drawPending() {
    toasts();
    var box = document.getElementById("pending-toasts"), next = {};
    pend.waiting().slice(-UNDO_SHOWN).forEach(function (item) {
      next[item.key] = undoEls[item.key] || h("div", { class: "toast", role: "status" }, h("span", { text: KINDS[item.type].done + item.label }),
        h("button", { text: "復原", "aria-label": "復原：" + item.label, onclick: function () { unlater(item.key); } }));
    });
    Object.keys(undoEls).forEach(function (k) { if (!next[k]) undoEls[k].remove(); });
    Object.keys(next).forEach(function (k) { if (!undoEls[k]) box.appendChild(next[k]); });
    undoEls = next;
  }
  function prune() {
    if (S.notes) S.notes = S.notes.filter(function (n) { return !gone["note:" + n.id]; });
    if (S.expenses) S.expenses.expenses = S.expenses.expenses.filter(function (x) { return !gone["expense:" + x.id]; });
    if (S.report) S.report.entries = S.report.entries.filter(function (x) { return !gone["expense:" + x.id]; });
    if (S.photos) {
      S.photos.days.forEach(function (d) { d.photos = d.photos.filter(function (p) { return !gone["photo:" + p.id]; }); });
      S.photos.days = S.photos.days.filter(function (d) { return d.photos.length; });
    }
    refresh();
  }
  // 正在打字或開著視窗時不重畫（會清掉輸入中的內容），關掉時自然會重畫
  function editing() {
    var a = document.activeElement;
    return S.sheet || S.editing !== null || S.edit || S.upload || document.getElementById("lb") || (a && a.tagName === "INPUT");
  }
  function refresh() { if (cfg && !editing()) keepScroll(render); }
  function leave() { leaving = true; remember(); pend.flush(); }
  // 上次沒送出去的（超過一天的就算了）
  function replay() {
    return Promise.all(saved().map(function (item) {
      if (!KINDS[item.type] || Date.now() - item.at > 86400000) return forget(item.key);
      return KINDS[item.type].send(item.id).then(function () { forget(item.key); }, function (e) { if (e.status === 404) forget(item.key); });
    }));
  }

  // ── 框架：標題、底部切換 ──
  function frame(title, content, extra) {
    var nav = h("nav", { class: "nav", "aria-label": "功能" },
      navBtn("notes", "📝", "記事"), navBtn("expense", "💰", "記一筆"), navBtn("report", "📊", "月報"), navBtn("photos", "📷", "相簿"));
    if (S.failed && S.failed.view === view) {
      var main = Array.isArray(content) ? content[content.length - 1] : content;
      main.insertBefore(failBox(S.failed.message), main.firstChild);
    }
    mount(h("div", { class: view },
      h("header", { class: "head" }, h("h1", { text: title }), h("small", { text: cfg.chatName }),
        h("button", { class: "reload", id: "reload", "data-loadoff": "1", "aria-label": "重新整理", onclick: reload, text: "↻" })),
      content, extra || null, nav));
    paintLocks(); paintLoading();
    document.body.className = (view === "expense" ? "expense" : "") + (document.body.classList.contains("kb") ? " kb" : "");
    remember();
  }
  function failBox(message) {
    return h("div", { class: "fail", role: "alert" }, h("p", { text: message }),
      h("button", { class: "btn wide", onclick: function () { load(true); }, text: "再試一次" }));
  }
  // 沒資料可以顯示時：載入中轉圈；載入失敗只留錯誤框（frame 會放上去）
  function waiting(title) {
    var failed = S.failed && S.failed.view === view;
    frame(title, h("main", null, failed ? null : h("div", { class: "spin", role: "status", "aria-label": "載入中" })));
  }
  function navBtn(v, icon, label) {
    return h("button", { "aria-current": view === v ? "page" : null, onclick: function () { go(v); } }, h("span", { text: icon }), label);
  }
  function go(v) { closeLight(); S.failed = null; view = v; S.sheet = false; sheetEl = null; S.edit = null; S.upload = null; S.editing = null; render(); load(); }
  function reload() { if (loading) return; load(true); if (view === "notes" && S.recentOpen) loadRecent(); }
  function render() { if (view === "notes") renderNotes(); else if (view === "report") renderReport(); else if (view === "photos") renderPhotos(); else renderExpense(); }

  // 月份切換很快時，舊的回應不要蓋掉新的
  var fetchSeq = 0;
  function setData(v, d) {
    if (v === "notes") S.notes = d.notes;
    else if (v === "expense") S.expenses = d;
    else if (v === "report") { S.report = d; S.rm = d.month; }
    else { S.photos = d; S.pm = d.month; }
    prune();
  }
  function fetchView() {
    var my = ++fetchSeq, v = view;
    if (v === "notes") return api("GET", "notes").then(function (d) { if (my === fetchSeq) setData(v, d); });
    var hide = pend.all().filter(function (x) { return x.type === "expense"; }).map(function (x) { return x.id; }).join(",");    // 等著刪的不算進總額
    if (v === "expense") return api("GET", "expenses?hide=" + hide).then(function (d) { if (my === fetchSeq) setData(v, d); });
    if (v === "report") return api("GET", "report?hide=" + hide + (S.rm ? "&month=" + S.rm : "")).then(function (d) { if (my === fetchSeq) setData(v, d); });
    return api("GET", "photos?hide=" + hide + (S.pm ? "&month=" + S.pm : "")).then(function (d) { if (my === fetchSeq) setData(v, d); });
  }
  function load(manual) {
    var v = view, ok = false;
    loading++; paintLoading();
    var end = function () { loading = Math.max(0, loading - 1); if (loading > 0) paintLoading(); else statusDone(ok); paintLoading(); };
    return fetchView().then(function () { if (view !== v) return; ok = true; S.failed = null; render(); if (manual) good("已更新"); })
      .catch(function (e) { loadFailed(v, e); })
      .then(end, function (e) { end(); throw e; });
  }
  function loadFailed(v, e) {
    if (ERR[e.code] || e.code === "no_login") return fatal(e);
    if (view !== v) return;
    S.failed = { view: v, message: msgOf(e), offline: e.code === "offline" };
    if (editing() || statusShown()) fail(e, null, function () { load(true); }); else keepScroll(render);
    if (!editing()) keepScroll(render);
  }
  // 網路回來、或錯誤畫面停著時自動再試
  var bootFailed = false;
  function retry() {
    if (document.hidden) return;
    if (bootFailed) { bootFailed = false; return boot(); }
    if (cfg && !stale && S.failed && S.failed.offline && !editing()) load();
  }
  window.addEventListener("online", retry);
  setInterval(retry, 15000);

  // ── 記事 ──
  function catOf(k) { return cfg.noteCategories.filter(function (c) { return c.key === k; })[0] || cfg.noteCategories[cfg.noteCategories.length - 1]; }

  function renderNotes() {
    if (!S.notes) return waiting("記事");
    var notes = S.notes || [];
    var count = function (k) { return notes.filter(function (n) { return k === "all" || n.category === k; }).length; };
    var tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "分類" },
      [{ key: "all", icon: "", name: "全部" }].concat(cfg.noteCategories).map(function (c) {
        return h("button", { class: "tab", role: "tab", "aria-selected": S.tab === c.key ? "true" : "false",
          onclick: function () { S.tab = c.key; S.editing = null; renderNotes(); } },
          (c.icon ? c.icon + " " : "") + c.name, h("small", { text: String(count(c.key)) }));
      }));
    var shown = notes.filter(function (n) { return S.tab === "all" || n.category === S.tab; });
    var body = h("main", null);
    if (!shown.length) {
      body.appendChild(h("div", { class: "empty" }, h("b", { text: "🎉" }), S.tab === "all" ? "記事是空的" : "這一類沒有記事", h("br"), "按右下角的 ＋ 新增"));
    }
    cfg.noteCategories.forEach(function (c) {
      var items = shown.filter(function (n) { return n.category === c.key; });
      if (!items.length) return;
      if (S.tab === "all") body.appendChild(h("div", { class: "cat", text: c.icon + " " + c.name }));
      items.forEach(function (n) { body.appendChild(S.editing === n.id ? editor(n) : noteRow(n)); });
    });
    body.appendChild(recentDone());
    var fab = h("button", { class: "fab", "aria-label": "新增記事", onclick: function () { S.sheet = true; renderNotes(); }, text: "＋" });
    frame("記事", [tabs, body], [fab, S.sheet ? addSheet() : null]);
    var inp = document.getElementById("add-input") || document.getElementById("edit-input");
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }

  // 牆上時間（聊天室時區）一律用 UTC 欄位讀寫，不看手機時區
  function wallValue(wall) { return new Date(wall).toISOString().slice(0, 16); }
  function dueText(wall) {
    var d = new Date(wall);
    return "⏰ " + (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + " " + String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0") + (cfg.zone ? "（" + cfg.zone + "）" : "");
  }

  // 鉛筆（編輯）按鈕：44×44 觸控範圍，進入修改的唯一入口
  function penBtn(label, off, go) {
    var svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: "M12 20h9" }));
    svg.appendChild(svgEl("path", { d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" }));
    return h("button", { class: "pen", type: "button", "aria-label": label, disabled: off, onclick: tap(function () { if (!off) go(); }) }, svg);
  }
  // 只有勾選框會完成、只有鉛筆會進入修改；點文字沒有作用（避免誤觸）
  function noteRow(n) {
    var meta = n.dueWall ? dueText(n.dueWall) : "";
    var key = "note:" + n.id, done = pend.has(key);
    return h("div", { class: "item" + (done ? " gone" : ""), "data-num": n.num },
      h("button", { class: "check", role: "checkbox", "aria-checked": done ? "true" : "false", "aria-label": "完成：" + n.text,
        onclick: tap(function () { if (pend.has(key)) unlater(key); else later("note", n.id, n.text); }) }, h("i", { text: "✓" })),
      h("div", { class: "txt" },
        h("span", { text: n.text }), meta ? h("small", { text: meta }) : null),
      n.thumb ? h("button", { class: "thumb", "aria-label": "看附圖：" + n.text, onclick: tap(function () { showNoteImage(n); }) },
        h("img", { src: n.thumb, alt: "附圖", loading: "lazy", onload: imgLoaded, onerror: imgLoaded })) : null,
      penBtn("編輯：" + n.text, done, function () { S.editing = n.id; renderNotes(); }));
  }
  // 縮圖還沒載入時外框閃動（骨架），載好或失敗就停
  function imgLoaded(e) { if (e.target.parentNode) e.target.parentNode.classList.add("ld"); }
  function showNoteImage(n) {
    openViewer({ title: n.text, src: n.full, alt: n.text + " 的附圖" });
  }

  // 提醒的選擇器：value 是 "YYYY-MM-DDTHH:mm"（聊天室時區）或 ""（沒有提醒）
  function remindPicker(initial, onChange) {
    var value = initial;
    var box = h("div", { class: "remind" });
    if (!cfg.remindEnabled) return box;
    var input = h("input", { type: "datetime-local", "aria-label": "提醒時間" });
    input.value = value;
    var quick = h("div", { class: "seg" });
    function set(v) { value = v; input.value = v; draw(); onChange(v); }
    function choices() {
      var now = cfg.nowWall + (Date.now() - cfg.loadedAt), day = Math.floor(now / 86400000) * 86400000;
      var list = [];
      if (day + 20 * 3600000 > now + 60000) list.push(["今晚 8 點", wallValue(day + 20 * 3600000)]);
      list.push(["明早 8 點", wallValue(day + 32 * 3600000)]);
      return list;
    }
    function draw() {
      quick.textContent = "";
      choices().forEach(function (c) {
        quick.appendChild(h("button", { type: "button", "aria-checked": value === c[1] ? "true" : "false", role: "radio",
          onmousedown: keepFocus, onclick: function () { set(c[1]); }, text: c[0] }));
      });
      if (value) quick.appendChild(h("button", { type: "button", onmousedown: keepFocus, onclick: function () { set(""); }, text: "✕ 不提醒" }));
    }
    input.addEventListener("change", function () { set(input.value); });
    draw();
    add(box, [h("label", { class: "f", style: "margin:0", text: "⏰ 提醒" + (cfg.zone ? "（" + cfg.zone + "）" : "") }), quick, input,
      h("div", { class: "dim", text: "時間到會用 LINE 通知聊天室，會用掉每月免費推播額度（群組按人數算）。" })]);
    return box;
  }
  // 按按鈕時不要讓輸入框失焦（手機鍵盤才不會收起來）
  function keepFocus(e) { e.preventDefault(); }

  // ── 最近完成（24 小時內），可以放回 ──
  function loadRecent() {
    return api("GET", "notes/recent").then(function (d) { S.recent = d.notes; if (view === "notes") refresh(); }).catch(oops);
  }
  function recentDone() {
    var box = h("div", { class: "recent" }, h("button", { class: "more", style: "margin-top:16px", "aria-expanded": S.recentOpen ? "true" : "false",
      text: "🕘 最近完成" + (S.recentOpen ? "（收起）" : ""),
      onclick: tap(function () { S.recentOpen = !S.recentOpen; S.recent = null; renderNotes(); if (S.recentOpen) loadRecent(); }) }));
    if (!S.recentOpen) return box;
    if (!S.recent) { box.appendChild(h("div", { class: "spin", role: "status", "aria-label": "載入中" })); return box; }
    if (!S.recent.length) box.appendChild(h("p", { class: "dim", text: "24 小時內沒有完成的記事" }));
    S.recent.forEach(function (n) {
      function restore() {
        var p = locks.run("note:restore:" + n.id, function () {
          return api("POST", "notes/restore", { id: n.id }).then(function () {
            delete gone["note:" + n.id];
            S.recent = S.recent.filter(function (x) { return x.id !== n.id; });
            good("已放回：" + n.text);
          });
        });
        if (p) p.then(function () { return load(); }, function (e) { loadRecent(); oops(e, restore); });
      }
      var btn = lockBtn("note:restore:" + n.id, "link", "放回", "放回中…", tap(restore), { "aria-label": "放回：" + n.text });
      box.appendChild(h("div", { class: "item" },
        h("div", null, h("span", { text: catOf(n.category).icon + " " + n.text }), n.who ? h("small", { text: n.who + " 完成" }) : null), btn));
    });
    return box;
  }

  function chips(list, current, onPick, label) {
    return h("div", { class: "seg", role: "radiogroup", "aria-label": label }, list.map(function (c) {
      return h("button", { type: "button", role: "radio", "aria-checked": c.key === current ? "true" : "false",
        onmousedown: keepFocus, onclick: function () { onPick(c.key); } }, (c.icon ? c.icon + " " : "") + c.name);
    }));
  }

  function editor(n) {
    var cat = n.category;
    var input = h("input", { type: "text", id: "edit-input", value: n.text, maxlength: String(cfg.maxNoteLen), "aria-label": "記事內容", enterkeyhint: "done" });
    input.value = n.text;
    var picker = h("div");
    function drawChips() { picker.textContent = ""; picker.appendChild(chips(cfg.noteCategories, cat, function (k) { cat = k; drawChips(); }, "分類")); }
    drawChips();
    var due = n.dueWall ? wallValue(n.dueWall) : "", remindAt = due;
    var remind = remindPicker(due, function (v) { remindAt = v; });
    function save() {
      var text = input.value.trim();
      if (!text) { toast("請輸入內容", null); return; }
      if (text === n.text && cat === n.category && remindAt === due) { S.editing = null; return renderNotes(); }
      var body = { text: text, category: cat };
      if (remindAt !== due) body.remindAt = remindAt || null;
      var p = locks.run("note:edit:" + n.id, function () {
        return api("PATCH", "notes/" + n.id, body).then(function (d) {
          S.notes = S.notes.map(function (x) { return x.id === n.id ? d.note : x; });
          S.editing = null; renderNotes(); good(body.remindAt ? "已設提醒" : body.remindAt === null ? "已取消提醒" : "已儲存");
        });
      });
      if (p) p.catch(function (e) { oops(e, save); });
    }
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); if (e.key === "Escape") { S.editing = null; renderNotes(); } });
    return h("div", { class: "editor" }, input, picker, remind,
      h("div", { class: "row" }, h("button", { class: "btn ghost", onclick: function () { S.editing = null; renderNotes(); }, text: "取消" }),
        lockBtn("note:edit:" + n.id, "btn", "儲存", "儲存中…", save, { style: "flex:1" })));
  }

  // 視窗不關、可以一直加；重畫整頁會讓鍵盤收起來，所以關掉時才重畫清單
  var sheetEl = null;
  function addSheet() {
    if (sheetEl) return sheetEl;
    var cat = S.tab === "all" ? "buy" : S.tab;
    var input = h("input", { type: "text", id: "add-input", maxlength: "200", placeholder: "例如：牛奶、雞蛋", "aria-label": "新記事內容", enterkeyhint: "enter", "data-lockbox": "note:add" });
    var picker = h("div", { "data-lockbox": "note:add" });
    function drawChips() { picker.textContent = ""; picker.appendChild(chips(cfg.noteCategories, cat, function (k) { cat = k; drawChips(); }, "分類")); }
    drawChips();
    var remindAt = "", remindBox = h("div", { "data-lockbox": "note:add" });
    function drawRemind() {
      remindBox.textContent = "";
      if (!cfg.remindEnabled) return;
      remindBox.appendChild(h("button", { type: "button", class: "more", style: "margin:0", onclick: function () {
        remindBox.textContent = ""; remindBox.appendChild(remindPicker("", function (v) { remindAt = v; }));
      }, text: "⏰ 加提醒" }));
    }
    drawRemind();
    var added = h("div", { class: "added", role: "status" });
    var err = h("div", { class: "err", role: "alert", style: "min-height:0;margin:0" });
    var close = function () { S.sheet = false; sheetEl = null; renderNotes(); };
    var closeBtn = h("button", { class: "btn ghost", onclick: close, text: "取消" });
    var names = [];
    function save() {
      input.focus();
      err.textContent = "";
      var texts = input.value.split("、").map(function (t) { return t.trim(); }).filter(Boolean);
      if (!texts.length) return;
      var long = texts.filter(function (t) { return t.length > cfg.maxNoteLen; })[0];
      if (long) { err.textContent = "「" + long.slice(0, 10) + "…」太長了，每筆最多 " + cfg.maxNoteLen + " 字"; return; }
      var sent = input.value;
      var payload = { category: cat, text: sent, split: true, remindAt: remindAt || undefined };
      payload.rid = rids.get("note:add", JSON.stringify(payload));       // 逾時後再試同一份內容：伺服器不會多建一筆
      var p = locks.run("note:add", function () { return api("POST", "notes", payload).then(function (d) { rids.done("note:add"); return d; }); });
      if (!p) return;
      p.then(function (d) {
        S.notes = (S.notes || []).concat(d.notes);
        if (input.value === sent) input.value = "";
        names = names.concat(d.notes.map(function (x) { return x.text; }));
        added.textContent = "✓ 已記下：" + names.join("、");
        good(d.notes.length > 1 ? "已新增 " + d.notes.length + " 筆" : "已記下");
        closeBtn.textContent = "完成";
        remindAt = ""; drawRemind();
        if (!S.sheet) refresh();       // 回應回來前視窗已經關了
      }, function (e) { if (ERR[e.code] || e.code === "no_login") return fatal(e); fail(e, "新增失敗，請再試一次", save); });
    }
    input.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) save(); });
    sheetEl = h("div", { class: "sheet", onclick: function (e) { if (e.target === sheetEl) close(); } },
      h("div", { role: "dialog", "aria-modal": "true", "aria-label": "新增記事" }, h("h2", { text: "新增記事" }), input,
        h("div", { class: "dim", text: "用「、」隔開可以一次加好幾筆" }), added, err, picker, remindBox,
        h("div", { class: "row" }, closeBtn, lockBtn("note:add", "btn", "加入", "加入中…", save, { style: "flex:1", onmousedown: keepFocus }))));
    return sheetEl;
  }

  // ── 記帳 ──
  var F = { amount: "", currency: null, title: "", category: "", date: "", photo: null, photoUrl: "", expId: null };
  function clearPhoto() { if (F.photoUrl) URL.revokeObjectURL(F.photoUrl); F.photo = null; F.photoUrl = ""; }

  function renderExpense() {
    if (F.currency === null) F.currency = cfg.defaultCurrency;
    if (!F.date) F.date = cfg.today;
    var symbol = F.currency || "$";

    var err = h("div", { class: "err", role: "alert" });
    var amount = h("input", { type: "text", inputmode: "decimal", pattern: "[0-9]*[.]?[0-9]*", autocomplete: "off", id: "amount", placeholder: "0", "aria-label": "金額", enterkeyhint: "next" });
    amount.value = F.amount;
    amount.addEventListener("input", function () {
      var v = amount.value.replace(/[^0-9.]/g, "").replace(/^(\d*\.?\d*).*$/, "$1");
      var m = v.match(/^(\d*)(\.(\d{0,2}))?/); v = m[1] + (m[2] !== undefined ? "." + (m[3] || "") : "");
      amount.value = v; F.amount = v;
    });
    var title = h("input", { type: "text", id: "title", maxlength: String(cfg.maxTitleLen), placeholder: "例如：woolworths 牛奶、吐司", "aria-label": "內容", enterkeyhint: "done" });
    title.value = F.title;
    title.addEventListener("input", function () { F.title = title.value; });
    var date = h("input", { type: "date", id: "date", max: cfg.today, "aria-label": "日期" });
    date.value = F.date;
    date.addEventListener("change", function () { F.date = date.value || cfg.today; });

    var curSeg = h("div", { class: "seg curline", role: "radiogroup", "aria-label": "幣別" }, cfg.currencies.map(function (c) {
      return h("button", { type: "button", role: "radio", "aria-checked": c.code === F.currency ? "true" : "false",
        onclick: function () { F.currency = c.code; renderExpense(); document.getElementById("amount").focus(); } }, c.label);
    }));
    var cats = [{ key: "", icon: "✨", name: "自動" }].concat(cfg.expenseCategories);
    var catSeg = chips(cats, F.category, function (k) { F.category = k; renderExpense(); }, "分類");
    catSeg.className = "catgrid seg";

    // 收據照片：拍照或從相簿選一張，縮小後存到「那一天」的相簿（跟聊天室傳的照片同一個地方、同一個容量上限）
    var pick = h("input", { type: "file", accept: "image/*", id: "receipt", "aria-label": "拍照或選收據照片", style: "display:none" });
    pick.addEventListener("change", function () {
      var f = pick.files && pick.files[0];
      if (!f) return;
      clearPhoto(); F.photo = f; F.photoUrl = URL.createObjectURL(f);
      renderExpense();
    });
    var photoBox = F.photo
      ? h("div", { class: "pvbox" },
          h("img", { src: F.photoUrl, alt: "收據照片預覽" }),
          h("button", { type: "button", class: "btn ghost", "data-lock": "expense:add", "aria-label": "移除照片", onclick: function () { clearPhoto(); renderExpense(); }, text: "✕ 移除照片" }))
      : h("button", { type: "button", class: "btn ghost wide", "data-lock": "expense:add", onclick: function () { pick.click(); }, text: "📷 拍照／選照片" });

    var btn = lockBtn("expense:add", "btn wide", "記下來", "記錄中…", save, { id: "save", onmousedown: keepFocus });
    function save() {
      err.textContent = "";
      var photoOnly = !F.amount && F.photo && !F.expId;       // 沒有金額、只有照片：只存照片到那一天
      if (!F.expId && !photoOnly) {
        if (!F.amount || !(parseFloat(F.amount) > 0)) { err.textContent = F.photo ? "請輸入金額" : "請輸入金額，或附一張照片"; amount.focus(); return; }
        if (!F.title.trim() && !F.category) { err.textContent = "請輸入內容，或選一個分類"; title.focus(); return; }
      }
      var payload = { amount: F.amount, currency: F.currency, title: F.title, category: F.category || null, date: F.date };
      payload.rid = rids.get("expense:add", JSON.stringify(payload));      // 連點、逾時後再試：同一份內容只會記一筆
      var day = F.date, photo = F.photo, caption = F.title.trim(), line = "", expId = F.expId;
      var p = locks.run("expense:add", function () {
        var step = photoOnly || expId ? Promise.resolve(null) : api("POST", "expenses", payload).then(function (d) { rids.done("expense:add"); F.expId = expId = d.id; line = d.line; return d; });
        return step.then(function (d) {
          if (!photo) return d;
          var rk = "photo:exp|" + photo.name + "|" + photo.size + "|" + photo.lastModified;
          return prepareUpload(photo).then(function (fd) {
            if (caption) fd.append("caption", caption);
            return api("POST", "photos?day=" + encodeURIComponent(day) + "&rid=" + rids.get(rk, day), fd);
          }).then(function () { rids.done(rk); return d; });
        });
      });
      if (!p) return;
      p.then(function (d) {
        var undo = d ? { label: "撤銷", run: function () { undoExpense(d.id); } } : null;
        clearPhoto(); F.amount = ""; F.title = ""; F.category = ""; F.date = cfg.today; F.expId = null;
        good(d ? d.line + (photo ? " 📷" : "") : "已存照片到 " + dayText(day), undo);
        S.photos = null;
        return load();
      }, function (e) {
        err.textContent = "";
        // 花費已經記好、只有照片沒上傳成功：再試一次只會補傳照片，不會多記一筆
        oops(e, save);
      });
    }
    title.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); });

    var form = h("main", null,
      h("div", { "data-lockbox": "expense:add" },
        h("label", { class: "f", for: "amount", text: "金額" }), h("div", { class: "amount" }, h("span", { text: symbol }), amount),
        h("label", { class: "f", text: "幣別" }), curSeg,
        h("label", { class: "f", for: "title", text: "內容" }), title,
        h("label", { class: "f", text: "分類（沒選會依內容自動分類）" }), catSeg,
        h("label", { class: "f", for: "date", text: "日期" }), date,
        h("label", { class: "f", text: "收據照片（選填，會存到那一天的相簿）" }), pick, photoBox),
      recent());
    frame("記一筆", form, h("div", { class: "savebar" }, h("div", null, err, btn)));
  }

  function undoExpense(id) {
    var p = locks.run("expense:undo:" + id, function () { toast("撤銷中…", null); return api("DELETE", "expenses/" + id + "?undo=1"); });
    if (p) p.then(function () { good("已撤銷"); return load(); }, function (e) { oops(e, function () { undoExpense(id); }); });
  }

  function recent() {
    var d = S.expenses;
    var box = h("div");
    if (!d || !d.expenses.length) return box;
    box.appendChild(h("div", { class: "sum" }, h("span", { text: "本月" }), h("b", { text: d.month || "—" }), h("small", { text: d.monthCount + " 筆" })));
    box.appendChild(h("div", { class: "cat", text: "最近記的" }));
    d.expenses.forEach(function (x) {
      var cat = cfg.expenseCategories.filter(function (c) { return c.key === x.category; })[0] || cfg.expenseCategories[cfg.expenseCategories.length - 1];
      var parts = x.date.split("-");
      var del = h("button", { class: "del", "aria-label": "刪除 " + x.title, text: "✕" });
      var armed = false, timer = null;
      del.addEventListener("click", tap(function () {
        if (!armed) { armed = true; del.className = "del sure"; del.textContent = "確定刪除"; timer = setTimeout(function () { armed = false; del.className = "del"; del.textContent = "✕"; }, 3000); return; }
        clearTimeout(timer);
        later("expense", x.id, x.title);
      }));
      if (pend.has("expense:" + x.id)) del.disabled = true;
      box.appendChild(h("div", { class: "exp" + (pend.has("expense:" + x.id) ? " gone" : "") },
        h("div", { class: "m" }, h("span", { text: cat.icon + " " + x.title }), h("small", { text: (x.today ? "今天" : Number(parts[1]) + "/" + Number(parts[2])) + "｜" + x.who })),
        h("b", { text: x.money }), del));
    });
    return box;
  }

  // ── 月報 ──
  var CAT_COLOR = { food: "#06a35a", kids: "#3b82c4", daily: "#e0a020", transport: "#d45a7a", medical: "#8a6fd0", other: "#8a9892" };
  var WEEK = "日一二三四五六";
  var SVGNS = "http://www.w3.org/2000/svg";
  var ENTRY_PAGE = 30;
  function svgEl(tag, attrs) {
    var el = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }
  function pad2(n) { return String(n).padStart(2, "0"); }
  function md(day) { var p = day.split("-"); return Number(p[1]) + "/" + Number(p[2]); }
  function dayText(day) { return md(day) + "（" + WEEK.charAt(new Date(day + "T00:00:00Z").getUTCDay()) + "）"; }
  function monthText(m) { var p = m.split("-"); return p[0] + " 年 " + Number(p[1]) + " 月"; }
  function shiftMonth(m, delta) { var p = m.split("-"); var t = Number(p[0]) * 12 + Number(p[1]) - 1 + delta; return Math.floor(t / 12) + "-" + pad2(t % 12 + 1); }
  function daysIn(m) { var p = m.split("-"); return new Date(Date.UTC(Number(p[0]), Number(p[1]), 0)).getUTCDate(); }
  function colorOf(k) { return CAT_COLOR[k] || CAT_COLOR.other; }
  function keepScroll(fn) { var y = window.scrollY; fn(); window.scrollTo(0, y); }

  function monthBar(month, earliest, onPick) {
    var cur = cfg.today.slice(0, 7);
    return h("div", { class: "mbar" },
      h("button", { class: "mnav", "data-loadoff": "1", "data-edge": month <= earliest ? "1" : null, "aria-label": "上個月", disabled: month <= earliest, onclick: function () { onPick(shiftMonth(month, -1)); }, text: "‹" }),
      h("b", { text: monthText(month), "aria-live": "polite" }),
      h("button", { class: "mnav", "data-loadoff": "1", "data-edge": month >= cur ? "1" : null, "aria-label": "下個月", disabled: month >= cur, onclick: function () { onPick(shiftMonth(month, 1)); }, text: "›" }));
  }

  function renderReport() {
    var d = S.report;
    if (!d) return waiting("花費月報");
    var main = h("main", null, monthBar(d.month, d.earliest, function (m) { S.failed = null; S.rm = m; S.report = null; R.day = null; R.more = false; render(); load(); }));
    if (!d.currencies.length) {
      main.appendChild(h("div", { class: "empty" }, h("b", { text: "🧾" }), "這個月還沒有花費", h("br"), "到「記一筆」記下第一筆吧"));
      d.entries.forEach(function (x) { main.appendChild(entryRow(x)); });    // 全部都在等著刪：劃掉的列留著
      return frame("花費月報", main);
    }
    var whole = d.currencies.filter(function (c) { return c.currency === R.cur; })[0] || d.currencies[0];
    R.cur = whole.currency;
    // 只看選到的分類（可複選）：資料都已經在手機上，不用再問伺服器；每種幣別各自篩
    var narrow = function (c) { return R.cats.length ? filterGroup(c, d.entries, R.cats, function (x) { return pend.has("expense:" + x.id); }) : c; };
    var g = narrow(whole), picked = R.cats.map(expCatOf);
    var names = picked.map(function (c) { return c.icon + " " + c.name; }).join("、");
    var only = !picked.length ? "" : "・" + (picked.length > 2 ? "已選 " + picked.length + " 類" : names);     // 標題放不下太多，完整的列在最上面
    var what = !picked.length ? "" : picked.length > 1 ? "所選分類的" : picked[0].name;

    // 幣別不相加：每種幣別各自統計，這裡切換
    if (d.currencies.length > 1) {
      main.appendChild(h("div", { class: "curs", role: "radiogroup", "aria-label": "幣別" }, d.currencies.map(function (c) {
        return h("button", { type: "button", role: "radio", "aria-checked": c.currency === g.currency ? "true" : "false",
          onclick: function () { R.cur = c.currency; R.day = null; keepScroll(renderReport); } }, c.label + " " + c.money);
      })));
    }
    var others = d.currencies.filter(function (c) { return c !== whole; }).map(narrow).filter(function (c) { return c.count; }).map(function (c) { return c.money; });
    main.appendChild(h("div", { class: "box" }, h("h3", { text: "這個月" + (d.currencies.length > 1 ? "（" + g.label + "）" : "") + (names ? "・" + names : "") }),
      h("div", { class: "big", text: g.money }),
      h("div", { class: "dim", text: g.count + " 筆" + (others.length ? "　另有 " + others.join("、") : "") })));

    main.appendChild(h("div", { class: "box" }, h("h3", { text: "分類（點了只看它，可以複選）" }), categoryChart(whole, g)));
    main.appendChild(h("div", { class: "box" }, h("h3", { text: "每天" + only }), dayChart(g, d)));
    if (g.people.length) {
      var top = g.people[0].cents || 1;
      main.appendChild(h("div", { class: "box" }, h("h3", { text: "👤 每個人" + only }), g.people.map(function (p) {
        return h("div", { class: "person" }, h("div", null, h("span", { text: p.name }), h("b", { text: p.money })),
          h("i", { style: "width:" + Math.max(1, Math.round(100 * p.cents / top)) + "%", "aria-hidden": "true" }));
      })));
    }

    var list = d.entries.filter(function (x) { return (!R.day || x.date === R.day) && (!R.cats.length || R.cats.indexOf(x.category) >= 0); });
    if (R.day) {
      var n = d.photoDays[R.day] || 0;
      var kept = list.filter(function (x) { return !pend.has("expense:" + x.id); }).length;
      main.appendChild(h("div", { class: "box daybox" }, h("h3", { text: dayText(R.day) }),
        h("div", { text: kept ? kept + " 筆" + what + "花費" : "這天沒有" + what + "花費" }),
        h("div", { class: "row" }, h("span", { text: "📷 " + (n ? n + " 張照片／單據" : "這天沒有照片") }),
          n ? h("button", { class: "link", onclick: function () { openPhotos(R.day); }, text: "看照片 ›" }) : null),
        h("button", { class: "btn ghost wide", onclick: function () { R.day = null; keepScroll(renderReport); }, text: "看整個月" })));
    }
    main.appendChild(h("div", { class: "cat", text: R.day ? dayText(R.day) + " 的花費" + only : "明細" + only + "（按 ✎ 可以修改）" }));
    list.slice(0, R.more ? list.length : ENTRY_PAGE).forEach(function (x) { main.appendChild(entryRow(x)); });
    if (!R.more && list.length > ENTRY_PAGE) {
      main.appendChild(h("button", { class: "more", onclick: function () { R.more = true; keepScroll(renderReport); }, text: "顯示其餘 " + (list.length - ENTRY_PAGE) + " 筆" }));
    }
    if (what && !list.length && !R.day) main.appendChild(h("p", { class: "dim", text: "沒有" + what + "花費。" }));
    if (d.truncated && what) main.appendChild(h("p", { class: "dim", text: "明細只有這個月最近 " + d.entries.length + " 筆，每天、每個人也只算到這些；上面的" + what + "總額是整個月。" }));
    else if (d.truncated && !R.day) main.appendChild(h("p", { class: "dim", text: "明細只列出最近 " + d.entries.length + " 筆；上面的統計是整個月。" }));
    frame("花費月報", main, S.edit ? expenseSheet(S.edit) : null);
  }

  function expCatOf(k) { return cfg.expenseCategories.filter(function (c) { return c.key === k; })[0] || cfg.expenseCategories[cfg.expenseCategories.length - 1]; }

  // 圓環一直是整個月（沒選到的變淡）；圖例每一列是按鈕：點一下選、再點一下取消，可以同時選好幾個；「全部」一次清掉
  function categoryChart(g, shown) {
    var C = 2 * Math.PI * 44, acc = 0;
    var svg = svgEl("svg", { viewBox: "0 0 120 120", role: "img", "aria-label": "分類比例" });
    svg.appendChild(svgEl("circle", { cx: 60, cy: 60, r: 44, fill: "none", "stroke-width": 22, style: "stroke:var(--line)" }));
    g.categories.forEach(function (c) {
      var len = C * c.cents / g.cents;
      svg.appendChild(svgEl("circle", { cx: 60, cy: 60, r: 44, fill: "none", "stroke-width": 22, stroke: colorOf(c.key), opacity: R.cats.length && R.cats.indexOf(c.key) < 0 ? 0.2 : 1,
        "stroke-dasharray": len.toFixed(2) + " " + (C - len).toFixed(2), "stroke-dashoffset": (-acc).toFixed(2), transform: "rotate(-90 60 60)" }));
      acc += len;
    });
    var t = svgEl("text", { x: 60, y: 65, "text-anchor": "middle", style: "fill:var(--fg);font-size:15px;font-weight:700" });
    t.textContent = shown.count + " 筆";
    svg.appendChild(t);
    function pick(key) {
      // 照設定的分類順序排，標題的順序才不會跟著點的先後變
      R.cats = key ? cfg.expenseCategories.map(function (c) { return c.key; }).filter(function (k) { return (k === key) !== (R.cats.indexOf(k) >= 0); }) : [];
      R.more = false;
      keepScroll(renderReport);
      var again = document.querySelector('[data-cat="' + (key || "") + '"]'); if (again) again.focus({ preventScroll: true });
    }
    function row(key, name, small, money) {
      var on = key ? R.cats.indexOf(key) >= 0 : !R.cats.length;
      return h("button", { type: "button", "data-cat": key || "", "aria-pressed": on ? "true" : "false", onclick: function () { pick(key); } },
        h("i", { class: key ? null : "all", style: key ? "--dot:" + colorOf(key) : null, "aria-hidden": "true", text: "✓" }), h("span", null, name, small ? h("small", { text: " " + small }) : null), h("b", { text: money }));
    }
    var legend = h("div", { class: "legend", role: "group", "aria-label": "只看選到的分類，可以複選" },
      row(null, "全部", "", g.money));
    var list = g.categories;
    // 換了月份或幣別後這個分類剛好沒有花費：還是列出來，看得到現在選的是什麼
    R.cats.forEach(function (k) {
      if (!list.some(function (c) { return c.key === k; })) list = list.concat([{ key: k, cents: 0, money: filterGroup(g, [], [k]).money }]);
    });
    list.forEach(function (c) {
      var cat = expCatOf(c.key);
      legend.appendChild(row(c.key, cat.icon + " " + cat.name, Math.round(1000 * c.cents / g.cents) / 10 + "%", c.money));
    });
    return h("div", { class: "donut" }, svg, legend);
  }

  // 每天的長條圖：整張圖是一個點擊區，依手指位置換算成哪一天（長條很細，比較好點）
  function dayChart(g, d) {
    var n = daysIn(d.month), max = 0, by = {};
    g.days.forEach(function (x) { by[x.day] = x; if (x.cents > max) max = x.cents; });
    var svg = svgEl("svg", { viewBox: "0 0 " + n * 10 + " 70", preserveAspectRatio: "none", "aria-hidden": "true" });
    for (var i = 1; i <= n; i++) {
      var day = d.month + "-" + pad2(i), x = by[day], sel = R.day === day;
      if (sel) svg.appendChild(svgEl("rect", { x: (i - 1) * 10, y: 0, width: 10, height: 70, style: "fill:var(--accent-soft)" }));
      if (x) {
        var hgt = Math.max(3, 66 * x.cents / max);
        svg.appendChild(svgEl("rect", { x: (i - 1) * 10 + 1.5, y: 68 - hgt, width: 7, height: hgt, style: "fill:" + (sel ? "var(--accent)" : "#3b82c4") }));
      }
    }
    svg.appendChild(svgEl("line", { x1: 0, y1: 68.5, x2: n * 10, y2: 68.5, style: "stroke:var(--line)", "stroke-width": 1, "vector-effect": "non-scaling-stroke" }));
    function pick(i) { i = Math.max(1, Math.min(n, i)); var day = d.month + "-" + pad2(i); R.day = R.day === day ? null : day; keepScroll(renderReport); }
    var box = h("div", { class: "chart", tabindex: "0", role: "group", "aria-label": "每天花費長條圖，點選一天看明細，可用左右鍵切換" }, svg);
    box.addEventListener("click", function (e) {
      var r = box.getBoundingClientRect();
      pick(Math.floor((e.clientX - r.left) / r.width * n) + 1);
    });
    box.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      var cur = R.day ? Number(R.day.slice(8)) : (e.key === "ArrowLeft" ? n + 1 : 0);
      R.day = d.month + "-" + pad2(Math.max(1, Math.min(n, cur + (e.key === "ArrowLeft" ? -1 : 1))));
      keepScroll(renderReport);
      var again = document.querySelector(".chart"); if (again) again.focus();
    });
    var sel = R.day && by[R.day];
    var readout = R.day
      ? dayText(R.day) + "　" + (sel ? sel.money + "（" + sel.count + " 筆）" : "沒有花費（" + g.label + "）")
      : "點長條看那天的明細";
    return h("div", null, box,
      h("div", { class: "axis" }, h("span", { text: "1" }), h("span", { text: String(Math.ceil(n / 2)) }), h("span", { text: String(n) })),
      h("div", { class: "readout dim", text: readout }));
  }

  function entryRow(x) {
    var cat = cfg.expenseCategories.filter(function (c) { return c.key === x.category; })[0] || cfg.expenseCategories[cfg.expenseCategories.length - 1];
    var off = pend.has("expense:" + x.id);
    return h("div", { class: "exp" + (off ? " gone" : "") },
      h("div", { class: "m" }, h("span", { text: cat.icon + " " + x.title }), h("small", { text: md(x.date) + "｜" + x.who })),
      h("b", { text: x.money }),
      penBtn("編輯：" + x.title, off, function () { S.edit = x; renderReport(); }));
  }

  function centsText(c) { return (c / 100).toFixed(2).replace(/0+$/, "").replace(/\.$/, ""); }

  function expenseSheet(x) {
    var f = { amount: centsText(x.cents), currency: x.currency, title: x.title, category: x.category, date: x.date };
    var err = h("div", { class: "err", role: "alert" });
    var amount = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", "aria-label": "金額", enterkeyhint: "next" });
    amount.value = f.amount;
    amount.addEventListener("input", function () {
      var v = amount.value.replace(/[^0-9.]/g, ""), m = v.match(/^(\d*)(\.(\d{0,2}))?/);
      v = m[1] + (m[2] !== undefined ? "." + (m[3] || "") : ""); amount.value = v; f.amount = v;
    });
    var title = h("input", { type: "text", maxlength: String(cfg.maxTitleLen), "aria-label": "內容", enterkeyhint: "done" });
    title.value = f.title;
    title.addEventListener("input", function () { f.title = title.value; });
    var date = h("input", { type: "date", max: cfg.today, "aria-label": "日期" });
    date.value = f.date;
    date.addEventListener("change", function () { f.date = date.value || x.date; });
    var curs = cfg.currencies.map(function (c) { return { key: c.code, name: c.label }; });
    if (!curs.some(function (c) { return c.key === x.currency; })) curs.push({ key: x.currency, name: x.currency });
    var curBox = h("div"), catBox = h("div");
    function draw() {
      curBox.textContent = ""; curBox.appendChild(chips(curs, f.currency, function (k) { f.currency = k; draw(); }, "幣別"));
      catBox.textContent = ""; catBox.appendChild(chips(cfg.expenseCategories, f.category, function (k) { f.category = k; draw(); }, "分類"));
    }
    draw();
    var close = function () { S.edit = null; renderReport(); };
    var lockKey = "expense:edit:" + x.id;
    function save() {
      err.textContent = "";
      if (!f.amount || !(parseFloat(f.amount) > 0)) { err.textContent = "請輸入金額"; amount.focus(); return; }
      if (!f.title.trim()) { err.textContent = "請輸入內容"; title.focus(); return; }
      var body = {};
      if (Math.round(parseFloat(f.amount) * 100) !== x.cents) body.amount = f.amount;
      if (f.title.trim() !== x.title) body.title = f.title;
      if (f.category !== x.category) body.category = f.category;
      if (f.date !== x.date) body.date = f.date;
      if (f.currency !== x.currency) body.currency = f.currency;
      if (!Object.keys(body).length) return close();
      var p = locks.run(lockKey, function () { return api("PATCH", "expenses/" + x.id, body).then(function () { S.edit = null; good("已儲存"); }); });
      if (p) p.then(function () { return load(); }, function (e) { err.textContent = ""; oops(e, save); });
    }
    function del() {
      if (locks.busy(lockKey)) return;
      S.edit = null;
      later("expense", x.id, x.title);
    }
    var el = h("div", { class: "sheet", onclick: function (e) { if (e.target === el) close(); } },
      h("div", { role: "dialog", "aria-modal": "true", "aria-label": "修改花費 #" + x.num },
        h("h2", { text: "修改花費 #" + x.num }),
        h("label", { class: "f", text: "金額" }), amount,
        h("label", { class: "f", text: "幣別" }), curBox,
        h("label", { class: "f", text: "內容" }), title,
        h("label", { class: "f", text: "分類" }), catBox,
        h("label", { class: "f", text: "日期" }), date,
        err,
        h("div", { class: "row" }, h("button", { class: "btn danger", "data-lock": lockKey, onclick: del, text: "🗑 刪除" }), h("button", { class: "btn ghost", onclick: close, text: "取消" }),
          lockBtn(lockKey, "btn", "儲存", "儲存中…", save, { style: "flex:1" }))));
    return el;
  }

  function openPhotos(day) { S.pm = day.slice(0, 7); S.photos = null; S.scrollDay = day; view = "photos"; render(); load(); }

  // ── 相簿 ──
  function renderPhotos() {
    var d = S.photos;
    if (!d) return waiting("照片／收據");
    var main = h("main", null, monthBar(d.month, d.earliest, function (m) { S.failed = null; S.pm = m; S.photos = null; render(); load(); }));
    if (!cfg.photosEnabled) main.appendChild(h("p", { class: "dim", text: "照片功能還沒設定好（管理者需要設定 IMAGES）。" }));
    if (d.invitedLeft != null) main.appendChild(h("p", { class: "dim", text: "這個聊天室今天還能存 " + d.invitedLeft + " 張（每天 " + d.invitedLimit + " 張）" }));
    if (!d.days.length) {
      main.appendChild(h("div", { class: "empty" }, h("b", { text: "📷" }), "這個月沒有照片", h("br"), "按右下角的 ＋ 加照片"));
    }
    d.days.forEach(function (day) {
      main.appendChild(h("div", { class: "dayhead", id: "day-" + day.day },
        h("b", { text: dayText(day.day) }),
        h("small", { text: day.photos.length + " 張" + (day.spend ? " · 花費 " + day.spend : "") }),
        h("button", { "aria-label": "加照片到 " + dayText(day.day), onclick: function () { S.upload = day.day; renderPhotos(); }, text: "＋" })));
      main.appendChild(h("div", { class: "grid3" }, day.photos.map(function (p) {
        return h("button", { class: "ph" + (pend.has("photo:" + p.id) ? " gone" : ""), "aria-label": "第 " + p.seq + " 張" + (p.caption ? "：" + p.caption : ""), onclick: tap(function () { if (!pend.has("photo:" + p.id)) showLight(p.day, p.seq); }) },
          h("img", { src: p.thumb, alt: p.caption || ("第 " + p.seq + " 張"), loading: "lazy", onload: imgLoaded, onerror: imgLoaded }),
          h("span", { text: "#" + p.seq }),
          h("em", { class: p.caption ? "" : "none", text: p.caption || "＋ 加備註" }));
      })));
    });
    var fab = h("button", { class: "fab", "aria-label": "加照片", onclick: function () { S.upload = S.upload || cfg.today; renderPhotos(); }, text: "＋" });
    frame("照片／收據", main, [fab, S.upload ? uploadSheet(S.upload) : null]);
    if (S.scrollDay) { var t = document.getElementById("day-" + S.scrollDay); S.scrollDay = null; if (t) t.scrollIntoView(); }
  }

  function flatPhotos() { var out = []; ((S.photos && S.photos.days) || []).forEach(function (d) { d.photos.forEach(function (p) { out.push(p); }); }); return out; }

  function closeLight() {
    var old = document.getElementById("lb");
    if (old) old.remove();
    document.body.style.overflow = "";
  }
  // 大圖：看、改備註、刪除（刪除要在畫面上再按一次確認，不用瀏覽器的對話框）
  function showLight(day, seq) {
    closeLight();
    var flat = flatPhotos(), idx = -1;
    flat.forEach(function (p, i) { if (p.day === day && p.seq === seq) idx = i; });
    if (idx < 0) return;
    var p = flat[idx];
    var input = h("input", { type: "text", maxlength: String(cfg.maxCaptionLen), placeholder: "備註（例如：超市收據）", "aria-label": "備註", enterkeyhint: "done" });
    input.value = p.caption;
    var info = h("div", { class: "lb-info" });
    function drawInfo(confirming) {
      info.textContent = "";
      info.appendChild(h("p", null, p.who + " ", h("small", { text: "· 共 " + flat.length + " 張中的第 " + (idx + 1) + " 張" })));
      if (confirming) {
        info.appendChild(h("p", { role: "alert", text: "刪除這張照片？5 秒內可以按「復原」，之後就找不回來了。" }));
        info.appendChild(h("div", { class: "row" }, h("button", { class: "btn ghost", style: "flex:1", onclick: function () { drawInfo(false); }, text: "取消" }),
          h("button", { class: "btn dangerfill", style: "flex:1", onclick: remove, text: "確定刪除" })));
        return;
      }
      info.appendChild(h("div", { class: "row" }, input, lockBtn("photo:caption:" + p.id, "btn", "儲存", "儲存中…", saveCaption)));
      paintLocks();
      info.appendChild(h("button", { class: "btn danger", onclick: function () { drawInfo(true); }, text: "🗑 刪除這張" }));
    }
    function saveCaption() {
      var text = input.value.trim();
      if (text === p.caption) return toast("沒有變更", null);
      (function send() {
        var q = locks.run("photo:caption:" + p.id, function () {
          return api("PATCH", "photos/" + p.id, { caption: text }).then(function (r) {
            p.caption = r.photo.caption; good(text ? "已存備註" : "已清除備註"); keepScroll(renderPhotos);
          });
        });
        if (q) q.catch(function (e) { closeLight(); oops(e, send); });
      })();
    }
    function remove() {
      closeLight();
      later("photo", p.id, dayText(p.day) + " 第 " + p.seq + " 張");
    }
    function nav(delta) { var q = flat[idx + delta]; if (q) showLight(q.day, q.seq); }
    drawInfo(false);
    openViewer({ title: dayText(p.day) + " 第 " + p.seq + " 張", src: p.full, alt: p.caption || ("第 " + p.seq + " 張"), info: info, nav: nav,
      first: idx <= 0, last: idx >= flat.length - 1 });
  }
  // o: title, src, alt；相簿另外有 info（下方面板）、nav(delta)、first、last
  function openViewer(o) {
    closeLight();
    var spin = h("div", { class: "spin lbspin", role: "status", "aria-label": "載入中" });
    var el = h("div", { class: "lb", id: "lb", role: "dialog", "aria-modal": "true", "aria-label": "照片" },
      h("div", { class: "lb-top" }, h("button", { "aria-label": "關閉", onclick: function () { closeLight(); refresh(); }, text: "✕" }),
        h("span", { text: o.title }), h("span", { style: "flex:0 0 48px" })),
      h("div", { class: "lb-img" }, spin, h("img", { src: o.src, alt: o.alt, onload: function () { spin.remove(); }, onerror: function () { spin.remove(); } }),
        o.nav ? [h("button", { class: "lb-nav", style: "left:6px", "aria-label": "上一張", disabled: o.first, onclick: function () { o.nav(-1); }, text: "‹" }),
          h("button", { class: "lb-nav", style: "right:6px", "aria-label": "下一張", disabled: o.last, onclick: function () { o.nav(1); }, text: "›" })] : null),
      o.info || null);
    document.body.appendChild(el);
    document.body.style.overflow = "hidden";
    paintLocks();
  }

  // 圖片縮到比較小再上傳（手機照片動輒好幾 MB）：大圖最長邊 1600、縮圖 360
  function shrink(file, max, quality) {
    return new Promise(function (ok, no) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        var cx = c.getContext("2d"); cx.fillStyle = "#fff"; cx.fillRect(0, 0, c.width, c.height); cx.drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(function (b) { if (b) ok(b); else no(new Error("轉檔失敗")); }, "image/jpeg", quality);
      };
      img.onerror = function () { URL.revokeObjectURL(url); no(new Error("無法讀取這張圖片")); };
      img.src = url;
    });
  }
  function prepareUpload(file) {
    var fd = new FormData();
    return shrink(file, 1600, 0.85).then(function (big) {
      fd.append("image", big, "photo.jpg");
      return shrink(file, 360, 0.7).then(function (t) { fd.append("thumb", t, "thumb.jpg"); }, function () {});
    }).then(function () { return fd; }, function (e) {
      // 瀏覽器讀不了（例如 HEIC）：常見格式而且不超過上限就直接傳原檔
      if (/^image\/(jpeg|png|gif|webp)$/.test(file.type) && file.size <= cfg.maxImageBytes) { fd = new FormData(); fd.append("image", file, file.name || "photo"); return fd; }
      throw new Error("這張圖片的格式不支援，請改選 JPG 或 PNG");
    });
  }

  function uploadSheet(day0) {
    var day = day0, files = [], stale = false, KEY = "photo:upload";
    var err = h("div", { class: "err", role: "alert" });
    var info = h("div", { class: "dim", text: "還沒選照片" });
    var file = h("input", { type: "file", accept: "image/*", multiple: true, "aria-label": "選照片" });
    var date = h("input", { type: "date", max: cfg.today, "aria-label": "存到哪一天" });
    date.value = day;
    date.addEventListener("change", function () { day = date.value || day; });
    var go = lockBtn(KEY, "btn", "上傳", "上傳中…", start, { style: "flex:1" });
    var cancel = h("button", { class: "btn ghost", "data-lock": KEY, onclick: close, text: "取消" });
    function close() {
      if (locks.busy(KEY)) return;
      S.upload = null;
      if (stale) { S.photos = null; render(); load(); } else renderPhotos();
    }
    file.addEventListener("change", function () {
      files = Array.prototype.slice.call(file.files || []);
      info.textContent = files.length ? "已選 " + files.length + " 張" : "還沒選照片";
    });
    function start() {
      err.textContent = "";
      if (!files.length) { err.textContent = "請先選照片"; return; }
      if (!day) { err.textContent = "請選日期"; return; }
      var i = 0, ok = 0;
      // 每張照片各用一個請求代號：逾時後再試，伺服器已經收到的那張不會再存一次
      var p = locks.run(KEY, function () {
        return new Promise(function (resolve, reject) {
          (function next() {
            if (i >= files.length) return resolve();
            info.textContent = "上傳中 " + (i + 1) + "／" + files.length + "…";
            var f = files[i], rk = "photo:" + f.name + "|" + f.size + "|" + f.lastModified;
            prepareUpload(f).then(function (fd) { return api("POST", "photos?day=" + encodeURIComponent(day) + "&rid=" + rids.get(rk, day), fd); })
              .then(function () { rids.done(rk); ok++; i++; next(); }).catch(reject);
          })();
        });
      });
      if (!p) return;
      p.then(function () { done(null); }, done);
      function done(e) {
        if (ok) { S.pm = day.slice(0, 7); }
        if (!e) { S.upload = null; S.scrollDay = day; S.photos = null; render(); load().then(function () { toast("已加入 " + ok + " 張照片", null); }); return; }
        files = files.slice(i); info.textContent = files.length ? "還有 " + files.length + " 張沒上傳" : "";
        err.textContent = ERR[e.code] ? "" : (ok ? "已加入 " + ok + " 張；" : "") + msgOf(e);
        if (ok) stale = true;       // 先不重畫（會清掉選好的照片），關掉視窗時再更新
        if (ERR[e.code] || e.code === "no_login") fatal(e); else fail(e, "上傳失敗，請再試一次", files.length ? start : null);
      }
    }
    var el = h("div", { class: "sheet", onclick: function (e) { if (e.target === el) close(); } },
      h("div", { role: "dialog", "aria-modal": "true", "aria-label": "加照片" },
        h("h2", { text: "加照片" }),
        h("label", { class: "f", text: "存到哪一天" }), date,
        h("label", { class: "f", text: "照片（可以一次選好幾張，每天最多 " + cfg.maxPhotosPerDay + " 張）" }), file, info, err,
        h("div", { class: "row" }, cancel, go)));
    return el;
  }

  // ── 啟動 ──
  function loadSdk() {
    return new Promise(function (ok, no) {
      if (window.liff) return ok();
      var s = document.createElement("script");
      s.src = SDK; s.onload = ok; s.onerror = function () { var e = new Error("載入 LINE 元件失敗，請確認網路後重試"); e.code = "offline"; s.remove(); no(e); };
      document.head.appendChild(s);
    });
  }

  var booting = false;
  function boot() {
    if (!LIFF_ID) return screen("🛠", "小程式還沒設定好", ["管理者需要先設定 LIFF（LIFF_ID、LINE_LOGIN_CHANNEL_ID），做法見 README。", "設定好之後，再從聊天室的按鈕開啟。"]);
    if (!chatToken) return screen("💬", "請從聊天室開啟", ["在聊天室輸入「選單」按 📝 開啟記事、💰 記一筆、📊 花費月報、📷 相簿，", "或輸入「小程式」。"]);
    if (booting) return;
    booting = true;
    denied = false;
    if (stale) setStale(true);                       // 重試：拿掉上一次的錯誤條
    else if (!showCached()) mount(h("div", { class: "spin", role: "status", "aria-label": "載入中" }));
    loadSdk().then(function () { return window.liff.init({ liffId: LIFF_ID }); }).then(function () {
      if (!window.liff.isLoggedIn()) { window.liff.login({ redirectUri: location.href }); return new Promise(function () {}); }
      idToken = window.liff.getIDToken();
      if (!idToken) { if (relogin()) return new Promise(function () {}); throw new Error("無法取得 LINE 登入資訊，請從 LINE 內開啟"); }
      try { sessionStorage.removeItem("relogin"); } catch (e) {}
      // 上次沒送出的刪除要先送完，下面拿到的清單才是對的
      return replay().then(function () { return api("GET", "boot?view=" + view); });
    }).then(function (res) {
      booting = false;
      var fresh = res.data;
      if (!fresh && stale) return staleFailed(new Error("清單讀取失敗，請稍後再試"));
      if (stale) { clearPhoto(); F = { amount: "", currency: null, title: "", category: "", date: "", photo: null, photoUrl: "", expId: null }; }    // 表單預設值改用新的日期、幣別
      setStale(false, true);
      cfg = res.me; cfg.loadedAt = Date.now();
      if (!fresh) { render(); return load(); }
      setData(view, fresh);
      render();
    }).catch(function (e) { booting = false; fatal(e); });
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return leave();
    leaving = false;
    if (cfg && !stale && !editing()) load();
  });
  window.addEventListener("pagehide", leave);

  // 手機鍵盤：iPhone 的鍵盤直接蓋在頁面上（要自己往上移），Android 是把畫面變矮
  var vv = window.visualViewport, fullHeight = window.innerHeight;
  function onViewport() {
    var a = document.activeElement;
    var typing = Boolean(a && a.tagName === "INPUT" && a.type !== "file");
    if (!typing) fullHeight = Math.max(window.innerHeight, vv ? vv.height : 0);
    var inset = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    var open = typing && Boolean(vv) && fullHeight - vv.height > 150;
    document.body.classList.toggle("kb", open);
    document.documentElement.style.setProperty("--kb", (open ? inset : 0) + "px");
  }
  if (vv) { vv.addEventListener("resize", onViewport); vv.addEventListener("scroll", onViewport); }
  document.addEventListener("focusin", onViewport);
  document.addEventListener("focusout", function () { setTimeout(onViewport, 50); });
  boot();
})();
</script>
</body>
</html>
`;
