// 小程式畫面裡「可以單獨測試」的邏輯：延遲提交（可復原）與捲動誤觸判斷。
// 用字串而不是函式.toString()：打包工具可能在函式裡插入輔助呼叫，放到頁面上會壞掉。
// 跟 appui.js 一樣，這裡面不要用反引號和 ${}。

export const LOGIC = String.raw`
  // 按下去先等 delay 毫秒才真的送出，期間可以取消；離開頁面時 flush() 立刻全部送出。
  // 每一筆各自計時。送出中（sending）仍算 has()，畫面維持劃掉，但已經不能取消。
  // opt: delay, setTimer, clearTimer, commit(item) → Promise, onChange(), onDone(item), onFail(item, error)
  function createPending(opt) {
    var map = new Map();
    function send(key) {
      var e = map.get(key);
      if (!e || e.sending) return;
      opt.clearTimer(e.timer);
      e.sending = true;
      var p = opt.commit(e.item);
      opt.onChange();
      p.then(function () { map.delete(key); opt.onDone(e.item); opt.onChange(); },
        function (err) { map.delete(key); opt.onFail(e.item, err); opt.onChange(); });
    }
    return {
      add: function (item) {
        if (map.has(item.key)) return;
        var e = { item: item, sending: false };
        map.set(item.key, e);
        e.timer = opt.setTimer(function () { send(item.key); }, opt.delay);
        opt.onChange();
      },
      cancel: function (key) {
        var e = map.get(key);
        if (!e || e.sending) return false;
        opt.clearTimer(e.timer); map.delete(key); opt.onChange();
        return true;
      },
      has: function (key) { return map.has(key); },
      flush: function () { Array.from(map.keys()).forEach(send); },
      waiting: function () { return Array.from(map.values()).filter(function (e) { return !e.sending; }).map(function (e) { return e.item; }); },
      all: function () { return Array.from(map.values()).map(function (e) { return e.item; }); }
    };
  }

  // 每個動作一把鎖：進行中再按一次直接忽略（不是只靠按鈕變灰）。
  // run(key, fn)：沒人在跑就執行 fn（回傳 Promise）並回傳它；已經在跑回傳 null。
  // 成功、失敗（含 fn 當場丟錯）都一定放鎖，所以失敗後可以再按。onChange() 在鎖變動時呼叫（畫面據此更新按鈕）。
  function createLocks(onChange) {
    var held = {};
    function release(key) { delete held[key]; if (onChange) onChange(); }
    return {
      run: function (key, fn) {
        if (held[key]) return null;
        held[key] = true;
        var p;
        try { p = Promise.resolve(fn()); } catch (e) { p = Promise.reject(e); }
        if (onChange) onChange();
        return p.then(function (v) { release(key); return v; }, function (e) { release(key); throw e; });
      },
      busy: function (key) { return Boolean(held[key]); }
    };
  }

  // 請求代號：同一份內容重送（逾時、斷線後按「再試一次」）沿用同一個代號，伺服器就不會建立兩筆；
  // 內容改了或已經成功（done）就換新的。
  function createRids(gen) {
    var last = {};
    return {
      get: function (key, sig) { var e = last[key]; if (!e || e.sig !== sig) e = last[key] = { sig: sig, id: gen() }; return e.id; },
      done: function (key) { delete last[key]; }
    };
  }

  // 分辨「真的點了」和「捲動／拖曳時碰到」：手指移動超過 10px、按住期間畫面捲動過、
  // 或按下去是為了停住慣性捲動，都不算。沒有 pointerdown 的 click（鍵盤、螢幕報讀）照常。
  function createTapGuard() {
    var start = null, bad = false, lastScroll = -1e9;
    return {
      down: function (x, y, t) { start = { x: x, y: y }; bad = t - lastScroll < 150; },
      move: function (x, y) { if (start && Math.abs(x - start.x) + Math.abs(y - start.y) > 10) bad = true; },
      cancel: function () { bad = true; },
      scroll: function (t) { lastScroll = t; if (start) bad = true; },
      allow: function () { var ok = !start || !bad; start = null; bad = false; return ok; }
    };
  }

  // 月報只看選到的分類（keys，可以好幾個）：回傳跟原本幣別統計同樣形狀的一包（categories 維持全部，圖例還要用）。
  // 總額、筆數用伺服器算好的分類統計（整個月都準）；每天、每個人由明細加總（明細最多 400 筆）。
  // isOff(entry)：等著刪除的不算。金額前面的幣別符號沿用伺服器給的，不另外維護一份對照表。
  function filterGroup(g, entries, keys, isOff) {
    var prefix = g.money.replace(/[0-9][0-9,.]*$/, "");
    function money(cents) {
      var frac = cents % 100;
      return prefix + String(Math.trunc(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") +
        (frac ? "." + String(frac).padStart(2, "0").replace(/0$/, "") : "");
    }
    var total = { cents: 0, count: 0 };
    g.categories.forEach(function (c) { if (keys.indexOf(c.key) >= 0) { total.cents += c.cents; total.count += c.count; } });
    var days = new Map(), people = new Map();
    function bump(map, k, cents) { var e = map.get(k) || { cents: 0, count: 0 }; e.cents += cents; e.count++; map.set(k, e); }
    entries.forEach(function (x) {
      if (keys.indexOf(x.category) < 0 || x.currency !== g.currency || isOff(x)) return;
      bump(days, x.date, x.cents); bump(people, x.who, x.cents);
    });
    function rows(map, name) {
      return Array.from(map.entries()).map(function (p) {
        var r = { cents: p[1].cents, count: p[1].count, money: money(p[1].cents) };
        r[name] = p[0];
        return r;
      });
    }
    return {
      currency: g.currency, label: g.label, cents: total.cents, money: money(total.cents), count: total.count, categories: g.categories,
      days: rows(days, "day").sort(function (a, b) { return a.day < b.day ? -1 : 1; }),
      people: rows(people, "name").sort(function (a, b) { return b.cents - a.cents; })
    };
  }
`;
