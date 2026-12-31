// 小程式畫面裡的純邏輯：延遲提交、捲動誤觸
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGIC } from "../src/applogic.js";
import { appHtml } from "../src/appui.js";
import { fmtMoney } from "../src/expenses.js";

const { createPending, createTapGuard, createLocks, createRids, filterGroup } = new Function(`${LOGIC}; return { createPending, createTapGuard, createLocks, createRids, filterGroup };`)();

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

test("locks：進行中再按直接忽略；成功、失敗（含當場丟錯）都放鎖；不同動作互不影響", async () => {
  let changes = 0;
  const locks = createLocks(() => changes++);
  let release, runs = 0;
  const p = locks.run("a", () => { runs++; return new Promise((ok) => { release = ok; }); });
  assert.equal(locks.busy("a"), true);
  assert.equal(locks.run("a", () => { runs++; return Promise.resolve(); }), null);
  assert.equal(runs, 1);
  assert.notEqual(locks.run("b", () => Promise.resolve(1)), null);       // 別的動作照常
  release("ok");
  assert.equal(await p, "ok");
  assert.equal(locks.busy("a"), false);
  assert.ok(changes >= 4);                                               // 上鎖、放鎖都會通知畫面

  await assert.rejects(locks.run("a", () => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(locks.busy("a"), false);                                  // 失敗也放鎖
  await assert.rejects(locks.run("a", () => { throw new Error("sync"); }), /sync/);
  assert.equal(locks.busy("a"), false);                                  // 當場丟錯也放鎖
  assert.equal(await locks.run("a", () => 5), 5);                        // 可以再試
});

test("rids：同一份內容沿用同一個代號，內容改了或成功之後換新的", () => {
  let n = 0;
  const rids = createRids(() => "id" + ++n);
  assert.equal(rids.get("add", "x"), "id1");
  assert.equal(rids.get("add", "x"), "id1");
  assert.equal(rids.get("add", "y"), "id2");
  assert.equal(rids.get("other", "y"), "id3");
  rids.done("add");
  assert.equal(rids.get("add", "y"), "id4");
});

test("頁面的 script 可以解析（邏輯有嵌進去）", () => {
  const html = appHtml({ LIFF_ID: "1-a", LINE_LOGIN_CHANNEL_ID: "1" });
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.match(script, /function createPending/);
  assert.doesNotMatch(script, /__LOGIC__|\$\{/);
  new Function(script);
  for (const path of ["expenses", "report", "photos"]) assert.ok(script.includes(`"${path}?hide="`), `${path} 要帶著等待刪除的花費`);
});

test("filterGroup：只算那個分類、那個幣別；等著刪除的不算；金額格式跟伺服器一致", () => {
  const e = (id, category, currency, cents, date, who) => ({ id, category, currency, cents, date, who });
  const entries = [
    e(1, "food", "AUD", 123450, "2026-12-05", "Jack"), e(2, "food", "AUD", 5, "2026-12-01", "Amy"), e(3, "food", "AUD", 1000, "2026-12-05", "Amy"),
    e(4, "food", "TWD", 9900, "2026-12-05", "Jack"), e(5, "kids", "AUD", 700, "2026-12-05", "Jack"), e(6, "food", "AUD", 8800, "2026-12-02", "Jack"),
  ];
  const g = { currency: "AUD", label: "澳幣", cents: 125155, money: "A$1,251.55", count: 4, days: [], people: [],
    categories: [{ key: "food", cents: 124455, money: "A$1,244.55", count: 3 }, { key: "kids", cents: 700, money: "A$7", count: 1 }] };
  const r = filterGroup(g, entries, ["food"], (x) => x.id === 6);
  assert.deepEqual([r.cents, r.money, r.count], [124455, "A$1,244.55", 3]);
  assert.deepEqual(r.days.map((x) => [x.day, x.money, x.count]), [["2026-12-01", "A$0.05", 1], ["2026-12-05", "A$1,244.5", 2]]);
  assert.deepEqual(r.people.map((x) => [x.name, x.money]), [["Jack", "A$1,234.5"], ["Amy", "A$10.05"]]);
  assert.equal(r.categories, g.categories);
  const two = filterGroup(g, entries, ["food", "kids"], (x) => x.id === 6);
  assert.deepEqual([two.cents, two.money, two.count], [125155, "A$1,251.55", 4]);
  assert.deepEqual(two.days.map((x) => [x.day, x.money, x.count]), [["2026-12-01", "A$0.05", 1], ["2026-12-05", "A$1,251.5", 3]]);
  assert.deepEqual(two.people.map((x) => [x.name, x.money]), [["Jack", "A$1,241.5"], ["Amy", "A$10.05"]]);
  const none = filterGroup(g, entries, ["medical"], () => false);
  assert.deepEqual([none.money, none.count, none.days, none.people], ["A$0", 0, [], []]);
  for (const cur of [null, "TWD", "JPY", "THB"]) for (const cents of [5, 50, 1200, 123456789]) {
    const one = filterGroup({ currency: cur || "", money: fmtMoney(99, cur), categories: [] }, [e(1, "food", cur || "", cents, "d", "w")], ["food"], () => false);
    assert.equal(one.days[0].money, fmtMoney(cents, cur));
  }
});
