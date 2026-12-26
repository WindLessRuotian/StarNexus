"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("shell", {
  theme: (name) => ipcRenderer.send("theme", String(name)),
  // 让右侧栏的网页做一个动作（读、点、输入……）。能做哪些、怎么做都在主进程里定死，界面这边传不了代码。
  browser: (job) => ipcRenderer.invoke("browser", job),
  // 桌宠。主界面这边：pet 告诉外壳桌宠该不该出来、现在是什么状态；petAsk 接收用户在桌宠上点的事（打开某个对话、关掉它、换大小）。
  pet: (state) => ipcRenderer.send("pet", state),
  petAsk: (fn) => ipcRenderer.on("pet-ask", (_, what) => fn(what)),
  // 桌宠窗口那边：petOn 接收状态和菜单点了什么；petDo 报告拖动、点击、要不要让鼠标穿过去。
  petOn: (fn) => ipcRenderer.on("pet", (_, msg) => fn(msg)),
  petDo: (what) => ipcRenderer.send("pet-do", what),
  // 程序本身的设置里和外壳有关的几样：prefs 告诉外壳关窗口时是收到托盘还是退出；autostart 查或改开机自启（不带参数是查）；quit 是整个退出。
  prefs: (p) => ipcRenderer.send("prefs", p),
  autostart: (on) => ipcRenderer.invoke("autostart", on),
  quit: () => ipcRenderer.send("quit"),
  // 没开桌宠时，任务做完或者等你确认，弹一条系统通知；点通知回到主界面的那段对话。
  notify: (n) => ipcRenderer.send("notify", n),
  // 界面这几个进程（窗口、内置浏览器、显卡进程）此刻占了多少 CPU 和内存。后台和模型命令行的数由后台报。
  load: () => ipcRenderer.invoke("load"),
});