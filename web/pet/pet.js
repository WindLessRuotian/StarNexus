// 星枢的桌宠：一个透明的小窗口，里面一段接一段地播带透明底的动画。
// 每段动画十秒左右，开头和结尾都是同一个站姿，所以可以首尾相接。动画和形象的出处、许可见同目录的 README.md。
//
// 这个页面自己不请求星枢的任何数据。该演什么由外壳转告：{ mood, text, event, quota }。
// 在普通浏览器里直接打开它也能看（没有外壳）：pet/index.html?mood=work&text=你好

const shell = window.shell?.petOn ? window.shell : null, ask = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id), stage = $("stage"), bubble = $("say"), vids = [...document.querySelectorAll("video")];
const any = (list) => list[Math.floor(Math.random() * list.length)];

// —— 有哪些动画（名字就是 webm/ 下的文件名）——
const A = {
  idle: "待机呼吸休闲", look: "东张西望", drag: "被鼠标拖拽悬空反馈", dizzy: "碰撞回应-眩晕扶额",
  click: ["点击回应-开心跃动", "点击回应-害羞惊讶", "点击回应-傲娇生气", "点击回应-挠痒咯咯笑", "点击回应-元气挥手"],
  work: ["工作状态-思考冒泡", "工作状态-忙碌点按", "写代码", "工作状态-清点归档", "轻快记录", "深度思考碎碎念", "工作状态-忙碌点按", "写代码"],
  wait: "工作状态-原地踱步张望", done: ["工作状态-雀跃庆祝", "开心小跑"], fail: "工作状态-垂头叹气冒汗",
  // 额度：按用掉了多少分六档，从“钱袋满溢”到“分文不剩”
  quota: ["余额-钱袋满溢", "余额-金袋叮当", "余额-钱袋如常", "余额-数金皱眉", "余额-袋空如洗", "余额-分文不剩"],
  sleep: { start: "睡觉-开始", loop: "睡觉-循环", end: "睡觉-起来" },
  small: ["悠闲哼歌", "超大伸懒腰", "原地敲击桌面互动", "原地重力下蹲压缩", "哈欠连天", "原地小憩沉眠", "女仆屈膝礼仪", "被吓一跳", "小幅度原地360度旋转展示", "偷吃零食被抓住", "用鲸鱼尾巴拍打地面", "打瞌睡被惊醒", "照镜子", "整体换装试色",
    "螃蟹走路", "原地漂浮踏步", "原地左转奔跑", "侧身急躁跑", "碎碎念-擦桌碎碎念", "碎碎念-发呆碎碎念", "碎碎念-对屏碎碎念", "是啊，吃什么"],
  play: ["原地专心玩魔方", "原地蹲下玩玩具汽车", "鲸鱼吐泡泡特效", "原地跳跃抓碎头顶物品", "玩游戏气急败坏", "小提琴演奏", "蓝鲸现世", "优雅女仆舞", "轻快摇摆舞", "可爱宅舞", "吹气球", "动物环绕", "放风筝", "拆礼物", "变鸽子", "扑克魔术",
    "抽陀螺", "吹笛子", "蝴蝶蜜蜂环绕头顶开花", "撸猫", "凭空生花", "骑木马", "三球抛接", "踢毽子", "下五子棋", "荡秋千"],
  eat: ["吃白饭", "大口吃零食", "吃Token", "吃糖葫芦", "吃长寿面", "期待开饭", "吃饭·碗饭", "吃饭团"],
};
// 只在对的时候才演的：[名字, 什么时候]。t 里有公历的月日、农历的月日和现在几点。
const day = (m, from, to) => (t) => t.m === m && t.d >= from && t.d <= to, lunar = (m, from, to) => (t) => t.lm === m && t.ld >= from && t.ld <= to, months = (...list) => (t) => list.includes(t.m), hours = (from, to) => (t) => t.h >= from && t.h < to;
const newYear = (t) => (t.lm === 12 && t.ld >= 29) || (t.lm === 1 && t.ld <= 7);
const TIMED = [
  ["吃早餐", hours(6, 9)], ["晨间刷牙", hours(6, 9)], ["吃午餐", hours(11, 13)], ["吃晚餐", hours(17, 20)],
  ["写福字", newYear], ["收红包", newYear], ["舞狮头", newYear], ["吃年糕", newYear], ["吃饺子", (t) => newYear(t) || day(12, 21, 23)(t)], ["放烟花", newYear],
  ["吃汤圆", (t) => lunar(1, 13, 16)(t) || day(12, 21, 23)(t)], ["放孔明灯", lunar(1, 13, 16)], ["吃青团", day(4, 3, 7)], ["吃粽子", lunar(5, 3, 6)], ["穿针乞巧", lunar(7, 6, 8)], ["放河灯", lunar(7, 14, 16)],
  ["中秋赏月吃月饼", lunar(8, 13, 17)], ["吃重阳糕", lunar(9, 8, 10)], ["插茱萸赏菊", lunar(9, 8, 10)], ["吃腊八粥", lunar(12, 7, 9)],
  ["讨糖南瓜灯", (t) => day(10, 29, 31)(t) || day(11, 1, 1)(t)], ["萌化小幽灵", (t) => day(10, 29, 31)(t) || day(11, 1, 1)(t)], ["装点圣诞树", day(12, 20, 26)],
  ["吃西瓜", months(6, 7, 8)], ["摇扇纳凉", months(6, 7, 8)], ["玩水枪", months(6, 7, 8)], ["吃冰淇淋融化", months(6, 7, 8)],
  ["被落叶淹没", months(9, 10, 11)], ["吃大闸蟹", months(9, 10, 11)], ["堆雪人", months(12, 1, 2)], ["涮火锅", months(11, 12, 1, 2)],
];
export const ALL = [...new Set([A.idle, A.look, A.drag, A.dizzy, A.wait, A.fail, ...A.click, ...A.work, ...A.done, ...A.quota, ...Object.values(A.sleep), ...A.small, ...A.play, ...A.eat, ...TIMED.map(([n]) => n)])];
function today(now = new Date()) {
  const t = { m: now.getMonth() + 1, d: now.getDate(), h: now.getHours(), lm: 0, ld: 0 };
  try { // 农历用浏览器自带的历法算；闰月不算节日
    const parts = new Intl.DateTimeFormat("en-u-ca-chinese", { month: "numeric", day: "numeric" }).formatToParts(now), month = parts.find((p) => p.type === "month").value;
    if (/^\d+$/.test(month)) Object.assign(t, { lm: +month, ld: +parts.find((p) => p.type === "day").value });
  } catch {}
  return t;
}

// —— 现在的状态 ——
let mood = ask.get("mood") || "idle", steady = ask.get("text") || "", quota = [], openId = "";
let asleep = false, napped = false, dragging = false, queue = [], current = "", lastEvent = 0, quiet = Date.now(), recent = [];
const NAP = 20 * 60e3; // 闲这么久没人理就自己睡一会儿，有活了或者被点一下就醒

/** 闲着的时候演什么：四成多只是站着呼吸，其余在小动作、玩、吃和应时应景的里面挑，尽量不重复最近演过的。 */
function idlePick() {
  const r = Math.random();
  if (r < 0.42) return A.idle;
  if (r < 0.5) return A.look;
  const t = today(), timed = TIMED.filter(([, ok]) => ok(t)).map(([n]) => n);
  const pools = [[A.small, 22], [A.play, 22], [A.eat, 10], [timed, timed.length ? 20 : 0]];
  let roll = Math.random() * pools.reduce((n, [, w]) => n + w, 0), pool = A.small;
  for (const [list, w] of pools) { if ((roll -= w) < 0) { pool = list; break; } }
  const fresh = pool.filter((n) => !recent.includes(n));
  return any(fresh.length ? fresh : pool);
}
function choose() {
  if (dragging) return A.drag;
  if (queue.length) return queue.shift();
  if (asleep) return A.sleep.loop;
  if (mood === "wait") return Math.random() < 0.8 ? A.wait : A.look;
  if (mood === "work") { const list = A.work.filter((n) => n !== current); return any(list); }
  if (Date.now() - quiet > NAP) { asleep = napped = true; say("有点困，我先眯一会儿……", 5000); return A.sleep.start; }
  return idlePick();
}

// —— 播放：两个 <video> 叠着，下一段在后面那个里备好、出了第一帧再换到前面，中间不会闪 ——
let front = 0, turn = 0;
const cache = new Map(); // 名字 → 已经读进内存的视频地址。整段读进来，才能随意从头播
async function source(name) {
  if (cache.has(name)) { const url = cache.get(name); cache.delete(name); cache.set(name, url); return url; }
  const res = await fetch(`webm/${encodeURIComponent(name)}.webm`);
  if (!res.ok) throw new Error(`没有这段动画：${name}`);
  const url = URL.createObjectURL(await res.blob());
  cache.set(name, url);
  for (const [old, oldUrl] of cache) { // 只留最近用过的十几段，别把内存占满
    if (cache.size <= 14) break;
    if (vids.some((v) => v.src === oldUrl)) continue;
    URL.revokeObjectURL(oldUrl); cache.delete(old);
  }
  return url;
}
async function show(name) {
  const mine = ++turn, next = vids[1 - front];
  try {
    const url = await source(name);
    if (mine !== turn) return;
    next.src = url;
    await next.play();
    if (mine !== turn) return;
    await new Promise((done) => (next.requestVideoFrameCallback ? next.requestVideoFrameCallback(done) : setTimeout(done, 80)));
    if (mine !== turn) return;
  } catch (err) {
    if (mine !== turn) return;
    console.warn(String(err?.message || err));
    return void setTimeout(() => { if (mine === turn) show(A.idle); }, 3000); // 读不到（比如服务刚好在重启）就过一会儿再试
  }
  vids[front].classList.remove("on"); vids[front].pause();
  next.classList.add("on"); front = 1 - front; current = stage.dataset.playing = name;
  recent = [name, ...recent].slice(0, 10);
}
const next = () => show(choose());
vids.forEach((v) => v.addEventListener("ended", () => { if (v === vids[front]) next(); }));
/** 只是站着的时候可以直接换下一段；正演到一半的动作就等它演完，免得人物突然跳一下。now 为真则立刻换。 */
const cut = (now = false) => { if (now || !current || [A.idle, A.look, A.sleep.loop, A.wait, A.drag].includes(current)) next(); };

// —— 头顶的气泡 ——
let brief = "", briefUntil = 0, briefTimer = 0;
function drawSay() {
  const text = Date.now() < briefUntil ? brief : asleep ? "" : steady;
  bubble.textContent = text; bubble.classList.toggle("on", !!text);
}
function say(text, ms = 7000) { brief = text; briefUntil = Date.now() + ms; clearTimeout(briefTimer); briefTimer = setTimeout(drawSay, ms + 30); drawSay(); }

// —— 睡觉 ——
function sleep() { if (asleep) return; asleep = true; napped = false; queue = [A.sleep.start]; say("我先睡一会儿，有事点我。", 5000); cut(true); }
function wake(text = "醒啦。") { if (!asleep) return; asleep = napped = false; quiet = Date.now(); queue = [A.sleep.end]; say(text, 4000); cut(true); }

// —— 外壳转告的事 ——
function showQuota() {
  if (asleep) return say("呼……呼……", 3000);
  const known = quota.filter((q) => Number.isFinite(q.left));
  if (!known.length) return say("还没读到各家的剩余额度。", 6000);
  const low = Math.min(...known.map((q) => q.left)), used = 100 - low;
  queue = [A.quota[used >= 100 ? 5 : Math.min(4, Math.floor(used / 20))]];
  say(known.map((q) => `${q.label} 剩 ${Math.round(q.left)}%`).join("\n"), 10000);
  cut(true);
}
function hear(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.menu === "sleep") return sleep();
  if (msg.menu === "wake") return wake();
  if (msg.menu === "quota") return showQuota();
  if (msg.menu === "act") { if (asleep) return wake(); quiet = Date.now(); queue = [any([...A.small, ...A.play, ...A.eat].filter((n) => !recent.includes(n)))]; return cut(true); }
  if (!["idle", "work", "wait"].includes(msg.mood)) return;
  const was = mood;
  mood = msg.mood; steady = String(msg.text || ""); openId = String(msg.open || ""); quota = Array.isArray(msg.quota) ? msg.quota : [];
  if (mood !== "idle") { quiet = Date.now(); if (napped) wake("来活了！"); }
  const e = msg.event;
  if (e && e.n > lastEvent && !asleep) { // 一件刚发生的事：做完了，或者没做成。演一次，说一句
    lastEvent = e.n; quiet = Date.now();
    queue.push(e.kind === "fail" ? A.fail : any(A.done));
    say(String(e.text || ""), 9000);
  } else if (e) lastEvent = Math.max(lastEvent, e.n);
  drawSay();
  if (was !== mood || queue.length) cut();
}

// —— 鼠标 ——
// 窗口比人物大得多，透明的地方要让鼠标穿过去点到后面的东西。所以每次鼠标移动都看一眼它底下那个像素是不是透明的，告诉外壳。
const probe = document.createElement("canvas"), pen = probe.getContext("2d", { willReadFrequently: true });
probe.width = 160; probe.height = 90;
function solidAt(x, y) {
  const hit = document.elementFromPoint(x, y);
  if (hit === bubble) return true;
  const box = stage.getBoundingClientRect(), v = vids[front];
  if (!v.videoWidth || x < box.left || x >= box.right || y < box.top || y >= box.bottom) return false;
  const px = Math.floor(((x - box.left) / box.width) * probe.width), py = Math.floor(((y - box.top) / box.height) * probe.height);
  try { pen.clearRect(0, 0, probe.width, probe.height); pen.drawImage(v, 0, 0, probe.width, probe.height); return pen.getImageData(px, py, 1, 1).data[3] > 40; } catch { return true; }
}
let solid = false, down = null;
const setSolid = (on) => { if (on !== solid) { solid = on; shell?.petDo({ do: "solid", on }); } };
addEventListener("mousemove", (e) => { if (!down) setSolid(solidAt(e.clientX, e.clientY)); });
document.documentElement.addEventListener("mouseleave", () => { if (!down) setSolid(false); });
function poke() { // 点了它一下
  quiet = Date.now();
  if (asleep) return wake();
  queue = [any(A.click.filter((n) => n !== current))]; cut(true);
}
addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target === bubble || !solidAt(e.clientX, e.clientY)) return;
  down = { x: e.screenX, y: e.screenY, moved: false, far: 0 };
  document.documentElement.setPointerCapture(e.pointerId);
  shell?.petDo({ do: "grab" });
});
addEventListener("pointermove", (e) => {
  if (!down) return;
  const dx = e.screenX - down.x, dy = e.screenY - down.y;
  down.far = Math.max(down.far, Math.hypot(dx, dy));
  if (!down.moved && down.far > 5) { down.moved = true; dragging = true; if (asleep) asleep = napped = false; queue = []; next(); }
  if (down.moved) shell?.petDo({ do: "move", dx, dy });
});
const release = () => {
  if (!down) return;
  const was = down; down = null;
  if (!was.moved) return poke();
  dragging = false; quiet = Date.now();
  shell?.petDo({ do: "drop" });
  if (was.far > 700) queue = [A.dizzy]; // 被拎着甩了老远，晕一下
  next();
};
addEventListener("pointerup", release);
addEventListener("pointercancel", release);
addEventListener("dblclick", (e) => { if (e.target !== bubble && solidAt(e.clientX, e.clientY)) shell?.petDo({ do: "open" }); });
bubble.addEventListener("click", () => shell?.petDo({ do: "open", id: openId }));
addEventListener("contextmenu", (e) => { e.preventDefault(); if (solidAt(e.clientX, e.clientY)) shell?.petDo({ do: "menu", asleep }); });

if (shell) { shell.petOn(hear); shell.petDo({ do: "ready" }); } else {
  document.body.classList.add("preview"); // 没有外壳：在普通浏览器里预览，按键代替右键菜单
  addEventListener("keydown", (e) => hear({ s: { menu: "sleep" }, w: { menu: "wake" }, q: { menu: "quota" }, a: { menu: "act" } }[e.key]));
  window.pet = { hear, state: () => ({ mood, current, asleep, queue: [...queue], text: bubble.textContent, cached: cache.size }) };
  quota = [{ label: "Claude", left: 70 }, { label: "GPT", left: 100 }, { label: "Gemini", left: 64 }];
}
drawSay();
next();
