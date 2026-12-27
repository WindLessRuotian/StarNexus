// 星枢的桌面外壳。界面和逻辑都在本机服务里，这里只管窗口、右侧栏的真浏览器，和桌宠那个透明小窗口。
//
// 右侧栏会打开任意网站，所以两边必须隔开：
// - 外部网页用单独的会话，没有 Node、没有预加载脚本，也请求不到星枢的服务；
// - 星枢自己的页面不允许跳到别处，只暴露一个改标题栏颜色的小接口。
"use strict";
const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, nativeTheme, screen, session, shell, webContents } = require("electron");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
// 源码运行时由 Python 拉起并带上 --url；安装版反过来，由这里拉起后台。
const title = "星枢";
const demo = app.isPackaged && process.argv.includes("--demo");
const home = new URL(app.isPackaged ? `http://127.0.0.1:${demo ? 8788 : 8787}/` : arg("url") || "http://127.0.0.1:8777/");
const own = process.env.TRIBODY_HOME || path.join(process.env.LOCALAPPDATA || "", "StarNexus");
if (home.protocol !== "http:" || home.hostname !== "127.0.0.1") throw new Error("只能打开本机的星枢服务");
if (app.isPackaged) app.setPath("userData", path.join(own, demo ? "data-demo" : "data", "app"));
else if (arg("data")) app.setPath("userData", path.resolve(arg("data")));
app.setName(title);
app.setAppUserModelId(app.isPackaged ? "local.starnexus" : "local.tribody.desktop");

async function health() {
  try {
    const info = await (await fetch(new URL("health", home), { signal: AbortSignal.timeout(2000) })).json();
    return info.app === "tribody" ? info : null;
  } catch { return null; }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** 后台不在就拉起来。关掉窗口后它会把没做完的任务做完再退出，所以这里不杀它。 */
async function backend() {
  let up = await health();
  // 刚升级完时旧版后台可能还没退，等它走。
  for (let i = 0; up && up.version !== app.getVersion() && i < 60; i++) { await pause(1000); up = await health(); }
  if (up) return;
  const exe = path.join(process.resourcesPath, "backend", "starnexus-server.exe");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ELECTRON_|CLAUDE_CODE_|NODE_OPTIONS)/.test(k)));
  let failed = "";
  const child = spawn(exe, ["host", "--port", home.port, ...(demo ? ["--demo"] : [])], { detached: true, stdio: "ignore", windowsHide: true, env });
  child.on("error", (err) => (failed = err.message));
  child.on("exit", (code) => (failed = `后台退出了，退出码 ${code}`));
  child.unref();
  for (let i = 0; i < 160 && !failed; i++) { if (await health()) return; await pause(250); }
  throw new Error(failed || "后台 40 秒没有响应");
}

const WEB = "persist:web"; // 外部网站，登录状态会保留
const PREVIEW = "preview"; // 项目里的网页，用完即丢
const isWeb = (url) => /^https?:\/\//i.test(url);
let win = null, pet = null;

function lockDown(ses) {
  const mine = [`http://127.0.0.1:${home.port}/*`, `http://localhost:${home.port}/*`, `ws://127.0.0.1:${home.port}/*`, `ws://localhost:${home.port}/*`];
  ses.webRequest.onBeforeRequest({ urls: mine }, (_, done) => done({ cancel: true }));
  // 摄像头、麦克风、定位、通知等一律不给；需要时用系统浏览器。
  const fine = new Set(["fullscreen", "pointerLock", "clipboard-sanitized-write"]);
  ses.setPermissionRequestHandler((_, name, done) => done(fine.has(name)));
  ses.setPermissionCheckHandler((_, name) => fine.has(name));
}

app.on("web-contents-created", (_, page) => {
  // 只有星枢自己的页面能放浏览器，而且只能是下面这种最受限的配置。
  page.on("will-attach-webview", (event, prefs, params) => {
    delete prefs.preload;
    Object.assign(prefs, { nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false });
    if (page !== win?.webContents || !isWeb(params.src) || ![WEB, PREVIEW].includes(params.partition)) event.preventDefault();
  });
  const guest = () => page.getType() === "webview" || (page !== win?.webContents && page !== pet?.webContents);
  page.on("will-navigate", (event) => {
    if (guest() ? !isWeb(event.url) : new URL(event.url).origin !== home.origin) event.preventDefault();
  });
  page.setWindowOpenHandler(({ url, disposition }) => {
    if (!guest()) {
      if (isWeb(url)) shell.openExternal(url);
      return { action: "deny" };
    }
    if (!isWeb(url) && url !== "about:blank") return { action: "deny" };
    // 真正的弹窗（多半是第三方登录）给一个小窗口；普通的“新标签页打开”就在原处打开。
    if (disposition === "new-window") return { action: "allow", overrideBrowserWindowOptions: { parent: win, width: 520, height: 680, autoHideMenuBar: true } };
    if (isWeb(url)) page.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
});

// —— 模型操作右侧栏的网页 ——
// 下面两个函数会被送进网页里运行。它们跑在和网页自己的脚本隔开的环境里：碰得到页面上的元素，
// 但网页的脚本改不了它们，也看不到它们的变量。函数里不能用外面的任何东西。

/** 把页面读成一段文字：正文照抄，能操作的元素各占一行，前面带编号。 */
function readPage() {
  const seen = (window.__xsSeen ||= new Map());            // 编号 → 元素
  const numbers = (window.__xsNumbers ||= new WeakMap());  // 元素 → 编号，同一个元素每次读都是同一个号
  const clean = (t) => String(t || "").replace(/\s+/g, " ").trim();
  // 看不看得见：只认 display、visibility、opacity，不看大小。大小是 0 的外壳里常常装着弹窗和下拉菜单，不能因为外壳没大小就整块跳过。
  const seeable = (el) => (el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true }) : getComputedStyle(el).visibility !== "hidden");
  const sized = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const ACT = "a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable=''],[contenteditable=true],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=searchbox],[role=textbox],[onclick]";
  const SKIP = ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "HEAD", "META", "LINK", "OBJECT", "EMBED"];
  const BLOCK = /^(P|DIV|LI|TR|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|NAV|MAIN|ASIDE|UL|OL|TABLE|BR|HR|BLOCKQUOTE|PRE|FORM|DD|DT|FIGCAPTION|LABEL|TD|TH|DETAILS)$/;
  const SAY = { link: "链接", button: "按钮", textbox: "输入框", password: "密码框（不代填）", otp: "验证码框（不代填）", card: "银行卡输入框（不代填）", file: "选文件（不代做）", checkbox: "复选框", radio: "单选", select: "下拉框", tab: "标签", menuitem: "菜单项", option: "选项", switch: "开关", combobox: "输入框", searchbox: "输入框" };
  const kindOf = (el) => {
    const tag = el.tagName, type = (el.getAttribute("type") || "").toLowerCase(), auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (tag === "INPUT") {
      if (type === "password") return "password";
      if (type === "file") return "file";
      if (auto === "one-time-code") return "otp";
      if (auto.startsWith("cc-")) return "card";
      if (type === "checkbox" || type === "radio") return type;
      return ["button", "submit", "reset", "image"].includes(type) ? "button" : "textbox";
    }
    if (tag === "TEXTAREA" || el.isContentEditable) return "textbox";
    if (tag === "SELECT") return "select";
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    return el.getAttribute("role") || "button";
  };
  const nameOf = (el) => clean(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt")
    || (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type) ? el.value : "") || el.innerText || el.getAttribute("name") || "").slice(0, 80);
  const front = [], refs = {};
  let out = [];
  seen.clear();
  // plain：这一层自己的文字看不看得见。看不见时仍然往里走，因为里面的元素可以单独设成看得见。
  const walk = (node, plain) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { if (plain) { const t = clean(child.textContent); if (t) out.push(t); } continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (SKIP.includes(tag) || getComputedStyle(child).display === "none") continue;
      const vis = seeable(child);
      if (tag === "IFRAME") { if (vis) out.push("\n（这里嵌着另一个网页，里面的内容读不到）\n"); continue; }
      // 很多网站把原生的勾选框藏起来，只露出一个好看的标签；标签看得见就算它在。
      const toggle = tag === "INPUT" && ["checkbox", "radio"].includes(child.type) && child.labels && child.labels[0] && seeable(child.labels[0]) && sized(child.labels[0]);
      // 整块内容外面套了个可点的壳时，把它当普通容器往里读，不然里面的东西就丢了。
      if (child.matches(ACT) && ((vis && sized(child)) || toggle) && !(child.querySelector(ACT) && !/^(A|BUTTON|SUMMARY|SELECT)$/.test(tag))) {
        if (!numbers.has(child)) numbers.set(child, (window.__xsNext = (window.__xsNext || 0) + 1));
        const n = numbers.get(child), kind = kindOf(child), name = nameOf(child);
        seen.set(n, child); refs[n] = { kind, name };
        let line = `[${n}] ${SAY[kind] || kind} “${name}”`;
        if (kind === "textbox" || kind === "select") { const v = clean(kind === "select" ? (child.selectedOptions[0] || {}).text : (child.value ?? child.innerText)); line += v ? `，现在是“${v.slice(0, 80)}”` : "，空的"; }
        if (["checkbox", "radio", "switch"].includes(kind)) line += child.checked || child.getAttribute("aria-checked") === "true" ? "，已选" : "，未选";
        if (kind === "link") { const href = child.getAttribute("href") || ""; if (href && !/^(javascript:|#)/i.test(href)) line += ` → ${href.slice(0, 120)}`; }
        if (child.disabled || child.getAttribute("aria-disabled") === "true") line += "（不可用）";
        out.push(`\n${line}\n`);
        if (kind === "select") out.push(`  可选：${[...child.options].slice(0, 40).map((o) => clean(o.text)).join(" / ")}\n`);
        continue;
      }
      if (tag === "IMG") { const alt = clean(child.getAttribute("alt")); if (alt && vis) out.push(`（图：${alt.slice(0, 60)}）`); continue; }
      // 弹出来的对话框挪到最前面：这时该操作的是它，而它在网页代码里往往排在最后。
      const role = child.getAttribute("role");
      if (vis && out !== front && ((tag === "DIALOG" && child.open) || child.getAttribute("aria-modal") === "true" || role === "dialog" || role === "alertdialog")) {
        const rest = out; out = front;
        out.push("\n【页面上弹出了一个对话框，先看这里】\n"); walk(child, vis); out.push("\n【对话框到此为止。下面是它后面的页面，现在多半点不到】\n");
        out = rest; continue;
      }
      const block = BLOCK.test(tag);
      if (block) out.push("\n");
      if (/^H[1-6]$/.test(tag) && vis) out.push("#".repeat(Number(tag[1])) + " ");
      if (child.shadowRoot) walk(child.shadowRoot, vis);
      walk(child, vis);
      if (block) out.push("\n");
    }
  };
  if (document.body) walk(document.body, true);
  const text = [...front, ...out].join(" ").replace(/[ \t]*\n[ \t\n]*/g, "\n").replace(/ {2,}/g, " ").trim().slice(0, 80000);
  return { url: location.href, title: document.title, text, refs };
}

/** 对一个编号的元素做准备动作，返回接下来要用的信息。what：find（滚到眼前并报告位置）、focus（聚焦并按需全选）、pick（下拉框选一项）、press（直接触发点击）、scroll。 */
function touch(what, n, arg) {
  if (what === "scroll") {
    let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    for (; el; el = el.parentElement) { const s = getComputedStyle(el); if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4 && el !== document.body && el !== document.documentElement) break; }
    (el || document.scrollingElement || document.documentElement).scrollBy(0, Math.round(innerHeight * 0.85 * arg));
    return { ok: true };
  }
  const el = window.__xsSeen && window.__xsSeen.get(n);
  if (!el || !el.isConnected) return { error: `页面上已经没有 [${n}] 这个元素了，页面可能变了。先用 page_read 重新读一次。` };
  const tag = el.tagName, type = (el.getAttribute("type") || "").toLowerCase(), auto = (el.getAttribute("autocomplete") || "").toLowerCase();
  const secret = tag === "INPUT" && (type === "password" || type === "file" || auto === "one-time-code" || auto.startsWith("cc-"));
  if (what === "press") { el.click(); return { ok: true }; }
  if (what === "pick") {
    const want = String(arg).trim().toLowerCase(), hit = [...el.options].find((o) => o.text.trim().toLowerCase() === want) || [...el.options].find((o) => o.text.toLowerCase().includes(want));
    if (!hit) return { error: `下拉框里没有“${arg}”这一项。可选的有：${[...el.options].slice(0, 40).map((o) => o.text.trim()).join(" / ")}` };
    el.value = hit.value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }
  // 原生的勾选框被藏起来、只露出标签时，点的是标签。
  const box = el.getBoundingClientRect(), hidden = box.width < 3 || box.height < 3 || getComputedStyle(el).opacity === "0";
  const hit = hidden && el.labels && el.labels[0] ? el.labels[0] : el;
  hit.scrollIntoView({ block: "center", inline: "center" });
  const r = hit.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, top = document.elementFromPoint(x, y);
  const info = { tag, secret, select: tag === "SELECT", editable: tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable, x, y,
    covered: !(top && (top === hit || hit.contains(top) || top.contains(hit))), off: el.disabled || el.getAttribute("aria-disabled") === "true" };
  if (what === "focus" && info.editable && !secret) {
    el.focus();
    if (arg) { // 先全选，接下来输入的内容就会把原来的换掉
      if (el.select) el.select(); else { const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
    } else if (el.setSelectionRange && typeof el.value === "string") { try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* 有的输入框类型不支持选区 */ } }
  }
  return info;
}

/** 等页面安静下来：连续 300 毫秒没有新内容冒出来，最多等 2.5 秒。点了按钮以后，弹窗和列表经常是晚一点才加载出来的。 */
function calm() {
  return new Promise((done) => {
    const finish = () => { watch.disconnect(); clearTimeout(soft); clearTimeout(hard); done(true); };
    const watch = new MutationObserver(() => { clearTimeout(soft); soft = setTimeout(finish, 300); });
    let soft = setTimeout(finish, 300);
    const hard = setTimeout(finish, 2500);
    watch.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  });
}

const WORLD = 7421; // 上面几个函数用的隔离环境
const KEYCODE = { ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", Space: "Space" };
const inPage = (page, fn, ...args) => page.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")})` }], true);
async function settle(page, first = 250) {
  await pause(first);
  for (const end = Date.now() + 20000; page.isLoadingMainFrame() && Date.now() < end;) await pause(100);
  for (const end = Date.now() + 1500; page.isLoading() && Date.now() < end;) await pause(100); // 图片、广告之类不等到底
  await Promise.race([inPage(page, calm).catch(() => {}), pause(3500)]); // 页面中途跳走的话这个等待不会有结果，所以另设一个上限
}
function tap(page, x, y) {
  const zoom = page.getZoomFactor(), at = { x: Math.round(x * zoom), y: Math.round(y * zoom) };
  page.sendInputEvent({ type: "mouseMove", ...at });
  page.sendInputEvent({ type: "mouseDown", ...at, button: "left", clickCount: 1 });
  page.sendInputEvent({ type: "mouseUp", ...at, button: "left", clickCount: 1 });
}
function press(page, key) {
  const keyCode = KEYCODE[key] || key;
  page.sendInputEvent({ type: "keyDown", keyCode });
  if (key === "Enter" || key === "Space") page.sendInputEvent({ type: "char", keyCode });
  page.sendInputEvent({ type: "keyUp", keyCode });
}
let keys = Promise.resolve(); // 要用键盘的动作排成一队
/** 做一个动作，返回做完之后的页面。动作只有下面这几种，参数逐个检查；界面传过来的东西不会被当成代码执行。
 * 几家模型各开一页同时操作时，点击互不影响；输入和按键要靠焦点，所以这两种一个一个来，免得字打到别人那一页。 */
function act(page, job) {
  if (job.do !== "type" && job.do !== "key") return actNow(page, job);
  const mine = keys.then(() => (page.isDestroyed() ? { error: "这一页已经关掉了。" } : actNow(page, job)));
  keys = mine.catch(() => {});
  return mine;
}
async function actNow(page, job) {
  const ref = Number.isInteger(job.ref) ? job.ref : 0;
  if (job.do === "where") return { url: page.getURL() };
  if (job.do === "shot") {
    let shot = await page.capturePage();
    if (shot.isEmpty()) return { error: "没截到图：右侧的浏览器面板现在看不见（窗口被最小化或者面板被收起了）。" };
    shot = shot.resize({ width: Math.min(1280, shot.getSize().width) });
    // 没设背景色的网页截出来是透明的，存成 JPEG 会变成黑底看不见字，先垫一层白。
    const { width, height } = shot.getSize(), dots = shot.toBitmap();
    if (dots.length === width * height * 4) {
      for (let i = 0; i < dots.length; i += 4) { const rest = 255 - dots[i + 3]; if (rest) { dots[i] += rest; dots[i + 1] += rest; dots[i + 2] += rest; dots[i + 3] = 255; } }
      shot = nativeImage.createFromBitmap(dots, { width, height });
    }
    return { ...(await inPage(page, readPage)), image: { mime: "image/jpeg", data: shot.toJPEG(72).toString("base64") } };
  }
  if (job.do === "click" || job.do === "type") {
    const typing = job.do === "type", at = await inPage(page, touch, typing ? "focus" : "find", ref, typing ? job.clear !== false : null);
    if (at.error) return at;
    if (at.off) return { error: `[${ref}] 现在是不可用的状态，点不了也填不了。` };
    if (typing) {
      if (at.secret) return { error: "这是密码、验证码、银行卡或选文件的输入框，不能替用户填。停下来告诉用户，让用户自己在右侧的浏览器里填。" };
      if (at.select) { const got = await inPage(page, touch, "pick", ref, String(job.text || "")); if (got.error) return got; }
      else if (!at.editable) return { error: `[${ref}] 不是输入框，不能往里输入。` };
      else {
        page.focus();
        if (String(job.text || "")) await page.insertText(String(job.text));
        else if (job.clear !== false) press(page, "Delete"); // 只清空不输入
        if (job.enter === true) { await pause(60); press(page, "Enter"); }
      }
    } else if (at.select) return { error: "这是下拉框。用 page_type，text 填要选的那一项的文字。" };
    else if (at.covered) await inPage(page, touch, "press", ref); // 被别的东西盖住了，直接触发它的点击
    else tap(page, at.x, at.y);
  } else if (job.do === "key") { if (typeof job.key !== "string" || !/^[A-Za-z]{2,12}$/.test(job.key)) return { error: "不认识这个键" }; page.focus(); press(page, job.key); }
  else if (job.do === "scroll") await inPage(page, touch, "scroll", 0, Math.max(-20, Math.min(20, Number(job.pages) || 1)));
  else if (job.do === "back") { if (!page.navigationHistory.canGoBack()) return { error: "没有上一页可以退。" }; page.navigationHistory.goBack(); }
  else if (job.do !== "read") return { error: "不认识这个动作" };
  await settle(page, job.do === "read" ? 60 : 350);
  return inPage(page, readPage);
}

// —— 桌宠 ——
// 一个透明、没有边框、永远在最上面的小窗口，里面是 web/pet/ 那个页面。它自己不取任何数据：主界面把状态告诉这里，这里转给它。
// 窗口比人物大（动画的画幅是 16:9，人物只站在中间），透明的地方要让鼠标穿过去，哪里透明由页面按像素告诉这里。
let petReady = false, petSaid = null, petGrab = null;
const petFile = () => path.join(app.getPath("userData"), "pet.json");
const front = () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } };

// —— 托盘 —— 右下角通知区域里的小图标。左键点它回到主界面；右键有菜单：显示主界面、开关桌宠、退出。
// 关窗口时是收到这里接着跑，还是整个退出，由设置里的“关闭窗口时”决定（界面把这个选择告诉外壳，见下面的 prefs）。
// 开机自启时带 --tray 参数：只出这个图标，不弹窗口。
let tray = null, toTray = false, quitting = false;
const quiet = process.argv.includes("--tray");
const leave = () => { quitting = true; app.quit(); };
function trayOpen() {
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "icon.png")).resize({ width: 32, height: 32, quality: "best" }));
  } catch { return; } // 有的系统没有托盘：那就没有，别的照常
  tray.setToolTip(title);
  tray.on("click", front);
  tray.on("double-click", front);
  // 每次现做菜单，桌宠那一项的勾才是此刻的状态。开关桌宠是请主界面去改设置，和在界面里点是同一条路。
  tray.on("right-click", () => tray.popUpContextMenu(Menu.buildFromTemplate([
    { label: "显示主界面", click: front },
    { label: "桌宠", type: "checkbox", checked: petSaid?.on === true, click: (item) => win?.webContents.send("pet-ask", item.checked ? { on: true } : { off: true }) },
    { type: "separator" }, { label: `退出${title}`, click: leave }])));
}
/** size 是人物的高度。量过这套动画：站着时头顶在画幅高度的 18% 处、脚底在 91% 处，所以人物占画幅的 73%；画幅上面再留一条给气泡。 */
function petBox(size) { const tall = Math.round(size / 0.73); return { width: Math.round((tall * 16) / 9), height: tall + 44, feet: Math.round(tall * 0.09) }; }
/** 记位置记的是脚底中点，这样换大小时人还站在原地。没记过、或者那块屏幕已经不在了，就站到主屏右下角的任务栏上。 */
function petPlace(size) {
  const box = petBox(size);
  let at = null;
  try { at = JSON.parse(fs.readFileSync(petFile(), "utf8")); } catch {}
  const seen = at && Number.isFinite(at.x) && Number.isFinite(at.y) && screen.getAllDisplays().some(({ bounds: b }) => at.x > b.x + 30 && at.x < b.x + b.width - 30 && at.y > b.y + 80 && at.y < b.y + b.height + 10);
  if (!seen) { const a = screen.getPrimaryDisplay().workArea; at = { x: a.x + a.width - 180, y: a.y + a.height + 2 }; }
  return { x: Math.round(at.x - box.width / 2), y: Math.round(at.y + box.feet - box.height), width: box.width, height: box.height };
}
function petOpen() {
  petReady = false;
  const mine = (pet = new BrowserWindow({
    // 桌宠不该在任务栏上占一格。光靠 skipTaskbar 不牢（2026-12-27 实测它还是冒出来了，而且因为没有自己的图标，显示成 Electron 的原子图标）：
    // 所以做成工具窗口（type: "toolbar"，系统本来就不给这种窗口任务栏按钮），并且照样给它星枢的图标，万一哪里露出来也是对的。
    ...petPlace(petSaid.size), title: `${title} · 桌宠`, icon: path.join(__dirname, "icon.png"), type: "toolbar", show: false, transparent: true, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
  }));
  mine.setAlwaysOnTop(true, "screen-saver");
  mine.setIgnoreMouseEvents(true, { forward: true });
  mine.once("ready-to-show", () => { mine.showInactive(); mine.setSkipTaskbar(true); });  // 显示以后再说一遍，免得显示的那一下又被加回任务栏
  mine.on("closed", () => { if (pet === mine) { pet = null; petReady = false; petGrab = null; } });
  mine.loadURL(new URL("pet/index.html", home).href);
}
/** 主界面说：桌宠要不要出来、多大、现在该是什么样。这里只认下面这几项，别的一概不转。 */
function petHear(s) {
  const text = (v, n) => String(v ?? "").slice(0, n), size = Math.min(480, Math.max(120, Math.round(Number(s.size)) || 220)), resized = pet && petSaid && petSaid.size !== size;
  petSaid = {
    on: s.on === true, size, mood: ["idle", "work", "wait"].includes(s.mood) ? s.mood : "idle", text: text(s.text, 160), open: /^[\w-]{1,40}$/.test(s.open) ? s.open : "",
    event: s.event && Number.isInteger(s.event.n) ? { n: s.event.n, kind: s.event.kind === "fail" ? "fail" : "done", text: text(s.event.text, 160) } : null,
    quota: (Array.isArray(s.quota) ? s.quota : []).slice(0, 6).map((q) => ({ label: text(q?.label, 20), left: Number(q?.left) })),
  };
  if (!petSaid.on) return void pet?.close();
  if (!pet) return petOpen();
  if (resized) pet.setBounds(petPlace(size));
  if (petReady) pet.webContents.send("pet", petSaid);
}
/** 桌宠窗口说：页面好了、鼠标底下是不是人物、被拖着走、被双击、要右键菜单。 */
function petDid(a) {
  const tell = (msg) => pet?.webContents.send("pet", msg), main = (msg) => win?.webContents.send("pet-ask", msg);
  if (a.do === "ready") { petReady = true; tell(petSaid); }
  else if (a.do === "solid") pet.setIgnoreMouseEvents(a.on !== true, { forward: true });
  else if (a.do === "grab") petGrab = pet.getBounds();
  // 拖动时每次都连宽高一起设：只设位置的话，透明窗口在缩放过的屏幕上会一点点变大
  else if (a.do === "move" && petGrab && Number.isFinite(a.dx) && Number.isFinite(a.dy)) pet.setBounds({ ...petGrab, x: Math.round(petGrab.x + a.dx), y: Math.round(petGrab.y + a.dy) });
  else if (a.do === "drop") {
    const b = pet.getBounds(), box = petBox(petSaid.size);
    petGrab = null;
    try { fs.writeFileSync(petFile(), JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height - box.feet })); } catch {}
    pet.setBounds(petPlace(petSaid.size)); // 被拖出了所有屏幕的话，这一下会把它放回右下角
  } else if (a.do === "open") { front(); if (typeof a.id === "string" && /^[\w-]{1,40}$/.test(a.id)) main({ open: a.id }); }
  else if (a.do === "menu") Menu.buildFromTemplate([
    { label: `打开${title}`, click: front }, { label: "换个动作", click: () => tell({ menu: "act" }) }, { label: "看看额度", click: () => tell({ menu: "quota" }) },
    a.asleep === true ? { label: "起来", click: () => tell({ menu: "wake" }) } : { label: "睡觉", click: () => tell({ menu: "sleep" }) }, { type: "separator" },
    { label: "大小", submenu: [["小", 160], ["中", 220], ["大", 300], ["特大", 400]].map(([label, size]) => ({ label, type: "radio", checked: petSaid.size === size, click: () => main({ size }) })) },
    { label: "回到右下角", click: () => { try { fs.rmSync(petFile(), { force: true }); } catch {} pet?.setBounds(petPlace(petSaid.size)); } },
    { label: "关掉桌宠", click: () => main({ off: true }) },
  ]).popup({ window: pet });
}

const boundsFile = () => path.join(app.getPath("userData"), "bounds.json");
function savedBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), "utf8")), area = screen.getDisplayMatching(b).workArea;
    // 上次用的显示器可能已经拔掉，露不出标题栏就不用旧位置。
    const seen = b.x < area.x + area.width - 80 && b.x + b.width > area.x + 80 && b.y >= area.y - 10 && b.y < area.y + area.height - 60;
    return seen && b.width >= 640 && b.height >= 480 ? b : null;
  } catch { return null; }
}

function open() {
  const last = savedBounds();
  win = new BrowserWindow({
    width: 1360, height: 880, ...last, minWidth: 720, minHeight: 520, title, icon: path.join(__dirname, "icon.png"), show: false,
    autoHideMenuBar: true, backgroundColor: nativeTheme.shouldUseDarkColors ? "#0a0e16" : "#f6f8fb",
    webPreferences: { preload: path.join(__dirname, "preload.js"), webviewTag: true, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, plugins: true }, // plugins：显示 PDF 用
  });
  if (last?.max) win.maximize();
  win.once("ready-to-show", () => { if (!(quiet && tray)) win.show(); });
  win.on("close", (event) => {
    try { fs.writeFileSync(boundsFile(), JSON.stringify({ ...win.getNormalBounds(), max: win.isMaximized() })); } catch {}
    if (toTray && tray && !quitting) { event.preventDefault(); win.hide(); } // 收到托盘里：窗口藏起来，程序接着跑
  });
  win.on("closed", () => { win = null; app.quit(); });
  win.loadURL(home.href);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", front);
  app.whenReady().then(async () => {
    if (app.isPackaged) {
      try { await backend(); } catch (err) { dialog.showErrorBox("星枢打不开", `${err.message}。\n可以重新安装试试；如果被安全软件拦下，请放行后再打开。`); return app.quit(); }
    }
    [WEB, PREVIEW].forEach((name) => lockDown(session.fromPartition(name)));
    const own = new Set(["clipboard-sanitized-write", "fullscreen"]);
    session.defaultSession.setPermissionRequestHandler((_, name, done) => done(own.has(name)));
    session.defaultSession.setPermissionCheckHandler((_, name) => own.has(name));
    // 菜单栏平时不显示，留着是为了快捷键：撤销、复制、缩放、全屏。
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: "编辑", submenu: [{ role: "undo", label: "撤销" }, { role: "redo", label: "重做" }, { type: "separator" }, { role: "cut", label: "剪切" }, { role: "copy", label: "复制" }, { role: "paste", label: "粘贴" }, { role: "selectAll", label: "全选" }] },
      { label: "显示", submenu: [{ role: "zoomIn", label: "放大", accelerator: "CmdOrCtrl+=" }, { role: "zoomOut", label: "缩小" }, { role: "resetZoom", label: "实际大小" }, { type: "separator" }, { role: "togglefullscreen", label: "全屏" }, { role: "reload", label: "重新载入界面" }] }]));
    ipcMain.handle("browser", async (event, job) => {
      // 只有星枢自己的界面能下指令，而且只能指向它面板里的那个网页。
      const page = job && Number.isInteger(job.target) ? webContents.fromId(job.target) : null;
      if (event.sender !== win?.webContents || !page || page.isDestroyed() || page.getType() !== "webview" || page.hostWebContents !== win.webContents) return { error: "右侧的浏览器面板不在了。" };
      try { return await act(page, job); } catch (err) { return { error: `在网页上没做成：${String(err?.message || err).slice(0, 300)}` }; }
    });
    ipcMain.on("pet", (event, s) => { if (event.sender === win?.webContents && s && typeof s === "object") petHear(s); });
    ipcMain.on("pet-do", (event, a) => { if (pet && petSaid && event.sender === pet.webContents && a && typeof a === "object") petDid(a); });
    // 界面这几个进程的占用。CPU 是从上次问到现在的平均，占整台机器的百分之几；内存按独占的算，单位换成字节。只有主窗口能问。
    ipcMain.handle("load", (event) => {
      if (event.sender !== win?.webContents) return null;
      const all = app.getAppMetrics();
      return { count: all.length, cpu: Math.round(all.reduce((n, p) => n + (p.cpu?.percentCPUUsage || 0), 0) * 10) / 10, mem: all.reduce((n, p) => n + (p.memory?.privateBytes || p.memory?.workingSetSize || 0), 0) * 1024 };
    });
    // 界面把“关闭窗口时怎么办”告诉这里；要整个退出（比如装新版之前）也从这里说。
    ipcMain.on("prefs", (event, p) => { if (event.sender === win?.webContents && p && typeof p === "object") toTray = p.close === "tray"; });
    ipcMain.on("quit", (event) => { if (event.sender === win?.webContents) leave(); });
    // 系统通知：任务做完了、或者停下来等用户确认，而桌宠没开、用户又没在看星枢时，界面会来要一条。点它回到主界面，并打开那段对话。
    // 任务栏上的图标同时闪一下，直到窗口回到前面；这台电脑弹不了通知的话，至少还有这个。
    const notes = new Set(); // 留着引用，不然通知还没被点就被回收了
    ipcMain.on("notify", (event, n) => {
      if (event.sender !== win?.webContents || !n || typeof n !== "object") return;
      const text = (v, len) => String(v ?? "").slice(0, len), id = /^[\w-]{1,40}$/.test(n.open) ? n.open : "";
      if (Notification.isSupported()) {
        const note = new Notification({ title: text(n.title, 60) || title, body: text(n.body, 200), icon: path.join(__dirname, "icon.png") });
        notes.add(note);
        note.on("click", () => { front(); if (id) win?.webContents.send("pet-ask", { open: id }); });
        for (const gone of ["click", "close", "failed"]) note.on(gone, () => notes.delete(note));
        note.show();
      }
      if (win && !win.isFocused()) { win.flashFrame(true); win.once("focus", () => win?.flashFrame(false)); }
    });
    // 开机自启：只有安装版能设（从源码运行时登记的会是开发用的那个程序）。不带参数是查，带 true/false 是改。
    ipcMain.handle("autostart", (event, on) => {
      if (event.sender !== win?.webContents) return { can: false, on: false, tray: false };
      if (!app.isPackaged) return { can: false, on: false, tray: !!tray }; // tray：这台电脑上托盘图标出来了没有，没有的话“收到托盘”就没处收
      if (typeof on === "boolean") app.setLoginItemSettings({ openAtLogin: on, args: ["--tray"] });
      return { can: true, on: app.getLoginItemSettings({ args: ["--tray"] }).openAtLogin, tray: !!tray };
    });
    ipcMain.on("theme", (event, name) => { if (event.sender === win?.webContents && ["system", "light", "dark"].includes(name)) nativeTheme.themeSource = name; });
    trayOpen();
    open();
  });
  app.on("before-quit", () => (quitting = true));
  app.on("window-all-closed", () => app.quit());
}
