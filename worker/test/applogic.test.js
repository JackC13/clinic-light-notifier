// 小程式畫面裡的純邏輯：延遲提交、捲動誤觸
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGIC } from "../src/applogic.js";
import { appHtml } from "../src/appui.js";

const { createPending, createTapGuard } = new Function(`${LOGIC}; return { createPending, createTapGuard };`)();

function setup(commit = async () => {}) {
  const timers = new Map(), sent = [], done = [], failed = [];
  let n = 0;
  const pend = createPending({
    delay: 5000,
    setTimer: (fn, ms) => { assert.equal(ms, 5000); timers.set(++n, fn); return n; },
    clearTimer: (id) => timers.delete(id),
    commit: (item) => { sent.push(item.key); return commit(item); },
    onChange: () => {}, onDone: (i) => done.push(i.key), onFail: (i) => failed.push(i.key),
  });
  const fire = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  return { pend, timers, sent, done, failed, fire };
}
const settle = () => new Promise((ok) => setImmediate(ok));

test("pending：時間到才送出；復原就不送；每一筆各自獨立", async () => {
  const s = setup();
  s.pend.add({ key: "a" }); s.pend.add({ key: "b" }); s.pend.add({ key: "a" });
  assert.equal(s.timers.size, 2);
  assert.deepEqual(s.sent, []);
  assert.equal(s.pend.cancel("a"), true);
  assert.equal(s.pend.has("a"), false);
  s.fire(); await settle();
  assert.deepEqual([s.sent, s.done, s.pend.all()], [["b"], ["b"], []]);
});

test("pending：離開頁面 flush 立刻全部送出、只送一次；送出中不能取消", async () => {
  const s = setup();
  s.pend.add({ key: "a" }); s.pend.add({ key: "b" });
  s.pend.flush(); s.pend.flush();
  assert.deepEqual(s.sent, ["a", "b"]);
  assert.equal(s.timers.size, 0);
  assert.equal(s.pend.cancel("a"), false);
  assert.equal(s.pend.has("a"), true);
  assert.deepEqual(s.pend.waiting(), []);
  await settle();
  assert.deepEqual(s.done, ["a", "b"]);
});

test("pending：送失敗要通知並放掉，可以再按一次", async () => {
  const s = setup(async () => { throw new Error("offline"); });
  s.pend.add({ key: "a" }); s.fire(); await settle();
  assert.deepEqual([s.failed, s.done, s.pend.has("a")], [["a"], [], false]);
});

test("tap guard：捲動、拖曳、停住慣性捲動的點擊都不算", () => {
  const g = createTapGuard();
  assert.equal(g.allow(), true);                                  // 鍵盤
  g.down(10, 10, 1000); g.move(14, 12); assert.equal(g.allow(), true);   // 手指微晃
  g.down(10, 10, 2000); g.move(10, 30); assert.equal(g.allow(), false);  // 拖曳
  g.down(10, 10, 3000); g.scroll(3050); assert.equal(g.allow(), false);  // 按住期間捲動
  g.down(10, 10, 4000); g.cancel(); assert.equal(g.allow(), false);
  g.scroll(5000); g.down(10, 10, 5080); assert.equal(g.allow(), false);  // 慣性捲動中按下
  g.scroll(6000); g.down(10, 10, 6500); assert.equal(g.allow(), true);
});

test("頁面的 script 可以解析（邏輯有嵌進去）", () => {
  const html = appHtml({ LIFF_ID: "1-a", LINE_LOGIN_CHANNEL_ID: "1" });
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.match(script, /function createPending/);
  assert.doesNotMatch(script, /__LOGIC__|\$\{/);
  new Function(script);
  for (const path of ["expenses", "report", "photos"]) assert.ok(script.includes(`"${path}?hide="`), `${path} 要帶著等待刪除的花費`);
});
