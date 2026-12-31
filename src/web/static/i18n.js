// Waylay web console — i18n. Default zh; en switchable via header or ?lang=.
// Brand and design tokens stay constant; only visible copy changes.

(function () {
  "use strict";

  const STORAGE = "wl-lang";

  const messages = {
    zh: {
      "doc.title.landing":  "waylay» bridge — NTQQ 无头桥接 · OneBot v11 / v12 + Milky",
      "doc.title.qrcode":   "waylay» 登录 · /qrcode",
      "meta.description":   "轻量、高速、纯 JS 的 NTQQ 无头桥接，支持 OneBot v11、OneBot v12 和 Milky。",

      "nav.home":           "首页",
      "nav.docs":           "文档",
      "nav.qrcode":         "/qrcode",
      "nav.toggleTheme":    "切换主题",
      "nav.toggleLang":     "切换语言",
      "nav.github":         "GitHub",
      "nav.docsTitle":      "查看文档站（外部 wiki）",

      "hero.live":          "实时 · 当前实例",
      "hero.lede":          "轻量、高速、纯 JS 的 NTQQ 无头桥接，支持 OneBot v11、OneBot v12 和 Milky。本控制台由 Bridge 进程直接提供。",
      "hero.cta.login":     "登录二维码",
      "hero.cta.docs":      "阅读文档",
      "hero.cta.status":    "/api/status",
      "hero.badges.deps":   "依赖 · 1 (ws)",
      "hero.badges.node":   "Node ≥18",

      "status.micro":       "实时状态 · 每 4 秒轮询",
      "status.h":           "Bridge 状态",
      "status.kernel":      "内核",
      "status.kernel.col":  "登录",
      "status.protocols":   "协议",
      "status.protocols.col": "适配器",
      "status.row.version": "版本",
      "status.row.uptime":  "运行时长",
      "status.row.login":   "登录态",
      "status.row.mode":    "运行模式",
      "status.row.ready":   "会话",
      "status.row.reason":  "离线原因",
      "status.liveness":    "会话检测",
      "status.row.probe":   "定时检测",
      "status.row.msf":     "MSF 状态",
      "status.row.checked": "上次检测",
      "status.row.ok":      "上次成功",
      "status.row.failures": "连续失败",
      "status.row.error":   "上次错误",
      "status.unknown":     "状态未知",
      "status.unavailable": "无法读取实例状态",
      "status.signedOut":   "未登录",
      "status.ready":       "会话已就绪",
      "status.preparing":   "正在准备会话",
      "status.notReady":    "未就绪",
      "probe.pending":      "等待首次检测",
      "probe.ok":           "最近检测正常",
      "probe.failed":       "最近检测失败",
      "probe.unknown":      "未取得有效读数",
      "status.disabled":    "已关闭",
      "status.connected":   "已连接",
      "status.disconnected": "未连接",
      "mode.standalone":    "独立模式",
      "mode.desktop":       "桌面模式",
      "mode.protocol":      "纯协议模式",
      "reason.security_kick": "QQ 安全检查要求重新登录",
      "reason.kicked_offline": "QQ 已将此会话踢下线",
      "reason.self_offline": "QQ 账号持续处于离线状态",
      "reason.sync_stalled": "消息同步超时",
      "reason.msf_auth_invalid": "MSF 鉴权失效",
      "reason.msf_disconnected": "MSF 连接中断",
      "reason.liveness_probe_failed": "会话连续检测失败",
      "reason.logged_out": "QQ 已退出登录",
      "reason.session_init_failed": "QQ 会话初始化失败",
      "reason.desktop_identity_unavailable": "桌面客户端的当前账号待确认",
      "reason.desktop_attach_timeout": "等待桌面客户端会话就绪超时",
      "reason.desktop_session_changed": "桌面客户端已切换会话",
      "status.row.bport":   "Bridge 端口",
      "status.row.wsclients": "WS 客户端",
      "status.row.onebot":  "OneBot v11",
      "status.row.onebotc": "v11 客户端",
      "status.row.onebot12": "OneBot v12",
      "status.row.onebot12c": "v12 客户端",
      "status.row.milky":   "Milky",
      "status.row.milkyc":  "Milky 客户端",

      "stats.lines":        "行纯 JavaScript",
      "stats.files":        "源文件数",
      "stats.deps":         "运行时依赖",
      "stats.glogin":       "get_login_info",

      "arch.micro":         "工作原理",
      "arch.h":             "直连 wrapper.node · 无抽象层",
      "arch.body":          "Waylay 在 QQ 的 Electron 进程中提供 OneBot v11、OneBot v12 和 Milky 接口。独立模式由 Waylay 初始化内核，桌面模式由 QQ 客户端管理登录和会话。",

      "lat.micro":          "查询延迟 · 10 轮平均值",
      "lat.h":              "极速读取 — 全部来自内存缓存",
      "lat.col.action":     "Action",
      "lat.col.waylay":     "Waylay",
      "lat.col.llonebot":   "LLOneBot",
      "lat.col.note":       "备注",
      "lat.note.qq":        "QQ 服务器往返延迟",

      "code.copy":          "复制",
      "code.copied":        "已复制",
      "code.text":          "TEXT",

      "qr.header":          "QQ 登录",
      "qr.dashboard":       "查看控制台",
      "qr.nickname":        "昵称",
      "qr.uin":             "QQ 号",
      "qr.done":            "现在可以关闭此页面，Waylay 会继续运行。",
      "qr.pill.waiting":    "等待扫码",
      "qr.scan":            "请使用 QQ 手机版扫码登录",
      "qr.imageAlt":        "QQ 登录二维码",
      "qr.manual":          "点击“刷新二维码”获取登录码。",
      "qr.wait":            "正在等待 QQ 客户端。",
      "qr.requesting":      "正在请求新二维码…",
      "qr.refreshFailed":   "刷新失败，请稍后重试。",
      "qr.refresh":         "刷新二维码",
      "qr.status.checking": "检查中…",
      "qr.empty":           "二维码尚未生成",
      "qr.loggedin":        "已登录",

      "footer.brand":       "waylay · 无头 ntqq 桥接",
      "footer.brand.qr":    "waylay · 登录",
      "footer.brand.dash":  "waylay · 控制台",
      "footer.docs":        "文档",
      "footer.qr":          "/qrcode",
      "footer.status":      "/api/status",
      "footer.png":         "/qrcode.png",
      "footer.home":        "首页",
    },
    en: {
      "doc.title.landing":  "waylay» bridge — NTQQ headless OneBot v11 / v12 + Milky bridge",
      "doc.title.qrcode":   "waylay» login · /qrcode",
      "meta.description":   "Lightweight, fast, pure-JS headless NTQQ bridge with OneBot v11, OneBot v12, and Milky support.",

      "nav.home":           "Home",
      "nav.docs":           "Docs",
      "nav.qrcode":         "/qrcode",
      "nav.toggleTheme":    "Toggle theme",
      "nav.toggleLang":     "Switch language",
      "nav.github":         "GitHub",
      "nav.docsTitle":      "Open the documentation site (external wiki)",

      "hero.live":          "live · this instance",
      "hero.lede":          "Lightweight, fast, pure-JS headless NTQQ bridge with OneBot v11, OneBot v12, and Milky support. This dashboard is served by the bridge process itself.",
      "hero.cta.login":     "Login QR",
      "hero.cta.docs":      "Read the docs",
      "hero.cta.status":    "/api/status",
      "hero.badges.deps":   "deps · 1 (ws)",
      "hero.badges.node":   "Node ≥18",

      "status.micro":       "Live status · polled every 4s",
      "status.h":           "Bridge state",
      "status.kernel":      "kernel",
      "status.kernel.col":  "login",
      "status.protocols":   "protocols",
      "status.protocols.col": "adapters",
      "status.row.version": "version",
      "status.row.uptime":  "uptime",
      "status.row.login":   "login",
      "status.row.mode":    "mode",
      "status.row.ready":   "session",
      "status.row.reason":  "offline reason",
      "status.liveness":    "Session liveness",
      "status.row.probe":   "periodic checks",
      "status.row.msf":     "MSF status",
      "status.row.checked": "last checked",
      "status.row.ok":      "last success",
      "status.row.failures": "consecutive failures",
      "status.row.error":   "last error",
      "status.unknown":     "Status unknown",
      "status.unavailable": "Instance status unavailable",
      "status.signedOut":   "Signed out",
      "status.ready":       "Session ready",
      "status.preparing":   "Preparing session",
      "status.notReady":    "Not ready",
      "probe.pending":      "Awaiting first check",
      "probe.ok":           "Last check passed",
      "probe.failed":       "Last check failed",
      "probe.unknown":      "Inconclusive reading",
      "status.disabled":    "Disabled",
      "status.connected":   "Connected",
      "status.disconnected": "Disconnected",
      "mode.standalone":    "Standalone",
      "mode.desktop":       "Desktop",
      "mode.protocol":      "Protocol",
      "reason.security_kick": "QQ requires a new login after a security check",
      "reason.kicked_offline": "QQ ended this session",
      "reason.self_offline": "QQ account remained offline",
      "reason.sync_stalled": "Message sync timed out",
      "reason.msf_auth_invalid": "MSF authentication expired",
      "reason.msf_disconnected": "MSF connection lost",
      "reason.liveness_probe_failed": "Repeated session checks failed",
      "reason.logged_out": "QQ signed out",
      "reason.session_init_failed": "QQ session initialization failed",
      "reason.desktop_identity_unavailable": "Desktop QQ account needs confirmation",
      "reason.desktop_attach_timeout": "Timed out waiting for the desktop QQ session",
      "reason.desktop_session_changed": "Desktop QQ switched sessions",
      "status.row.bport":   "bridge port",
      "status.row.wsclients": "ws clients",
      "status.row.onebot":  "onebot v11",
      "status.row.onebotc": "v11 clients",
      "status.row.onebot12": "onebot v12",
      "status.row.onebot12c": "v12 clients",
      "status.row.milky":   "milky",
      "status.row.milkyc":  "milky clients",

      "stats.lines":        "lines of plain JS",
      "stats.files":        "source files",
      "stats.deps":         "runtime dependency",
      "stats.glogin":       "get_login_info",

      "arch.micro":         "How it works",
      "arch.h":             "Direct wrapper.node · no abstraction",
      "arch.body":          "Waylay serves OneBot v11, OneBot v12, and Milky from QQ’s Electron process. In standalone mode Waylay initializes the kernel. In desktop mode the QQ client manages login and the session.",

      "lat.micro":          "Query latency · 10-round average",
      "lat.h":              "Fast, because reads come from memory",
      "lat.col.action":     "Action",
      "lat.col.waylay":     "Waylay",
      "lat.col.llonebot":   "LLOneBot",
      "lat.col.note":       "Note",
      "lat.note.qq":        "QQ server bound",

      "code.copy":          "copy",
      "code.copied":        "copied",
      "code.text":          "text",

      "qr.header":          "QQ login",
      "qr.dashboard":       "View dashboard",
      "qr.nickname":        "Nickname",
      "qr.uin":             "QQ ID",
      "qr.done":            "You can close this page. Waylay will keep running.",
      "qr.pill.waiting":    "Waiting for scan",
      "qr.scan":            "Scan with QQ Mobile",
      "qr.imageAlt":        "QQ login QR code",
      "qr.manual":          "Select “Refresh QR” to get a login code.",
      "qr.wait":            "Waiting for the QQ client.",
      "qr.requesting":      "Requesting a new QR code…",
      "qr.refreshFailed":   "Refresh failed. Try again shortly.",
      "qr.refresh":         "Refresh QR",
      "qr.status.checking": "checking…",
      "qr.empty":           "no qr available yet",
      "qr.loggedin":        "Signed in",

      "footer.brand":       "waylay · headless ntqq bridge",
      "footer.brand.qr":    "waylay · login",
      "footer.brand.dash":  "waylay · console",
      "footer.docs":        "docs",
      "footer.qr":          "/qrcode",
      "footer.status":      "/api/status",
      "footer.png":         "/qrcode.png",
      "footer.home":        "home",
    },
  };

  function detect() {
    const qs = new URLSearchParams(location.search).get("lang");
    if (qs === "zh" || qs === "en") return qs;
    try {
      const stored = localStorage.getItem(STORAGE);
      if (stored === "zh" || stored === "en") return stored;
    } catch (_) {}
    const nav = (navigator.language || "").toLowerCase();
    if (nav.startsWith("zh")) return "zh";
    if (nav.startsWith("en")) return "en";
    return "zh";
  }

  let lang = detect();

  function t(key) {
    return (messages[lang] && messages[lang][key]) || (messages.zh[key] || key);
  }

  function applyTo(root) {
    root = root || document;
    root.querySelectorAll("[data-i18n]").forEach(function (el) {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    root.querySelectorAll("[data-i18n-html]").forEach(function (el) {
      el.innerHTML = t(el.getAttribute("data-i18n-html"));
    });
    Array.prototype.forEach.call(root.querySelectorAll("*"), function (el) {
      Array.prototype.forEach.call(el.attributes, function (a) {
        const m = /^data-i18n-attr-(.+)$/.exec(a.name);
        if (m) el.setAttribute(m[1], t(a.value));
      });
    });
    const titleKey = document.documentElement.getAttribute("data-i18n-title");
    if (titleKey) document.title = t(titleKey);
    const descKey = document.documentElement.getAttribute("data-i18n-meta-description");
    if (descKey) {
      const m = document.querySelector('meta[name="description"]');
      if (m) m.setAttribute("content", t(descKey));
    }
    document.documentElement.setAttribute("lang", lang === "zh" ? "zh-CN" : "en");
    document.querySelectorAll("[data-lang-label]").forEach(function (el) {
      el.textContent = lang === "zh" ? "EN" : "中";
    });
  }

  function setLang(next) {
    if (next !== "zh" && next !== "en") return;
    lang = next;
    try { localStorage.setItem(STORAGE, lang); } catch (_) {}
    applyTo();
    document.dispatchEvent(new Event("wl-language-change"));
  }

  function toggleLang() { setLang(lang === "zh" ? "en" : "zh"); }

  function init() {
    applyTo();
    document.querySelectorAll("[data-action='toggle-lang']").forEach(function (b) {
      b.addEventListener("click", toggleLang);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.WL_I18N = { t: t, setLang: setLang, getLang: function () { return lang; }, apply: applyTo };
})();
