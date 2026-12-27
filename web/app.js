import { $, h, icon, iconButton, toast, act, menu, closeMenu, ask, md, inline, grip } from "/ui.js";
import { filesPanel } from "/files.js";
import { sky, IDS } from "/sky.js";

const TOKEN = document.querySelector("meta[name=token]").content;
// 各家给人看的名字。成员名单在后台的成员登记表里，跟着状态一起传过来；这里写着的几个只是状态还没到时先用的。
// S.bodies 是在班的成员（数“几家齐全”看它）；S.members 是登记表里的全部，包括可选而没启用的。
const NAMES = new Proxy({ claude: "Claude", gpt: "GPT", gemini: "Gemini", deepseek: "DeepSeek" }, { get: (base, id) => S?.members?.find((b) => b.id === id)?.label || base[id] });
const EFFORT = { low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };
// 做法由系统判断，这里只用来在对话里标出这一轮走了哪条路。
const MODES = { council: "会审", judge: "审查", talk: "讨论", build: "协作开发" }; // 会审只在旧对话里有，现在并进审查了
const VERDICT = {
  pass: ["good", "其他厂商的模型审查过，没有未解决的严重问题。"],
  same_vendor: ["warn", "没有严重问题，但审查者和主笔来自同一家，独立性有限。"],
  unreviewed: ["warn", "没有人审查过这次改动，请自己仔细看。"],
  direct: ["warn", "这是你点名让它直接做的：没有出方案，也没有别家审查，请自己看一眼再应用。想让别家把关，可以接着说“@GPT @Gemini 审一下这次改动”。"],
  open_issues: ["bad", "已经返工并做完最后审查，下面这些意见还没解决，由你来定："],
  unfinished: ["warn", "这一轮中途停下了，改动没有审查完。"],
};
const OUTCOME = { applied: "已应用到项目，还没有提交 git", branched: "已存为分支", discarded: "已丢弃" };
const SEV = { blocker: "必须改", major: "重要", minor: "次要" };
const GIT_TIP = "用来隔离和撤销改动。安装时 Windows 会问你要不要允许，点“是”。"; // 各家模型那一句（用什么账号登录）在成员登记表里，跟着配置向导的状态传过来

let S = null, run = null, seen = 0;           // 服务端状态、当前对话、已显示的版本
let route = { page: "new" };
let panel = localStorage.panel || "";          // "" | toc | diff | web
let diffTurn = "", diffKey = "";
const drafts = new Map();                      // 每个对话各自保留没发出去的内容
const opened = new Map();                      // 用户手动展开或收起过的步骤
const store = (k, v) => (v === undefined ? JSON.parse(localStorage[k] || "null") : (localStorage[k] = JSON.stringify(v)));

async function api(path, body, raw) {
  const res = await fetch("/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-TriBody-Token": TOKEN, ...(raw ? { "X-File-Name": encodeURIComponent(raw) } : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error || "出错了"), { status: res.status });
  return data;
}
// 图片接口要带令牌，不能直接写进 src；取回来后按路径缓存。
const pictures = new Map();
function picture(path, alt) {
  const img = h("img", { alt, title: alt });
  if (!pictures.has(path)) pictures.set(path, fetch("/api/image?path=" + encodeURIComponent(path), { headers: { "X-TriBody-Token": TOKEN } }).then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => URL.createObjectURL(b)));
  pictures.get(path).then((u) => (img.src = u), () => { pictures.delete(path); img.replaceWith(h("span", { className: "soft small" }, "图片已不在")); });
  return img;
}
function zoom(path, alt) {
  const box = h("dialog", { className: "zoom", onclose: () => box.remove(), onclick: () => box.close() }, picture(path, alt), h("p", {}, alt));
  document.body.append(box);
  box.showModal();
}
const thumb = (path, alt) => h("button", { className: "thumb", "aria-label": `放大：${alt}`, onclick: () => zoom(path, alt) }, picture(path, alt), h("span", {}, alt));

// 侧栏宽度：左右各记一份。右栏的几个标签共用同一个宽度，切换时不会忽宽忽窄。
const FREE = 380; // 中间对话至少留这么宽
const room = () => innerWidth - FREE;
const clamp = (v, low, high) => Math.round(Math.max(low, Math.min(high, v)));
function sizes() {
  const saved = store("widths") || {}, shown = !$("panel").hidden, folded = document.body.classList.contains("folded");
  const left = clamp(saved.side || 272, 190, Math.max(190, Math.min(480, room() - (shown ? 240 : 0))));
  $("side").style.width = `${left}px`;
  const def = innerWidth * 0.42;
  const float = innerWidth <= 1080; // 窄窗口里右栏是浮层，可以盖住对话
  $("panel").style.width = `${clamp(saved.wide || def, 240, Math.max(240, float ? innerWidth * 0.92 : room() - (folded ? 0 : left)))}px`;
  $("grip-side").hidden = folded;
  $("grip-panel").hidden = !shown;
  $("grip-panel").style.right = float ? `${$("panel").offsetWidth - 4}px` : "";
}
const resize = (key, v) => { store("widths", { ...store("widths"), [key]: v }); sizes(); };
grip($("grip-side"), { label: "拖动调整左侧栏宽度", sign: 1, get: () => $("side").offsetWidth, set: (v) => resize("side", v), reset: () => resize("side", 0) });
grip($("grip-panel"), { label: "拖动调整右侧栏宽度", sign: -1, get: () => $("panel").offsetWidth, set: (v) => resize("wide", v), reset: () => resize("wide", 0) });
addEventListener("resize", () => sizes());
const clock = (t) => new Date(t * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const day = (t) => new Date(t * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const span = (s) => (s < 60 ? `${Math.max(1, Math.round(s))} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`);
const count = (n) => (n >= 1e4 ? `${(n / 1e4).toFixed(1)} 万` : String(n));
const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const live = (r) => ["running", "waiting_plan", "waiting_quota", "waiting_site"].includes(r?.status);
const isDark = () => (localStorage.theme || "auto") === "dark" || ((localStorage.theme || "auto") === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);

const canvas = h("canvas", { "aria-hidden": "true" });
let booted = false, paintHome;
function theme(next) {
  if (next) localStorage.theme = next;
  document.documentElement.dataset.theme = isDark() ? "dark" : "light";
  window.shell?.theme({ light: "light", dark: "dark" }[localStorage.theme] || "system");
  if (booted) { files.recolor(); if (route.page === "new") drawHome(); }
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => theme());
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };
const open = (id) => go("#/c/" + id);

// —— 侧栏 ——
function topbar() {
  $("topbar").replaceChildren(
    iconButton("menu", "菜单", (e) => menu(e.currentTarget, [
      { label: "新建对话", hint: "Ctrl + J", icon: "plus", run: () => go("#/new") }, { label: "搜索", hint: "Ctrl + K", icon: "search", run: find }, null,
      "外观", ...[["auto", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([id, label]) => ({ label, checked: (localStorage.theme || "auto") === id, run: () => theme(id) })), null,
      // 桌宠的开关放一个在这里，点一下就出来或收起，不用进设置；只在桌面程序里有
      ...(window.shell?.pet ? [{ label: "桌宠", checked: S.config.pet?.on === true, run: act(async () => { S = await api("config", { pet: { on: !S.config.pet?.on } }); petTell(); if (route.page === "settings") settingsPage(); }) }, null] : []),
      { label: "面板", run: () => go("#/usage") }, { label: "配置", run: () => { confWant = "set"; go("#/usage"); } }, { label: "设置", run: () => go("#/settings") }])),
    iconButton("sidebar", "收起侧栏", () => fold(true)), iconButton("back", "后退", () => history.back()), iconButton("forward", "前进", () => history.forward()));
}
function fold(on) { document.body.classList.toggle("folded", on); localStorage.folded = on ? "1" : ""; render(); }
function nav() {
  const item = (ic, label, run, page) => h("button", { onclick: run, "aria-current": route.page === page ? "page" : null, className: "item" }, icon(ic), label);
  $("nav").replaceChildren(item("plus", "新建", () => go("#/new"), "new"), item("search", "搜索", find), item("library", "资料库", () => go("#/library"), "library"), item("gauge", "面板", (e) => { const r = e.currentTarget.getBoundingClientRect(); reveal = [r.left + 21, r.top + r.height / 2]; go("#/usage"); }, "usage"));
}
function manage(anchor, r) {
  menu(anchor, [
    { label: r.pinned ? "取消置顶" : "置顶", run: () => api(`runs/${r.id}/update`, { pinned: !r.pinned }) },
    { label: "重命名", run: async () => { const v = await ask({ title: "重命名对话", fields: [{ label: "名字", value: r.title }], ok: "保存" }); if (v) await api(`runs/${r.id}/update`, { title: v[0] }); } },
    { label: "派生新对话", hint: "带上全部内容，另走一条路", disabled: live(r), run: async () => open((await api(`runs/${r.id}/fork`, {})).id) },
    { label: "导出为 Markdown", run: () => save(r) }, null,
    { label: "删除", danger: true, disabled: live(r), run: async () => {
      if (!(await ask({ title: "删除这个对话？", text: `“${r.title}”会被永久删除，不能恢复。`, ok: "删除", danger: true }))) return;
      await api(`runs/${r.id}/delete`, {});
      if (route.id === r.id) go("#/new");
    } }]);
}
async function save(r) {
  const { text } = await api(`runs/${r.id}/export`);
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  h("a", { href: url, download: r.title.replace(/[\\/:*?"<>|]/g, "_") + ".md" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function list() {
  const shut = new Set(store("shut") || []), ids = new Set(S.runs.map((r) => r.id));
  const kids = (id) => S.runs.filter((r) => r.parent === id);
  const row = (r, child) => [h("div", { className: `item${child ? " child" : ""}`, "aria-current": route.id === r.id ? "page" : null, title: r.title },
    h("button", { className: "open", "aria-label": r.title, onclick: () => open(r.id) }),
    r.status === "running" ? h("i", { className: "mark busy", title: "进行中" }) : ["ready", "waiting_plan", "waiting_quota", "waiting_site"].includes(r.status) && h("i", { className: "mark", title: "等你处理" }),
    h("span", { className: "name" }, r.title), iconButton("more", `管理 ${r.title}`, (e) => manage(e.currentTarget, r))), !child && !r.pinned && kids(r.id).filter((k) => !k.pinned).map((k) => row(k, true))];
  const group = (key, title, tip, rows) => rows.length ? h("section", { className: "group" },
    h("button", { title: tip, "aria-expanded": String(!shut.has(key)), onclick: () => { shut.has(key) ? shut.delete(key) : shut.add(key); store("shut", [...shut]); list(); } }, h("span", {}, title), icon(shut.has(key) ? "right" : "down", 13)),
    !shut.has(key) && rows.map((r) => row(r))) : null;
  // 派生的对话跟在原对话下面；隔了多层或原对话已删、已置顶时单独列出。
  const parent = (r) => S.runs.find((p) => p.id === r.parent);
  const top = S.runs.filter((r) => !r.pinned && (!ids.has(r.parent) || parent(r).pinned || ids.has(parent(r).parent)));
  const folders = [...new Set(top.map((r) => r.workspace))].filter(Boolean);
  const at = $("list").scrollTop;
  $("list").replaceChildren(...[group("pinned", "已置顶", "", S.runs.filter((r) => r.pinned)), ...folders.map((f) => group(f, base(f), f, top.filter((r) => r.workspace === f))),
    group("none", "无文件夹", "", top.filter((r) => !r.workspace)), !S.runs.length && h("p", { className: "soft small", style: "padding:14px 10px" }, "还没有对话。")].filter(Boolean));
  $("list").scrollTop = at;
}
const left = (b) => (b.quota.length ? Math.round(Math.min(...b.quota.map((q) => q.left_pct))) : null);
// 查不到剩余额度的那几家（千问的命令行没有这个功能，千问、智谱、Kimi 和动手的 DeepSeek 都走它）：改成显示星枢自己记下的已用量。
// 数字是读入加输出的 tokens，按本机的日期算今天和本月。它是用掉的，不是剩下的。
const usedText = (b, short) => (!b.used ? "" : b.used.today ? `${short ? "今天" : "今天用了"} ${count(b.used.today)}` : "今天还没用");
function stateText(b) {
  if (b.busy) return "工作中";
  if (b.state === "cooling") return `冷却到 ${clock(b.cool_until)}`;
  if (b.state !== "ready") return b.reason;
  return left(b) !== null ? `剩 ${left(b)}%${b.level === 2 ? "，快到底" : b.level ? "，省着用" : ""}` : b.used ? usedText(b) : b.verified ? "可用" : "待确认";
}
function account() {
  const away = S.bodies.filter((b) => b.state !== "ready"), pct = S.bodies.map(left).filter((x) => x !== null), low = pct.length ? Math.min(...pct) : 100;
  $("account").replaceChildren(h("span", { className: "dots" }, stars().map((b) => h("i", { className: `dot ${b.id} ${b.state === "ready" ? "" : "off"}` }))),
    h("span", { className: "grow" }, away.length === S.bodies.length ? "各家都没就绪" : away.length ? `缺 ${away.map((b) => b.label).join("、")}` : `${stars().length} 家齐全`), icon("down", 14),
    pct.length > 0 && h("i", { className: "ring", style: `--p:${low}%`, title: `最紧的一家还剩 ${low}%` }));
  $("account").onclick = (e) => menu(e.currentTarget, [...S.bodies.map((b) => h("div", { className: b.id, style: "padding:5px 10px" },
    h("div", { className: "row" }, h("i", { className: `dot ${b.state === "ready" ? "" : "off"}` }), h("span", { className: "grow" }, b.label), h("span", { className: "soft small" }, stateText(b))),
    b.id === "claude" && S.claude?.advising && h("small", {}, "借的是 Gemini 自带的那份额度，只当顾问"),
    b.quota.map((q) => h("small", {}, `${quotaName(q.window)} 剩 ${Math.round(q.left_pct)}%${q.resets_at ? `，${day(q.resets_at)} 重置` : ""}`)),
    b.used && h("small", {}, `本月用了 ${count(b.used.month)} tokens。查不到剩余额度，这是已用量`))), null,
    S.deepseek.balance.length > 0 && h("div", { className: "row", style: "padding:5px 10px" }, h("i", { className: "dot", style: "--c:var(--deepseek)" }), h("span", { className: "grow" }, "DeepSeek"), h("span", { className: "soft small" }, `余额 ${money(S.deepseek)}`)), S.deepseek.balance.length > 0 && null,
    loadBox(), null,
    { label: "面板", run: () => go("#/usage") }, { label: "配置（模型、分工、技能）", run: () => { confWant = "set"; go("#/usage"); } }, { label: "设置", run: () => go("#/settings") }], { up: true, wide: true });
}
// 额度弹窗里的“本程序占用”：星枢自己此刻占了多少 CPU 和内存，开着弹窗时每两秒更新一次，关了就停。
// 后台和它拉起来的模型命令行由后台统计（/api/load）；界面那几个进程（窗口、内置浏览器、显卡进程）由桌面外壳统计（shell.load）。
// 在普通浏览器里打开时没有外壳：窗口要是后台自己拉起来的，就用后台算的那一份；都没有就不列“界面”。
const size = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
function loadBox() {
  const box = h("div", { className: "load", title: "CPU 是占整台电脑（所有核）的百分之几；内存按独占的算，和任务管理器的数字会有些出入" }, h("div", { className: "row" }, h("span", { className: "grow" }, "本程序占用"), h("span", { className: "soft small" }, "正在量……")));
  const NAME = { ui: "界面", server: "后台", tools: "模型命令行" };
  const tick = async () => {
    const [back, shell] = await Promise.all([api("load").catch(() => null), window.shell?.load ? window.shell.load().catch(() => null) : null]);
    if (!box.isConnected) return;
    const parts = (back?.parts || []).filter((p) => p.id !== "ui" || !shell).map((p) => ({ ...p })), mine = parts.find((p) => p.id === "ui");
    if (shell) parts.unshift({ id: "ui", ...shell }); else if (mine) parts.unshift(parts.splice(parts.indexOf(mine), 1)[0]);
    const shown = parts.filter((p) => p.count > 0 || p.id === "tools"), cpu = shown.reduce((n, p) => n + p.cpu, 0), mem = shown.reduce((n, p) => n + p.mem, 0);
    if (!shown.length) return box.replaceChildren(h("div", { className: "row" }, h("span", { className: "grow" }, "本程序占用"), h("span", { className: "soft small" }, "这个系统上量不了")));
    box.replaceChildren(h("div", { className: "row" }, h("span", { className: "grow" }, "本程序占用"), h("b", {}, `CPU ${cpu.toFixed(1)}%`), h("b", {}, `内存 ${size(mem)}`)),
      ...shown.map((p) => h("div", { className: "row part" }, h("span", { className: "grow" }, NAME[p.id], p.id === "tools" && (p.count ? `（${p.count} 个在跑）` : "（没在跑）")), h("small", {}, `${p.cpu.toFixed(1)}%`), h("small", {}, size(p.mem)))));
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 0);
  return box;
}
const QUOTA = { "5h": "5 小时", weekly: "每周", "7 天": "每周" };
const quotaName = (w) => { const [span, only] = w.split(" · "); return (QUOTA[span] || span) + (only ? `（仅 ${only}）` : ""); };
const money = (d) => (d.balance.some((b) => +b.total) ? d.balance.filter((b) => +b.total) : d.balance.slice(0, 1)).map((b) => `${{ CNY: "¥", USD: "$" }[b.currency] || b.currency + " "}${b.total}`).join("、");
function updateButton() {
  const u = S.update, box = $("update"), busy = u.percent !== null;
  box.hidden = !u.latest;
  if (!u.latest) return;
  box.disabled = busy;
  box.title = u.error;
  box.replaceChildren(h("i", { className: "dot" }), h("span", { className: "grow" }, busy ? `正在下载 ${u.latest}，${u.percent}%` : u.ready ? `重启并更新到 ${u.latest}` : u.error ? "下载失败，点这里重试" : `有新版 ${u.latest}，点这里下载`));
  box.onclick = act(async () => {
    if (!u.ready) { S = await api("update/download", {}); return updateButton(); }
    if (!(await ask({ title: `更新到 ${u.latest}？`, text: "星枢会关闭，在后台装好新版，再自动打开，大约半分钟。对话、设置和资料库都会保留。", ok: "重启并更新" }))) return;
    await api("update/install", {});
    if (window.shell?.quit) window.shell.quit(); else window.close(); // 设了“关窗口收到托盘”的话，光关窗口退不掉
  });
}
// Claude 换了来路（订阅的 ↔ 借 Gemini 自带的），分工跟着换：告诉用户一声。只在真的变了的时候说，刚装好第一次打开不说。
const strategyText = () => (S.claude?.advising ? `${S.claude.choice === "auto" ? S.claude.why || "订阅版的 Claude 现在用不了" : "照你的设置"}，已改借 Gemini 自带的那份额度：Claude 只当顾问，Gemini 主持、GPT 写代码。` : `${S.claude?.choice === "auto" ? "订阅版的 Claude 能用了" : "照你的设置"}，已换回常规分工：Claude 写代码。`);
function strategyNote() {
  const now = S.claude?.advising ? "1" : "0", was = localStorage.advising;
  localStorage.advising = now;
  if (was !== undefined && was !== now) toast(strategyText());
}
function side() {
  strategyNote(); shellTell();
  topbar(); nav(); list(); account(); updateButton();
  $("demo").hidden = !S.demo;
  const waiting = S.runs.filter((r) => ["waiting_plan", "waiting_quota", "waiting_site", "ready"].includes(r.status)).length;
  document.title = `${waiting ? `(${waiting}) ` : ""}星枢${S.edition ? " · " + S.edition : ""}`;
}
function find() {
  closeMenu();
  const hits = h("div", { className: "hits" }), box = h("dialog", { className: "dialog find", onclose: () => box.remove() });
  let turn = 0;
  const show = async () => {
    const mine = ++turn, q = input.value.trim();
    const rows = q ? await api("search?q=" + encodeURIComponent(q)) : S.runs.slice(0, 8).map((r) => ({ ...r, snippet: r.workspace ? base(r.workspace) : "" }));
    if (mine !== turn) return;
    hits.replaceChildren(...(rows.length ? rows.map((r) => h("button", { onclick: () => { box.close(); open(r.id); } }, r.title, h("small", {}, r.snippet))) : [h("p", { className: "soft", style: "padding:12px" }, "没有找到。")]));
  };
  const input = h("input", { placeholder: "搜索所有对话", "aria-label": "搜索所有对话", oninput: act(show), onkeydown: (e) => {
    if (e.key === "Enter") hits.querySelector("button")?.click();
    if (e.key === "ArrowDown") { e.preventDefault(); hits.querySelector("button")?.focus(); } } });
  box.append(input, hits);
  document.body.append(box);
  box.addEventListener("pointerdown", (e) => { if (e.target === box) box.close(); });
  box.showModal();
  show();
}

// —— 发送设置 ——
// 平时自动选人；用户在输入框旁点名后才固定用那一家。
const chosen = () => store("chosen");
const bySlug = (body) => body === "gemini" || S.config.bodies[body]?.via === "agy"; // 走 agy 的，思考强度写在模型名里
function current(body) {
  const p = (store("picks") || {})[body];
  if (p) return p;
  const cfg = S.config.bodies[body];
  if (!bySlug(body)) return { model: cfg.model, effort: cfg.effort };
  const m = cfg.model.match(/^(.*)-(low|medium|high|xhigh|max)$/);
  return m ? { model: m[1], effort: m[2] } : { model: cfg.model, effort: "" };
}
const modelName = (body, id) => (S.models[body] || []).find((m) => m.id === id)?.label || id || "默认模型";
function pickModel(anchor, redraw) {
  const who = chosen(), now = who && current(who), efforts = who ? (S.models[who] || []).find((m) => m.id === now.model)?.efforts || [] : [];
  const set = (body, pick) => { store("chosen", body); if (pick) store("picks", { ...store("picks"), [body]: pick }); redraw(); };
  menu(anchor, [{ label: "自动", hint: S.config.workflow.advisor ? "Gemini 日常回答和定方案，GPT 写代码，Claude 只当顾问" : "按特长选人：Claude 写作和代码，GPT 逻辑推理，Gemini 看图和长文档", checked: !who, run: () => set(null) },
    ...S.bodies.flatMap((b) => [`${b.label}${b.state === "ready" ? "" : `（${b.reason}）`}`, ...(S.models[b.id] || []).map((m) => ({
      label: m.label, checked: who === b.id && now.model === m.id, disabled: b.state === "off" || b.state === "missing",
      run: () => { const old = current(b.id).effort; set(b.id, { model: m.id, effort: m.efforts.includes(old) ? old : m.efforts.includes("medium") ? "medium" : m.efforts[0] || "" }); } }))]),
    efforts.length > 0 && null, efforts.length > 0 && "思考强度", ...efforts.map((e) => ({ label: EFFORT[e], checked: now.effort === e, run: () => set(who, { ...now, effort: e }) }))], { up: true, align: "right", wide: true });
}

// 从资料库里挑文件。返回选中的几份。
async function pickDocs() {
  const { docs } = await api("library"), picked = new Set();
  return new Promise((done) => {
    const rows = h("div", { className: "hits" }), ok = h("button", { className: "primary", disabled: true, onclick: () => box.close("ok") }, "添加");
    const show = () => {
      const q = input.value.trim().toLowerCase(), hit = docs.filter((x) => x.name.toLowerCase().includes(q));
      rows.replaceChildren(...(hit.length ? hit.map((x) => h("label", { className: "pick" }, h("input", { type: "checkbox", checked: picked.has(x.id), onchange: (e) => {
        e.target.checked ? picked.add(x.id) : picked.delete(x.id);
        ok.disabled = !picked.size; ok.textContent = picked.size ? `添加 ${picked.size} 份` : "添加"; } }), h("span", { className: "grow" }, x.name), h("small", {}, day(x.at))))
        : [h("p", { className: "soft", style: "padding:12px" }, docs.length ? "没有找到。" : "资料库还是空的，先到“资料库”里上传。")]));
    };
    const input = h("input", { placeholder: "在资料库里找", "aria-label": "在资料库里找", oninput: show });
    const box = h("dialog", { className: "dialog find", onclose: () => { box.remove(); done(box.returnValue === "ok" ? docs.filter((x) => picked.has(x.id)) : []); } },
      input, rows, h("div", { className: "row end", style: "padding:10px 14px" }, h("button", { onclick: () => box.close() }, "取消"), ok));
    document.body.append(box); box.showModal(); show();
  });
}

let freshFolder = ""; // 新对话选的文件夹，发出后清空：默认总是不选
// —— 输入框 ——
function composer(key) {
  const d = drafts.get(key) || { text: "", files: [] };
  drafts.set(key, d);
  const bound = () => (route.page === "chat" ? run?.workspace : freshFolder);
  const chips = h("div", { className: "files" }), opts = h("div", { className: "opts" }), btn = h("button", { className: "send" });
  // 这一轮正在跑、而输入框里又有字的时候，发送键是“排队”，所以另外给一个停止键：不用先把字删掉才能停
  const haltBtn = h("button", { className: "send halt", hidden: true, title: "停止这一轮（连按两次 Esc 也行）", "aria-label": "停止这一轮" }, icon("stop"));
  const box = h("textarea", { rows: 1, value: d.text, "aria-label": "消息" });
  const size = () => { box.style.height = "auto"; box.style.height = Math.min(260, box.scrollHeight) + "px"; };

  const add = act(async (files) => {
    for (const f of files) {
      if (f.size > 100e6) { toast(`${f.name} 超过 100 MB，加不了`); continue; }
      const saved = await api("upload", f, f.name || "粘贴的图片.png");
      if (saved.note) toast(saved.note);
      d.files.push({ ...saved, thumb: saved.image ? URL.createObjectURL(f) : "" });
    }
    draw();
  });
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: () => { add([...picker.files]); picker.value = ""; } });

  const send = act(async () => {
    const text = box.value.trim() || (d.files.length ? "看看这些文件" : "");
    if (!text) return;
    const known = S.config.projects[bound()] || {}, who = chosen(), pick = who ? current(who) : {};
    // 怎么做交给后台判断；计划、侦察这些开关用设置里的。
    const msg = { mode: "auto", text, files: d.files.map(({ path }) => ({ path })), options: { body: who || "", model: pick.model, effort: pick.effort, check: known.check || "", setup: known.setup || "" } };
    const made = route.page === "chat" ? await api(`runs/${run.id}/send`, msg) : await api("runs", { ...msg, workspace: freshFolder });
    freshFolder = "";
    d.text = box.value = ""; d.files = [];
    if (made.id) open(made.id); else { draw(); size(); }
  });
  const stop = act(() => api(`runs/${run.id}/cancel`, {}));

  function folder(anchor) {
    if (route.page === "chat" && run.workspace) return toast("这个对话已经绑定了项目。换项目请新建对话。");
    const use = async (path) => {
      if (route.page === "chat") await api(`runs/${run.id}/update`, { workspace: path }); else { freshFolder = path; if (path) panel = localStorage.panel = "files"; drawPanel(); }
      draw();
    };
    const recent = Object.entries(S.config.projects).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 8).map(([p]) => p);
    menu(anchor, [{ label: "不选文件夹", hint: "聊天、看文档都不用选；做新东西会自动新建", checked: !bound(), run: () => { freshFolder = ""; draw(); drawPanel(); } }, recent.length > 0 && null, recent.length > 0 && "最近的项目",
      ...recent.map((p) => ({ label: base(p), hint: p, checked: bound() === p, run: () => use(p) })), null,
      { label: "选择文件夹…", icon: "folder", run: async () => { const { path } = await api("pick-folder", { initial: bound() || "" }); if (path) await use(path); } }], { up: true, wide: true });
  }
  async function commands() {
    const path = bound();
    if (!path) return toast("先选项目文件夹");
    const known = S.config.projects[path] || {};
    const v = await ask({ title: `${base(path)} 的检查命令`, text: "协作开发每次改完都会自动运行，没通过就返工。只会运行你在这里填的命令。", ok: "保存",
      fields: [{ label: "检查命令", value: known.check, hint: "例如 npm test" }, { label: "准备命令，首次检查前运行一次", value: known.setup, hint: "例如 npm ci" }] });
    if (v) { S = await api("config", { projects: { [path]: { ...known, check: v[0].trim(), setup: v[1].trim() } } }); draw(); }
  }
  async function notes() {
    const path = bound();
    if (!path) return toast("先选项目文件夹");
    const got = await api("notes", { workspace: path });
    const v = await ask({ title: `${base(path)} 的项目笔记`, ok: "保存", text: S.config.workflow.memory ? "每次任务做完会自动更新；以后在这个项目里开新对话，也会带上它。可以直接改，清空就是全部忘掉。" : "自动记笔记已经在设置里关掉了，这里的内容不会再更新，也不会带给模型。",
      fields: [{ label: "笔记", value: got.text, rows: 14, hint: "还没有笔记。做完一个任务后会自动出现，也可以自己先写几条。" }] });
    if (v) { await api("notes", { workspace: path, text: v[0] }); toast("已保存"); }
  }
  // / 菜单：你自己写的技能，加上装进来的技能包里勾选过的那些（同名时用你自己写的）
  const packed = () => (S.packs || []).flatMap((p) => p.skills.filter((s) => s.picked && !S.skills.some((own) => own.name === s.name)).map((s) => ({ ...s, pack: p.name })));
  const use = (name) => () => { box.value = `/${name} ${box.value.replace(/^\/\S*\s*/, "")}`; d.text = box.value; size(); box.focus(); };
  const skills = (anchor) => menu(anchor, [...S.skills.map((s) => ({ label: "/" + s.name, hint: s.text.slice(0, 46), run: use(s.name) })),
    ...packed().map((s) => ({ label: "/" + s.name, hint: `${s.scripts ? "要运行脚本 · " : ""}${s.description || s.pack}`.slice(0, 46), run: use(s.name) })),
    null, { label: "管理技能", run: () => go("#/models") }], { up: true, wide: true });
  // 总的命令开关：打开以后三家在动手的步骤里都能自己运行命令。打开前说清楚后果，关掉不用问。
  const cmdSwitch = act(async () => {
    const on = !S.config.workflow.commands;
    if (on && !(await ask({ title: "允许模型运行命令？", ok: "打开", text: "打开以后，Claude、GPT、Gemini 在动手的步骤里（你用 @ 点名让它做，或者协作开发里写代码）可以自己运行命令，不再一条一条问你：装依赖、跑测试、运行技能包里的脚本、用命令下载东西都可以。\n\n命令是在你电脑上直接运行的，隔离副本管不住它：它能改动、删除项目以外的文件。只在需要时打开，用完关掉。\n\n只是回答问题的步骤仍然不能运行命令。这个开关对所有对话都生效。" }))) return;
    S = await api("config", { workflow: { commands: on } });
    toast(on ? "已打开：动手的步骤可以运行命令" : "已关闭：命令按各家自己的开关来");
    draw();
  });

  function draw() {
    const who = chosen(), pick = who && current(who), path = bound(), busy = route.page === "chat" && live(run);
    chips.hidden = !d.files.length;
    chips.replaceChildren(...d.files.map((f) => h("span", { className: "chip" }, f.thumb ? h("img", { src: f.thumb, alt: "" }) : icon("file", 14), h("span", {}, f.name), iconButton("close", `移除 ${f.name}`, () => { d.files = d.files.filter((x) => x !== f); draw(); }))));
    opts.replaceChildren(
      h("button", { title: path || "可以不选", onclick: (e) => folder(e.currentTarget) }, icon("folder", 15), h("span", {}, path ? base(path) : "不选文件夹")),
      h("button", { className: `cmd${S.config.workflow.commands ? " on" : ""}`, "aria-pressed": String(!!S.config.workflow.commands), title: S.config.workflow.commands ? "现在：动手的步骤可以自己运行命令。点一下关掉" : "现在：模型不能自己运行命令（各家按自己的开关）。点一下打开", onclick: cmdSwitch },
        h("b", { "aria-hidden": "true" }, ">_"), h("span", {}, S.config.workflow.commands ? "命令：开" : "命令：关")),
      h("button", { className: `right ${who || ""}`, title: "选谁来做，默认自动", onclick: (e) => pickModel(e.currentTarget, draw) }, who ? h("i", { className: "dot" }) : icon("spark", 14), h("span", {}, who ? modelName(who, pick.model) : "自动选模型"), who && pick.effort && h("b", {}, EFFORT[pick.effort] || pick.effort)));
    const empty = !box.value.trim() && !d.files.length, halt = busy && empty;
    btn.className = `send${halt ? " halt" : ""}`;
    btn.title = halt ? "停止" : busy ? (run.status === "waiting_plan" ? "按这条意见重做计划" : "排队，这一轮结束后发送") : "发送";
    btn.setAttribute("aria-label", btn.title);
    btn.replaceChildren(icon(halt ? "stop" : "up"));
    btn.disabled = !halt && empty;
    btn.onclick = halt ? stop : send;
    haltBtn.hidden = !(busy && !empty); haltBtn.onclick = stop;
    box.placeholder = route.page !== "chat" ? "想做什么？输入 / 用技能，输入 @ 点名让谁来看" : run?.status === "waiting_plan" ? "想改计划就写在这里" : busy ? "继续写，这一轮结束后会自动发送" : "回复";
  }
  // 打出 @ 就列出几家让你点：点一家是让它直接回答，点两家以上是让它们各自独立回答、主持人综合
  const mention = (anchor) => menu(anchor, S.bodies.filter((b) => b.state === "ready").map((b) => ({ label: "@" + b.label, hint: S.config.workflow.advisor === b.id ? "顾问" : S.config.roles.host?.[0] === b.id ? "主持人" : "", run: () => {
    const at = box.selectionStart, v = box.value; box.value = `${v.slice(0, at)}${b.label} ${v.slice(at)}`; d.text = box.value; box.focus(); box.selectionStart = box.selectionEnd = at + b.label.length + 1; size(); draw(); } })), { up: true });
  box.addEventListener("input", (e) => { d.text = box.value; size(); draw(); if (box.value === "/") skills(box);
    const at = box.selectionStart; if (e.data === "@" && !/[A-Za-z0-9.]/.test(box.value[at - 2] || "")) mention(box); });
  box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (box.value.trim() || d.files.length) send(); } });
  box.addEventListener("paste", (e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); add(files); } });

  const el = h("div", { className: "composer" }, chips, h("div", { className: "write" },
    iconButton("plus", "添加", (e) => { const a = e.currentTarget; menu(a, [{ label: "本地文件或图片", hint: "也可以直接粘贴或拖进来", icon: "file", run: () => picker.click() }, { label: "从资料库选", hint: "用之前上传过的文档", icon: "library", run: async () => { for (const x of await pickDocs()) if (!d.files.some((f) => f.path === x.path)) d.files.push({ ...x, thumb: "" }); draw(); box.focus(); } }, { label: "技能", hint: "常用的提示词", icon: "plug", run: () => skills(a) }, bound() && { label: "检查命令", hint: "改完代码自动运行", icon: "code", run: commands }, bound() && { label: "项目笔记", hint: "跨对话记住的目标、约定和进展", icon: "outline", run: notes }], { up: true, wide: true }); }),
    box, picker, haltBtn, btn), opts);
  el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("drop"); });
  el.addEventListener("dragleave", () => el.classList.remove("drop"));
  el.addEventListener("drop", (e) => { e.preventDefault(); el.classList.remove("drop"); add([...e.dataTransfer.files]); });
  draw();
  requestAnimationFrame(size);
  return { el, draw, focus: () => box.focus() };
}
let dock = null;

// —— 对话内容 ——
function planView(p) {
  const part = (title, items) => items?.length ? [h("h3", {}, title), h("ul", {}, items.map((x) => h("li", {}, inline(x))))] : [];
  return h("div", { className: "md" }, h("p", {}, inline(p.summary || "")), h("ol", {}, (p.steps || []).map((s) => h("li", {}, h("b", {}, s.title), "　", inline(s.detail)))),
    part("两版方案的分歧", p.differences), part("怎样算完成", p.acceptance), part("风险", p.risks), part("想问你", p.questions), p.files?.length ? h("p", { className: "small soft" }, "涉及文件：" + p.files.join("、")) : null);
}
const tail = (s) => {
  const last = s.log.at(-1);
  if (["plan", "draft", "review"].includes(s.role) && last?.[0] === "text" && /^\s*[{`]/.test(last[1])) return "正在整理结果……"; // 结构化输出，不给人看原文
  return last ? last[1].split("\n").filter((x) => x.trim()).pop()?.slice(0, 90) : "";
};
// 用过的工具，一次一行。连着几次一模一样的（同一个文件、同一个词）并成一行，后面标 ×N；总次数还是按实际调用算。
const tools = (s) => {
  const rows = [], all = s.log.filter(([k]) => k === "tool");
  for (const [, t] of all) { const last = rows.at(-1); if (last && last[0] === t) last[1]++; else rows.push([t, 1]); }
  return Object.assign(rows.map(([t, n]) => h("div", { title: n > 1 ? `${t}（连着 ${n} 次）` : t }, t, n > 1 && h("small", { className: "soft" }, ` ×${n}`))), { count: all.length });
};
// —— 群聊式的展示 —— 每一步是某一家说的一句话：有头像、名字，旁边标着它这一步在干什么。星枢自己（检查、截图、省额这些）也算一位。
const FACE = { claude: "C", gpt: "G", gemini: "✦", deepseek: "D", host: "枢" };
const ROUTED = { open: "打开网页就行", chat: "直接回答", council: "请几家各自说说看法", build: "要动手做，走协作开发", browse: "要在浏览器里替你操作" };
// 主持人把事情交出去时，对话里写明它决定了什么
const HANDED = { council: "请几家各自独立回答，再综合", judge: "请审查的几家各自独立判断，最后给出过还是不过", each: "请它们各自回答，不综合", talk: "按分工讨论", build: "要改文件，交给协作开发（出方案、写、审）", browse: "在右侧的浏览器里替你操作", open: "打开网页给你看", delegate: "交给更合适的一家来答" };
// —— 量气泡的高度 ——
// 气泡要不要显示“展开”，得量一下内容有没有超出，这要读排版的结果。一条一条量的话，每量一次浏览器就把整页重排一遍：
// 480 条消息的对话，打开要三秒，全花在这上面。所以攒到一帧里一起量（先全改、再全读、最后全写，只排一次版），
// 而且只量滚到视野附近的；没滚到的那些，滚到了再量。
const fitQueue = new Set();
let fitTimer = 0;
function fitAll() {
  fitTimer = 0;
  const list = [...fitQueue].filter((n) => n.isConnected); fitQueue.clear();
  const tops = list.map((n) => n.bubble.scrollTop);
  for (const n of list) n.bubble.classList.add("shut");
  const tall = list.map((n) => n.bubble.scrollHeight > n.bubble.clientHeight + 6);
  list.forEach((n, i) => { const b = n.bubble; b.classList.toggle("shut", !b.classList.contains("open")); n.more.hidden = !tall[i]; b.scrollTop = n.stick ? b.scrollHeight : tops[i]; n.stick = false; });
}
const fitSoon = (node) => { fitQueue.add(node); if (!fitTimer) fitTimer = requestAnimationFrame(fitAll); };
const inView = new IntersectionObserver((seenNow) => { for (const e of seenNow) if (e.isIntersecting) { inView.unobserve(e.target); fitSoon(e.target); } }, { rootMargin: "800px 0px" });
// fold：这条消息的编号。给了就是固定高度的气泡：内容多了在气泡里用滚轮看，点“展开”才撑开；wide 表示默认就是展开的。
function say(who, does, meta, body, { busy = false, cls = "", extra = null, fold = "", wide = false, since = 0 } = {}) {
  const on = fold ? opened.get(fold) ?? wide : true, bubble = h("div", { className: `bubble ${fold ? (on ? "open" : "shut") : ""}` }, body);
  const more = fold && h("button", { className: "plain small more", hidden: true, onclick: () => {
    const now = !bubble.classList.contains("open"); opened.set(fold, now); bubble.classList.toggle("open", now); bubble.classList.toggle("shut", !now); more.textContent = now ? "收起" : "展开";
  } }, on ? "收起" : "展开");
  // 画到页面上以后才量得出高度：装得下就不显示按钮。新画出来的等滚到视野里再量（见上面）；fit 是内容变了以后马上量这一条。
  const fit = () => { const top = bubble.scrollTop; bubble.classList.add("shut"); const tall = bubble.scrollHeight > bubble.clientHeight + 6; bubble.classList.toggle("shut", !bubble.classList.contains("open")); more.hidden = !tall; bubble.scrollTop = top; };
  // 四家用图片头像（来源和许可见 web/avatars/README.md）；图片不在或者加载不出来，就退回字母。
  // 星枢自己（检查、截图、点名这些）用的是它自己的形象 host.jpg。
  const face = NAMES[who] || who === "host" ? h("img", { src: `/avatars/${who}.jpg`, alt: "", draggable: false, onerror: (e) => FACE[who] && e.target.replaceWith(FACE[who]) }) : FACE[who]; // 后来登记的成员没有现成的字母，交给最底下那个画色块的去换
  // since：这一步是什么时候开始的。还在跑的时候，名字旁边每秒更新一次已经用了多久，看得出它是在干活还是卡住了。
  const node = Object.assign(h("div", { className: `msg ${who} ${cls}` }, h("div", { className: "face", "aria-hidden": "true" }, face),
    h("div", { className: "said" }, h("div", { className: "meta" }, h("b", {}, NAMES[who] || "星枢"), does && h("span", { className: "does" }, does), meta && h("span", { className: "small soft" }, meta),
      busy && since > 0 && h("span", { className: "small soft tick", "data-from": since }, span(Date.now() / 1000 - since)), busy && h("i", { className: "mark busy" }), extra), bubble, more)),
    { fit: fold ? fit : null, busy, bubble, more, stick: busy }); // stick：正在往外冒字的那条，第一次量完自动跟到气泡最底下
  if (fold) inView.observe(node);
  return node;
}
setInterval(() => { for (const el of document.querySelectorAll(".tick")) el.textContent = span(Date.now() / 1000 - el.dataset.from); }, 1000);
// —— 对话重画时不闪、不跳 ——
// 后台每送来一点新内容，界面就要更新一次。以前是把这一轮整个重建，你正在看的气泡也跟着被换掉，滚动位置回到最上面。
// 现在：内容没变的消息原样不动；变了的那一条只换气泡里面的东西，气泡本身还是原来那个。
const near = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 28;
function keep(old, key, sig, make) {
  const was = old?.get(key);
  if (was && was.sig === sig) return was;
  const node = Object.assign(make(), { sig });
  node.dataset.key = key;
  const pick = (el, q) => el?.querySelector(`:scope > .said > ${q}`), ob = pick(was, ".bubble"), nb = pick(node, ".bubble"), om = pick(was, ".more"), nm = pick(node, ".more");
  if (!ob || !nb || !om !== !nm) return node; // 以前没有，或者样子差得太多：整条换掉
  inView.unobserve(node); // 新做的这条只是拿来拆零件的，不会上屏
  const follow = near(ob), top = ob.scrollTop;
  if (was.className.split(" ")[1] !== node.className.split(" ")[1]) was.querySelector(":scope > .face").replaceWith(node.querySelector(":scope > .face")); // 这一步刚开始时还不知道由谁来做，定下来以后头像要换成它的
  ob.replaceChildren(...nb.childNodes); ob.className = nb.className;
  pick(was, ".meta").replaceWith(pick(node, ".meta"));
  if (om) om.textContent = nm.textContent;
  Object.assign(was, { className: node.className, sig, busy: node.busy });
  was.fit?.();
  ob.scrollTop = node.busy && follow ? ob.scrollHeight : top; // 你往上翻着看的时候不拽你；你停在最底下，它就接着往下跟
  return was;
}
/** 把 parent 的孩子换成 nodes，留下来的节点不挪窝（挪了它里面的滚动位置就丢了）。 */
function place(parent, nodes) {
  const stay = new Set(nodes);
  for (const c of [...parent.childNodes]) if (!stay.has(c)) c.remove();
  nodes.forEach((n, i) => { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] || null); });
}
// 正在往外冒的字：后台是一截一截送来的，照原样显示就一卡一卡。这里匀着往外放，零点几秒内追上；系统设了“减少动态效果”就直接显示。
const flow = new Map(); // 步骤编号 → { el, text, at }
let flowing = 0;
function stream(id, text) {
  const f = flow.get(id) || { text: "", at: 0 };
  if (!text.startsWith(f.text.slice(0, 40))) f.at = Math.max(0, text.length - 200); // 太长被截掉了开头：别从头再放一遍
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) f.at = text.length;
  f.text = text; f.at = Math.min(f.at, text.length);
  f.el = h("div", { className: "stream" }, md(text.slice(0, f.at)));
  flow.set(id, f);
  if (!flowing) flowing = requestAnimationFrame(pump);
  return f.el;
}
function pump() {
  flowing = 0;
  const box = $("scroll"), end = box && box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let more = false;
  for (const [id, f] of flow) {
    if (!f.el.isConnected) { flow.delete(id); continue; } // 这一步已经不在屏幕上了
    if (f.at >= f.text.length) continue;
    f.at = Math.min(f.text.length, f.at + Math.max(1, Math.ceil((f.text.length - f.at) / 14)));
    const bubble = f.el.closest(".bubble"), follow = bubble && near(bubble);
    f.el.replaceChildren(md(f.text.slice(0, f.at)));
    if (follow) bubble.scrollTop = bubble.scrollHeight;
    more ||= f.at < f.text.length;
  }
  if (end && box) box.scrollTop = box.scrollHeight;
  if (more) flowing = requestAnimationFrame(pump);
}
// final：这一轮最后要交给用户的那句话，不收起，边框亮一点，带复制按钮。
function stepMsg(t, s, final) {
  if (s.role === "user") return h("div", { className: "user" }, h("div", {}, s.text));
  const who = s.body || "host", busy = s.status === "running", d = s.data || {};
  const tag = ["council", "judge"].includes(t.mode) && !t.each && s.role === "answer" && Object.entries(t.sources).find(([, b]) => b === s.body)?.[0];
  const model = s.model ? modelName(s.body, bySlug(s.body) ? s.model.replace(/-(low|medium|high|xhigh|max)$/, "") : s.model) : "";
  const meta = [model, s.ended && s.role !== "check" ? span(s.ended - s.started) : "", final && t.light && !t.options.chosen ? "任务简单，自动用了轻量模型" : ""].filter(Boolean).join(" · ");
  const used = tools(s), findings = s.role === "review" ? d.findings || [] : [];
  let body;
  if (s.role === "route") body = h("p", {}, d.action ? `${ROUTED[d.action] || d.action}${d.action === "chat" && NAMES[d.who] ? `，交给 ${NAMES[d.who]}` : ""}${d.size === "light" ? "；事情简单，用轻量模型" : ""}。` : d.to?.length ? `这句话是接着对 ${d.to.map((b) => NAMES[b] || b).join("、")} 说的，交给${d.to.length > 1 ? "它们各自回答，不另外综合" : "它"}。` : d.size ? (d.size === "light" ? "这句话简单，主持人用轻量型号。" : "按正常难度处理。") : "", s.text && h("span", { className: "soft" }, `（${s.text}）`));
  else if (busy) { const partial = ["plan", "draft", "review"].includes(s.role) ? "" : s.log.filter(([k]) => k === "text").map(([, x]) => x).join("\n\n"); body = partial ? stream(s.id, partial) : h("p", { className: "soft" }, tail(s) || "正在想……"); }
  else if (s.status === "skipped") body = h("p", { className: "soft" }, s.text || "这一席缺席。");
  else if (s.status === "cancelled") body = h("p", { className: "soft" }, "停下了。");
  else if (["plan", "draft"].includes(s.role) && s.data) body = planView(d);
  else if (s.role === "check") body = [h("p", {}, d.why || (s.status === "failed" ? "检查没通过。" : "检查通过。")), s.text && h("details", { className: "used", open: s.status === "failed" && final }, h("summary", {}, "看输出"), h("pre", { className: "out" }, s.text))];
  else if (s.role === "shot") body = d.shots?.length ? [h("p", {}, `截了 ${d.shots.length} 张图，交给审查的人看。`), h("div", { className: "thumbs" }, d.shots.map((x) => thumb(x.path, x.label)))] : h("p", { className: "soft" }, s.text);
  else if (s.role === "review") { const writer = t.steps.slice(0, t.steps.indexOf(s)).filter((x) => x.role === "build" && x.body).at(-1)?.body;
    body = [h("p", {}, writer && writer !== s.body && h("span", { className: `at ${writer}` }, `@${NAMES[writer]} `), s.status === "failed" ? "没审完。" : findings.length ? `看完了，有 ${findings.length} 条意见。` : "看完了，没有发现问题。", d.summary && h("span", { className: "soft" }, inline(d.summary))),
    findings.map((f) => h("div", { className: "finding" }, h("span", { className: `sev ${f.severity}` }, SEV[f.severity] || f.severity), h("code", {}, f.file + (f.line ? `:${f.line}` : "")), h("p", {}, inline(f.issue)), f.suggestion && h("p", { className: "soft" }, "建议：", inline(f.suggestion))))]; }
  // 主持人把事情交出去的那一步：先是它说的理由，再明写它决定了什么，交出去的任务说明可以点开看
  else if (s.role === "host" && HANDED[d.do]) { const seats = ["council", "judge", "each"].includes(d.do) ? Object.values(t.sources || {}).filter((b) => NAMES[b]) : [], at = (b) => h("span", { className: `at ${b}` }, `@${NAMES[b]} `);
    body = [s.text && md(s.text), h("p", { className: "decide" }, h("b", {}, "决定："), d.do === "delegate" && NAMES[d.who] ? [at(d.who), "来答"] : d.do === "talk" && t.talk ? ["按分工讨论，", t.talk.makers.map(at), "提方案", t.talk.critics.length ? ["，", t.talk.critics.map(at), "挑毛病"] : "，互相挑毛病"] : seats.length ? [seats.map(at), d.do === "each" ? "各自回答，不综合" : d.do === "judge" ? "各自独立审查，最后给出过还是不过" : "各自独立回答，再综合"] : HANDED[d.do], d.do === "build" && d.simple ? "；事情小，走简化的流程" : "", d.do === "open" && d.task ? `：${d.task}` : "", "。"),
    d.task && d.do !== "open" && h("details", { className: "used" }, h("summary", {}, "交出去的任务说明"), h("pre", { className: "out" }, d.task))]; }
  else body = md(s.text || (s.status === "failed" ? "没完成。" : ""));
  const aside = s.role === "route" || ["saver", "compact"].includes(s.role);
  return say(who, s.title + (tag ? `（回答${tag}）` : ""), meta, [body,
    used.length > 0 && s.role !== "route" && h("details", { className: "used" }, h("summary", {}, `${busy ? "正在用工具，已经用了" : "用了"} ${used.count} 次工具`), h("div", { className: "tools" }, used)), s.notes.map((n) => h("p", { className: "note" }, n))],
    { busy, since: s.started, fold: aside ? "" : s.id, wide: final, cls: final ? "final" : aside ? "aside" : "",
      extra: final && s.text && iconButton("copy", "复制回答", act(async () => { await navigator.clipboard.writeText(s.text); toast("已复制"); }), { style: "padding:3px" }) });
}
function changeCard(t) {
  const pending = !t.outcome && run.status === "ready", busy = !t.outcome && live(run);
  const [tone, line] = VERDICT[t.verdict] || ["", ""], sum = (k) => t.changed.reduce((a, f) => a + (f[k] || 0), 0);
  const does = (path, done) => act(async () => { await api(`runs/${run.id}/${path}`, {}); if (done) toast(done); });
  return h("div", { className: "card" }, h("div", { className: "row" }, h("b", { className: "grow" }, `改了 ${t.changed.length} 个文件 `, h("span", { className: "good" }, `+${sum("added")}`), " ", h("span", { className: "bad" }, `−${sum("removed")}`)),
    t.changed.some((f) => /\.html?$/i.test(f.file)) && h("button", { onclick: () => openWeb(t.changed.find((f) => /\.html?$/i.test(f.file)).file) }, icon("globe", 15), " 预览页面"),
    h("button", { onclick: () => { diffTurn = t.id; diffKey = ""; setPanel("diff"); } }, "查看改动")),
    h("div", { className: "changed" }, t.changed.slice(0, 8).map((f) => h("div", {}, h("button", { className: "grow linky", title: "在右侧查看", onclick: () => viewFile("run:" + run.id, f.file) }, f.file), h("span", { className: "soft" }, f.added === null ? "二进制" : `+${f.added} −${f.removed}`))), t.changed.length > 8 && h("p", { className: "soft" }, `还有 ${t.changed.length - 8} 个`)),
    line && !busy && h("p", { className: `small ${tone}`, style: "margin-top:8px" }, line),
    !busy && !t.outcome && (t.open || []).map((f) => h("p", { className: "small", style: "margin-top:6px" }, h("b", {}, `${NAMES[f.by]}：`), inline(f.issue))),
    t.outcome ? h("p", { className: "soft small", style: "margin-top:8px" }, OUTCOME[t.outcome] + (t.branch ? `：${t.branch}` : "")) : pending && [h("p", { className: "small soft" }, "改动还在隔离副本里，你的项目没有动过。想再改就直接回复。"),
      h("div", { className: "row" }, h("button", { className: "primary", onclick: does("apply", run.shadow ? "已写入你的项目。" : "已写入你的项目，还没有提交 git。") }, "应用到项目"), !run.shadow && h("button", { onclick: does("branch") }, "存为分支"), h("span", { className: "grow" }),
        h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: "丢弃这次改动？", text: "你的项目不受影响。丢弃后仍能在这里查看改了什么。", ok: "丢弃", danger: true })) await api(`runs/${run.id}/discard`, {}); }) }, "丢弃"))]);
}
function needCard(t, last) {
  const again = () => api(`runs/${run.id}/send`, { mode: "auto", text: t.text, files: t.files.map(({ path }) => ({ path })), options: t.options.chosen ? t.options : {} });
  const fix = act(async () => {
    if (t.need === "browser") S = await api("config", { browser: { control: true } });
    else if (t.need === "folder") {
      const { path } = await api("pick-folder", { initial: "" });
      if (!path) return;
      await api(`runs/${run.id}/update`, { workspace: path });
    } else await api("workspace", { path: run.workspace, init: true });
    await again();
  });
  const plain = act(() => api(`runs/${run.id}/send`, { mode: "solo", text: t.text, files: t.files.map(({ path }) => ({ path })), options: t.options.chosen ? t.options : {} }));
  return h("div", { className: "card" }, h("p", {}, t.error), last && !live(run) && h("div", { className: "row" }, h("button", { className: "primary", onclick: fix }, { folder: "选文件夹并继续", browser: "打开这个功能并继续" }[t.need] || "初始化 git 并继续"),
    t.need === "browser" && h("button", { onclick: plain }, "不打开，直接回答")));
}
/** 返回这一轮要显示的一组节点。old：上一次画出来的消息（编号 → 节点），内容没变的直接沿用。 */
function turnView(t, last, old) {
  const msg = (s, fin) => keep(old, "s" + s.id, JSON.stringify([s, fin, t.mode, t.sources, t.talk, t.light, t.options.chosen]), () => stepMsg(t, s, fin));
  // 这一轮是哪种做法。你自己 @ 了几家的：它们各自回答就完了，不综合。
  const kind = t.direct ? (t.mode === "build" ? "点名直接做" : "") : t.each ? "点名，各自回答" : MODES[t.mode];
  const steps = t.steps.filter((s) => !["user", "route"].includes(s.role)), out = [h("div", { className: "user", id: "t-" + t.id },
    t.files.length > 0 && h("span", { className: "files" }, t.files.map((f) => f.image ? thumb(f.path, f.name) : h("button", { className: "chip", title: "在右侧查看", onclick: () => viewFile("file", f.path) }, icon("file", 14), h("span", {}, f.name)))), h("div", {}, t.text), h("span", { className: "under" }, h("button", { className: "undo", title: "把这条消息和它后面的内容从对话里移走，原话回到输入框", onclick: () => retract(t) }, "撤回"), kind && h("small", {}, kind)))];
  if (t.mode === "notice") { out.push(h("div", { className: "bubble", style: "margin:6px 0 0 45px" }, md(t.result))); return out; } // 星枢自己回的一句话：这件事现在做不了，差什么
  if (t.mode === "apply") { out.push(h("div", { className: "bubble", style: "margin:6px 0 0 45px" }, md(t.result))); return out; } // 你说了一句“应用”或“不要了”，星枢自己办的，没有经过哪个模型
  if (t.mode === "open") { for (const s of t.steps) if (s.role === "host") out.push(msg(s, false)); // 是主持人决定打开的话，它的理由也摆出来
    out.push(h("p", {}, t.result, "　", h("button", { onclick: () => showPage(t.open) }, "再打开一次"))); return out; }
  // 最后交给你的那句话：直答是那一个回答，讨论和审查是综合，协作开发和操作浏览器是最后一次动手的回复。
  const final = ["council", "judge", "talk", "each"].includes(t.mode) ? steps.find((s) => s.role === "synth") || (t.verdict === "alone" ? steps.find((s) => s.body === t.lead && s.text) : null)
    : t.mode === "build" ? steps.filter((s) => s.role === "host" && s.title === "交代" && s.status === "done").at(-1) || steps.filter((s) => s.role === "build" && s.status === "done").at(-1) : steps.at(-1);
  const group = !["solo", "auto"].includes(t.mode); // 几家一起干活的轮次，把谁判断的、谁干了什么都摆出来
  for (const s of t.steps) {
    if (s.role === "route" && !group && s.status !== "running") continue; // 一问一答的时候，“交给谁”这句就不占地方了
    // 各自回答的那种，每一家的回答都是给你的结果，都默认展开
    out.push(msg(s, (t.each ? s.role === "answer" : s === final) && s.status === "done" && !(t.mode === "build" && t.status === "running")));
  }
  if (t.verdict === "alone") out.push(h("p", { className: "warn small" }, t.mode === "talk" ? "这次只有一家说上话，没有形成讨论。" : "这次只有一家在场，没有别人的意见可以对照。"));
  if (t.verdict === "empty") out.push(h("p", { className: "warn small" }, "主笔没有改动任何文件。"));
  if (t.ended && group && t.steps.length > 2) out.push(h("p", { className: "small soft", style: "margin:4px 0 0 45px" }, `这一轮一共用了 ${span(t.ended - t.at)}。`));
  if (t.changed.length && t.status !== "running") out.push(changeCard(t));
  if (t.status === "waiting_plan") out.push(h("div", { className: "card" }, h("p", {}, "计划可以吗？可以就点“按计划开工”，或者直接回一句“可以”；想改就在下面写怎么改。"), h("div", { className: "row" }, h("button", { className: "primary", onclick: act(() => api(`runs/${run.id}/plan`, { approve: true })) }, "按计划开工"))));
  if (t.status === "waiting_site") { const pick = (choice) => act(() => api(`runs/${run.id}/site`, { choice })); out.push(t.ask_do
    ? h("div", { className: "card" }, h("p", { className: "warn" }, t.ask_always ? "它想用一个插件里的工具，同意吗？" : t.ask_do.startsWith("下载文件") ? "它想下载一个文件，同意吗？" : "它准备做一件可能收不回来的事，同意吗？"), h("p", { style: "margin-top:8px; white-space:pre-wrap; overflow-wrap:anywhere" }, t.ask_do),
      h("p", { className: "small soft", style: "margin-top:8px" }, t.ask_always ? "同意后，这个对话里它再用这个工具就不问了。两分钟不选就当不同意。" : t.ask_do.startsWith("下载文件") ? "文件先存在这一轮的改动里，你点“应用”才进你的项目。星枢只保存，不运行。同意只管这一个文件；两分钟不选就当不同意。" : "可以先在右侧的浏览器里看一眼它填的内容。同意只管这一下；两分钟不选就当不同意。"),
      h("div", { className: "row" }, h("button", { className: "primary", onclick: pick("once") }, "同意"), t.ask_always && h("button", { onclick: pick("always") }, "以后都允许这个工具"), h("button", { onclick: pick("deny") }, "不同意")))
    : h("div", { className: "card" }, h("p", { className: "warn" }, `它要在 ${t.ask_site} 上替你操作，允许吗？`),
      h("p", { className: "small soft", style: "margin-top:8px" }, "允许后，它能读这个网站上的页面，在上面点击和输入，你在右侧能看到每一步。保存、提交这类收不回来的操作，点之前会再问你一次；登录、输密码、付款、下单它不会代做。两分钟不选就当不允许。"),
      h("div", { className: "row" }, h("button", { className: "primary", onclick: pick("once") }, "这次允许"), h("button", { onclick: pick("always") }, "一直允许这个网站"), h("button", { onclick: pick("deny") }, "不允许")))); }
  if (t.status === "waiting_quota") out.push(h("div", { className: "card" }, h("p", { className: "warn", style: "white-space:pre-wrap" }, t.ask), h("p", { className: "small soft", style: "margin-top:8px" }, "继续会接着用它的额度；停下的话，已经做好的部分会留着。也可以等额度重置后再继续。"),
    h("div", { className: "row" }, h("button", { className: "primary", onclick: act(() => api(`runs/${run.id}/go-on`, {})) }, "继续"), h("button", { onclick: act(() => api(`runs/${run.id}/cancel`, {})) }, "停下"))));
  if (t.status === "cancelled") out.push(h("p", { className: "soft small" }, "已停止。"));
  if (t.created) out.splice(1, 0, h("p", { className: "small soft" }, `新建了项目文件夹：${t.created}`));
  if (t.need) out.push(needCard(t, last)); // 缺文件夹或 git，补上就能接着做，不算出错
  else if (t.error) out.push(h("p", { className: "bad", style: "white-space:pre-wrap;margin-top:8px" }, t.error));
  out.push(...t.notes.map((n) => h("p", { className: "note" }, n)));
  if (last && t.status === "done" && !t.rating && t.lead && !t.each) { // 几家各自回答的那种不问“谁表现如何”，问了也不知道是在评谁
    const vote = (v) => act(() => api(`runs/${run.id}/rate`, { turn: t.id, rating: v }));
    out.push(h("div", { className: "card rate" }, h("span", { className: "grow" }, `${NAMES[t.lead]} 这次表现如何？`), [["bad", "差"], ["ok", "一般"], ["good", "好"]].map(([v, x]) => h("button", { className: "plain", onclick: vote(v) }, x)), iconButton("close", "不评价", vote("skip"))));
  }
  return out.flat(9).filter(Boolean);
}
function drawTurns() {
  const box = $("scroll"), host = $("turns"), end = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const old = new Map([...host.children].map((n) => [n.dataset.id, n]));
  // 内容没变的轮次保留原节点，选中的文字和滚动位置就不会丢。
  const next = run.turns.map((t, i) => {
    const last = i === run.turns.length - 1, sig = JSON.stringify([t, last, t.changed.length ? run.status : ""]);
    let node = old.get(t.id);
    if (node?.sig === sig) return node;
    // 这一轮有变化：只动变了的那几条消息，别的节点留在原处
    const said = node && new Map([...node.children].filter((c) => c.dataset.key).map((c) => [c.dataset.key, c])), kids = turnView(t, last, said);
    if (node) place(node, kids); else { node = h("article", {}, kids); node.dataset.id = t.id; }
    return Object.assign(node, { sig });
  });
  const top = box.scrollTop;
  place(host, next);
  if (end) pinEnd(box); else { box.scrollTop = top; const b = $("to-end"); if (b && !b.hidden && live(run)) { b.classList.add("fresh"); b.lastChild.textContent = "有新内容"; } }
}
// 停在对话最底下。没滚到的那几轮高度是估的，画出来以后会变，所以接下来两帧再对一次；这期间用户自己滚了就不管了。
function pinEnd(box) {
  const drop = () => { box.scrollTop = box.scrollHeight; return box.scrollTop; }; // 设进去的数会被截到能滚到的最大值，所以要读回来才知道真停在哪
  let left = 4, at = drop();
  const again = () => { if (!box.isConnected || Math.abs(box.scrollTop - at) > 2) return; at = drop(); if (--left > 0) requestAnimationFrame(again); };
  requestAnimationFrame(again);
}
// 撤回一条消息：它和它后面的全部内容从对话里移走，原话（连同附件）回到输入框，可以改了再发。还在跑的那一轮会先停下。
// 只撤最后一轮、没碰过文件、也没在跑的，不用问，直接撤——反正发下一条之前都能恢复；别的情况先说清楚会发生什么。
let pulled = null; // 刚撤回放进输入框的那句话，恢复时如果没动过就顺手清掉
const retract = act(async (t) => {
  const at = run.turns.findIndex((x) => x.id === t.id), gone = run.turns.slice(at), busy = live(run), pending = run.status === "ready", landed = gone.filter((x) => ["applied", "branched"].includes(x.outcome)).length;
  if (at < 0) return;
  const say = [gone.length > 1 ? `这条消息和它后面的内容（一共 ${gone.length} 轮）会从对话里移走，原话回到输入框。` : "这条消息和它的回答会从对话里移走，原话回到输入框。",
    busy && "正在进行的这一轮会先停下。", pending && "还没应用的改动会退回到这条消息之前的样子。", landed > 0 && `其中有 ${landed} 轮的改动已经应用到项目或存成了分支，撤回不会动你的文件。`,
    "已经花掉的额度、记进项目笔记的内容、模型在浏览器里做过的操作撤不回来。发下一条消息之前可以点“恢复”。"].filter(Boolean).join("\n");
  if ((gone.length > 1 || busy || pending || landed) && !(await ask({ title: "撤回这条消息？", text: say, ok: "撤回", danger: true }))) return;
  const id = run.id, got = await api(`runs/${id}/retract`, { turn: t.id }), d = drafts.get(id), box = document.querySelector(".composer textarea");
  if (!d || !box || run?.id !== id) return;
  box.value = box.value.trim() ? `${got.text}\n${box.value}` : got.text;
  for (const x of got.files) if (!d.files.some((y) => y.path === x.path)) d.files.push({ ...x, thumb: "" });
  pulled = { id, text: box.value, files: got.files.map((x) => x.path) };
  box.dispatchEvent(new Event("input")); dock.draw(); box.focus();
});
const restore = act(async () => {
  const id = run.id, d = drafts.get(id), box = document.querySelector(".composer textarea");
  await api(`runs/${id}/restore`, {});
  if (pulled?.id === id && d && box && box.value === pulled.text) { box.value = ""; d.files = d.files.filter((x) => !pulled.files.includes(x.path)); box.dispatchEvent(new Event("input")); dock.draw(); }
  pulled = null;
});
function drawLines() {
  const others = S.runs.filter((r) => r.status === "running" && r.id !== run?.id), q = run?.queue || [], cut = run?.cut;
  // 改动的卡片跟着做出改动的那一轮，后面又聊了几轮它就被顶到上面去了：这时在输入框上方再放一行，不用往回翻。
  const held = run?.status === "ready" ? run.turns.findLast((t) => t.changed?.length && !t.outcome) : null, far = held && run.turns.at(-1).id !== held.id;
  $("lines").replaceChildren(...[far && h("div", { className: "line" }, h("span", { className: "grow" }, `还有 ${held.changed.length} 个文件的改动在隔离副本里，没有应用到项目`),
      h("button", { onclick: () => { diffTurn = held.id; diffKey = ""; setPanel("diff"); } }, "查看改动"),
      h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: "丢弃这次改动？", text: "你的项目不受影响。丢弃后仍能在这里查看改了什么。", ok: "丢弃", danger: true })) await api(`runs/${run.id}/discard`, {}); }) }, "丢弃"),
      h("button", { className: "primary", onclick: act(async () => { await api(`runs/${run.id}/apply`, {}); toast(run.shadow ? "已写入你的项目。" : "已写入你的项目，还没有提交 git。"); }) }, "应用到项目")),
    cut &&h("div", { className: "line" }, h("span", { className: "grow", style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, `已撤回 ${cut.count} 轮：${cut.text}`), h("small", {}, "发下一条消息后就不能恢复了"), h("button", { onclick: restore }, "恢复")),
    others.length > 0 && h("div", { className: "line" }, h("i", { className: "mark busy" }), h("span", { className: "grow" }, `另有 ${others.length} 个对话正在进行`), h("button", { onclick: () => open(others[0].id) }, "去看看")),
    ...q.map((m) => h("div", { className: "line" }, h("span", { className: "grow", style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, `${live(run) ? "排队中" : "没有发送"}：${m.text}`), h("button", { onclick: act(() => api(`runs/${run.id}/unqueue`, { message: m.id })) }, "移除"))),
    q.length > 0 && !live(run) && h("div", { className: "line" }, h("button", { onclick: act(() => api(`runs/${run.id}/flush`, {})) }, "继续发送"))].filter(Boolean));
}
function head(title, extra = []) {
  return h("header", { className: "head" }, document.body.classList.contains("folded") && iconButton("sidebar", "展开侧栏", () => fold(false)), h("h1", {}, title), extra);
}
function chatPage() {
  inView.disconnect(); fitQueue.clear(); // 上一段对话里还没滚到过的消息不用再等了
  dock = composer(run.id);
  // 往上翻着看的时候，输入框上方出现“回到底部”；这期间又来了新内容，就写“有新内容”
  const toEnd = h("button", { className: "to-end", id: "to-end", hidden: true, onclick: () => { const b = $("scroll"); b.scrollTo({ top: b.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); } }, icon("down", 15), h("span", {}, "回到底部"));
  $("main").replaceChildren(h("div", { id: "head" }), h("div", { className: "scroll", id: "scroll" }, h("div", { className: "col", id: "turns" })), h("div", { className: "dock" }, toEnd, h("div", { id: "lines" }), dock.el));
  $("scroll").addEventListener("scroll", () => { const b = $("scroll"), far = b.scrollHeight - b.scrollTop - b.clientHeight > 260; toEnd.hidden = !far; if (!far) { toEnd.classList.remove("fresh"); toEnd.lastChild.textContent = "回到底部"; } }, { passive: true });
  drawChat();
  pinEnd($("scroll"));
  dock.focus();
}
function drawChat() {
  seen = run.rev;
  $("head").replaceChildren(head(run.title, [iconButton("more", "管理对话", (e) => manage(e.currentTarget, run)), h("span", { className: "grow" }), iconButton("share", "导出为 Markdown", act(() => save(run))),
    iconButton("folder", "文件", () => setPanel(panel === "files" ? "" : "files"), { "aria-pressed": String(panel === "files") }),
    iconButton("globe", "内置浏览器", () => setPanel(panel === "web" ? "" : "web"), { "aria-pressed": String(panel === "web") }),
    iconButton("outline", "步骤与改动", () => setPanel(panel ? "" : "toc"), { "aria-pressed": String(!!panel) })]));
  drawTurns(); drawLines(); dock.draw(); drawPanel();
  followOpen();
}

// —— 右侧面板 ——
function setPanel(next) { panel = localStorage.panel = next; drawPanel(); }
const files = filesPanel({ api, dark: isDark, quote: (path) => { const box = document.querySelector(".composer textarea"); if (!box) return; box.value = `${box.value}${box.value && !/\s$/.test(box.value) ? " " : ""}\`${path}\` `; box.dispatchEvent(new Event("input")); box.focus(); } });
let filesOf = "";
// 在右侧打开一个文件。scope 是 file 时，path 是附件或资料库里的完整路径。
function viewFile(scope, path) { panel = localStorage.panel = "files"; files.show(scope, path); drawPanel(); }
addEventListener("view-file", (e) => { if (run?.workspace) viewFile("run:" + run.id, e.detail); });
function drawPanel() {
  const chat = route.page === "chat" && !!run, owner = chat ? run.id : `${route.page}:${freshFolder}`;
  if (filesOf !== owner) { // 换了对话就不再停在上一个对话的文件上；刚点开的除外
    if (filesOf && files.viewing && !(files.viewing.scope === "file" || files.viewing.scope === "run:" + run?.id || files.viewing.scope === "dir:" + freshFolder)) files.clear();
    filesOf = owner;
  }
  // 新建页选了文件夹、资料库里点开文档时，也能看文件。
  const show = panel && (chat || (panel === "files" && ((route.page === "new" && (freshFolder || files.viewing)) || (route.page === "library" && files.viewing))));
  $("panel").hidden = !show;
  $("panel").className = panel === "toc" ? "" : panel;
  sizes();
  if (!show) return;
  const tab = (id, name) => h("button", { role: "tab", "aria-selected": String(panel === id), onclick: () => { diffTurn = ""; setPanel(id); } }, name);
  let body = $("panel").querySelector(".body:not(.web, .filepane)"), site = $("panel").querySelector(".body.web");
  const key = `${panel}:${owner}`;
  if (!body || body.dataset.for !== key) { // 只在切换时重建：挪动 iframe 会让网页重新加载
    if (site && site.dataset.run !== owner) { site.remove(); site = null; }
    if (!site) { site = h("div", { className: "body web" }); site.dataset.run = owner; $("panel").append(site); }
    if (!files.el.isConnected) $("panel").append(files.el);
    body?.remove(); $("panel").querySelector(".tabs.bar")?.remove();
    body = h("div", { className: "body" }); body.dataset.for = key; diffKey = "";
    $("panel").prepend(h("div", { className: "bar tabs" }, chat && [tab("toc", "步骤"), tab("diff", "改动")], tab("files", "文件"), chat && tab("web", "浏览器"), h("span", { className: "grow" }), iconButton("close", "关闭面板", () => setPanel(""))), body);
    body.hidden = panel === "web" || panel === "files"; site.hidden = panel !== "web"; files.el.hidden = panel !== "files"; // 浏览器和文件只藏起来，切回来时还在原处
  }
  if (panel === "files") return files.draw(chat ? { scope: run.workspace ? "run:" + run.id : "", label: run.workspace, copy: !!run.tree, changed: new Set(run.changed.map((f) => f.file)),
    files: [...new Map(run.turns.flatMap((t) => t.files).map((f) => [f.path, f])).values()], stamp: `${run.status === "ready"}:${run.turns.flatMap((t) => t.steps).filter((s) => s.role === "build" && s.ended).length}:${run.turns.filter((t) => t.outcome).length}` }
    : { scope: route.page === "new" && freshFolder ? "dir:" + freshFolder : "", label: freshFolder, copy: false, changed: new Set(), files: [], stamp: "" });
  if (panel === "web") return drawWeb(site).catch((e) => toast(e.message));
  if (panel === "diff") return drawDiff(body).catch((e) => toast(e.message));
  const jump = (id) => () => $(id)?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  const mark = (x) => (x === "running" ? h("i", { className: "mark busy" }) : icon({ failed: "close", cancelled: "stop", skipped: "close", waiting_plan: "more", waiting_quota: "more", waiting_site: "more" }[x] || "check", 14));
  body.replaceChildren(h("div", { className: "toc" }, run.turns.map((t) => [h("button", { onclick: jump("t-" + t.id) }, h("span", {}, t.text)), t.mode !== "solo" && t.steps.filter((s) => !["user", "route"].includes(s.role)).map((s) => h("button", { className: "sub", onclick: jump("t-" + t.id) }, mark(s.status), h("span", {}, `${s.title}${s.body ? ` · ${NAMES[s.body]}` : ""}`)))])));
}
// 按对话里的要求打开网页。没有桌面外壳时，外部网站交给系统浏览器。
function showPage(target) {
  if (/^https?:/.test(target) && !window.shell && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(target)) return act(() => api("open-url", { url: target }))();
  openWeb(target);
}
const started = Date.now() / 1000, shownPages = new Set();
function followOpen() {
  const t = run.turns.at(-1);
  // 只对刚发生的生效；翻看旧对话时不会突然跳出网页。
  if (t?.mode === "open" && typeof t.open === "string" && t.open && t.status === "done" && t.ended > started && Date.now() / 1000 - t.ended < 15 && !shownPages.has(t.id)) { shownPages.add(t.id); showPage(t.open); }
}
// —— 每一家自己的页面 ——
// 几家同时看网页时各开各的一页，叠在右侧浏览器的同一块地方：标签切到谁就把谁放到最上面，压在下面的照样在跑，互不干扰。
// “我的页面”是你自己看的那一页；只有一家在替你操作时，它用的也是这一页，这样它能接着你正在看的页面往下做。
const agentPages = (host) => [...host.querySelectorAll(".stage webview[data-page]")];
function showTab(host, key) {
  const list = agentPages(host), tabs = host.querySelector(".tabs");
  for (const v of list) v.classList.toggle("front", v.dataset.page === key);
  host.classList.toggle("watching", !!key);
  tabs.hidden = !list.length;
  tabs.replaceChildren(...[h("button", { "aria-pressed": String(!key), onclick: () => showTab(host, "") }, "我的页面"),
    ...list.map((v) => h("button", { className: v.dataset.page, "aria-pressed": String(v.dataset.page === key), title: "它自己开的页面，点开可以看它在做什么", onclick: () => showTab(host, v.dataset.page) }, h("i", { className: "dot" }), `${NAMES[v.dataset.page] || v.dataset.page} 的页面`)),
    key && h("span", { className: "small soft grow", style: "text-align:right" }, "这一页由它操作，你只看")].filter(Boolean));
}
/** 取这一家的页面。给了 url 就打开它（没有这一页就新开一页）；没给就只是取，没有就返回空。 */
function agentPage(host, key, url) {
  const stage = host.querySelector(".stage");
  let v = stage.querySelector(`webview[data-page="${key}"]`);
  if (!url) return v;
  const part = host.origin && url.startsWith(host.origin + "/") ? "preview" : "persist:web"; // 项目网页和外部网站各用各的会话，和“我的页面”一样
  if (v && v.partition !== part) { v.remove(); v = null; }
  if (v) { delete v.dataset.ready; v.loadURL(url).catch(() => {}).then(() => (v.dataset.ready = "1")); return v; }
  v = document.createElement("webview");
  v.dataset.page = key; v.title = `${NAMES[key] || key} 的页面`;
  v.setAttribute("partition", part); v.setAttribute("allowpopups", "");
  v.addEventListener("dom-ready", () => (v.dataset.ready = "1"));
  v.setAttribute("src", url);
  stage.append(v);
  showTab(host, agentPages(host).find((p) => p.classList.contains("front"))?.dataset.page || key); // 你正看着别家的页面就不打断，否则把新开的这一页亮出来
  return v;
}
// 内置浏览器。网页放在独立来源的 iframe 里，脚本碰不到星枢本身。
let web = { run: "", url: "", stamp: "" };
function openWeb(target) {
  if (/^https?:\/\//.test(target)) web = { ...web, run: run?.id || "", want: target };
  else web = { ...web, run: run.id, want: "file:" + decodeURIComponent(target).replace(/^file:\/+/, "").replace(/\\/g, "/") };
  panel = "web"; localStorage.panel = panel;
  drawChat();
}
addEventListener("preview", (e) => {
  const url = e.detail, local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.localhost)(:|\/|$)/.test(url);
  // 没有桌面外壳时，外部网站大多禁止嵌入，直接交给系统浏览器。
  if (/^https?:/.test(url) && !local && !(window.shell && run)) return act(() => api("open-url", { url }))();
  if (run) openWeb(url);
});
async function drawWeb(host) {
  // 改动更新、应用或丢弃后，网页内容会变，自动刷新一次。
  const stamp = `${run.status === "ready"}:${run.turns.flatMap((t) => t.steps).filter((s) => s.role === "build" && s.ended).length}:${run.turns.filter((t) => t.outcome).length}`;
  if (host.dataset.stamp === stamp && !web.want) return;
  const first = !host.dataset.stamp;
  host.dataset.stamp = stamp;
  const id = run.id, info = await api(`runs/${id}/preview`);
  if (panel !== "web" || run?.id !== id || !host.isConnected) return;
  const full = (p) => `${info.origin}/${p.split("/").map(encodeURIComponent).join("/")}`;
  const want = web.want, mine = web.run === id;
  web.want = "";
  let url = mine && web.url ? web.url : "";
  if (want?.startsWith("file:")) {
    const path = want.slice(5), hit = info.pages.find((p) => path === p || path.endsWith("/" + p));
    if (hit) url = full(hit); else toast("项目里找不到这个网页文件");
  } else if (want) url = want;
  if (!url && info.pages.length) url = full(info.pages[0]);
  const shown = (u) => (info.origin && u.startsWith(info.origin + "/") ? decodeURIComponent(u.slice(info.origin.length + 1)) : u);
  const load = (u) => { web = { ...web, run: id, url: u }; host.querySelector(".addr").value = shown(u); host.querySelector(".blank").hidden = !!u;
    // 每次都换新的 iframe：打开过禁止嵌入的网址后，旧的那个会一直白屏。
    const old = host.querySelector("iframe, webview:not([data-page])"), own = !!info.origin && u.startsWith(info.origin + "/");
    if (old?.tagName === "WEBVIEW" && u && old.partition === (own ? "preview" : "persist:web")) { old.loadURL(u).catch(() => {}); return; }
    old?.remove();
    if (!u) return;
    const frame = document.createElement(window.shell ? "webview" : "iframe");
    frame.title = "网页";
    if (window.shell) {
      // 桌面程序里是真正的浏览器页面。外部网站和项目网页各用各的会话。
      frame.setAttribute("partition", own ? "preview" : "persist:web");
      frame.setAttribute("allowpopups", "");
      const moved = () => {
        const now = frame.getURL();
        if (!now || now === "about:blank") return;
        web = { ...web, url: now };
        if (document.activeElement !== host.querySelector(".addr")) host.querySelector(".addr").value = shown(now);
        host.querySelector(".go-back").disabled = !frame.canGoBack();
        host.querySelector(".go-next").disabled = !frame.canGoForward();
      };
      for (const name of ["did-navigate", "did-navigate-in-page", "did-stop-loading"]) frame.addEventListener(name, moved);
      frame.addEventListener("dom-ready", () => (frame.dataset.ready = "1"));
      frame.addEventListener("did-start-loading", () => host.classList.add("loading"));
      frame.addEventListener("did-stop-loading", () => host.classList.remove("loading"));
      frame.addEventListener("did-fail-load", (e) => { if (e.isMainFrame && e.errorCode !== -3) toast(`打不开 ${e.validatedURL}（${e.errorDescription}）`); });
    } else frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads");
    frame.setAttribute("src", u);
    host.querySelector(".stage").prepend(frame);
  };
  if (first) {
    const enter = () => {
      const v = host.querySelector(".addr").value.trim();
      if (!v) return;
      if (/^https?:\/\//.test(v)) load(v);
      else if (/^(localhost|127\.0\.0\.1)(:|\/|$)/.test(v) || /^:?\d{2,5}(\/|$)/.test(v)) load("http://" + (/^:?\d/.test(v) && !v.startsWith("127.") ? "localhost:" + v.replace(/^:/, "") : v));
      else if (/^[\w-]+(\.[\w-]+)+/.test(v) && !/\.html?$/i.test(v)) load("https://" + v);
      else if (window.shell && !/\.html?$/i.test(v) && !host.pages.includes(v)) load("https://www.bing.com/search?q=" + encodeURIComponent(v));
      else host.origin ? load(host.origin + "/" + v.split("/").map(encodeURIComponent).join("/")) : toast("先选项目，或者输入完整网址");
    };
    const view = () => host.querySelector("webview:not([data-page])");
    host.append(h("div", { className: "tabs", hidden: true }), h("div", { className: "nav" }, window.shell && [iconButton("back", "网页后退", () => view()?.goBack(), { disabled: true, className: "ib go-back" }), iconButton("forward", "网页前进", () => view()?.goForward(), { disabled: true, className: "ib go-next" })],
      iconButton("reload", "刷新", () => { if (view()) view().reload(); else if (web.url) load(web.url); }),
      h("input", { className: "addr", spellcheck: false, "aria-label": "网址或网页文件", placeholder: window.shell ? "输入网址、搜索内容，或 localhost:5173" : "输入 localhost:5173，或项目里的网页文件", onkeydown: (e) => { if (e.key === "Enter") enter(); } }),
      iconButton("down", "项目里的网页", (e) => menu(e.currentTarget, host.pages.length ? host.pages.map((p) => ({ label: p, checked: web.url === `${host.origin}/${p.split("/").map(encodeURIComponent).join("/")}`, run: () => load(`${host.origin}/${p.split("/").map(encodeURIComponent).join("/")}`) })) : ["项目里还没有网页文件"], { align: "right", wide: true })),
      iconButton("phone", "切换手机宽度", () => host.classList.toggle("narrow")),
      iconButton("out", "用系统浏览器打开", act(async () => { if (web.url) await api("open-url", { url: web.url }); }))),
      h("p", { className: "from small soft" }), h("div", { className: "stage" }, h("p", { className: "blank soft" }, "这里可以看项目里的网页。项目用开发服务器的话，先把它跑起来，再在上面输入地址，例如 localhost:5173。")));
  }
  Object.assign(host, { pages: info.pages, origin: info.origin });
  host.querySelector(".from").textContent = info.copy ? "正在看隔离副本里的版本，还没应用到你的项目。" : "";
  host.querySelector(".from").hidden = !info.copy;
  // 正在看外部网站时，项目有更新也不打断。
  if (first || want || !url || url.startsWith(info.origin + "/")) load(url);
}
async function drawDiff(host) {
  const t = run.turns.find((x) => x.id === diffTurn), key = `${run.id}:${diffTurn}:${run.status}:${run.turns.flatMap((x) => x.steps).filter((s) => s.role === "build" && s.ended).length}`;
  if (key === diffKey) return;
  diffKey = key;
  const { diff } = await api(`runs/${run.id}/diff?turn=${t ? t.id : ""}`);
  if (key !== diffKey) return;
  const files = diff.split(/^(?=diff --git )/m).filter((x) => x.trim());
  host.replaceChildren(...(files.length ? files.map((f) => {
    const lines = f.replace(/\n$/, "").split("\n"), at = lines.findIndex((l) => l.startsWith("@@"));
    const name = (lines.find((l) => l.startsWith("+++ b/")) || lines.find((l) => l.startsWith("--- a/")) || lines[0].replace(/^diff --git a\/.* (?=b\/)/, "+++ ")).slice(6);
    const shown = at < 0 ? lines.slice(1) : lines.slice(at), n = (c) => (at < 0 ? 0 : shown.filter((l) => l[0] === c).length);
    return h("details", { className: "file", open: shown.length < 600 }, h("summary", {}, name, "　", h("span", { className: "good" }, `+${n("+")}`), " ", h("span", { className: "bad" }, `−${n("-")}`)),
      h("pre", {}, shown.map((l) => h("span", { className: { "+": "a", "-": "d", "@": "h" }[l[0]] || "" }, l || " "))));
  }) : [h("p", { className: "soft", style: "padding:8px" }, "还没有改动。")]));
}

// —— 其他页面 ——
// 四家放在一起看。DeepSeek 没有剩余额度的说法，用余额代替。
function stars() {
  // DeepSeek 有两面：靠 key 做预检和杂活；千问的登录里带它的型号、又启用了的话，还能动手干活（那一面是个正经的成员，在 S.bodies 里）。两面合成一颗星。
  const d = S.deepseek, on = d.key && S.config.workflow.router === "deepseek", hands = S.bodies.find((b) => b.id === "deepseek"), pre = on && !d.note;
  const star = hands ? { ...hands, state: pre ? "ready" : hands.state } : d.key ? { id: "deepseek", label: "DeepSeek", state: pre ? "ready" : "off", reason: d.note || "没有启用", calls_5h: d.calls_5h || 0, busy: 0, quota: [] } : null;
  return [...S.bodies.filter((b) => b.id !== "deepseek"), ...(star ? [star] : [])];
}
const IDEAS = [["做一个番茄钟网页，能开始、暂停、重置", "做东西"], ["帮我打开 B 站", "看网页"], ["你们讨论一下：个人博客用什么搭最省心", "讨论"], ["/讲明白 什么是向量数据库", "提问"]];
function drawHome() {
  const box = $("home-more");
  if (!box) return;
  const recent = S.runs.slice(0, 4), col = (title, kids) => h("section", {}, h("h3", {}, title), kids);
  box.replaceChildren(
    col("试试这样说", IDEAS.map(([text, tag]) => h("button", { className: "idea", onclick: () => { const b = document.querySelector(".composer textarea"); b.value = text; b.dispatchEvent(new Event("input")); b.focus(); } }, h("span", { className: "grow" }, text), h("small", {}, tag)))),
    col("接着做", recent.length ? recent.map((r) => h("button", { className: "idea", onclick: () => open(r.id) }, h("span", { className: "grow" }, r.title), h("small", {}, { running: "进行中", ready: "等你处理", waiting_plan: "等你确认" }[r.status] || day(r.updated)))) : h("p", { className: "soft small" }, "还没有对话。")),
    col("各家状态", stars().map((b) => { const n = b.id === "deepseek" ? null : left(b); return h("div", { className: `stat ${b.id}` }, h("span", {}, b.label), h("div", { className: "meter" }, h("i", { style: `width:${n ?? (b.state === "ready" ? 100 : 0)}%` })), h("small", {}, n !== null ? `${n}%` : b.id === "deepseek" && S.deepseek.balance.length ? money(S.deepseek) : b.state !== "ready" ? b.reason : b.used ? usedText(b, true) : "可用")); })));
  paintHome ||= sky(canvas, { full: false });
  paintHome({ bodies: stars(), live: S.bodies.filter((b) => b.busy).map((b) => ({ body: b.id })), says: {} });
}
// 首页那句问话：每次回到首页换一句，不和上一句重复。前面几句什么时候都能说，后面的看钟点（看钟点的多放一份，更容易轮到）。
const HELLOS = ["这次要做什么？", "今天想做点什么？", "有什么要交给我们的？", "想到什么，直接说。", "这次派谁上场？", "说吧，我来安排。", "又有新点子了？", "从哪件事开始？"];
let asked = "";
function ask1() {
  const hr = new Date().getHours(), timed = hr < 5 ? ["这么晚还没睡，要做什么？", "夜深了，还有什么要做？"] : hr < 9 ? ["早上好，先做哪件？"] : hr < 12 ? ["上午好，从哪件开始？"] : hr < 14 ? ["中午好，要做点什么？"] : hr < 18 ? ["下午好，接着做什么？"] : hr < 23 ? ["晚上好，这次要做什么？"] : ["夜深了，还有什么要做？"];
  const all = [...HELLOS, ...timed, ...timed].filter((x) => x !== asked);
  return (asked = all[Math.floor(Math.random() * all.length)]);
}
let homeSeen = false; // 这次打开星枢以来进过首页没有：星枢娘钻出来、问话冒出来，只在第一次演；以后每次回首页都直接站好
function newPage() {
  if (homeSeen) document.documentElement.dataset.met = "1";
  homeSeen = true;
  dock = composer("new");
  // 首页上只有星枢娘一位。各家的全身立绘不放在首页，在面板的大星图里点那颗星能看到。
  $("main").replaceChildren(head(""), h("div", { className: "home" }, canvas, h("div", { className: "home-in" }, h("div", { className: "dock" }, h("div", { id: "lines" }), h("div", { className: "perch" }, h("div", { className: "greet" }, h("span", { className: "peek" }, h("img", { className: "mascot", src: "/avatars/bust-host.png", alt: "", draggable: false, onerror: (e) => e.target.parentElement.remove() })), h("h2", {}, ask1())), dock.el)), h("div", { id: "home-more" }))));
  run = null;
  drawLines(); drawPanel(); drawHome(); dock.focus();
}
const page = (title, note, ...kids) => { $("main").replaceChildren(head(""), h("div", { className: "scroll" }, h("div", { className: "page" }, title && h("h2", {}, title), note && h("p", { className: "soft" }, note), kids))); drawPanel(); };
let libKind = "docs", libText = "";
const sizeText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const upload = act(async (files) => {
  const bad = [];
  let done = 0;
  for (const f of files) {
    if (f.size > 100e6) { toast(`${f.name} 超过 100 MB，加不了`); continue; }
    const doc = await api("library-upload", f, f.name);
    done += 1;
    if (doc.note) bad.push(doc.note);
  }
  if (done) toast([`已存入资料库：${done} 份`, ...bad].join("\n"));
  libKind = "docs"; await libraryPage();
});
async function libraryPage() {
  const { docs, items } = await api("library"), names = { change: "代码改动", council: "讨论和审查结论", file: "对话附件" };
  if (route.page !== "library") return;
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: () => upload([...picker.files]) });
  const use = (x) => { const d = drafts.get("new") || { text: "", files: [] }; if (!d.files.some((f) => f.path === x.path)) d.files.push({ ...x, thumb: "" }); drafts.set("new", d); go("#/new"); };
  const drop = async (x) => { if (await ask({ title: `删除“${x.name}”？`, text: "会从资料库永久删除。以前的对话里仍有它的名字，但打不开内容了。", ok: "删除", danger: true })) { await api(`library/${x.id}/delete`, {}); await libraryPage(); } };
  const rows = h("div");
  const show = () => {
    const q = libText.toLowerCase(), hit = libKind === "docs" ? docs.filter((x) => x.name.toLowerCase().includes(q)) : items.filter((x) => x.kind === libKind && `${x.title} ${x.name || ""}`.toLowerCase().includes(q));
    rows.replaceChildren(...(hit.length ? hit.map((x) => libKind === "docs"
      ? h("div", { className: "doc" }, x.image ? thumb(x.path, x.name) : icon("file", 20), h("div", { className: "grow" }, h("button", { className: "name linky", title: "在右侧查看", onclick: () => viewFile("file", x.path) }, x.name), h("small", {}, [sizeText(x.size), day(x.at), x.note].filter(Boolean).join(" · "))),
        h("button", { onclick: () => use(x) }, "用它提问"), iconButton("more", `管理 ${x.name}`, (e) => menu(e.currentTarget, [{ label: "用系统程序打开", icon: "out", run: () => api(`library/${x.id}/open`, {}) }, { label: "删除", danger: true, run: () => drop(x) }], { align: "right" })))
      : h("button", { className: "lib", onclick: () => { if (x.kind === "change") { diffTurn = x.turn; diffKey = ""; panel = localStorage.panel = "diff"; } open(x.run); } }, x.kind === "file" ? x.name : x.title,
        h("small", {}, [x.kind === "change" && `${x.files.length} 个文件，${x.outcome ? OUTCOME[x.outcome] : "等你处理"}`, x.workspace && base(x.workspace), day(x.at)].filter(Boolean).join(" · "))))
      : [h("p", { className: "soft", style: "padding:18px 6px" }, q ? "没有找到。" : libKind === "docs" ? "还没有文档。把文件拖到这里，或点右上角上传。" : "这里还没有东西。")]));
  };
  page("", "", h("div", { className: "row" }, h("h2", { className: "grow" }, "资料库"), picker, h("button", { className: "primary", onclick: () => picker.click() }, "上传文档")),
    h("p", { className: "soft" }, "存一次，以后哪个对话都能用。支持 PDF、Word、Excel、PPT（含旧格式）、图片、代码和各种文本，单个不超过 100 MB。"),
    h("div", { className: "row tabs", style: "margin:16px 0 8px" }, [["docs", "文档"], ...Object.entries(names)].map(([k, n]) => h("button", { role: "tab", "aria-selected": String(libKind === k), onclick: () => { libKind = k; libraryPage(); } }, n)),
      h("span", { className: "grow" }), h("input", { style: "width:200px", placeholder: "筛选", "aria-label": "筛选", value: libText, oninput: (e) => { libText = e.target.value; show(); } })), rows);
  show();
}
addEventListener("dragover", (e) => { if (route.page === "library") e.preventDefault(); });
addEventListener("drop", (e) => { if (route.page === "library" && e.dataTransfer.files.length) { e.preventDefault(); upload([...e.dataTransfer.files]); } });
let exam = null; // 最近一次对比结果，切换页面后还能看到
const KEY_PAGE = "https://platform.deepseek.com/api_keys";
function routerCard() {
  const d = S.deepseek, on = S.config.workflow.router === "deepseek", use = (router) => act(async () => { S = await api("config", { workflow: { router } }); pluginsPage(); });
  const fill = act(async () => {
    const v = await ask({ title: "填写 DeepSeek 的 API key", text: "加密后只存在这台电脑上，填完后界面也看不到原文。不要把 key 发到任何聊天里。", ok: "保存", fields: [{ label: "API key", hint: "sk-…", secret: true }] });
    if (v) { S = await api("deepseek", { key: v[0] }); exam = null; pluginsPage(); }
  });
  const test = act(async (e) => { e.currentTarget.textContent = "正在考十几道题……"; try { exam = await api("deepseek", { exam: true }); S = await api("state"); } finally { pluginsPage(); } });
  return h("section", { className: "card" }, h("div", { className: "row" }, h("i", { className: `dot ${on && !d.note ? "" : "off"}`, style: "--c:var(--deepseek)" }), h("h3", {}, "DeepSeek"),
      h("span", { className: "soft small grow" }, (!d.key ? `${noKey()}，现在不做预检` : d.note ? `${d.note}，暂时不做预检` : on ? "正在负责预检：是不是接着说、简单还是复杂" : "key 已保存，没有启用")),
      d.key ? h("button", { onclick: test }, on ? "重新对比" : "对比并启用") : h("button", { onclick: fill }, "填写 key"),
      d.key && h("button", { onclick: use(on ? "claude" : "deepseek") }, on ? "停用" : "直接启用")),
    h("p", { className: "small soft" }, "DeepSeek 只做预检。你没写 @ 时，它先看一眼这句话是不是接着对上一轮回答的那一家（或那几家）说的，是就替你补上 @；再看这句话简单还是复杂，简单的话主持人用轻量型号。判错了对话里看得到，加上 @ 再说一遍就行。它不写代码也不参加讨论，出错或余额用完时就不预检。会发给它：你这句话、附件的文件名；上一轮是点名回答的时候，再加上那一轮你的话和回答的开头（去掉代码和本机路径）。不发文件内容。"),
    d.key && h("label", { className: "sw", title: "记项目笔记、压缩长对话这两样纯文字的活交给它做，省下 Claude、GPT、Gemini 的额度；它做不了时照旧由三家来。开着的话，对话的原文会发给 DeepSeek（一眼能认出的密钥会先抹掉），按量从你的余额里扣。写代码、审查、出方案、回答你的问题不会交给它。" },
      h("input", { type: "checkbox", checked: S.config.workflow.deepseek_chores, onchange: act(async (e) => { S = await api("config", { workflow: { deepseek_chores: e.target.checked } }); pluginsPage(); toast(e.target.checked ? "记笔记和压缩对话交给 DeepSeek 了" : "记笔记和压缩对话换回三家来做"); }) }), h("i"), h("span", {}, "记笔记、压缩对话也交给它")),
    !d.key && h("p", { className: "setup small" }, "先在 DeepSeek 网站注册、充值，新建一个 key，再回来填写。 ", h("button", { onclick: act(() => api("open-url", { url: KEY_PAGE })) }, "打开网站")),
    exam && h("div", { className: "small" }, h("p", { className: exam.enabled ? "good" : "warn" }, exam.error ? `没考成：${exam.error}。先不做预检。` : `对了 ${exam.right}/${exam.total}，平均 ${exam.seconds} 秒。${exam.enabled ? "已启用。" : "没有全对，先不启用。"}`),
      exam.rows.filter((r) => !r.ok && !exam.error).map((r) => h("p", { className: "soft" }, `“${r.text}” 判断成了 ${r.got || r.error}`))),
    d.key && h("div", { className: "row" }, h("button", { onclick: fill }, "更换 key"), h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: "删除保存的 key？", text: "会从这台电脑上删掉，以后就不做预检。DeepSeek 网站上的 key 不受影响。", ok: "删除", danger: true })) { S = await api("deepseek", { delete: true }); exam = null; pluginsPage(); } }) }, "删除 key")));
}
// 技能、插件、DeepSeek 这几块改完以后要重画的地方：它们现在都在面板的“配置”里。
const pluginsPage = () => { conf?.ext(); conf?.slide(); };
function skillCards() {
  const edit = (s) => act(async () => {
    const v = await ask({ title: s ? `编辑 /${s.name}` : "新建技能", text: s ? "" : "写一段常用的要求，以后在输入框里打 / 就能用。", ok: "保存", fields: [{ label: "名字", value: s?.name, hint: "例如 周报" }, { label: "内容", value: s?.text, rows: 7 }] });
    if (!v) return;
    S = await api("skills", { name: v[0], text: v[1] });
    if (s && s.name !== v[0].trim()) S = await api("skills", { name: s.name, delete: true });
    pluginsPage();
  });
  return [h("div", { className: "row" }, h("h3", { className: "grow" }, "技能"), h("button", { onclick: edit(null) }, "新建技能")),
    !S.skills.length && h("p", { className: "small soft" }, "还没有技能。技能是你常说的一段要求，比如“按周报的格式整理”，存下来以后在输入框里打 / 就能用。"),
    S.skills.map((s) => h("section", { className: "card" }, h("div", { className: "row" }, h("b", { className: "grow" }, "/" + s.name), h("button", { onclick: edit(s) }, "编辑"), h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: `删除 /${s.name}？`, ok: "删除", danger: true })) { S = await api("skills", { name: s.name, delete: true }); pluginsPage(); } }) }, "删除")), h("p", { className: "soft", style: "white-space:pre-wrap" }, s.text.trim())))];
}
// —— 插件 —— 用户登记的 MCP 服务。星枢自己连上它，再把工具转接给三家。
const ASKS = { first: "会改东西的工具，第一次用时问我", always: "每次调用都问我", never: "不用问" };
function pluginCards() {
  const send = (body) => act(async () => { S = await api("plugins", body); pluginsPage(); });
  const edit = (p) => act(async () => {
    const v = await ask({ title: p ? `修改插件 ${p.name}` : "添加插件", ok: "保存并连接",
      text: "插件是一个 MCP 服务。填它的启动命令，或者直接粘贴它说明里的那段 JSON。保存后星枢会启动它，看它提供了哪些工具。插件是在你电脑上运行的程序，只装你信得过的。",
      fields: [...(p ? [] : [{ label: "名字（小写字母、数字、下划线；粘贴 JSON 时可以不填）", hint: "例如 files" }]),
        { label: "启动命令，或者 JSON 配置", value: p?.line || "", rows: 3, hint: "例如 npx -y @modelcontextprotocol/server-filesystem D:\\资料" },
        { label: `密钥等环境变量，每行一个“名字=值”。加密后存在本机，保存后看不到原文${p?.env.length ? `。现在有：${p.env.join("、")}。留空表示不改` : ""}`, rows: 3, hint: "GITHUB_TOKEN=……" }] });
    if (!v) return;
    const [line, vars] = v.slice(-2), env = Object.fromEntries(vars.split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
    S = await api("plugins", { name: (p ? p.name : v[0]).trim(), line, ...(vars.trim() ? { env } : {}) });
    pluginsPage();
  });
  const said = (p) => ({ ok: `已连接，${p.tools.length} 个工具`, error: "没连上", unknown: "正在连接……", off: "已停用" }[p.state]);
  // —— 技能包 —— 别人写好的一组技能（带 SKILL.md 的文件夹），从 GitHub 仓库或本机文件夹装进来。装完一个都不启用，要自己勾。
  const packs = S.packs || [], pack = (body) => act(async () => { S = await api("packs", body); pluginsPage(); });
  const addPack = act(async () => {
    const v = await ask({ title: "添加技能包", ok: "下载并查看",
      text: "技能包是别人写好的一组技能：每个技能是一份给模型看的说明书，有的还带参考资料和脚本。填 GitHub 上的仓库，或者本机的一个文件夹。星枢只下载、保存，不运行里面的任何东西；装完一个都不启用，你看过说明再勾。\n\n说明书本质上是一段给模型的指令，只装你信得过的。",
      fields: [{ label: "GitHub 仓库，或者本机文件夹", hint: "例如 nagi-studio/skills，或者 D:\\skills\\my-pack" }] });
    if (!v || !v[0].trim()) return;
    toast("正在下载……");
    S = await api("packs", { add: v[0] });
    const got = (S.packs || []).find((p) => p.name === S.added);
    toast(got ? `装好了，里面有 ${got.skills.length} 个技能。勾上要用的。` : "装好了");
    pluginsPage();
  });
  const peek = (p, s) => act(async () => { const got = await api("packs", { name: p.name, skill: s.name, read: true }); await ask({ title: `/${s.name} 的说明书`, ok: "关闭", text: "这是它交给模型的原文，只能看，不能在这里改。", fields: [{ label: `${p.name} / ${s.path}`, value: got.text, rows: 18 }] }); });
  const tick = (p, s, on) => pack({ name: p.name, pick: p.skills.filter((x) => (x.name === s.name ? on : x.picked)).map((x) => x.name) })();
  const packCards = [h("div", { className: "row", style: "margin-top:18px" }, h("h3", { className: "grow" }, "技能包"), h("button", { onclick: addPack }, "添加技能包")),
    !packs.length && h("p", { className: "small soft" }, "还没有技能包。技能包是别人写好的一组技能，从 GitHub 仓库装进来，勾上以后在输入框里打 / 就能用，三家都能用。"),
    packs.map((p) => h("section", { className: "card" }, h("div", { className: "row" }, h("b", {}, p.name), h("span", { className: "soft small grow" }, `${p.skills.filter((s) => s.picked).length} / ${p.skills.length} 个在用`),
        h("button", { onclick: pack({ name: p.name, pick: p.skills.filter((s) => !s.calls).map((s) => s.name) }) }, "全选"), h("button", { onclick: act(async () => { toast("正在更新……"); S = await api("packs", { name: p.name, update: true }); toast("已更新"); pluginsPage(); }) }, "更新"),
        h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: `删除技能包 ${p.name}？`, text: "里面的技能都不能再用了。用过它们的旧对话不受影响。", ok: "删除", danger: true })) { S = await api("packs", { name: p.name, delete: true }); pluginsPage(); } }) }, "删除")),
      h("p", { className: "small soft", style: "word-break:break-all" }, p.source),
      p.skills.map((s) => h("div", { className: "pack-skill" }, h("label", { className: "check" }, h("input", { type: "checkbox", checked: s.picked, onchange: (e) => tick(p, s, e.target.checked) }), h("b", {}, "/" + s.name)),
        s.scripts && h("span", { className: "tag warn", title: "它的说明书要模型去运行自带的脚本。要打开输入框里的命令开关，并用 @ 点名让一家来做，才跑得起来。" }, "要运行脚本"),
        s.calls && h("span", { className: "tag warn", title: "它的说明书会让模型自己去调别家模型的命令行。这和星枢做的是同一件事，一起用会重复花额度，星枢的额度管理也管不到它。“全选”不会勾它。" }, "会调别家模型"),
        h("button", { className: "plain small", onclick: peek(p, s) }, "看说明"),
        h("p", { className: "small soft" }, s.description || "（它没有写说明）")))))];
  return [h("div", { className: "row" }, h("h3", { className: "grow" }, "插件"), h("button", { onclick: edit(null) }, "添加插件")),
    !S.plugins.length && h("p", { className: "small soft" }, "还没有插件。插件能给三家模型加上新的工具，比如读某个文件夹、查数据库、连你常用的服务。它们用的是通用的 MCP 格式，网上能找到很多现成的。"),
    S.plugins.map((p) => h("section", { className: "card" }, h("div", { className: "row" }, h("i", { className: `dot ${p.state === "ok" ? "" : "off"}`, style: p.state === "ok" ? "background:var(--good)" : "" }), h("b", {}, p.name), h("span", { className: "soft small grow", role: "status" }, said(p)),
      p.enabled && h("button", { onclick: send({ name: p.name, test: true }) }, "重新连接"), h("button", { onclick: edit(p) }, "修改"),
      h("button", { className: "plain danger", onclick: act(async () => { if (await ask({ title: `删除插件 ${p.name}？`, text: "它的密钥也会一起删掉。", ok: "删除", danger: true })) { S = await api("plugins", { name: p.name, delete: true }); pluginsPage(); } }) }, "删除")),
      h("p", { className: "small soft", style: "word-break:break-all" }, p.line, p.env.length > 0 && `　密钥：${p.env.join("、")}`),
      p.error && h("p", { className: "small warn", style: "word-break:break-word" }, p.error),
      h("div", {}, h("label", { className: "check" }, h("input", { type: "checkbox", checked: p.enabled, onchange: (e) => send({ name: p.name, enabled: e.target.checked })() }), "启用"),
        h("label", { className: "check" }, h("input", { type: "checkbox", checked: p.build, onchange: (e) => send({ name: p.name, build: e.target.checked })() }), "写代码的那一步也能用"),
        h("select", { "aria-label": "什么时候问我", onchange: (e) => send({ name: p.name, ask: e.target.value })() }, Object.entries(ASKS).map(([id, label]) => h("option", { value: id, selected: p.ask === id }, label)))),
      p.allowed.length > 0 && h("p", { className: "small soft" }, `你选过“以后都允许”的工具：${p.allowed.join("、")}`),
      p.tools.length > 0 && h("details", { className: "adv" }, h("summary", {}, "它提供的工具"), p.tools.map((t) => h("p", { className: "small", style: "margin-top:6px" }, h("b", {}, t.name), t.quiet ? "（只读）" : "", "　", h("span", { className: "soft" }, t.description)))))), ...packCards];
}
// —— 配置向导 ——
// 加密跟着 Windows 账号走：换了账号，以前存的就解不开了
const noKey = () => (S.deepseek.locked ? "以前的 key 是用别的 Windows 账号存的，这里打不开，要重新填" : "没有填 key");
const toolReady = (t) => t.installed && t.login === true;
// 退出一家命令行的登录（换账号前用）。after：退完以后怎么重画。
const signOut = (id, after) => act(async () => {
  const tool = S.setup.find((t) => t.id === id), name = tool.label;
  if (!(await ask({ title: `退出 ${name} 的登录？`, text: `退出的是这台电脑上 ${tool.cli} 命令行的登录，你在终端里直接用它也会变成未登录。退出后这一家暂时用不了，任务会改派给别家；再点“去登录”就能换一个账号。`, ok: "退出登录", danger: true }))) return;
  try { S = await api(`setup/${id}/logout`, {}); toast(`${name} 已退出登录`); }
  catch (e) { S = await api("state"); throw e; }
  finally { after(); }
});
function setupPage() {
  const send = (t, action) => act(async () => { S = await api(`setup/${t.id}/${action}`, {}); setupPage(); });
  const shared = S.config.bodies.claude.via === "agy", tools = S.setup, must = tools.filter((t) => !t.optional), n = must.filter(toolReady).length, d = S.deepseek, models = tools.filter((t) => t.id !== "git");
  const hands = tools.find((t) => t.id === "deepseek");
  const enable = (t) => act(async () => { S = await api("config", { bodies: { [t.id]: { enabled: true } } }); toast(`${t.label} 已启用。到“配置”的“分工”页，把它拖进想让它干的角色里。`); setupPage(); });
  const finish = () => { localStorage.setupDone = 1; go("#/new"); };
  const key = act(async () => {
    const v = await ask({ title: "填写 DeepSeek 的 API key", text: "加密后只存在这台电脑上，填完后界面也看不到原文。保存后会用十几道题试一下，全对才启用。", ok: "保存并试一下", fields: [{ label: "API key", hint: "sk-…", secret: true }] });
    if (!v) return;
    S = await api("deepseek", { key: v[0] });
    toast("已保存，正在试……");
    try { exam = await api("deepseek", { exam: true }); toast(exam.enabled ? "DeepSeek 已启用" : exam.error ? `没试成：${exam.error}` : `对了 ${exam.right}/${exam.total}，先不启用`); }
    finally { S = await api("state"); if (route.page === "setup") setupPage(); }
  });
  const step = (t, i) => {
    const label = t.label, tip = t.id === "git" ? GIT_TIP : t.account, ok = toolReady(t), busy = t.phase, unknown = t.installed === null, title = label;
    // 有的命令行（千问）没有登录、退出的命令：登录是打开它自己的窗口在里面选；想换登录方式也是再打开那个窗口。
    const own = t.id !== "git" && !t.can_logout, idle = t.optional && ok && !S.config.bodies[t.id].enabled;
    if (t.shares) { // 借别家的命令行和登录的（千问登录里带的 DeepSeek、智谱）：没有自己的安装和登录，只说能不能用、要不要启用
      const lender = tools.find((x) => x.id === t.shares), ready = lender && toolReady(lender);
      return h("section", { className: `card wiz ${t.id}${ok ? " ok" : ""}` }, h("div", { className: "row" }, h("span", { className: "num" }, ok ? icon("check", 16) : i + 1), h("h3", {}, title), h("span", { className: "tag" }, "可选"),
        h("span", { className: "soft small grow", role: "status" }, ok ? (idle ? "已就绪，还没启用" : "已就绪") : unknown ? "正在检查……" : ready ? (lender.phase === "login" ? `已打开 ${lender.cli} 的窗口，在里面输入 /auth 来加` : `${lender.label}的命令行里还没有它的型号`) : `要先把${lender?.label || ""}装好、登录好`),
        idle && h("button", { className: "primary", onclick: enable(t) }, "启用"),
        // 型号要在千问自己的窗口里加（/auth）。这个按钮只是替用户把那个窗口打开，key 由用户自己在里面粘贴。
        !ok && ready && !lender.phase && h("button", { onclick: send(lender, "login") }, `打开${lender.label}的窗口`)),
        !ok && h("p", { className: "small soft" }, tip, ready && lender.phase === "login" ? " 加好以后把那个黑色窗口关掉（或者在里面输入 /quit），这里就会更新。" : ""));
    }
    const text = busy === "install" ? "正在安装，一般要一两分钟……" : busy === "login" ? (own ? `已打开 ${t.cli} 的窗口，请在那里面登录` : "已打开登录窗口，请在浏览器里登录") : ok ? (idle ? "已就绪，还没启用" : "已就绪") : unknown ? "正在检查……" : !t.installed ? "没有安装" : "已安装，还没登录";
    return h("section", { className: `card wiz ${t.id}${ok ? " ok" : ""}` }, h("div", { className: "row" }, h("span", { className: "num" }, ok ? icon("check", 16) : i + 1), h("h3", {}, title), t.optional && h("span", { className: "tag" }, "可选"), h("span", { className: "soft small grow", role: "status" }, text),
      busy ? h("button", { onclick: send(t, "cancel") }, "取消") : ok ? [idle && h("button", { className: "primary", onclick: enable(t) }, "启用"),
          t.id !== "git" && (own ? h("button", { className: "plain", onclick: send(t, "login") }, "换登录方式") : h("button", { className: "plain", onclick: signOut(t.id, setupPage) }, "退出登录"))]
        : !unknown && [!t.installed && t.id !== "git" && h("button", { className: "plain", title: "装在别的盘，或者是用别的 Windows 账号装的，可能找不到。选一下它的安装文件夹就行。", onclick: send(t, "locate") }, "已经装了？选位置"),
          h("button", { className: "primary", onclick: send(t, t.installed ? "login" : "install") }, !t.installed ? "安装" : "去登录")]),
      (!ok || busy === "login") && h("p", { className: "small soft" }, tip, !t.installed && !unknown ? ` 来源：${t.source}` : ""),
      !ok && t.id === "claude" && h("p", { className: "small soft" }, "这一家不装也行：Gemini 登录后，星枢会自动借它自带的那份 Claude 额度（要付费的 Google AI Pro 才有），那时 Claude 只当顾问，由 Gemini 主持、GPT 写代码。"),
      busy === "login" && h("p", { className: "setup small" }, own ? "登录方式选好以后，把那个黑色窗口关掉（或者在里面输入 /quit），这里就会更新。" : "浏览器没有自动打开，或者网页给了你一串验证码，就看那个黑色窗口：里面有网址，验证码也粘贴在那里。"),
      (busy === "install" || t.error) && t.log.length > 0 && h("pre", { className: "wizlog" }, t.log.join("\n")), t.error && h("p", { className: "small warn" }, t.error));
  };
  page("配置向导", `点按钮就行，不用敲命令。登录在各家官网完成，星枢看不到你的密码。${n}/${must.length} 项就绪。`, tools.filter((t) => t.id !== "deepseek").map(step), // DeepSeek 能动手的那一面并在下面它自己那一格里，不另起一行
    h("section", { className: `card wiz deepseek${d.key ? " ok" : ""}` }, h("div", { className: "row" }, h("span", { className: "num" }, d.key ? icon("check", 16) : tools.filter((t) => t.id !== "deepseek").length + 1), h("h3", {}, "DeepSeek"), h("span", { className: "tag" }, "可选"), h("span", { className: "soft small grow" }, d.key ? "已填写" : d.locked ? "要重新填一次 key" : "不填也能用"),
      !d.key && h("button", { onclick: act(() => api("open-url", { url: KEY_PAGE })) }, "获取 key"), !d.key && h("button", { onclick: key }, "填写 key")),
      d.locked && h("p", { className: "small warn" }, `${noKey()}。重新填不会影响那个账号存的。`),
      !d.key && h("p", { className: "small soft" }, "用来做预检（这句话是不是接着对上一家说的、简单还是复杂），还有记笔记、压缩对话。不填也能用，以后也能在“模型与技能”里填。"),
      // 它还有能动手的一面：千问的登录方式里带它的型号时，借千问的命令行干活，和上面的 key 是两回事
      hands && h("div", { className: "row", style: "margin-top:8px" }, h("span", { className: "small soft grow" }, "让它也能动手（借千问的命令行，和 key 无关）：", toolReady(hands) ? (S.config.bodies.deepseek.enabled ? "已启用" : "可以用，还没启用") : "千问的命令行里还没有它的型号（千问的套餐里带的，或者在千问的窗口里 /auth 用它自己的 key 加的，都算）"),
        toolReady(hands) && !S.config.bodies.deepseek.enabled && h("button", { onclick: enable(hands) }, "启用"))),
    h("div", { className: "row", style: "margin-top:20px" }, h("span", { className: "grow small soft" }, models.some(toolReady) ? "缺一两家也能用，任务会自动改派。" : "至少要有一家模型登录成功，才能开始。"),
      h("button", { onclick: act(async () => { S = await api("detect", {}); setupPage(); }) }, "重新检测"), h("button", { className: models.some(toolReady) ? "primary" : "", onclick: finish }, models.some(toolReady) ? "开始使用" : "以后再说")));
}
// —— 面板 ——
const skyCanvas = h("canvas", { className: "sky", title: "点一颗星看它是谁；拖动旋转，滚轮缩放，双击复位" });
let paintSky, reveal = null;
const ROLES = { host: "主持", scout: "侦察", plan: "写方案", build: "写代码", review: "审查", answer: "回答", advise: "当顾问", synth: "综合", route: "预检", exam: "考题", test: "试一句", compact: "压缩对话", note: "记笔记", browse: "操作浏览器" };
const HOURS = { "5h": 5, "5 小时": 5, weekly: 168, "7 天": 168 };
const FAILED = { quota: "额度用完", auth: "要登录", hang: "卡住", timeout: "超时", cancelled: "已停止", missing: "未安装" };
const lasts = (hrs) => (hrs >= 48 ? `${Math.round(hrs / 24)} 天` : hrs >= 1 ? `${hrs.toFixed(1)} 小时` : `${Math.round(hrs * 60)} 分钟`);
// 用掉的除以这一段已经过去的时间，就是平均每小时烧多少。刚重置不到 10 分钟时不算，误差太大。
function burn(q) {
  const span = HOURS[q.window.split(" · ")[0]], rest = q.resets_at && (q.resets_at - Date.now() / 1000) / 3600, past = span - rest;
  if (!span || !rest || rest <= 0 || past < 0.17) return null;
  const rate = (100 - q.left_pct) / past;
  return { rate, rest, lasts: rate > 0 ? q.left_pct / rate : Infinity };
}
function advice() {
  const by = Object.fromEntries(S.bodies.map((b) => [b.id, b])), off = S.bodies.filter((b) => b.state !== "ready");
  if (off.length === 3) return ["bad", "三家现在都用不了，先到“模型与技能”里看看。"];
  if (off.length) { const writer = S.config.roles.build.find((id) => by[id].state === "ready"); return ["warn", `${off.map((b) => `${b.label} ${b.reason}`).join("；")}。写代码现在由 ${writer ? NAMES[writer] : "没有人"} 来做，其余步骤自动换人。`]; }
  const low = S.bodies.filter((b) => b.level);
  if (low.length) return ["warn", `${low.map((b) => `${b.label} 剩 ${left(b)}%`).join("、")}，正在省着用：少走步骤，小活换省的型号${low.some((b) => b.level === 2) ? "，大任务会先问你" : ""}。`];
  const tight = S.bodies.flatMap((b) => b.quota.map((q) => ({ b, q, x: burn(q) }))).filter(({ x }) => x && x.lasts < x.rest).sort((m, n) => m.x.lasts - n.x.lasts)[0];
  if (tight) return ["warn", `照现在的速度，${tight.b.label} 的${quotaName(tight.q.window)}额度大约 ${lasts(tight.x.lasts)}后用完，比重置早。大任务可以缓一缓。`];
  return ["good", "各家都在，额度够用，按正常分工。"];
}
function gauge(b, log) {
  const top = h("header", {}, h("i", { className: `dot ${b.state === "ready" ? "" : "off"}` }), h("h3", {}, b.label), h("span", { className: "grow small soft" }, b.id === "deepseek" ? "预检" : S.config.workflow.advisor === b.id ? `顾问 · ${modelName(b.id, current(b.id).model)}` : modelName(b.id, current(b.id).model)), h("span", { className: "small state" }, b.busy ? "工作中" : b.state === "ready" ? "待命" : b.reason));
  const fact = (k, v) => h("div", {}, h("small", {}, k), h("b", {}, v)), calls = fact("近 5 小时", `${b.calls_5h} 次`);
  if (b.id === "deepseek") {
    const mine = log.filter((x) => x.body === "deepseek" && x.status === "ok").slice(0, 30), avg = mine.length ? mine.reduce((a, x) => a + x.seconds, 0) / mine.length : 0;
    return h("section", { className: "hud deepseek" }, top, h("div", { className: "big" }, S.deepseek.balance.length ? money(S.deepseek) : "—"), h("div", { className: "facts" }, fact("平均用时", avg ? `${avg.toFixed(2)} 秒` : "—"), calls));
  }
  if (b.used) // 查不到剩余额度的：不画额度环，写今天和本月用了多少
    return h("section", { className: `hud ${b.id}` }, top, h("div", { className: "big" }, count(b.used.today), h("small", {}, " tokens · 今天")), h("div", { className: "facts" }, fact("本月用了", count(b.used.month)), calls),
      h("p", { className: "small soft", title: "千问的命令行没有查剩余额度的功能，所以这里显示的是星枢自己记下的已用量：读入加输出的 tokens，按本机日期算。还剩多少要到它的网页控制台看。" }, "查不到剩余额度，这是已用量"));
  const q = [...b.quota].sort((m, n) => m.left_pct - n.left_pct)[0], pct = q ? Math.round(q.left_pct) : null, x = q && burn(q);
  return h("section", { className: `hud ${b.id}` }, top, h("div", { className: "gauge-in" }, h("div", { className: "big-ring", style: `--p:${pct ?? 0}%`, role: "img", "aria-label": pct === null ? "额度未知" : `剩余 ${pct}%` }, h("b", {}, pct === null ? "—" : pct, pct !== null && h("small", {}, "%"))),
      h("div", { className: "facts" }, fact("每小时用掉", x ? `${x.rate.toFixed(1)}%` : "—"), fact("还能用", !x ? "—" : x.lasts >= x.rest ? "撑到重置" : lasts(x.lasts)), fact("距重置", q?.resets_at ? lasts(Math.max(0, (q.resets_at - Date.now() / 1000) / 3600)) : "—"), calls)),
    h("p", { className: "small soft" }, q ? b.quota.map((y) => `${quotaName(y.window)}剩 ${Math.round(y.left_pct)}%`).join("　") : "还没有读到剩余额度"));
}
// 干活时间线：每一条是一次真实调用，长短是用时。时间范围取能看到内容的最短一档。
function lanes(log, titles) {
  const now = Date.now() / 1000, hours = [1, 6, 24].find((n) => log.filter((x) => x.at > now - n * 3600).length >= 8) || 24, from = now - hours * 3600, pos = (t) => ((t - from) / (now - from)) * 100;
  return h("section", { className: "hud lanes" }, h("header", {}, h("h3", {}, "干活时间线"), h("span", { className: "grow small soft" }, `最近 ${hours} 小时`)),
    stars().map((b) => h("div", { className: `lane ${b.id}` }, h("span", {}, b.label), h("div", {}, log.filter((x) => x.body === b.id && x.at > from).map((x) => h("button", { style: `left:${Math.max(0, pos(x.at - x.seconds))}%;width:${(x.seconds / (now - from)) * 100}%`, className: x.status === "ok" ? "" : "fail",
      title: `${NAMES[x.body]} ${ROLES[x.role] || x.role}，${clock(x.at)}，${x.seconds.toFixed(1)} 秒${titles[x.run] ? `\n${titles[x.run]}` : ""}`, "aria-label": `${NAMES[x.body]} ${ROLES[x.role] || x.role} ${clock(x.at)}`, onclick: () => titles[x.run] && open(x.run) })))),),
    h("div", { className: "lane axis" }, h("span"), h("div", {}, [0, 1, 2, 3, 4].map((i) => h("small", { style: `left:${i * 25}%` }, i === 4 ? "现在" : clock(from + (i * hours * 3600) / 4))))));
}
// —— 面板里点一颗星，看它是谁 ——
// 球从原地放大、移到左边变成这位的立绘；右边是介绍：长什么样、擅长什么、在星枢里排在哪些岗位上、最近被分配过什么活。
// good 是这家模型的特点，job 是默认分工里它做什么（和 README“默认的分工”、prompts.FORTE 说的是一回事，改分工时一起改）。
const CAST = {
  host: { name: "星枢娘", tag: "星枢自己 · 中间那颗恒星", look: "黑色长发内层挑染青色，金色眼睛，头戴浑天仪发簪，青色披肩上绣着北斗。",
    good: ["记性好：每段对话、每个项目的来龙去脉都由她记着，对话长了自动压缩", "会算账：盯着各家的额度，谁快用完就省着用、换人", "把得住关：写完的代码要过审查才算数；改动先放在隔离的副本里，你点头才合并"],
    job: "她不是模型，不思考，也不花额度。她做的是传话、记账、把关：把你的话送到主持人手上，把活派给该干的那位，再把结果收回来给你。真正拿主意的是主持人。" },
  claude: { tag: "写代码的主力", look: "橙色长发，米白配黑橙的长裙，头上别着橙色的花。",
    good: ["写代码最稳，改动大的活也能一口气做完", "长篇写作，能把复杂的事讲明白", "额度最金贵，所以留着写代码，平时不拿来闲聊"],
    job: "协作开发时由她写方案、写代码，审查没过也由她改。你点她的名，她就放下别的直接做。" },
  gpt: { tag: "查逻辑、挑错的那位", look: "白色长发、头上长角的龙娘，一身白裙，背后一对小翅膀。",
    good: ["数学和逻辑推理强", "查漏洞、挑错仔细，不轻易放行", "说话直接，不绕弯"],
    job: "Claude 写完的代码由她查逻辑；写方案时和 Claude 各出一版，互相比；讨论时她提方案，问行不行时她占一个审查席。" },
  gemini: { tag: "主持人", look: "蓝紫渐变长发的猫娘，深色短裙配紫色点缀。",
    good: ["能看图片", "一口气读完长文档、多份文件或整个项目", "文字表达好，额度也相对宽裕"],
    job: "你说的每句话先到她这里：简单的她自己答，要动手的交给协作开发，要多听几家意见的由她点名安排。动手前的侦察、操作内置浏览器、审查时核对需求有没有做到，也是她。" },
  qwen: { tag: "可选成员", look: "蓝紫色长卷发，头戴小礼帽，白裙外披深蓝色披肩，衣边绣着金线。",
    good: ["国内能直接用", "写代码、读项目都能做", "中文表达好"],
    job: "她走的是千问的命令行，默认不在分工里。启用以后把她拖进“分工”页的星座，或者在话里点她的名，她才上场。" },
  glm: { tag: "可选成员 · 借千问的命令行", look: "黑色长直发的阔耳狐娘，黑白两色的裙子，头上戴着眼罩，身后一条蓬松的大尾巴。",
    good: ["写代码、读项目都能做", "适合当另一家来审查", "型号、会话都是她自己的，和千问互不相干"],
    job: "千问的登录方式里带她的型号时才用得上。程序和额度借千问的；启用以后把她拖进“分工”页的星座，或者在话里点她的名。" },
  kimi: { tag: "可选成员 · 借千问的命令行", look: "银白色长卷发，发尾泛着淡蓝，女仆头饰上别着月牙和三棱镜，深蓝色披肩上绣着乐谱和星星。",
    good: ["长文档、长对话", "写代码、读项目都能做", "型号、会话都是她自己的；额度也是她自己的那一份"],
    job: "要先在千问的窗口里把她加成“第三方供应商”，填 Kimi 开放平台的 key。启用以后把她拖进“分工”页的星座，或者在话里点她的名。" },
  deepseek: { tag: "预检员 · 那颗小行星", look: "蓝色长卷发的鲸鱼女仆，头上一对鲸鱼鳍。桌宠“大肥鱼”就是她的 Q 版。",
    good: ["快：一两秒就回话", "便宜：按量计费，一次几厘钱", "不读项目、不写代码，只做判断"],
    job: "每句话先过她一眼：这活是大是小，是不是接着让上一位回答的模型继续。她判断完，主持人才接手。" },
};
const ADVISING = "现在她借的是 Gemini 自带的那点 Claude 额度，比订阅少得多，所以不主持、不写代码、不占审查席，只当顾问：别人拿不准的时候请她给个意见。订阅版的 Claude 装好、登录之后，会自动换回写代码的主力。";
let usageNow = null; // 面板最近一次拿到的用量数据，介绍里的“最近的活”用它
// 这位现在排在哪些岗位上：照设置里“各步骤按顺序找人”的名单算，排第一的是首选，后面的是前一位用不了时的替补。
function posts(id) {
  const roles = S.config.roles, flow = S.config.workflow;
  if (id === "host") return [];
  if (id === "deepseek") return flow.router === "deepseek" ? [["预检", 0]] : [];
  return ["host", "scout", "plan", "build", "review", "browse", "answer", "synth"].map((k) => [ROLES[k], (roles[k] || []).indexOf(id)]).filter(([, i]) => i >= 0).sort((m, n) => m[1] - n[1]);
}
// 最近被分配的活：每一条是一次真实调用（干的是哪一步、哪段对话、什么时候、用了多久、成没成）。点一条回到那段对话。
// 星枢娘自己不干活，她那一页列的是她派出去的活。
function jobs(id, close) {
  const all = usageNow?.log || [], log = id === "host" ? all : all.filter((x) => x.body === id), titles = Object.fromEntries(S.runs.map((r) => [r.id, r.title])), tally = {};
  if (!log.length) return [h("p", { className: "small soft" }, id === "host" ? "还没有派过活。" : "还没有给她派过活。")];
  for (const x of log) { const k = id === "host" ? NAMES[x.body] || x.body : ROLES[x.role] || x.role; tally[k] = (tally[k] || 0) + 1; }
  return [h("p", { className: "small soft" }, `最近 ${log.length} 次：${Object.entries(tally).sort((m, n) => n[1] - m[1]).map(([k, n]) => `${k} ${n}`).join("、")}`),
    h("div", { className: "meet-log" }, log.slice(0, 40).map((x) => h("button", { className: x.body, disabled: !titles[x.run], title: titles[x.run] ? "回到这段对话" : "", onclick: () => { close(); open(x.run); } },
      h("i", { className: "dot" }), h("b", {}, id === "host" ? `${NAMES[x.body] || x.body} ${ROLES[x.role] || x.role}` : ROLES[x.role] || x.role), h("span", { className: "grow" }, titles[x.run] || "（这段对话已经删了）"),
      x.status !== "ok" && h("small", { className: "bad" }, FAILED[x.status] || "出错"), h("small", {}, `${x.seconds < 10 ? x.seconds.toFixed(1) : Math.round(x.seconds)} 秒`), h("small", {}, day(x.at)))))];
}
function meet(from) {
  document.querySelector("dialog.meet")?.remove();
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const art = h("img", { className: "meet-art", alt: "", draggable: false }), orb = h("canvas", { className: "meet-orb" }), stage = h("div", { className: "meet-stage" }, h("i", { className: "meet-glow" }), art, orb), card = h("section", { className: "meet-card" });
  let flown = from, leaving = false; // flown：立绘是从哪颗球飞过来的，关的时候飞回去；中途换了人就不飞了
  // 立绘的起点是那颗球的位置和大小，终点是它在左边站好的样子；球的截图同时放大、淡掉，看上去像球变成了人。
  const fly = (back) => {
    if (still || !flown) return null;
    const R = art.getBoundingClientRect(), dx = flown.x - (R.left + R.width / 2), dy = flown.y - (R.top + R.height / 2), opts = { duration: back ? 400 : 900, easing: "cubic-bezier(.45,.05,.2,1)", fill: "both", direction: back ? "reverse" : "normal" };
    orb.animate([{ transform: "translate(-50%,-50%)", opacity: 1 }, { opacity: 0.85, offset: 0.3 }, { transform: `translate(calc(-50% + ${-dx}px),calc(-50% + ${-dy}px)) scale(${(R.height * 0.75) / (orb.clientWidth || 1)})`, opacity: 0 }], opts);
    return art.animate([{ transform: `translate(${dx}px,${dy}px) scale(${Math.max(0.03, (2 * flown.r) / R.height)})`, opacity: 0 }, { opacity: 1, offset: 0.55 }, { transform: "none", opacity: 1 }], opts).finished;
  };
  const shut = async () => { if (leaving) return; leaving = true; box.classList.add("out"); await Promise.all([fly(true), new Promise((ok) => setTimeout(ok, still ? 0 : 360))]).catch(() => {}); box.close(); };
  const box = h("dialog", { className: "meet", "data-theme": "dark", onclose: () => box.remove(), oncancel: (e) => { e.preventDefault(); shut(); }, onclick: (e) => (e.target === box || e.target === stage) && shut() },
    stage, card, h("button", { className: "meet-x", onclick: shut, title: "Esc" }, icon("close", 16), "关闭"));
  const show = (id) => {
    const who = CAST[id] || { tag: "", look: "", good: [], job: "" }, b = stars().find((x) => x.id === id), flow = S.config.workflow, roles = S.config.roles, adv = flow.advisor === id, list = posts(id), others = ["host", ...stars().map((x) => x.id)];
    const tag = id === "host" || id === "deepseek" ? who.tag : adv ? "顾问" : roles.host?.[0] === id ? "主持人" : roles.build?.[0] === id ? "写代码的主力" : roles.review?.[0] === id || flow.review_panel?.[0] === id ? "查逻辑、挑错的那位" : flow.review_panel?.includes(id) ? "审查席上的一位" : "各岗位的替补";
    const now = !b ? "" : [id === "deepseek" ? (S.deepseek.balance.length ? `余额 ${money(S.deepseek)}` : "") : modelName(id, current(id).model), b.busy ? "工作中" : b.state === "ready" ? "待命" : b.reason, id !== "deepseek" && left(b) !== null ? `额度剩 ${left(b)}%` : id !== "deepseek" ? usedText(b) : ""].filter(Boolean).join(" · ");
    box.style.setProperty("--c", id === "host" ? "#35c2c4" : `var(--${id})`);
    art.src = `/avatars/stand-${id}.png`;
    card.replaceChildren(h("div", { className: "meet-body" },
      h("header", {}, h("img", { src: `/avatars/${id}.jpg`, alt: "", draggable: false }), h("div", {}, h("h2", {}, who.name || NAMES[id]), h("p", { className: "meet-tag" }, tag)), now && h("span", { className: "small soft" }, now)),
      h("p", { className: "meet-look" }, who.look),
      h("h3", {}, "特点"), h("ul", {}, who.good.map((x) => h("li", {}, x))),
      h("h3", {}, id === "host" ? "在星枢里做什么" : "默认的分工"), h("p", {}, adv ? ADVISING : who.job),
      NAMES[id] && id !== "deepseek" && h("p", { className: "small soft" }, `想直接找她：在输入框里打 @${NAMES[id]}。只点她一个，她就直接做；点了几位，就各答各的。`),
      (list.length > 0 || adv) && [h("h3", {}, "现在的排班（照你的设置）"), h("div", { className: "meet-posts" }, adv && h("span", { className: "first" }, "顾问"), list.map(([name, i]) => h("span", { className: i ? "" : "first" }, name, h("small", {}, i ? `第 ${i + 1} 顺位` : "首选")))),
        id !== "deepseek" && h("p", { className: "small soft" }, "首选的那位用不了（额度用完、卡住）时，按顺位换人。顺序在设置的“各步骤按顺序找人”里改。")],
      h("h3", {}, id === "host" ? "最近派出去的活" : "最近被分配的活"), jobs(id, () => box.close())),
      h("footer", {}, others.map((x) => h("button", { className: x === id ? "on" : "", title: CAST[x]?.name || NAMES[x], "aria-label": CAST[x]?.name || NAMES[x], onclick: () => { if (x === id) return; flown = null; art.getAnimations().forEach((a) => a.cancel()); orb.hidden = true; show(x); } }, h("img", { src: `/avatars/${x}.jpg`, alt: "", draggable: false })))));
  };
  // 把那颗球此刻的样子从星图上截下来，放在原地：飞起来的就是它
  const half = from.r * from.pad, at = skyCanvas.getBoundingClientRect(), k = skyCanvas.width / (at.width || 1);
  orb.width = orb.height = Math.max(2, Math.round(half * 2 * k)); orb.style.cssText = `left:${from.x}px;top:${from.y}px;width:${half * 2}px;height:${half * 2}px`;
  try { orb.getContext("2d").drawImage(skyCanvas, (from.x - at.left - half) * k, (from.y - at.top - half) * k, half * 2 * k, half * 2 * k, 0, 0, orb.width, orb.height); } catch { orb.hidden = true; }
  if (still) orb.hidden = true; else art.style.opacity = 0; // 图还没读进来时先别露面，读好了再从球那里飞出来
  show(from.id); document.body.append(box); box.showModal();
  const start = () => { art.style.opacity = ""; fly(false); };
  if (!still) art.decode().then(start, start);
}
async function usagePage(data) {
  if (!data && !document.body.classList.contains("cockpit")) return; // 扩散动画还没开始，别抢先换画面
  const u = data || await api("usage");
  if (route.page !== "usage") return;
  usageNow = u;
  const titles = Object.fromEntries(S.runs.map((r) => [r.id, r.title])), [tone, line] = advice(), all = stars(), wait = S.runs.filter((r) => ["ready", "waiting_plan", "waiting_quota"].includes(r.status)), scroll = document.querySelector(".log")?.scrollTop || 0;
  all.forEach((b) => { if (b.id === "deepseek") b.calls_5h = u.deepseek.h5.calls_5h; b.busy = u.live.filter((x) => x.body === b.id).length; });
  const says = Object.fromEntries(all.map((b) => [b.id, u.live.find((x) => x.body === b.id)?.step || (b.state === "ready" ? "" : b.reason)])), cards = all.map((b) => gauge(b, u.log));
  const detail = () => {
    const cell = (x) => `${x.calls_5h} 次 / ${count(x.tokens_in_5h + x.tokens_out_5h)}`, days = [...new Set(u.days.map((d) => d.day))].reverse(), ids = all.map((b) => b.id), week = (id) => (id === "deepseek" ? u.deepseek : u.bodies[id]);
    const box = h("dialog", { className: "dialog wide", onclose: () => box.remove() }, h("h2", {}, "每天的次数和 token"), h("p", { className: "soft small" }, "星枢自己记录的，不包括你在别处用的；剩余额度是整个账号的。"),
      h("table", {}, h("tr", {}, h("th", {}, ""), all.map((b) => h("th", {}, b.label))), h("tr", {}, h("td", {}, "最近 7 天"), ids.map((id) => h("td", {}, cell(week(id).d7)))),
        days.map((d) => h("tr", {}, h("td", {}, d), ids.map((id) => { const x = u.days.find((y) => y.day === d && y.body === id); return h("td", {}, x ? `${x.calls} 次 / ${count(x.tokens_in + x.tokens_out)}` : "—"); }))),
        h("tr", {}, h("td", {}, "你的评价：好 / 一般 / 差"), ids.map((id) => h("td", {}, u.ratings[id] ? ["good", "ok", "bad"].map((k) => u.ratings[id][k]).join(" / ") : "—")))), h("div", { className: "row end", style: "margin-top:14px" }, h("button", { onclick: () => box.close() }, "关闭")));
    document.body.append(box); box.showModal();
  };
  if (confWant) { conf = makeConf(confWant, 0); confWant = ""; }
  if (conf?.el.isConnected) { // 配置已经开着：整页不重画。每重挂一次，它的入场动画就重播一次，连着来几次状态更新，看上去就是在闪。只更新会变的那几处。
    const said = document.querySelector(".cock-top p");
    if (said) { said.className = tone; said.textContent = line; }
    paintSky({ bodies: all, live: u.live, says }); conf.live(); conf.place();
    return;
  }
  $("main").replaceChildren(h("div", { className: `cock${conf ? " conf-on" : ""}`, "data-theme": "dark" }, skyCanvas,
    h("header", { className: "cock-top" }, h("h1", {}, "星枢"), h("p", { className: tone }, line), !conf && h("button", { onclick: detail }, "每天明细"),
      h("button", { className: conf ? "on" : "", "aria-pressed": String(!!conf), title: "各家模型、分工、省额、技能和插件", onclick: (e) => (conf ? conf.close(e) : configOpen()) }, icon("spark", 15), "配置"),
      h("button", { onclick: leavePanel, title: "Esc" }, icon("close", 16), "关闭")),
    ...(conf ? [conf.el] : [h("div", { className: "wing" }, cards.filter((_, i) => i % 2 === 0)), h("div", { className: "wing right" }, cards.filter((_, i) => i % 2)),
    h("div", { className: "deck" }, lanes(u.log, titles),
      h("section", { className: "hud feed" }, h("header", {}, h("h3", {}, u.live.length || wait.length ? "现在" : "最近派活"), h("span", { className: "small soft" }, u.live.length ? `${u.live.length} 步进行中` : "")), h("div", { className: "log" },
        u.live.map((x) => h("button", { className: `entry ${x.body}`, onclick: () => open(x.run) }, h("i", { className: "mark busy" }), h("span", { className: "grow" }, `${NAMES[x.body] || "准备中"} ${x.step}`), h("small", {}, span(Date.now() / 1000 - x.started)))),
        wait.map((r) => h("button", { className: "entry", onclick: () => open(r.id) }, h("i", { className: "mark" }), h("span", { className: "grow" }, r.title), h("small", { className: "warn" }, r.status === "ready" ? "等你处理" : "等你确认"))),
        u.log.slice(0, 40).map((x) => h("button", { className: `entry ${x.body}`, disabled: !titles[x.run], title: titles[x.run] || "", onclick: () => open(x.run) }, h("i", { className: "dot" }), h("span", { className: "grow" }, `${NAMES[x.body]} ${ROLES[x.role] || x.role}`, x.status !== "ok" && h("span", { className: "bad" }, ` ${FAILED[x.status] || "出错"}`)), h("small", {}, `${x.seconds < 10 ? x.seconds.toFixed(1) : Math.round(x.seconds)} 秒`), h("small", {}, day(x.at)))))))])));
  if (!conf) document.querySelector(".log").scrollTop = scroll;
  drawPanel();
  paintSky ||= sky(skyCanvas, { full: true, pick: (hit) => (conf ? conf.pick(hit.id) : meet(hit)) }); // 配置开着时，点一颗星是选那一家；平时是看它的角色介绍
  paintSky({ bodies: all, live: u.live, says });
  if (conf) { conf.live(); conf.place(); }
}
let before = "#/new";
function leavePanel() { go(before); }
// 面板从按钮的位置圆形扩散开，关闭时再收回去。
async function sweep(kind, change) {
  const root = document.documentElement, [x, y] = reveal || [40, 160];
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return change();
  root.style.setProperty("--rx", `${x}px`); root.style.setProperty("--ry", `${y}px`);
  root.style.setProperty("--rr", `${Math.ceil(Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)))}px`);
  root.classList.add(kind);
  const move = document.startViewTransition(change);
  try { await move.updateCallbackDone; await move.finished; } catch { /* 动画被打断没关系，页面已经换好 */ } finally { root.classList.remove(kind); }
}
// —— 面板里的“配置” ——
// 和“怎么干活”有关的设置（各家模型、分工、省额、浏览器）都在这里，一页摆完，不用滚；技能和插件是旁边另一页。
// 配置开着时，星图挪到左边空出来的那一条：每连上一家，它那颗星就亮起来；点一颗星，右边的模型框就切到那一家。
// 每个控件的说明不再一段段摆在页面上：鼠标移上去（或者按 Tab 走到它），说明显示在最底下那一行。
let conf = null;    // 开着的配置页：{ el, tab, at（模型框停在第几家）, shownFor（打开时是哪种策略）, live(), place(), pick(id), ext(), slide() }
let confWant = "";  // 从别处点进来、想直接看哪一页（"set" 配置，"ext" 技能与插件）：等面板画好就打开
const TIPS = new WeakMap();
const tip = (el, text) => { if (text) TIPS.set(el, text); return el; };
const SIZES = [["小", 160], ["中", 220], ["大", 300], ["特大", 400]];
function makeConf(tab = "set", at = 0, quiet = false) { // quiet：不播入场动画（保存后原地换一张新的时用）
  const cfg = structuredClone(S.config), f = cfg.workflow, ids = [...new Set([...S.members.map((b) => b.id), "deepseek"])], shownFor = !!S.claude?.advising;
  // 这一页只管“怎么干活”的那些；程序本身的设置（桌宠、关窗口、更新）、插件、项目记录不归它管，存的时候不带，免得把打开时的旧值写回去
  const mine = () => { const { projects, plugins, pet, app, update_check, lineups, ...rest } = structuredClone(cfg); for (const b of Object.values(rest.bodies)) delete b.command; return rest; };
  const was = JSON.stringify(mine()), dirty = () => JSON.stringify(mine()) !== was;
  const saveBtn = h("button", { className: "primary", disabled: true }, "保存"), hint = h("p", { className: "conf-hint" });
  const touched = () => { saveBtn.disabled = !dirty(); saveBtn.textContent = dirty() ? "保存改动" : "保存"; };
  // —— 几种小控件 ——
  const sw = (o, k, label, text) => tip(h("label", { className: "sw" }, h("input", { type: "checkbox", checked: o[k], onchange: (e) => { o[k] = e.target.checked; touched(); } }), h("i"), h("span", {}, label)), text);
  const num = (o, k, label, text, unit = "") => tip(h("label", { className: "cfn" }, h("span", {}, label), h("input", { type: "number", min: 0, value: o[k], oninput: (e) => { if (Number.isFinite(e.target.valueAsNumber)) { o[k] = e.target.valueAsNumber; touched(); } } }), unit && h("em", {}, unit)), text);
  const one = (label, value, options, set, text) => tip(h("label", { className: "cfs" }, h("span", {}, label), h("select", { onchange: (e) => { set(e.target.value); touched(); } }, options.map(([v, l]) => h("option", { value: v, selected: v === value }, l)))), text);

  // —— 模型框：一次看一家，左右切换 ——
  const stage = h("div", { className: "slide-box" }), dots = h("div", { className: "slide-dots" }), who = h("div", { className: "slide-who" });
  const body = (id) => S.members.find((b) => b.id === id);
  const said = (id) => (id === "deepseek" ? (!S.deepseek.key ? noKey() : S.deepseek.note || (S.config.workflow.router === "deepseek" ? "已启用" : "没有启用")) : stateText(body(id)));
  const ready = (id) => (id === "deepseek" ? S.deepseek.key && !S.deepseek.note && S.config.workflow.router === "deepseek" : body(id)?.state === "ready");
  function fields(id) {
    const b = body(id), c = cfg.bodies[id], list = S.models[id] || [], slug = bySlug(id), out = h("p", { className: "small soft slide-out", role: "status" });
    const now = () => { if (!slug) return { model: c.model, effort: c.effort }; const m = c.model.match(/^(.*)-(low|medium|high|xhigh|max)$/); return m ? { model: m[1], effort: m[2] } : { model: c.model, effort: "" }; };
    const levels = (model) => { if (b.effort === false) return []; const got = list.find((m) => m.id === model)?.efforts || []; return got.length ? got : list.length && slug ? [] : Object.keys(EFFORT); }; // 有的命令行不让在启动时指定思考强度：不显示档位
    const put = (model, effort) => { if (slug) { c.model = model && effort ? `${model}-${effort}` : model; c.effort = ""; } else { c.model = model; c.effort = effort; } touched(); draw(); };
    const cur = now(), known = list.some((m) => m.id === cur.model), steps = levels(cur.model);
    // 换型号时思考强度跟着走：新型号也有原来那一档就留着，没有就换成“中”（或者它有的第一档）
    const choose = async (v) => {
      if (v === "+") { const typed = await ask({ title: `${b.label} 的模型名`, text: "填命令行认的那个名字。列表里没有的新型号可以这样用。", ok: "用它", fields: [{ label: "模型名", value: cur.model }] }); if (!typed || !typed[0].trim()) return draw(); v = typed[0].trim(); }
      const next = levels(v); put(v, next.includes(cur.effort) || (!slug && !cur.effort) ? cur.effort : next.includes("medium") ? "medium" : next[0] || "");
    };
    const light = [["", "不换型号，只把思考强度调低"], ...list.map((m) => (slug && m.efforts[0] ? [`${m.id}-${m.efforts[0]}`, `${m.label} · ${EFFORT[m.efforts[0]] || m.efforts[0]}`] : [m.id, m.label]))];
    if (c.saver_model && !light.some(([v]) => v === c.saver_model)) light.push([c.saver_model, c.saver_model]);
    return [
      tip(h("label", { className: "cfs wide" }, h("span", {}, "默认模型"), h("select", { onchange: (e) => choose(e.target.value) }, [...(slug ? [] : [["", "命令行自己的默认"]]), ...list.map((m) => [m.id, m.label]), ...(cur.model && !known ? [[cur.model, cur.model]] : []), ["+", "自己填一个…"]].map(([v, l]) => h("option", { value: v, selected: v === cur.model }, l)))),
        "没有在输入框旁边另选时，这一家就用这个型号。列表是从它的命令行里读出来的；列表里没有的，选“自己填一个”。"),
      tip(h("div", { className: "cfc wide" }, h("span", {}, "思考强度"), steps.length ? [...(slug ? [] : [["", "默认"]]), ...steps.map((e) => [e, EFFORT[e] || e])].map(([v, l]) => h("button", { type: "button", className: v === cur.effort ? "on" : "", "aria-pressed": String(v === cur.effort), onclick: () => put(cur.model, v) }, l)) : h("small", {}, "这个型号没有可调的档位")),
        "想得越深越慢、越费额度。平常用“中”就够；难题在输入框旁边临时调高更划算。"),
      tip(h("label", { className: "cfs wide" }, h("span", {}, "轻量型号"), h("select", { onchange: (e) => { c.saver_model = e.target.value; touched(); } }, light.map(([v, l]) => h("option", { value: v, selected: v === c.saver_model }, l)))),
        "简单的任务、额度偏低时的小活用它。不换型号的话，只是把思考强度调低。"),
      h("div", { className: "cf-row" }, num(c, "cap_5h", "5 小时最多调用", "5 小时内最多让它干几次活，到了就换别家。0 是不限。", "次"), num(c, "reserve_pct", "额度低于", "剩余额度低于这个百分比就不再给它派活，留一点给你自己在别处用。", "% 不派活")),
      h("div", { className: "cf-row" }, num(c, "idle_timeout_s", "没动静就换人", "它这么多秒一个字都不出，就当卡住了，终止并换下一家。", "秒"), num(c, "context_tokens", "一次能装", "它一次最多能读多少 token。星枢据此决定对话多长时压缩。0 是不知道。", "token")),
      tip(h("label", { className: "cft wide" }, h("span", {}, "程序路径"), h("input", { type: "text", value: c.bin, placeholder: "留空自动查找", oninput: (e) => { c.bin = e.target.value.trim(); touched(); } })), "它的命令行程序在哪。一般不用填，星枢会自己找；找不到时才指给它。"),
      h("div", { className: "cf-row" },
        tip(h("label", { className: "cft" }, h("span", {}, "擅长"), h("input", { type: "text", value: c.good || "", maxLength: 120, placeholder: "它做什么最拿手", oninput: (e) => { c.good = e.target.value; touched(); } })), "按你自己的体验写。主持人决定把事情交给谁时，看的就是这一句。两格都留空就用星枢自带的说法。"),
        tip(h("label", { className: "cft" }, h("span", {}, "不适合"), h("input", { type: "text", value: c.bad || "", maxLength: 120, placeholder: "什么活别交给它", oninput: (e) => { c.bad = e.target.value; touched(); } })), "按你自己的体验写。写在这里的事，主持人会尽量不交给它。")),
      id === "claude" && sw(c, "allow_commands", "允许它自己运行命令", "Claude Code 的 auto 模式：写代码时可以自己跑命令（比如装依赖、跑测试）。关着更稳妥。"),
      id === "gemini" && sw(c, "allow_commands", "允许它自己运行命令", "写代码时可以自己跑命令（比如装依赖、跑测试、用 curl 下载）。关着时命令一律不放行，它只能读写文件。关着更稳妥。"),
      ["qwen", "glm", "kimi"].includes(id) && sw(c, "allow_commands", "允许它自己运行命令", "写代码时可以自己跑命令（比如装依赖、跑测试）。关着时它只能读写文件，跑命令的工具是关掉的；开了就全部放行，不再一条一条问。关着更稳妥。"),
      id === "gpt" && sw(c, "allow_commands", "允许它的命令直接联网", "它写代码时本来就在沙箱里跑命令。关着时，要联网的命令先被沙箱拦下，再由 Codex 自己的审核决定放不放；开了就直接放行，装依赖更顺。关着更稳妥。"),
      h("div", { className: "slide-acts" },
        h("button", { onclick: act(async () => { out.textContent = "正在发一句最短的话……"; const r = await api(`bodies/${id}/test`, {}); out.textContent = r.ok ? `通了，用时 ${r.seconds} 秒：${r.text}` : `没通：${r.error}`; }) }, "试一句"),
        h("button", { onclick: act(async () => { S = await api(`bodies/${id}/wake`, {}); side(); live(); }) }, "重新检测"),
        toolReady(S.setup.find((t) => t.id === id) || {}) && (S.setup.find((t) => t.id === id).can_logout ? h("button", { onclick: signOut(id, () => { side(); draw(); }) }, "退出登录")
          : h("button", { title: "它没有退出登录的命令：到配置向导里打开它自己的窗口，在那里换", onclick: () => go("#/setup") }, "换登录方式")),
        ["missing", "login"].includes(b.state) && h("button", { className: "primary", onclick: () => go("#/setup") }, b.state === "missing" ? "去安装" : "去登录")), out];
  }
  // DeepSeek 能动手的那一面：借千问的命令行。只在千问的登录方式里带它的型号时才用得上。
  function handsCard(id) {
    const b = body(id), c = cfg.bodies[id], list = S.models[id] || [];
    if (!b || !c) return null;
    return h("section", { className: "card" }, h("b", {}, "让它也能动手"),
      h("p", { className: "small soft", style: "margin:4px 0 8px" }, list.length ? `千问的命令行里有它的型号。打开以后它是个正经的成员：能读写项目、写代码、审查，可以拖进“分工”页的星座里。型号、会话都是它自己的，和千问互不相干。花谁的额度看型号的来路：千问套餐里带的，和千问是同一份；你在千问的窗口里 /auth →“第三方供应商”里用 DeepSeek 自己的 key 加的，花的是你 DeepSeek 账户里的余额。` : "要千问的命令行里有 DeepSeek 的型号才行：千问的套餐里带的（比如 Token Plan），或者你在千问的窗口里 /auth →“第三方供应商”里用 DeepSeek 自己的 key 加的。现在都没有。"),
      list.length > 0 && tip(h("label", { className: "sw" }, h("input", { type: "checkbox", checked: c.enabled, onchange: (e) => { c.enabled = e.target.checked; touched(); } }), h("i"), h("span", {}, c.enabled ? `已打开 · ${b.state === "ready" || !S.config.bodies[id].enabled ? "可用" : b.reason}` : "打开")), "打开以后点右上角的保存才生效。它借的是千问的命令行，不用另外安装和登录。"),
      list.length > 0 && tip(h("label", { className: "cfs wide", style: "margin-top:8px" }, h("span", {}, "动手时用的型号"), h("select", { onchange: (e) => { c.model = e.target.value; touched(); } }, [["", `默认（${list[0].label}）`], ...list.map((m) => [m.id, m.label])].map(([v, l]) => h("option", { value: v, selected: v === c.model }, l)))), "只列千问的命令行里归 DeepSeek 的那几个型号。两种来路都有时，括号里写着花的是哪一份；没另选就默认用你自己 key 的那个。"));
  }
  function draw(dir = 0) {
    const id = ids[at], b = body(id);
    stage.className = `slide-box ${id}${dir ? (dir > 0 ? " from-right" : " from-left") : ""}`;
    who.replaceChildren(h("img", { src: `/avatars/${id}.jpg`, alt: "", draggable: false }), h("div", { className: "grow" }, h("h2", {}, NAMES[id]), h("p", { className: "slide-state" }, h("i", { className: `dot ${ready(id) ? "" : "off"}` }), h("span", {}, said(id)))),
      ...(id === "deepseek" ? [] : [tip(h("label", { className: "sw" }, h("input", { type: "checkbox", checked: cfg.bodies[id].enabled, onchange: (e) => { cfg.bodies[id].enabled = e.target.checked; touched(); } }), h("i"), h("span", {}, "启用")), "关掉以后不再给这一家派任何活，它的额度也不再查。")]));
    who.className = `slide-who ${id}`;
    stage.replaceChildren(...(id === "deepseek" ? [routerCard(), handsCard(id)] : fields(id)).flat().filter(Boolean));
    dots.replaceChildren(...ids.map((x, i) => h("button", { type: "button", className: `${x}${i === at ? " on" : ""}${ready(x) ? " lit" : ""}`, title: NAMES[x], "aria-label": NAMES[x], onclick: () => turn(i - at) }, h("img", { src: `/avatars/${x}.jpg`, alt: "", draggable: false }))));
    paintSky?.mark(id);
  }
  const turn = (step) => { if (!step) return; at = (at + step + ids.length) % ids.length; me.at = at; draw(step); };
  const model = h("section", { className: "conf-model" }, h("button", { className: "slide-go prev", title: "上一家", "aria-label": "上一家", onclick: () => turn(-1) }, icon("back", 20)), h("button", { className: "slide-go next", title: "下一家", "aria-label": "下一家", onclick: () => turn(1) }, icon("forward", 20)), who, stage, dots);

  // —— 分工星图：每个角色是一个星座，把模型的星星拖进去就上任，连线的先后就是顺位 ——
  // 角色、名字、必选、多家怎么算、最多几家、说明。排列的次序就是干活的先后（前六个在主线上，顾问和杂活在旁边）。
  const TEAM = [
    ["host", "主持", true, "按顺位", 9, "每句话先到主持人这里，由它自己答，或者交给别人。排在前面的先上，用不了就换下一家。"],
    ["scout", "侦察", false, "按顺位", 9, "动手前先把项目通读一遍，写个简报给规划的人；讨论时写成大家共用的简报。空着就不侦察。"],
    ["plan", "出方案", false, "各出一版", 2, "动手前这里的两家各写一版方案，再合并并标出分歧。只放一家就只出一版；空着就由动手的那家自己写计划。讨论时，提方案的也是这里的人。"],
    ["build", "动手", true, "按顺位", 9, "写代码、改文件、跑命令。排第一的是主笔；返工没过时换下一家接手。"],
    ["review", "审查", true, "每席都审", 9, "写完以后这里的每一家各审一遍。主笔不审自己写的，由别家补上。讨论时负责挑毛病；你问某个东西行不行，也是这几家来判断。"],
    ["synth", "综合", false, "按顺位", 9, "讨论和审查最后由它收尾，合成一份结论。空着就由主持人兼任。"],
    ["advisor", "顾问", false, "只设一位", 1, "不主持、不写代码、不占审查席，只在方案有分歧、最后审查还有争议、讨论谈不拢时出主意。适合额度金贵的那一家。"],
    ["chore", "杂活", false, "只收 DeepSeek", 1, "记项目笔记、压缩长对话这类纯文字的活。DeepSeek 在这里就交给它，省下三家的额度；它不在时由三家自己做。"]];
  const seats = { // 每个星座里现在是谁、怎么改
    host: [() => cfg.roles.host, (v) => (cfg.roles.host = v)],
    scout: [() => (f.use_scout ? cfg.roles.scout : []), (v) => { cfg.roles.scout = v; f.use_scout = v.length > 0; }],
    plan: [() => (f.dual_plan ? f.planners : f.planners.slice(0, 1)), (v) => { f.planners = v; f.dual_plan = v.length > 1; }], // 以前关掉了“各出一版”的：只有第一家真的在出方案
    build: [() => cfg.roles.build, (v) => (cfg.roles.build = v)],
    review: [() => f.review_panel, (v) => (f.review_panel = v)],
    synth: [() => cfg.roles.synth, (v) => (cfg.roles.synth = v)],
    advisor: [() => (f.advisor ? [f.advisor] : []), (v) => (f.advisor = v.at(-1) || "")],
    chore: [() => (f.deepseek_chores && S.deepseek.key ? ["deepseek"] : []), (v) => (f.deepseek_chores = v.includes("deepseek"))] };
  // 谁能进哪个星座：杂活现在只收 DeepSeek；“动手”和“侦察”要读写项目，只收能动手的成员（成员登记表里写着）
  // DeepSeek 要进别的星座，得先让它能动手（千问的登录里带它的型号，并在它的卡片里打开了）；只有 key 的话它只做预检和杂活。
  const handy = (id) => id !== "deepseek" || (!!body(id) && !!cfg.bodies.deepseek?.enabled);
  const fits = (role, id) => (role === "chore" ? id === "deepseek" : handy(id) && (!["build", "scout"].includes(role) || body(id)?.hands !== false));
  // 分工方案：现在这套分工叫什么（和哪一套一模一样就是哪一套），换用、另存、删除
  const ROLE_KEYS = ["host", "scout", "plan", "build", "review", "synth", "answer", "browse"];
  const lineupNow = () => ({ roles: cfg.roles, planners: f.planners, review_panel: f.review_panel, advisor: f.advisor, use_scout: f.use_scout, dual_plan: f.dual_plan });
  const sig = (l) => JSON.stringify([ROLE_KEYS.map((k) => l.roles[k]), l.planners, l.review_panel, l.advisor, l.use_scout, l.dual_plan]);
  const lineups = () => ({ ...S.templates, ...S.config.lineups });
  const lineupName = () => Object.entries(lineups()).find(([, l]) => sig(l) === sig(lineupNow()))?.[0] || "";
  const useLineup = (name) => { const l = structuredClone(lineups()[name]); cfg.roles = l.roles; Object.assign(f, { planners: l.planners, review_panel: l.review_panel, advisor: l.advisor, use_scout: l.use_scout, dual_plan: l.dual_plan }); touched(); drawTeam(); };
  // 星图上不摆的那两条顺位跟着排：规划的人先是出方案的，再是动手的；替补审查的人先是审查席上的，再是动手的。
  const settle = () => {
    const plan = [...new Set([...f.planners, ...cfg.roles.build])].filter((b) => b !== f.advisor);
    cfg.roles.plan = plan.length ? plan : [...cfg.roles.build]; cfg.roles.review = [...new Set([...f.review_panel, ...cfg.roles.build])];
    touched(); drawTeam();
  };
  const take = (role, id) => seats[role][1](seats[role][0]().filter((x) => x !== id));
  function put(role, id, before = "", from = "") {
    const def = TEAM.find((t) => t[0] === role), [get, set] = seats[role];
    if (!fits(role, id)) return toast(role === "chore" ? "杂活现在只有 DeepSeek 能接。它不在时，由别的成员用各自的轻量型号做。" : id === "deepseek" ? "DeepSeek 现在只做预检和杂活。要它进别的星座，得千问的登录里带它的型号，再到“配置”页它的卡片里打开“让它也能动手”。" : `${NAMES[id]} 只收发文字，进不了“${def[1]}”。`);
    if (role === "chore" && !S.deepseek.key) return toast("杂活靠的是 DeepSeek 自己的 key，还没有填。到“配置”页的模型框里切到 DeepSeek 填上。");
    const go = () => {
      const list = get().filter((x) => x !== id), at = before && before !== id ? list.indexOf(before) : -1;
      at < 0 ? list.push(id) : list.splice(at, 0, id);
      while (list.length > def[4]) list.splice(list.findIndex((x) => x !== id), 1); // 坐满了：新来的留下，最前面的旧人让位
      if (from && from !== role) take(from, id);
      // 顾问不主持、不写代码、不占审查席：当了顾问就从别的星座里退出来；反过来，去别处上任就不再是顾问
      if (role === "advisor") for (const r of ["host", "scout", "plan", "build", "review", "synth"]) take(r, id);
      else if (f.advisor === id) f.advisor = "";
      set(list); settle();
    };
    // 当顾问会让它从别的星座里退出来。不声不响地退，看着像出了错：先说清楚它会离开哪几处、哪个必选的会空出来，点了头再动。
    const leaving = role === "advisor" ? TEAM.filter(([r]) => !["advisor", "chore"].includes(r) && r !== from && seats[r][0]().includes(id)) : [];
    if (!leaving.length) return go();
    const empty = leaving.filter(([r, , need]) => need && seats[r][0]().length === 1).map(([, label]) => `“${label}”`);
    act(async () => { if (await ask({ title: `让 ${NAMES[id]} 只当顾问？`, text: `顾问不主持、不写代码、不占审查席，只在别人拿不准时出主意。放进来以后，${NAMES[id]} 会从这几个星座里退出：${leaving.map(([, label]) => label).join("、")}。${empty.length ? `其中${empty.join("、")}会空出来，要再放一家进去才能保存。` : ""}`, ok: "只当顾问" })) go(); })();
  }
  const starPos = (n, i) => { const half = Math.min(32, 12 * (n - 1)); return n === 1 ? [50, 44] : [50 - half + ((2 * half) / (n - 1)) * i, i % 2 ? 30 : 56]; }; // 星星少的时候收拢些，别挤到隔壁星座去
  let drag = null, picked = "";
  const teamSky = h("div", { className: "team-sky" }), teamDock = h("div", { className: "team-dock" }), teamBar = h("div", { className: "team-bar" }), teamNote = h("b", {});
  const star = (id, role, i, n) => {
    const b = id === "deepseek" ? { label: "DeepSeek" } : body(id), off = id === "deepseek" ? !S.deepseek.key && !cfg.bodies.deepseek?.enabled : !cfg.bodies[id].enabled;
    const el = h("button", { type: "button", className: `star ${id}${i === 0 && role ? " first" : ""}${off ? " off" : ""}`, draggable: true, title: role ? `${b.label}：点一下调顺位或卸任，也可以直接拖` : `${b.label}：拖进星座，或者点一下再点星座`,
      "aria-pressed": role ? undefined : String(picked === id) }, h("img", { src: `/avatars/${id}.jpg`, alt: "", draggable: false }), h("span", {}, b.label));
    el.addEventListener("dragstart", (e) => { drag = { id, from: role }; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", id); el.classList.add("lifting"); });
    el.addEventListener("dragend", () => { drag = null; el.classList.remove("lifting"); for (const x of teamSky.children) x.classList.remove("over", "no"); });
    if (!role) el.onclick = () => { picked = picked === id ? "" : id; drawTeam(); };
    else {
      const [x, y] = starPos(n, i); el.style.left = `${x}%`; el.style.top = `${y}%`;
      const move = (step) => () => { const list = [...seats[role][0]()]; list.splice(i, 1); list.splice(i + step, 0, id); seats[role][1](list); settle(); };
      el.onclick = (e) => { e.stopPropagation(); menu(el, [{ label: "往前排", disabled: i === 0, run: move(-1) }, { label: "往后排", disabled: i === n - 1, run: move(1) }, { label: "卸任", danger: true, run: () => { take(role, id); settle(); } }]); };
      el.addEventListener("dragover", (e) => { if (drag && fits(role, drag.id)) e.preventDefault(); });
      el.addEventListener("drop", (e) => { if (!drag) return; e.preventDefault(); e.stopPropagation(); put(role, drag.id, id, drag.from); }); // 落在一颗星上：排到它前面
    }
    return el;
  };
  function drawTeam() {
    const name = lineupName(), all = lineups(), flow = h("div", { className: "team-flow" });
    flow.innerHTML = '<svg viewBox="0 0 400 200" preserveAspectRatio="none"><path d="M95 31H105M195 31H205M295 31H305M350 97V100H50V103M95 131H105"/></svg>';
    teamNote.textContent = name || "自己排的"; teamSky.classList.toggle("picking", !!picked);
    teamBar.replaceChildren(...[h("span", { className: "soft" }, "分工方案"),
      h("select", { "aria-label": "分工方案", onchange: (e) => useLineup(e.target.value) }, [...(name ? [] : [["", "自己排的（还没存成方案）"]]), ...Object.keys(all).map((k) => [k, k in S.templates ? `${k}（自带模板）` : k])].map(([v, l]) => h("option", { value: v, selected: v === name }, l))),
      h("button", { type: "button", onclick: act(async () => {
        const v = await ask({ title: "把现在的分工存成方案", text: "起个名字，以后在这里一选就换回这套分工。和已有的方案同名会覆盖它。", ok: "存下", fields: [{ label: "名字", value: name in S.config.lineups ? name : "", hint: "例如 省额度、赶工" }] });
        if (!v || !v[0].trim()) return;
        S = await api("lineups", { name: v[0].trim(), lineup: lineupNow() }); drawTeam();
        toast(dirty() ? `已存下“${v[0].trim()}”。要让它现在就生效，再点右上角的“保存改动”。` : `已存下“${v[0].trim()}”`);
      }) }, "另存为方案…"),
      name in S.config.lineups && h("button", { type: "button", className: "plain danger", onclick: act(async () => { if (await ask({ title: `删除方案“${name}”？`, text: "只是删掉这个存档。现在正在用的分工不变。", ok: "删除", danger: true })) { S = await api("lineups", { name, delete: true }); drawTeam(); } }) }, "删除这套"),
      h("span", { className: "grow" }), h("span", { className: "soft small" }, "连线的先后就是顺位，最亮的那颗先上")].filter(Boolean));
    teamSky.replaceChildren(flow, ...TEAM.map(([role, label, need, how, , text]) => {
      const list = seats[role][0](), lines = h("div", { className: "team-lines" });
      if (list.length > 1) lines.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polyline points="${list.map((_, i) => starPos(list.length, i).join(",")).join(" ")}"/></svg>`;
      const cell = tip(h("div", { className: `team-role ${need ? "must" : "opt"}${need && !list.length ? " need" : ""}`, onclick: () => { if (picked) { const id = picked; picked = ""; put(role, id); } } }, lines,
        h("div", { className: "team-stars" }, list.length ? list.map((id, i) => star(id, role, i, list.length)) : h("i", { className: "team-empty" })),
        h("div", { className: "team-name" }, h("b", {}, label, need ? " · 必选" : ""), h("small", {}, need && !list.length ? "至少放一家" : list.length ? how : "空着")),
        picked && fits(role, picked) && h("button", { type: "button", className: "team-add", onclick: (e) => { e.stopPropagation(); const id = picked; picked = ""; put(role, id); } }, `放进${label}`)), text);
      cell.addEventListener("dragover", (e) => { if (!drag) return; const ok = fits(role, drag.id); cell.classList.toggle("over", ok); cell.classList.toggle("no", !ok); if (ok) e.preventDefault(); });
      cell.addEventListener("dragleave", (e) => { if (!cell.contains(e.relatedTarget)) cell.classList.remove("over", "no"); });
      cell.addEventListener("drop", (e) => { if (!drag) return; e.preventDefault(); put(role, drag.id, "", drag.from); });
      return cell;
    }));
    teamDock.replaceChildren(h("span", {}, "星港"), ...ids.map((id) => star(id, "", 0, 0)), h("span", { className: "grow" }), h("small", { className: "soft" }, picked ? `已选中 ${NAMES[picked]}：点一个星座把它放进去` : "把星星拖进星座就上任；从星座拖回这里就卸任"));
  }
  teamDock.addEventListener("dragover", (e) => { if (drag?.from) e.preventDefault(); });
  teamDock.addEventListener("drop", (e) => { if (!drag?.from) return; e.preventDefault(); take(drag.from, drag.id); settle(); });
  const teamBox = h("div", { className: "conf-team" }, teamBar, teamSky, teamDock);

  // —— 右边几栏 ——
  const source = h("p", { className: "small soft" });
  const grid = h("div", { className: "conf-grid" }, h("div", { className: "conf-col" },
    h("section", { className: "cf" }, h("h3", {}, "Claude 用哪份额度"),
      one("来源", f.claude_from, [["auto", "自动：订阅的能用就用订阅的，否则借 Gemini 自带的"], ["cli", "只用订阅的"], ["agy", "只用 Gemini 自带的那份"]], (v) => (f.claude_from = v), "Claude 有两个来路：你自己的订阅，或者 Gemini 自带的那一小份。借来的那份少，所以用它时 Claude 只当顾问，由 Gemini 主持、GPT 写代码。两种情况下的分工顺序各存各的。"), source),
    h("section", { className: "cf" }, h("h3", {}, "分工"),
      tip(h("div", { className: "cf-team" }, h("span", {}, "谁干什么"), teamNote, h("span", { className: "grow" }), h("button", { type: "button", onclick: () => show("team") }, "去分工星图里排")), "每一步谁来、谁替补，在“分工”那一页的星图上排：把模型拖进角色的星座里。排好的可以存成方案，以后一选就换。"),
      h("div", { className: "cf-sw2" }, sw(f, "approve_plan", "动手前先让我看计划", "协作开发时，计划写好先停下来等你点头或提意见，再开始改文件。"), sw(f, "auto_light", "简单的活自动用轻量型号", "判断出任务简单时，写代码和回答换成各家的轻量型号。审查始终用强的。"),
        sw(f, "takeover", "返工没过就换一家接手", "返工的轮数用完、审查还是没过时，交给你之前，先换“动手”星座里的下一家接手再改一次。一轮任务只换这一次。")),
      h("div", { className: "cf-row tight" }, num(f, "max_rounds", "审查不过最多返工", "审查没通过时，最多让它改几轮。到了还没过就停下来交给你。", "轮"), num(f, "step_timeout_s", "单步最长", "任何一步超过这么久就终止。", "秒"))),
    ), h("div", { className: "conf-col" },
    h("section", { className: "cf" }, h("h3", {}, "省额与记忆"),
      sw(cfg.saver, "on", "额度不多时自动省着用", "开始省：只出一版方案、跳过侦察、少一席审查，小活换轻量型号，活优先派给额度多的一家。你点名的模型不会被换掉。"),
      h("div", { className: "cf-col" }, num(cfg.saver, "low_pct", "剩余低于", "剩余额度低于这个百分比就开始省着用。", "% 开始省着用"), num(cfg.saver, "ask_pct", "剩余低于", "剩余额度低于这个百分比，协作开发、讨论和审查会先停下来问你。", "% 先停下来问我"), num(cfg.saver, "task_pct", "一个任务用掉", "一个任务已经用掉某家这么多个百分点的额度，就停下来问你。0 是不问。", "% 就问我")),
      sw(f, "memory", "给每个项目记笔记", "任务做完后用轻量型号把目标、约定、进展记成笔记，以后在这个项目里开新对话会带上。存在本机。"),
      h("div", { className: "cf-col" }, num(f, "compact_tokens", "对话超过", "对话累计超过这么多 token 就自动压缩：最早的几轮写成摘要，最初的要求和最近几轮保留原文。", "token 就压缩"))),
    h("section", { className: "cf" }, h("h3", {}, "浏览器与检查"),
      sw(cfg.browser, "control", "让模型操作内置浏览器", "打开后，你说“帮我在某个网站上找……”时，它会在右侧的浏览器里替你一步步操作。每碰一个新网站都会先问你；登录、输密码、付款它不会代做。只在桌面程序里可用。"),
      tip(h("label", { className: "cft" }, h("span", {}, "一直允许的网站"), h("input", { type: "text", value: cfg.browser.sites.join("，"), placeholder: "用逗号隔开，例如 github.com", oninput: (e) => { cfg.browser.sites = e.target.value.split(/[，,\s]+/).filter(Boolean); touched(); } })), "这些网站模型可以直接操作，不用每次问你。"),
      h("div", { className: "cf-col" }, sw(f, "screenshots", "改网页时自动截图给审查者看", "用系统自带的 Edge 在后台打开页面，截电脑和手机两种尺寸，交给能看图的那家审查。"), sw(f, "live_check", "让它们自己打开页面点一点", "审查者和写代码的人在内置浏览器里实际打开项目的预览页，把这次改的交互做一遍再下结论。只碰本机的预览页。"),
        sw(cfg, "pass_api_keys", "把环境变量里的 API key 传给命令行", "默认不传：传了的话命令行可能绕过订阅、改成按量计费。")))));

  // —— 技能与插件：两栏，各自在栏里滚 ——
  const extBox = h("div", { className: "conf-ext" });
  const ext = () => extBox.replaceChildren(h("div", { className: "ext-col" }, pluginCards()), h("div", { className: "ext-col" }, skillCards()));
  const main = h("div", { className: "conf-body" }, model, grid);
  const tabs = [["set", "配置"], ["team", "分工"], ["ext", "技能与插件"]].map(([id, label]) => h("button", { type: "button", "data-tab": id, onclick: () => show(id) }, label));
  const REST = "把鼠标移到任何一项上，这里会说明它是干什么的。改完点右上角的“保存”。";
  const rest = () => (tab === "ext" ? "技能是你常说的一段要求，在输入框里打 / 就能用。插件是 MCP 服务，给三家模型加上新的工具。这一页改了立刻生效，不用点保存。"
    : tab === "team" ? "把星港里的星星拖进星座就上任，拖回星港就卸任；也可以先点星星，再点星座。鼠标移到星座上，这里会说明这个角色干什么。改完点右上角的“保存”。" : REST);
  function show(id) { me.tab = tab = id; main.hidden = id !== "set"; teamBox.hidden = id !== "team"; extBox.hidden = id !== "ext"; saveBtn.hidden = id === "ext"; for (const t of tabs) t.classList.toggle("on", t.dataset.tab === id); if (id === "ext") ext(); if (id === "team") { picked = ""; drawTeam(); } hint.textContent = rest(); }
  const close = act(async () => { if (dirty() && !(await ask({ title: "还有没保存的改动", text: "关掉配置，这些改动就丢了。", ok: "不保存，关掉", danger: true }))) return; configClose(); });
  saveBtn.onclick = act(async () => {
    // 这一页填的分工顺序是打开时那种策略的。开着的时候策略换了，照着存会把旧策略的顺序写进新策略里：先重画，让用户对着新的改。
    if (!!S.claude?.advising !== shownFor) { toast("Claude 用的额度刚刚换了，分工也跟着换了。这一页已经刷新，请对着新的再改。"); return configOpen(tab); }
    const gap = TEAM.find(([role, , need]) => need && !seats[role][0]().length);
    if (gap) { show("team"); return toast(`“${gap[1]}”还空着，至少放一家再保存。`); }
    S = await api("config", mine()); store("picks", {}); side();
    toast(!!S.claude?.advising !== shownFor ? `已保存。${strategyText()}` : "已保存"); // 状态更新可能比这里先到，把换策略的提示盖掉，所以连着一起说
    configOpen(tab);
  });
  const el = h("div", { className: quiet ? "conf" : "conf fresh" }, h("header", { className: "conf-top" }, h("div", { className: "seg" }, tabs), h("span", { className: "grow" }), saveBtn, h("button", { onclick: close, title: "收起配置，回到面板（Esc）" }, icon("close", 16), "收起")), main, teamBox, extBox, hint);
  // 说明栏：鼠标或键盘走到哪一项，就说哪一项
  el.addEventListener("animationend", (e) => { if (e.target === el) el.classList.remove("fresh"); }); // 滑进来只滑一次
  const explain = (e) => { for (let n = e.target; n && n !== el; n = n.parentNode) if (TIPS.has(n)) return void (hint.textContent = TIPS.get(n)); };
  el.addEventListener("pointerover", explain); el.addEventListener("focusin", explain);
  el.addEventListener("pointerleave", () => (hint.textContent = tab === "ext" ? hint.textContent : rest()));
  // 后台状态变了（连上了、额度变了）：只更新会变的那几处，正在填的东西不动
  function live() {
    for (const [x, d] of ids.map((id, i) => [id, dots.children[i]])) d?.classList.toggle("lit", !!ready(x));
    const s = who.querySelector(".slide-state"); if (s) { s.firstChild.className = `dot ${ready(ids[at]) ? "" : "off"}`; s.lastChild.textContent = said(ids[at]); }
    source.textContent = S.claude?.advising ? `现在：借的是 Gemini 自带的那份${S.claude.why ? `（${S.claude.why}）` : ""}，Claude 只当顾问。` : `现在：用的是订阅的 Claude${S.claude?.why ? `（${S.claude.why}）` : ""}。`;
    paintSky?.mark(ids[at]);
  }
  // 星图挪到配置页左边空出来的那一条里；窗口太窄、没有空的时候就让它留在原地（会被盖住）
  // 整张配置页跟着窗口等比放大：窗口放到最大时不会缩在角上显得小。按 1500×830 的窗口算一倍，最多放到 1.6 倍。
  function place() {
    const w = skyCanvas.clientWidth, H = skyCanvas.clientHeight;
    el.style.zoom = Math.max(1, Math.min(1.6, w / 1500, H / 830)).toFixed(3);
    const free = el.getBoundingClientRect().left - skyCanvas.getBoundingClientRect().left;
    const base = Math.min(H > 400 ? (w - 520) / 2 : w * 0.4, H * 0.5);
    paintSky?.aim(free > 240 && base > 0 ? { x: free / 2 / w, y: 0.5, k: Math.max(0.28, Math.min(1, (free - 36) / (2.24 * base))) } : { x: 0.5, y: 0.43, k: 1 });
  }
  const me = { el, tab, at, shownFor, live, place, ext, close, slide: () => draw(), pick: (id) => { const i = ids.indexOf(id); if (i >= 0) { show("set"); turn(i - at); } } };
  draw(); drawTeam(); show(tab);
  return me;
}
function configOpen(tab = "set") { conf = makeConf(tab, conf?.at || 0, !!conf); return usagePage(); }
function configClose() { conf = null; paintSky?.aim({ x: 0.5, y: 0.43, k: 1 }); paintSky?.mark(null); return usagePage(); }
addEventListener("resize", () => conf?.el.isConnected && conf.place());

// —— 设置 —— 程序本身的事：开机自启、关窗口时怎么办、东西存在哪、桌宠、更新。和“怎么干活”有关的（模型、分工、省额）在面板的“配置”里。
// 这一页每一项改了就生效，没有“保存”按钮。
let autostart = null; // 开机自启的状态 { can, on }：要问过桌面外壳才知道
function settingsPage() {
  const cfg = S.config, shell = window.shell, inShell = !!shell?.autostart;
  const set = (patch) => act(async () => { S = await api("config", patch); side(); petTell(); settingsPage(); })();
  if (inShell && !autostart) shell.autostart().then((a) => { autostart = a; if (route.page === "settings") settingsPage(); });
  const sw = (on, label, change, off = false) => h("label", { className: "sw" }, h("input", { type: "checkbox", checked: on, disabled: off, onchange: (e) => change(e.target.checked) }), h("i"), h("span", {}, label));
  const folder = (label, path, ...acts) => h("div", { className: "place" }, h("span", {}, label), h("code", { title: path }, path), acts);
  const open = (which) => h("button", { onclick: act(() => api("open-folder", { which })) }, "打开");
  page("设置", "程序本身的设置。各家模型、分工、省额这些，在面板的“配置”里；安装、登录、换账号在“配置向导”里。",
    h("div", { className: "row", style: "margin:-4px 0 6px" }, h("button", { onclick: () => { confWant = "set"; go("#/usage"); } }, icon("gauge", 16), "打开配置"),
      h("button", { onclick: () => go("#/setup") }, icon("check", 16), "配置向导")),
    h("section", { className: "card" }, h("h3", {}, "启动与关闭"),
      sw(autostart?.on === true, "开机时自动启动", (on) => shell.autostart(on).then((a) => { autostart = a; settingsPage(); }), !autostart?.can),
      h("p", { className: "small soft" }, !inShell ? "只在桌面程序里有。" : autostart && !autostart.can ? "只有安装版能设：现在是从源码运行的。" : "开机后只在右下角的托盘里出一个图标，不弹窗口；点图标就打开。"),
      h("label", { className: "field" }, h("span", {}, "点窗口的关闭时"), h("select", { onchange: (e) => set({ app: { close: e.target.value } }) }, [["quit", "直接退出"], ["tray", "收到托盘里，接着在后台跑"]].map(([v, l]) => h("option", { value: v, selected: cfg.app.close === v }, l)))),
      h("p", { className: "small soft" }, cfg.app.close === "tray" ? "窗口关了，星枢还在：右下角托盘里有它的图标，点一下回来，右键可以退出。桌宠也照常。" : "窗口关了就退出。还没做完的任务，后台会做完再走。托盘里的图标右键也能退出。", !inShell ? " 只在桌面程序里有。" : autostart && !autostart.tray ? " 这台电脑上没能放出托盘图标，所以关窗口还是会退出。" : "")),
    h("section", { className: "card" }, h("h3", {}, "保存位置"),
      folder("新项目默认放在", S.paths.works, h("button", { onclick: act(async () => { const { path } = await api("pick-folder", { initial: S.paths.works }); if (path) set({ app: { works: path } }); }) }, "更改…"), cfg.app.works && h("button", { onclick: () => set({ app: { works: "" } }) }, "恢复默认"), open("works")),
      h("p", { className: "small soft" }, "你没选文件夹就让星枢做东西时，它会在这里新建一个项目文件夹。只影响以后新建的，已有的项目不会搬。"),
      folder("对话、设置和资料库", S.paths.data, open("data")),
      h("p", { className: "small soft" }, "这个文件夹不能在这里改：里面的对话记着附件和隔离副本的完整路径，搬了会对不上。要备份的话，退出星枢后把整个文件夹复制走就行。")),
    h("section", { className: "card" }, h("h3", {}, "桌宠"),
      sw(cfg.pet.on === true, "让大肥鱼（DeepSeek 娘的 Q 版）站在桌面上", (on) => set({ pet: { on } }), !shell?.pet),
      h("label", { className: "field" }, h("span", {}, "大小"), h("select", { onchange: (e) => set({ pet: { size: Number(e.target.value) } }) }, [...SIZES, ...(SIZES.some(([, n]) => n === cfg.pet.size) ? [] : [[`${cfg.pet.size} 像素`, cfg.pet.size]])].map(([l, n]) => h("option", { value: n, selected: cfg.pet.size === n }, l)))),
      h("p", { className: "small soft" }, shell?.pet ? "一个浮在所有窗口上面的小人，跟着星枢的状态演：有模型在干活时她也在忙，等你确认时来回踱步，做完了庆祝一下，闲着就自己玩。可以拖着走，右键有菜单。托盘图标的右键菜单里也能开关她。" : "只在桌面程序里有。")),
    h("section", { className: "card" }, h("div", { className: "row" }, h("h3", {}, "更新"), h("span", { className: "grow small soft", role: "status" }, !S.update.enabled ? `${S.version}，从源码运行，不检查更新` : S.update.latest ? `现在是 ${S.version}，有新版 ${S.update.latest}` : S.update.error || (S.update.checked_at ? `${S.version}，已是最新版` : S.version)),
      S.update.enabled && h("button", { onclick: act(async (e) => { const b = e.currentTarget; b.disabled = true; b.textContent = "正在检查……"; S = await api("update/check", {}); side(); settingsPage(); }) }, "检查更新")),
      sw(cfg.update_check, "自动检查更新", (on) => set({ update_check: on })),
      h("p", { className: "small soft" }, "每 6 小时到 GitHub 看一次有没有新版本，下载和安装都要你点了才做。换版本后第一次启动会先备份对话和设置。")));
}
// 关窗口时是收到托盘还是退出，由桌面外壳执行：把这个选择告诉它。变了才说。
let prefsLast = "";
function shellTell() { const close = S.config.app?.close || "quit"; if (window.shell?.prefs && close !== prefsLast) { prefsLast = close; window.shell.prefs({ close }); } }

// —— 导航与同步 ——
async function render() {
  closeMenu();
  const [, p = "new", id] = location.hash.split("/"), was = route.page;
  if (was === "new" && p !== "new") freshFolder = ""; // 离开新建页就忘掉，下次仍是不选
  if (p === "models") { confWant = "ext"; return go("#/usage"); } // 旧的“模型与技能”页并进了面板的配置
  route = { page: p === "c" ? "chat" : p, id };
  if (p !== "usage" && conf) { conf = null; paintSky?.aim({ x: 0.5, y: 0.43, k: 1 }); paintSky?.mark(null); }
  const cock = p === "usage", swap = (fn) => () => { document.body.classList.toggle("cockpit", cock); return fn(); };
  if (cock) {
    const u = await api("usage"); // 先取好数据，扩散时画面就是完整的
    if (route.page !== "usage") return;
    run = null;
    const show = swap(() => { side(); return usagePage(u); });
    return was === "usage" ? show() : sweep("sweep-in", show);
  }
  before = location.hash || "#/new";
  if (route.page === "chat") {
    let next;
    try { next = await api("runs/" + id); } catch (err) { toast(err.message); return go("#/new"); }
    if (route.id !== id) return;
    run = next;
  } else run = null;
  const show = swap(() => { side(); return run ? chatPage() : (({ library: libraryPage, setup: setupPage, settings: settingsPage })[route.page] || newPage)(); });
  return was === "usage" ? sweep("sweep-out", show) : show();
}
addEventListener("hashchange", act(render));
// 连按两次 Esc 停止正在进行的这一轮。只按一次不算：一轮可能已经跑了十几分钟，怕误碰。
// 不算数的几种：按住不放时键盘自动连发的那些（e.repeat）；刚用来关掉菜单的那一下（菜单处理完会标记 defaultPrevented）；
// 第一下是在别的对话里按的。两次得是在同一个对话里、分开按的两下。
let escAt = 0, escRun = "";
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.repeat || e.defaultPrevented || e.isComposing || route.page !== "chat" || !run || !live(run) || document.querySelector("dialog[open], .menu")) return;
  if (escRun === run.id && Date.now() - escAt < 2000) { escAt = 0; const id = run.id; act(async () => { await api(`runs/${id}/cancel`, {}); toast("已停止"); })(); }
  else { escAt = Date.now(); escRun = run.id; toast("再按一次 Esc 停止这一轮"); }
});
// 窗口不在前面超过 20 秒，或者被收起来了：首页的立绘和星图先歇着（它们闲着也要占几个百分点的 CPU），回来再动。
// rest(true)：从现在起 20 秒没动静就歇下；rest(false)：不歇。两种都先醒过来。
// 鼠标在窗口上动也算有人在看（窗口不一定拿到了焦点）：已经歇下就醒过来，没歇下就把这 20 秒重新算，免得鼠标一直在上面却每 20 秒停一下。
let restTimer = 0, restAt = 0;
const rest = (on) => { clearTimeout(restTimer); restAt = Date.now(); delete document.documentElement.dataset.idle; if (on) restTimer = setTimeout(() => (document.documentElement.dataset.idle = "1"), 20000); };
addEventListener("blur", () => rest(true)); addEventListener("focus", () => rest(false));
addEventListener("pointermove", () => { if (document.documentElement.dataset.idle || (!document.hasFocus() && Date.now() - restAt > 3000)) rest(!document.hasFocus()); }, { passive: true });
document.addEventListener("visibilitychange", () => { if (document.hidden) { clearTimeout(restTimer); document.documentElement.dataset.idle = "1"; } else rest(!document.hasFocus()); });
addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (e.key === "k") { e.preventDefault(); if (!document.querySelector("dialog")) find(); }
  if (e.key === "j") { e.preventDefault(); go("#/new"); }
});
addEventListener("keydown", (e) => { if (e.key === "Escape" && route.page === "usage" && !document.querySelector("dialog, .menu")) { if (conf) conf.close(e); else leavePanel(); } });
// —— 模型操作内置浏览器 —— 后台把动作排在状态里，这里接手：切到那个对话、打开浏览器面板，再交给桌面外壳在网页上做。
const doing = new Set();
const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 80))) { const v = test(); if (v) return v; } return test(); };
async function browserJob(job) {
  if (!(await api("browser/take", { id: job.id })).ok) return;
  let result;
  try {
    if (!window.shell?.browser) throw new Error("内置浏览器只有在星枢的桌面程序里才能被操作，现在是在普通浏览器窗口里打开的。不要再试了，告诉用户。");
    // soft：审查或写完自己看一眼时的操作，不是你让它去操作浏览器的。你没在看这个对话，就不把界面抢过去
    if (job.soft && (route.page !== "chat" || run?.id !== job.run)) throw new Error("用户现在没有在看这个对话，这次不打开浏览器。不要再试了，按截图和代码来。");
    if (route.page !== "chat" || run?.id !== job.run) { open(job.run); await until(() => route.page === "chat" && run?.id === job.run, 6000); }
    if (run?.id !== job.run) throw new Error("没能切到这个对话，动作没有做。");
    const ready = () => { const v = document.querySelector("#panel .body.web webview:not([data-page])"); return v?.dataset.ready ? v : null; };
    let cmd = job;
    const own = typeof job.page === "string" && /^[a-z]{2,12}$/.test(job.page) ? job.page : "", host = () => document.querySelector("#panel .body.web");
    if (own) { // 这一步有它自己的一页：几家同时在看网页，各用各的
      if (panel !== "web" || !host()?.querySelector(".stage")) { panel = localStorage.panel = "web"; drawChat(); }
      await until(() => host()?.querySelector(".stage") && host().origin !== undefined, 5000);
      if (!host()?.querySelector(".stage")) throw new Error("右侧的浏览器面板没能打开，这个动作没有做。");
      if (job.do === "open") { const v = agentPage(host(), own, job.url); await until(() => v.dataset.ready && !v.isLoading(), 9000); cmd = { ...job, do: "read" }; }
      const v = agentPage(host(), own, "");
      result = v?.dataset.ready ? await window.shell.browser({ ...cmd, target: v.getWebContentsId() }) : { url: "", text: "" };
      return void (await api("browser/done", { id: job.id, result }).catch(() => {}));
    }
    if (job.do === "open") { // 打开网址走界面自己的那条路，外部网站和项目网页各用各的会话
      const old = ready(), before = old ? old.getURL() : "";
      openWeb(job.url);
      await until(() => { const v = ready(); return v && (v !== old || v.isLoading() || v.getURL() !== before); }, 8000);
      cmd = { ...job, do: "read" };
    } else if (panel !== "web") { panel = localStorage.panel = "web"; drawChat(); await until(ready, 2500); }
    const view = ready();
    result = view ? await window.shell.browser({ ...cmd, target: view.getWebContentsId() }) : { url: "", text: "" };
  } catch (e) { result = { error: e.message || String(e) }; }
  await api("browser/done", { id: job.id, result }).catch(() => {});
}
// —— 桌宠 —— 桌宠窗口自己不取数据：这里把“该不该出来、现在该是什么样”讲给外壳，外壳转给它。只在桌面程序里有。
const petWas = new Map();
let petEvent = null, petLast = "";
function petTell() {
  if (!S) return;
  const cfg = S.config.pet || { on: false, size: 220 }, short = (t) => (t.length > 26 ? t.slice(0, 25) + "…" : t), news = [];
  for (const r of S.runs) { // 哪个对话刚从“在做”变成了别的：做完了庆祝一下，没做成叹口气；你自己停掉的不算。停下来等你确认的也算一件事
    const was = petWas.get(r.id);
    if (was === "running" && !live(r) && ["done", "failed"].includes(r.last))
      news.push(petEvent = { n: Date.now(), kind: r.last === "failed" ? "fail" : "done", text: `${r.last === "failed" ? "这一轮没做成" : r.status === "ready" ? "做好了，等你看一眼" : "做完啦"}：${short(r.title)}`, id: r.id });
    else if (was && was !== r.status && ["waiting_plan", "waiting_quota", "waiting_site"].includes(r.status)) news.push({ kind: "wait", text: `等你确认：${short(r.title)}`, id: r.id });
    petWas.set(r.id, r.status);
  }
  // 谁来提醒：桌宠开着就由她来（气泡加动作，下面照旧）；没开桌宠、而你这会儿又没在看星枢，才弹系统的通知。点通知回到那段对话。
  if (news.length && window.shell?.notify && !(window.shell.pet && cfg.on === true) && (document.hidden || !document.hasFocus())) {
    const x = news.at(-1);
    window.shell.notify({ title: x.kind === "wait" ? "星枢在等你确认" : x.kind === "fail" ? "星枢：这一轮没做成" : "星枢：做完了", body: news.length > 1 ? `${x.text}\n另外还有 ${news.length - 1} 件` : x.text, open: x.id });
  }
  if (!window.shell?.pet) return;
  const waiting = S.runs.filter((r) => ["waiting_plan", "waiting_quota", "waiting_site"].includes(r.status)), running = S.runs.filter((r) => r.status === "running"), busy = S.bodies.filter((b) => b.busy).map((b) => b.label);
  const fresh = petEvent && Date.now() - petEvent.n < 20000 ? petEvent : null; // 刚发生的事只说一小会儿，免得桌宠重开时又演一遍
  const msg = {
    on: cfg.on === true, size: cfg.size, mood: waiting.length ? "wait" : running.length ? "work" : "idle",
    text: waiting.length ? `等你确认：${short(waiting[0].title)}` : running.length ? `${busy.join("、") || "星枢"}在忙：${short(running[0].title)}${running.length > 1 ? `\n还有 ${running.length - 1} 件在做` : ""}` : "",
    open: (waiting[0] || running[0] || fresh)?.id || "", event: fresh && { n: fresh.n, kind: fresh.kind, text: fresh.text },
    quota: S.bodies.map((b) => ({ label: b.label, left: left(b) })).filter((q) => q.left != null),
  };
  const key = JSON.stringify(msg);
  if (key !== petLast) { petLast = key; window.shell.pet(msg); }
}
// 用户在桌宠上点的：点气泡回到那个对话；右键菜单里换大小、关掉它
window.shell?.petAsk?.(act(async (what) => {
  if (what.open) return go("#/c/" + what.open);
  S = await api("config", { pet: what.off ? { on: false } : what.on ? { on: true } : { size: what.size } }); // on / off 也可能来自托盘图标的右键菜单
  petTell();
  if (route.page === "settings") settingsPage();
}));
function browserJobs() {
  for (const job of S.browser?.jobs || []) if (!doing.has(job.id)) { doing.add(job.id); browserJob(job).finally(() => setTimeout(() => doing.delete(job.id), 120000)); }
}
async function sync() {
  for (;;) {
    try {
      const next = await api("changes?since=" + S.rev), moved = next.rev !== S.rev;
      S = next;
      browserJobs(); petTell();
      if (!moved) continue;
      side();
      if (route.page === "chat" && run) {
        const brief = S.runs.find((r) => r.id === route.id);
        if (brief && brief.rev !== seen) {
          const fresh = await api("runs/" + route.id);
          if (route.id === fresh.id && run) { run = fresh; drawChat(); }
        } else drawLines();
      } else if (route.page === "setup") setupPage(); else if (route.page === "usage") { if (!document.querySelector(".menu")) await usagePage(); } else if (route.page === "new") { drawLines(); dock.draw(); drawHome(); }
      await new Promise((r) => setTimeout(r, 150));
    } catch (err) {
      if (err.status === 403) return location.reload();
      $("account").textContent = "和本机服务断开了，正在重连……";
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
// —— 后来登记的成员 —— 最早的几家，颜色写在样式表里，头像是现成的图。后来登记的不一定有：
// 颜色按成员登记表里写的来（没写就按名字算一个，同一个名字每次算出来都一样）；头像图片没有，就画一个带首字的色块顶着。
const tint = (id, dark) => { const b = S?.members?.find((x) => x.id === id), hue = [...String(id)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7); return b?.color?.[dark ? 1 : 0] || `hsl(${hue} ${dark ? "80% 72%" : "55% 40%"})`; };
function dress() {
  const known = getComputedStyle(document.documentElement), extra = S.members.filter((b) => b.color?.[0] || !known.getPropertyValue(`--${b.id}`).trim()); // 样式表里已经有颜色、登记表里又没另写的，不动它
  if (!extra.length) return;
  document.head.append(h("style", {}, extra.map((b) => `:root,[data-theme=light]{--${b.id}:${tint(b.id, false)}}[data-theme=dark]{--${b.id}:${tint(b.id, true)}}.${b.id}{--c:var(--${b.id})}`).join("")));
}
addEventListener("error", (e) => { // 头像加载不出来：换成带首字的色块。只换一次，免得色块自己也出错时没完没了
  const img = e.target, id = img?.tagName === "IMG" && !img.dataset.drawn && /\/avatars\/([a-z0-9]+)\.jpg/.exec(img.getAttribute("src") || "")?.[1];
  if (!id || !NAMES[id]) return;
  img.dataset.drawn = "1";
  img.src = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${tint(id, false)}"/><text x="32" y="43" font-size="30" font-family="sans-serif" font-weight="600" text-anchor="middle" fill="#fff">${NAMES[id][0].replace(/[<&]/g, "")}</text></svg>`);
}, true);
S = await api("state");
dress();
browserJobs(); petTell();
theme();
booted = true;
document.body.classList.toggle("folded", !!localStorage.folded || innerWidth < 760);
if (!S.demo && !localStorage.setupDone && !S.setup.filter((t) => !t.optional).every(toolReady)) location.hash = "#/setup"; // 可选的成员没装不算没配好
await render();
sync();
