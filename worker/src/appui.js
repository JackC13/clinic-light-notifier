// LINE 小程式（LIFF）的畫面：一頁 HTML，CSS 與 JS 都內嵌，沒有 build 步驟
// 注意：這是 String.raw 樣板字串，裡面的 JS 不要用反引號和 ${}，字串一律用 + 串接

const LIFF_SDK = "https://static.line-scdn.net/liff/edge/2/sdk.js";

/** 回傳整頁 HTML；LIFF_ID 沒設定時 liffId 是空字串，頁面會顯示「還沒設定」 */
export function appHtml(env) {
  const liffId = String(env.LIFF_ID ?? "").replace(/[^\w-]/g, "");
  const ready = Boolean(liffId && env.LINE_LOGIN_CHANNEL_ID);
  return PAGE.replace("__LIFF_ID__", ready ? liffId : "").replace("__SDK__", LIFF_SDK);
}

const PAGE = String.raw`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>辦事小弟</title>
<style>
:root{
  color-scheme:light dark;
  --bg:#f6f8f7;--card:#fff;--fg:#17231f;--muted:#66736e;--line:#e3e8e6;--chip:#e8eeeb;--chip-fg:#45524d;
  --accent:#06a35a;--accent-soft:#e6f6ee;--accent-fg:#0b5c33;--on-accent:#fff;--danger:#d64545;--input:#fff;
  --shadow:0 4px 12px rgba(0,0,0,.22);
}
@media (prefers-color-scheme:dark){:root{
  --bg:#0f1513;--card:#18201d;--fg:#e4ece8;--muted:#9aa8a3;--line:#2a3430;--chip:#232d29;--chip-fg:#c1cdc8;
  --accent:#16b56a;--accent-soft:#16352a;--accent-fg:#8fe0b6;--danger:#ff7a7a;--input:#121917;--shadow:0 4px 12px rgba(0,0,0,.5);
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
.item{display:flex;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:12px;margin-bottom:6px;min-height:52px;transition:opacity .3s}
.item.gone{opacity:.35}
.check{flex:none;width:52px;height:52px;border:0;background:none;display:grid;place-items:center;border-radius:12px}
.check i{width:24px;height:24px;border-radius:7px;border:2px solid #aab6b1;display:grid;place-items:center;color:transparent;font-style:normal;font-size:15px;font-weight:700;transition:background .15s}
.check[aria-checked=true] i{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.txt{flex:1;min-width:0;text-align:left;border:0;background:none;padding:10px 12px 10px 0;min-height:52px;display:block;word-break:break-word}
.txt small{display:block;color:var(--muted);font-size:13px}
.gone .txt>span{text-decoration:line-through;color:var(--muted)}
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
.toast{position:fixed;left:50%;width:max-content;bottom:calc(84px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:30;max-width:calc(100% - 32px);
  background:#222d28;color:#fff;border-radius:12px;padding:6px 6px 6px 16px;display:flex;align-items:center;gap:6px;box-shadow:var(--shadow);font-size:15px}
.toast button{border:0;background:none;color:#7ff0b4;font-weight:700;min-width:48px;min-height:44px;border-radius:8px}
.screen{padding:56px 24px;text-align:center;max-width:420px;margin:0 auto}
.screen b{font-size:44px;display:block;margin-bottom:8px}
.screen h2{margin:0 0 8px;font-size:20px}
.screen p{color:var(--muted);margin:6px 0}
.spin{width:30px;height:30px;border:3px solid var(--line);border-top-color:var(--accent);border-radius:50%;margin:24px auto;animation:sp .8s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}.item{transition:none}}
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
  function screen(icon, title, lines, action) {
    mount(h("div", { class: "screen" }, h("b", { text: icon }), h("h2", { text: title }),
      lines.map(function (t) { return h("p", { text: t }); }), action || null));
  }

  var qs = new URLSearchParams(location.search);
  var state = qs.get("liff.state");           // 從 LINE 外部瀏覽器登入回來時，原本的參數會包在這裡
  if (state) { try { var inner = new URLSearchParams(state.replace(/^[^?]*\?/, "")); inner.forEach(function (v, k) { if (!qs.has(k)) qs.set(k, v); }); } catch (e) {} }
  var chatToken = qs.get("c") || "";
  var view = qs.get("v") === "expense" ? "expense" : "notes";

  var idToken = null, cfg = null;
  var S = { notes: null, tab: "all", editing: null, expenses: null, sheet: false };

  // ── API ──
  var ERR = {
    expired: ["⌛", "連結過期了", "請回到聊天室，輸入「小程式」重新拿一個連結。"],
    bad_token: ["🔗", "連結不正確", "請回到聊天室，按選單裡的按鈕，或輸入「小程式」。"],
    forbidden: ["🔒", "這個聊天室還沒有授權", "請管理者先把這個聊天室加到授權名單。"],
    not_member: ["🔒", "只有聊天室本人可以使用", "請用聊天室的按鈕開啟。"],
    not_configured: ["🛠", "小程式還沒設定好", "管理者需要先設定 LIFF（LIFF_ID、LINE_LOGIN_CHANNEL_ID）。"],
    rate_limited: ["🐢", "操作太頻繁了", "休息一分鐘再試。"]
  };
  function api(method, path, body) {
    return fetch("/app/api/" + path, {
      method: method,
      headers: { "Authorization": "Bearer " + idToken, "X-Chat-Token": chatToken, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        var e = new Error(data.message || "發生錯誤，請稍後再試");
        e.code = data.error || "error"; e.status = res.status;
        throw e;
      });
    });
  }
  function fatal(e) {
    if (e.code === "no_login" && relogin()) return;
    var x = ERR[e.code];
    if (x) return screen(x[0], x[1], [x[2]]);
    screen("⚠️", "出了點問題", [e.message || "請稍後再試"], h("button", { class: "btn", onclick: boot, text: "重試" }));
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
  function oops(e) {
    if (ERR[e.code] || e.code === "no_login") return fatal(e);
    toast(e.message || "發生錯誤", null);
  }

  // ── 提示條 ──
  var toastTimer = null;
  function toast(msg, action) {
    var old = document.getElementById("toast");
    if (old) old.remove();
    clearTimeout(toastTimer);
    var el = h("div", { class: "toast", id: "toast", role: "status" }, h("span", { text: msg }));
    if (action) el.appendChild(h("button", { text: action.label, onclick: function () { el.remove(); action.run(); } }));
    document.body.appendChild(el);
    toastTimer = setTimeout(function () { el.remove(); }, action ? 7000 : 3000);
  }

  // ── 框架：標題、底部切換 ──
  function frame(title, content, extra) {
    var nav = h("nav", { class: "nav", "aria-label": "功能" },
      navBtn("notes", "📝", "記事"), navBtn("expense", "💰", "記一筆"));
    mount(h("div", null,
      h("header", { class: "head" }, h("h1", { text: title }), h("small", { text: cfg.chatName }),
        h("button", { class: "reload", "aria-label": "重新整理", onclick: reload, text: "↻" })),
      content, extra || null, nav));
  }
  function navBtn(v, icon, label) {
    return h("button", { "aria-current": view === v ? "page" : null, onclick: function () { go(v); } }, h("span", { text: icon }), label);
  }
  function go(v) { view = v; S.sheet = false; render(); load(); }
  function reload() { load(true); }
  function render() { if (view === "notes") renderNotes(); else renderExpense(); }

  function load(manual) {
    var p = view === "notes" ? api("GET", "notes").then(function (d) { S.notes = d.notes; })
      : api("GET", "expenses").then(function (d) { S.expenses = d; });
    return p.then(function () { render(); if (manual) toast("已更新", null); }).catch(function (e) { if (S.notes || S.expenses) oops(e); else fatal(e); });
  }

  // ── 記事 ──
  function catOf(k) { return cfg.noteCategories.filter(function (c) { return c.key === k; })[0] || cfg.noteCategories[cfg.noteCategories.length - 1]; }

  function renderNotes() {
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
      items.forEach(function (n) { body.appendChild(S.editing === n.num ? editor(n) : noteRow(n)); });
    });
    var fab = h("button", { class: "fab", "aria-label": "新增記事", onclick: function () { S.sheet = true; renderNotes(); }, text: "＋" });
    frame("記事", [tabs, body], [fab, S.sheet ? addSheet() : null]);
    var inp = document.getElementById("edit-input") || document.getElementById("add-input");
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }

  function dueText(ms) {
    var d = new Date(ms + 8 * 3600000);
    return "⏰ " + (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + " " + String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
  }

  function noteRow(n) {
    var meta = [n.hasImage ? "📷 有附圖" : "", n.dueAt ? dueText(n.dueAt) : ""].filter(Boolean).join("　");
    var row = h("div", { class: "item" + (n.done ? " gone" : ""), "data-num": n.num },
      h("button", { class: "check", role: "checkbox", "aria-checked": n.done ? "true" : "false", "aria-label": "完成：" + n.text, onclick: function () { complete(n); } }, h("i", { text: "✓" })),
      h("button", { class: "txt", "aria-label": "修改：" + n.text, onclick: function () { if (!n.done) { S.editing = n.num; renderNotes(); } } },
        h("span", { text: n.text }), meta ? h("small", { text: meta }) : null));
    return row;
  }

  function chips(list, current, onPick, label) {
    return h("div", { class: "seg", role: "radiogroup", "aria-label": label }, list.map(function (c) {
      return h("button", { type: "button", role: "radio", "aria-checked": c.key === current ? "true" : "false",
        onclick: function () { onPick(c.key); } }, (c.icon ? c.icon + " " : "") + c.name);
    }));
  }

  function editor(n) {
    var cat = n.category;
    var input = h("input", { type: "text", id: "edit-input", value: n.text, maxlength: String(cfg.maxNoteLen), "aria-label": "記事內容", enterkeyhint: "done" });
    input.value = n.text;
    var picker = h("div");
    function drawChips() { picker.textContent = ""; picker.appendChild(chips(cfg.noteCategories, cat, function (k) { cat = k; drawChips(); }, "分類")); }
    drawChips();
    function save() {
      var text = input.value.trim();
      if (!text) { toast("請輸入內容", null); return; }
      if (text === n.text && cat === n.category) { S.editing = null; return renderNotes(); }
      api("PATCH", "notes/" + n.num, { text: text, category: cat }).then(function (d) {
        S.notes = S.notes.map(function (x) { return x.num === n.num ? Object.assign({}, x, d.note, { dueAt: x.dueAt }) : x; });
        S.editing = null; renderNotes(); toast("已修改", null);
      }).catch(oops);
    }
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); if (e.key === "Escape") { S.editing = null; renderNotes(); } });
    return h("div", { class: "editor" }, input, picker,
      h("div", { class: "row" }, h("button", { class: "btn ghost", onclick: function () { S.editing = null; renderNotes(); }, text: "取消" }),
        h("button", { class: "btn", style: "flex:1", onclick: save, text: "儲存" })));
  }

  function complete(n) {
    if (n.done) return;
    n.done = true; renderNotes();
    api("POST", "notes/" + n.num + "/done").then(function (d) {
      setTimeout(function () { S.notes = S.notes.filter(function (x) { return x.num !== n.num; }); if (view === "notes") renderNotes(); }, 500);
      toast("完成了：" + d.note.text, { label: "復原", run: function () { undoDone(d.note); } });
    }).catch(function (e) {
      n.done = false;
      if (e.status === 404) { S.notes = S.notes.filter(function (x) { return x.num !== n.num; }); renderNotes(); }
      else renderNotes();
      oops(e);
    });
  }
  function undoDone(note) {
    api("POST", "notes/restore", { category: note.category, text: note.text }).then(function () { return load(); }).then(function () { toast("已復原", null); }).catch(oops);
  }

  function addSheet() {
    var cat = S.tab === "all" ? "buy" : S.tab;
    var input = h("input", { type: "text", id: "add-input", maxlength: String(cfg.maxNoteLen), placeholder: "例如：牛奶、健保卡", "aria-label": "新記事內容", enterkeyhint: "done" });
    var picker = h("div");
    function drawChips() { picker.textContent = ""; picker.appendChild(chips(cfg.noteCategories, cat, function (k) { cat = k; drawChips(); }, "分類")); }
    drawChips();
    var close = function () { S.sheet = false; renderNotes(); };
    var saving = false;
    function save() {
      var text = input.value.trim();
      if (!text) { input.focus(); return; }
      if (saving) return; saving = true;
      api("POST", "notes", { category: cat, text: text }).then(function (d) {
        S.notes = (S.notes || []).concat([d.note]); S.sheet = false; renderNotes(); toast("已記下：" + d.note.text, null);
      }).catch(function (e) { saving = false; oops(e); });
    }
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); });
    var el = h("div", { class: "sheet", onclick: function (e) { if (e.target === el) close(); } },
      h("div", { role: "dialog", "aria-modal": "true", "aria-label": "新增記事" }, h("h2", { text: "新增記事" }), input, picker,
        h("div", { class: "row" }, h("button", { class: "btn ghost", onclick: close, text: "取消" }), h("button", { class: "btn", style: "flex:1", onclick: save, text: "加入" }))));
    return el;
  }

  // ── 記帳 ──
  var F = { amount: "", currency: null, title: "", category: "", date: "" };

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

    var curSeg = h("div", { class: "seg", role: "radiogroup", "aria-label": "幣別" }, cfg.currencies.map(function (c) {
      return h("button", { type: "button", role: "radio", "aria-checked": c.code === F.currency ? "true" : "false",
        onclick: function () { F.currency = c.code; renderExpense(); document.getElementById("amount").focus(); } }, c.label);
    }));
    var cats = [{ key: "", icon: "✨", name: "自動" }].concat(cfg.expenseCategories);
    var catSeg = chips(cats, F.category, function (k) { F.category = k; renderExpense(); }, "分類");

    var saving = false;
    var btn = h("button", { class: "btn wide", id: "save", onclick: save, text: "記下來" });
    function save() {
      err.textContent = "";
      if (!F.amount || !(parseFloat(F.amount) > 0)) { err.textContent = "請輸入金額"; amount.focus(); return; }
      if (!F.title.trim() && !F.category) { err.textContent = "請輸入內容，或選一個分類"; title.focus(); return; }
      if (saving) return; saving = true; btn.disabled = true; btn.textContent = "記錄中…";
      api("POST", "expenses", { amount: F.amount, currency: F.currency, title: F.title, category: F.category || null, date: F.date })
        .then(function (d) {
          F.amount = ""; F.title = ""; F.category = ""; F.date = cfg.today;
          toast(d.line, { label: "撤銷", run: function () { undoExpense(d.num); } });
          return load();
        }).catch(function (e) { saving = false; btn.disabled = false; btn.textContent = "記下來"; err.textContent = ERR[e.code] ? "" : e.message; oops(e); });
    }
    title.addEventListener("keydown", function (e) { if (e.key === "Enter") save(); });

    var form = h("main", null,
      h("label", { class: "f", for: "amount", text: "金額" }), h("div", { class: "amount" }, h("span", { text: symbol }), amount),
      h("label", { class: "f", text: "幣別" }), curSeg,
      h("label", { class: "f", for: "title", text: "內容" }), title,
      h("label", { class: "f", text: "分類（沒選會依內容自動分類）" }), catSeg,
      h("label", { class: "f", for: "date", text: "日期" }), date,
      err, btn, recent());
    frame("記一筆", form);
  }

  function undoExpense(num) {
    api("DELETE", "expenses/" + num + "?undo=1").then(function () { toast("已撤銷", null); return load(); }).catch(oops);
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
      del.addEventListener("click", function () {
        if (!armed) { armed = true; del.className = "del sure"; del.textContent = "確定刪除"; timer = setTimeout(function () { armed = false; del.className = "del"; del.textContent = "✕"; }, 3000); return; }
        clearTimeout(timer);
        api("DELETE", "expenses/" + x.num).then(function () { toast("已刪除：" + x.title, null); return load(); }).catch(function (e) { oops(e); load(); });
      });
      box.appendChild(h("div", { class: "exp" },
        h("div", { class: "m" }, h("span", { text: cat.icon + " " + x.title }), h("small", { text: (x.today ? "今天" : Number(parts[1]) + "/" + Number(parts[2])) + "｜" + x.who })),
        h("b", { text: x.money }), del));
    });
    return box;
  }

  // ── 啟動 ──
  function loadSdk() {
    return new Promise(function (ok, no) {
      if (window.liff) return ok();
      var s = document.createElement("script");
      s.src = SDK; s.onload = ok; s.onerror = function () { no(new Error("載入 LINE 元件失敗，請確認網路後重試")); };
      document.head.appendChild(s);
    });
  }

  function boot() {
    if (!LIFF_ID) return screen("🛠", "小程式還沒設定好", ["管理者需要先設定 LIFF（LIFF_ID、LINE_LOGIN_CHANNEL_ID），做法見 README。", "設定好之後，再從聊天室的按鈕開啟。"]);
    if (!chatToken) return screen("💬", "請從聊天室開啟", ["在聊天室輸入「選單」按 📝 開啟記事、💰 記一筆，", "或輸入「小程式」。"]);
    mount(h("div", { class: "spin", role: "status", "aria-label": "載入中" }));
    loadSdk().then(function () { return window.liff.init({ liffId: LIFF_ID }); }).then(function () {
      if (!window.liff.isLoggedIn()) { window.liff.login({ redirectUri: location.href }); return new Promise(function () {}); }
      idToken = window.liff.getIDToken();
      if (!idToken) { if (relogin()) return new Promise(function () {}); throw new Error("無法取得 LINE 登入資訊，請從 LINE 內開啟"); }
      try { sessionStorage.removeItem("relogin"); } catch (e) {}
      return api("GET", "me");
    }).then(function (me) { cfg = me; return view === "notes" ? api("GET", "notes").then(function (d) { S.notes = d.notes; }) : api("GET", "expenses").then(function (d) { S.expenses = d; }); })
      .then(render).catch(fatal);
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden && cfg && !S.sheet && S.editing === null) load(); });
  boot();
})();
</script>
</body>
</html>
`;
