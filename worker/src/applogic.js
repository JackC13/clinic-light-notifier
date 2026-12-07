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
`;
