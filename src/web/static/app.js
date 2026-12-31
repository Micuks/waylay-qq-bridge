// Waylay shared client script.
// Theme toggle, code-block copy, status polling, QR polling.

(function () {
  "use strict";

  const STORAGE = "wl-theme";

  function initTheme() {
    let theme;
    const qs = new URLSearchParams(location.search).get("theme");
    if (qs === "dark" || qs === "light") {
      theme = qs;
    } else {
      try { theme = localStorage.getItem(STORAGE); } catch (_) {}
      if (theme !== "dark" && theme !== "light") {
        theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      }
    }
    setTheme(theme);
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(STORAGE, theme); } catch (_) {}
    document.querySelectorAll("[data-theme-icon]").forEach(function (el) {
      el.toggleAttribute("hidden", el.dataset.themeIcon !== (theme === "dark" ? "sun" : "moon"));
    });
  }

  function toggleTheme() {
    const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    setTheme(cur === "dark" ? "light" : "dark");
  }

  function initThemeButton() {
    document.querySelectorAll("[data-action='toggle-theme']").forEach(function (btn) {
      btn.addEventListener("click", toggleTheme);
    });
  }

  function initCopyButtons() {
    document.querySelectorAll("[data-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const sel = btn.getAttribute("data-copy");
        const target = sel ? document.querySelector(sel) : btn.closest(".wl-code")?.querySelector("pre");
        if (!target) return;
        const text = target.innerText;
        const done = function () {
          const original = btn.textContent;
          btn.textContent = "copied";
          setTimeout(function () { btn.textContent = original; }, 1200);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(done);
        } else {
          const ta = document.createElement("textarea");
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand("copy"); } catch (_) {}
          document.body.removeChild(ta);
          done();
        }
      });
    });
  }

  function fmtUptime(sec) {
    sec = Math.floor(sec || 0);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return d + "d " + h + "h " + m + "m";
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + "m " + s + "s";
    return s + "s";
  }

  function setRow(name, value, badge) {
    const els = document.querySelectorAll("[data-status='" + name + "']");
    els.forEach(function (el) {
      if (badge) {
        el.innerHTML = "";
        const span = document.createElement("span");
        span.className = "wl-badge wl-badge--" + badge;
        span.textContent = value;
        el.appendChild(span);
      } else {
        el.textContent = value;
      }
    });
  }

  function tr(key) {
    return window.WL_I18N.t(key);
  }

  function isZh() {
    return window.WL_I18N && window.WL_I18N.getLang && window.WL_I18N.getLang() === "zh";
  }

  function loginText(s) {
    if (!s.logged_in) return tr("status.signedOut");
    return tr("qr.loggedin") + (s.uin ? " · " + s.uin : "");
  }

  function isReady(s) {
    return s.logged_in && s.session_ready && !s.offline_reason;
  }

  function sessionText(s) {
    if (isReady(s)) return tr("status.ready");
    return tr(s.logged_in && !s.offline_reason ? "status.preparing" : "status.notReady");
  }

  function translatedCode(prefix, code) {
    if (!code) return "—";
    const key = prefix + "." + code;
    const label = tr(key);
    return label === key ? code : label;
  }

  function formatTime(ms) {
    if (!ms) return "—";
    return new Date(ms).toLocaleString(isZh() ? "zh-CN" : "en", {
      dateStyle: "short", timeStyle: "medium",
    });
  }

  function adapterText(adapter, kind) {
    if (!adapter.enabled) return isZh() ? "未启用" : "disabled";
    if (kind === "onebot") {
      const parts = [];
      if (adapter.ws_port) parts.push("ws :" + adapter.ws_port);
      if (adapter.http_port && adapter.http_port !== adapter.ws_port) parts.push("http :" + adapter.http_port);
      if (adapter.reverse_urls > 0) {
        const label = isZh() ? "反向" : "reverse";
        parts.push(label + " " + (adapter.reverse_clients ?? 0) + "/" + adapter.reverse_urls);
      }
      return parts.length ? parts.join(" · ") : (isZh() ? "未启用" : "disabled");
    }
    return "http :" + adapter.port;
  }

  function renderDashboard(s) {
    document.querySelector("[data-status-error]").hidden = Boolean(s);
    if (!s) {
      document.querySelectorAll("[data-status]").forEach(function (el) { el.textContent = "—"; });
      return;
    }
    setRow("version", s.version || "—");
    setRow("qq_version", s.qq_version ? "QQ " + s.qq_version.split(/[-_]/)[0] : "QQ");
    setRow("uptime", fmtUptime(s.uptime_sec));
    setRow("mode", translatedCode("mode", s.mode));
    setRow("login", loginText(s), isReady(s) ? "ok" : "warn");
    setRow("session_ready", sessionText(s), isReady(s) ? "ok" : "warn");
    setRow("offline_reason", translatedCode("reason", s.offline_reason));
    const live = s.liveness || {};
    let probe = "—";
    if (live.enabled === false) probe = tr("status.disabled");
    if (live.enabled === true) probe = translatedCode("probe", live.last_result || "pending");
    setRow("probe", probe);
    setRow("msf_status", live.msf_status == null ? "—" : String(live.msf_status) + " · " +
      tr(live.msf_status === 1 ? "status.connected" : "status.disconnected"));
    setRow("last_check_at", formatTime(live.last_check_at));
    setRow("last_ok_at", formatTime(live.last_ok_at));
    setRow("consecutive_failures", String(live.consecutive_failures ?? "—"));
    setRow("last_error", live.last_error || "—");
    setRow("ws_clients", String(s.bridge_ws_clients ?? 0));
    setRow("bridge_port", String(s.bridge_port ?? "—"));
    const milky = s.milky || {};
    for (const key of ["onebot", "onebot12"]) {
      const adapter = s[key] || {};
      setRow(key, adapterText(adapter, "onebot"), adapter.enabled ? "ok" : undefined);
      setRow(key + "_clients", String(adapter.clients ?? 0));
    }
    setRow("milky", adapterText(milky, "milky"), milky.enabled ? "ok" : undefined);
    setRow("milky_clients", String((milky.ws_clients ?? 0) + (milky.sse_clients ?? 0)));
  }

  function initDocsNav() {
    const links = document.querySelectorAll(".wl-docs__nav-link");
    if (!links.length) return;
    function activate(id) {
      links.forEach(function (a) {
        const match = a.getAttribute("href") === "#" + id;
        a.classList.toggle("is-active", match);
      });
      document.querySelectorAll(".wl-docs__section").forEach(function (s) {
        s.classList.toggle("is-active", s.id === id);
      });
      if (history.replaceState) history.replaceState(null, "", "#" + id);
    }
    links.forEach(function (a) {
      a.addEventListener("click", function (e) {
        e.preventDefault();
        const id = a.getAttribute("href").slice(1);
        activate(id);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
    const initial = (location.hash || "").replace("#", "") || links[0].getAttribute("href").slice(1);
    activate(initial);
  }

  function renderQr(s, imageVisible, requesting, failed) {
    const pill = document.querySelector("[data-qr-pill]");
    const placeholder = document.querySelector("[data-qr-placeholder]");
    const reason = document.querySelector("[data-qr-reason]");
    const hint = document.querySelector("[data-qr-hint]");
    const refresh = document.querySelector("[data-action='refresh-qr']");
    const ready = s && isReady(s);
    const canRequest = s && !s.logged_in && !s.session_ready && s.qrcode_refreshable;
    refresh.disabled = !canRequest || requesting;
    document.querySelector("[data-qr-mode]").textContent = translatedCode("mode", s?.mode);
    reason.hidden = !s?.offline_reason;
    reason.textContent = reason.hidden ? "" : translatedCode("reason", s.offline_reason);
    placeholder.hidden = imageVisible;
    document.querySelector("[data-qr-success]").toggleAttribute("hidden", !ready);
    document.querySelector("[data-qr-account]").hidden = !s?.logged_in;
    document.querySelector("[data-qr-nickname]").textContent = s?.nickname || "—";
    document.querySelector("[data-qr-uin]").textContent = s?.uin || "—";
    document.querySelector("[data-qr-dashboard]").hidden = !s?.logged_in;
    refresh.hidden = Boolean(s?.logged_in);
    pill.className = "wl-badge wl-badge--" + (ready ? "ok" : "warn");
    if (!s) {
      pill.textContent = placeholder.textContent = tr("status.unknown");
      hint.textContent = tr("status.unavailable");
    } else if (s.logged_in) {
      pill.textContent = tr("qr.loggedin");
      placeholder.textContent = sessionText(s);
      hint.textContent = ready ? tr("qr.done") : "";
    } else {
      pill.textContent = imageVisible ? tr("qr.pill.waiting") : tr("status.signedOut");
      placeholder.textContent = tr(requesting ? "qr.requesting" : "qr.empty");
      if (failed) hint.textContent = tr("qr.refreshFailed");
      else if (requesting) hint.textContent = "";
      else if (imageVisible) hint.textContent = tr("qr.scan");
      else hint.textContent = tr(canRequest ? "qr.manual" : "qr.wait");
    }
  }

  function initLiveStatus() {
    const img = document.querySelector("[data-qr-img]");
    if (!img && !document.querySelector("[data-status-error]")) return;
    let status;
    let timer;
    let activePoll;
    let imageUrl;
    let requesting = false;
    let refreshFailed = false;

    function render() {
      if (status === undefined) return; // Initial loading state from the HTML.
      if (img) renderQr(status, Boolean(imageUrl), requesting, refreshFailed);
      else renderDashboard(status);
    }
    function clearImage() {
      if (img) {
        img.hidden = true;
        img.removeAttribute("src");
      }
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = null;
    }
    function cancelPoll() {
      clearTimeout(timer);
      activePoll?.abort();
      activePoll = null;
    }

    async function poll() {
      const controller = new AbortController();
      activePoll = controller;
      const timeout = setTimeout(function () { controller.abort(); }, 10000);
      const options = { cache: "no-store", signal: controller.signal };
      try {
        const response = await fetch("/api/status", options);
        if (!response.ok) throw new Error("Status unavailable");
        const data = await response.json();
        if (typeof data?.logged_in !== "boolean" || typeof data.session_ready !== "boolean") {
          throw new Error("Invalid status");
        }
        if (activePoll !== controller) return;
        status = data;
        const showQr = img && data.qrcode_available && !data.logged_in && !data.session_ready;
        if (!showQr) clearImage();
        if (data.logged_in) refreshFailed = false;
        render();
        if (showQr) {
          try {
            const png = await fetch("/qrcode.png", options);
            if (!png.ok) throw new Error("QR unavailable");
            const blob = await png.blob();
            if (activePoll !== controller) return;
            const previous = imageUrl;
            imageUrl = URL.createObjectURL(blob);
            img.src = imageUrl;
            img.hidden = false;
            if (previous) URL.revokeObjectURL(previous);
          } catch {
            if (activePoll !== controller) return;
            clearImage();
          }
          render();
        }
      } catch {
        if (activePoll !== controller) return;
        status = null;
        clearImage();
        render();
      } finally {
        clearTimeout(timeout);
        if (activePoll === controller) {
          activePoll = null;
          timer = setTimeout(poll, img ? 3000 : 4000);
        }
      }
    }

    if (img) {
      img.addEventListener("error", function () {
        if (imageUrl) { clearImage(); render(); }
      });
      document.querySelector("[data-action='refresh-qr']").addEventListener("click", async function () {
        if (requesting || !status?.qrcode_refreshable || status.logged_in || status.session_ready) return;
        cancelPoll(); // A late status or PNG from before this click must never restore the old code.
        requesting = true;
        refreshFailed = false;
        clearImage();
        render();
        const controller = new AbortController();
        const timeout = setTimeout(function () { controller.abort(); }, 10000);
        try {
          const response = await fetch("/api/refresh-qr", { cache: "no-store", signal: controller.signal });
          refreshFailed = !response.ok || (await response.json()).ok !== true;
        } catch {
          refreshFailed = true;
        } finally {
          clearTimeout(timeout);
          requesting = false;
          poll();
        }
      });
    }
    document.addEventListener("wl-language-change", render);
    poll();
  }

  document.addEventListener("DOMContentLoaded", function () {
    initTheme();
    initThemeButton();
    initCopyButtons();
    initDocsNav();
    initLiveStatus();
  });
})();
