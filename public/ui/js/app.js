/**
 * Shell router — hash routing, sidebar navigation, theme toggle.
 * Screen registry: overview, inbox, ocr-studio, unavailable.
 */
(function (global) {
  "use strict";

  const NAV = [
    { id: "overview", label: "Overview", icon: "i-grid" },
    { id: "inbox", label: "Document Inbox", icon: "i-inbox" },
    { id: "ocr-studio", label: "OCR Studio", icon: "i-scan" },
    { id: "zone-templates", label: "Zone Templates", icon: "i-layers" },
    { id: "documents", label: "Documents", icon: "i-file" },
    { id: "pipelines", label: "Processing Pipelines", icon: "i-flow" },
    { id: "verification", label: "Verification Center", icon: "i-shield" },
    { id: "classification", label: "Classification", icon: "i-tag" },
    { id: "languages-engines", label: "Languages & Engines", icon: "i-globe" },
    { id: "analytics", label: "Analytics", icon: "i-chart" },
    { id: "integrations", label: "Integrations", icon: "i-zap" },
    { id: "users-permissions", label: "Users & Permissions", icon: "i-users" },
    { id: "administration", label: "Administration", icon: "i-settings" },
  ];

  function currentHash() {
    return (location.hash || "#/overview").split("#")[1] || "#/overview";
  }

  function refreshUserChip() {
    const avatar = document.getElementById("userAvatar");
    const nameEl = document.getElementById("userName");
    const roleEl = document.getElementById("userRole");
    const info = document.getElementById("userMenuInfo");
    if (!avatar || !nameEl || !roleEl) return;
    const session = global.UIStore && global.UIStore.getSession ? global.UIStore.getSession() : null;
    if (session && session.username) {
      const label = session.displayName || session.username;
      avatar.textContent = String(label).trim().charAt(0).toUpperCase() || "?";
      nameEl.textContent = label;
      roleEl.textContent = session.role || "";
      if (info) info.textContent = `${label} · ${session.role || ""}`;
    } else {
      avatar.textContent = "?";
      nameEl.textContent = "Guest";
      roleEl.textContent = "not signed in";
      if (info) info.textContent = "Not signed in";
    }
  }

  function route() {
    const hash = currentHash();
    // currentHash() returns the part after '#', e.g. "/inbox" for "#/inbox".
    // Strip the leading slash (and any query), then take the first segment
    // so subpaths like "/documents/123" resolve to the documents screen.
    const id = hash.replace(/^\//, "").split("?")[0];
    const baseId = id.split("/")[0] || "overview";
    const root = document.getElementById("screen-root");
    if (!root) return;

    // Auth guard: signed-out visitors land on the login screen; the
    // local dev-key bypass (login screen) also passes. Signed-in
    // users are bounced away from the login screen to Overview.
    const session = global.UIStore && global.UIStore.getSession ? global.UIStore.getSession() : null;
    let devBypass = false;
    try { devBypass = localStorage.getItem("sowftDevBypass") === "1"; } catch (e) { /* ignore */ }
    if (document.body) document.body.classList.toggle("auth-route", baseId === "login");
    if (baseId === "login" && session) { location.hash = "#/overview"; return; }
    if (baseId !== "login" && !session && !devBypass) { location.hash = "#/login"; return; }
    refreshUserChip();

    // Build sidebar nav
    const navEl = document.getElementById("nav");
    if (navEl) {
      navEl.innerHTML = NAV.map((n) => `
        <div class="ds-nav-item ${n.id === baseId ? "active" : ""}" data-nav="${n.id}" title="${n.label}">
          <svg class="icon nav-icon" aria-hidden="true"><use href="#${n.icon || "i-grid"}"/></svg>
          <span class="ds-nav-label">${n.label}</span>
        </div>`).join("");
      navEl.querySelectorAll(".ds-nav-item").forEach((el) => {
        el.addEventListener("click", () => {
          const shellEl = document.getElementById("shell");
          if (shellEl) shellEl.classList.remove("nav-open");
          location.hash = "#/" + el.dataset.nav;
        });
      });
    }

    // Render screen
    const screen = global.SCREENS && global.SCREENS[baseId];
    if (screen && typeof screen.load === "function") {
      screen.load().catch(() => {});
    } else if (screen && typeof screen.render === "function") {
      screen.render();
    } else if (global.SCREENS && global.SCREENS.unavailable) {
      global.SCREENS.unavailable.render(id, { note: "No backend endpoint mounted for " + id });
    } else {
      root.innerHTML = '<div class="alert error">Unknown screen</div>';
    }
  }

    function init() {
      // Sidebar collapse: collapsed (icon rail) by default for more
      // workspace; the header toggle expands it and the preference
      // persists per browser. On narrow screens the same button
      // toggles the off-canvas nav instead.
      const shell = document.getElementById("shell");
      const sidebarToggle = document.getElementById("sidebarToggle");
      const SIDEBAR_KEY = "sowftSidebarCollapsed";
      function applySidebarPref() {
        if (!shell) return;
        let collapsed = true;
        try { collapsed = localStorage.getItem(SIDEBAR_KEY) !== "0"; } catch (e) { /* default collapsed */ }
        shell.classList.toggle("collapsed", collapsed);
        if (sidebarToggle) sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
      }
      if (sidebarToggle && shell) {
        sidebarToggle.addEventListener("click", () => {
          if (window.innerWidth <= 900) {
            shell.classList.toggle("nav-open");
            return;
          }
          const next = !shell.classList.contains("collapsed");
          shell.classList.toggle("collapsed", next);
          sidebarToggle.setAttribute("aria-expanded", String(!next));
          try { localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0"); } catch (e) { /* ignore */ }
        });
      }
      applySidebarPref();

      // Theme: saved preference wins; otherwise follow the OS
      // color-scheme for the first visit. Toggle persists the choice.
      try {
        const savedTheme = localStorage.getItem("sowftTheme");
        if (savedTheme === "light" || savedTheme === "dark") {
          document.documentElement.setAttribute("data-theme", savedTheme);
        } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
          document.documentElement.setAttribute("data-theme", "dark");
        }
      } catch (e) { /* storage/media unavailable */ }

      // Theme toggle
      const themeToggle = document.getElementById("themeToggle");
      if (themeToggle) {
        if (document.documentElement.getAttribute("data-theme") === "dark") {
          themeToggle.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-sun"/></svg>`;
        }
        themeToggle.addEventListener("click", () => {
          const html = document.documentElement;
          const next = html.getAttribute("data-theme") === "light" ? "dark" : "light";
          html.setAttribute("data-theme", next);
          try { localStorage.setItem("sowftTheme", next); } catch (e) { /* storage unavailable */ }
          themeToggle.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#${next === "dark" ? "i-sun" : "i-moon"}"/></svg>`;
        });
      }

      // Help button
      const helpBtn = document.getElementById("helpBtn");
      if (helpBtn && global.DS) {
        helpBtn.addEventListener("click", () => {
          global.DS.modal({
            title: "Enterprise OCR Workspace — Help",
            body: "<p>This is the Sowft DocuCore Enterprise Workspace.</p>" +
              "<p>Use the sidebar to navigate:</p>" +
              "<ul><li><strong>Overview</strong> — Service health and API info</li>" +
              "<li><strong>Document Inbox</strong> — Upload files for OCR processing</li>" +
              "<li><strong>OCR Studio</strong> — View results, analyze text</li>" +
              "<li><strong>Classification, Analytics, Languages &amp; Engines, Users &amp; Permissions, Administration</strong> — live backend data</li>" +
              "<li>Use the <strong>API Key</strong> button (header) or <strong>Users &amp; Permissions</strong> to set your key — Documents, Verification and Analytics need it.</li></ul>" +
              "<p>Theme: toggle via ☾/☀ button (your choice is remembered; first visit follows your OS theme). Global search filters navigation. Shortcuts: <strong>Ctrl/Cmd+K</strong> command palette, <strong>/</strong> search, <strong>?</strong> this help, <strong>t</strong> theme.</p>"
          });
        });
      }

      // API key button (header) — inline form (the browser prompt dialog
      // can be blocked in embedded browsers). Stored in this browser,
      // sent as x-api-key.
      const apiKeyBtn = document.getElementById("apiKeyBtn");
      const apiKeyForm = document.getElementById("apiKeyForm");
      const apiKeyInput = document.getElementById("apiKeyInput");
      const apiKeySaveBtn = document.getElementById("apiKeySaveBtn");
      const apiKeyClearBtn = document.getElementById("apiKeyClearBtn");
      const apiKeyDropdown = document.getElementById("apiKeyDropdown");
      if (apiKeyBtn && apiKeyForm && apiKeyInput) {
        let apiKeyOpen = false;
        const setOpen = (open) => {
          apiKeyOpen = open;
          apiKeyForm.classList.toggle("show", open);
        };
        const saveApiKey = (key) => {
          if (global.API) global.API.setApiKey(key);
          if (global.DS) global.DS.toast({ type: "success", message: key ? "API key saved" : "API key cleared" });
          setOpen(false);
          route();
        };
        apiKeyBtn.addEventListener("click", () => {
          if (!apiKeyOpen) apiKeyInput.value = (global.API && global.API.apiKey) || "";
          setOpen(!apiKeyOpen);
          if (apiKeyOpen && apiKeyInput.focus) apiKeyInput.focus();
        });
        if (apiKeySaveBtn) apiKeySaveBtn.addEventListener("click", () => saveApiKey(apiKeyInput.value.trim()));
        if (apiKeyClearBtn) apiKeyClearBtn.addEventListener("click", () => { apiKeyInput.value = ""; saveApiKey(""); });
        apiKeyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveApiKey(apiKeyInput.value.trim()); });
        document.addEventListener("click", (e) => {
          if (apiKeyOpen && apiKeyDropdown && apiKeyDropdown.contains && !apiKeyDropdown.contains(e.target)) setOpen(false);
        });
      }

      // User menu dropdown toggle
      const userMenu = document.getElementById("userMenu");
      if (userMenu) {
        userMenu.addEventListener("click", (e) => {
          e.stopPropagation();
          userMenu.classList.toggle("open");
          const menu = userMenu.nextElementSibling;
          if (menu) menu.classList.toggle("show");
        });
        document.addEventListener("click", () => {
          userMenu.classList.remove("open");
          const menu = userMenu.nextElementSibling;
          if (menu) menu.classList.remove("show");
        });
      }

      // Sign out: invalidate the server session, drop the user key and
      // any dev-key bypass, then land back on the login screen.
      const logoutBtn = document.getElementById("logoutBtn");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", async () => {
          const session = global.UIStore && global.UIStore.getSession ? global.UIStore.getSession() : null;
          if (session && session.token) {
            try {
              await fetch("/auth/logout", { method: "POST", headers: { Authorization: "Bearer " + session.token } });
            } catch (e) { /* session may already be gone */ }
          }
          if (global.UIStore) global.UIStore.clearSession();
          if (global.API) global.API.setApiKey("");
          try {
            localStorage.removeItem("sowftDevBypass");
            localStorage.removeItem("sowftApiKey");
          } catch (e) { /* storage unavailable */ }
          refreshUserChip();
          location.hash = "#/login";
          route();
        });
      }
      refreshUserChip();

      // Workspace select
      const ws = document.getElementById("workspaceSelect");
      if (ws) {
        ws.addEventListener("change", () => {
          global.UI && global.UI.setWorkspace(ws.value);
        });
      }

      // Global search (filters nav labels)
      const gs = document.getElementById("globalSearch");
      if (gs) {
        gs.addEventListener("input", () => {
          const q = gs.value.toLowerCase();
          document.querySelectorAll(".ds-nav-item").forEach((el) => {
            const label = el.textContent || "";
            el.style.display = label.toLowerCase().includes(q) ? "" : "none";
          });
        });
      }

      // Command palette (Ctrl/Cmd+K): jump to any screen.
      const openPalette = () => {
        if (!global.DS || !global.DS.modal) return;
        const body = `<div class="flex gap-2" style="flex-wrap:wrap">` +
          NAV.map((n) => `<button type="button" class="btn sm" data-palette-route="#/${n.id}">${String(n.label).replace(/&/g, "&amp;")}</button>`).join("") +
          `</div><p class="small text-muted mt-2">Shortcuts: Ctrl/Cmd+K palette · / search · ? help · t theme</p>`;
        global.DS.modal({ title: "Go to screen (command palette)", body });
      };
      document.addEventListener("click", (e) => {
        const b = e.target && e.target.closest ? e.target.closest("[data-palette-route]") : null;
        if (!b) return;
        location.hash = b.getAttribute("data-palette-route");
        const overlay = b.closest(".overlay");
        if (overlay) overlay.remove();
      });

      // Keyboard shortcuts (ignored while typing in a form field).
      document.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
          e.preventDefault();
          openPalette();
          return;
        }
        const t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        if (e.key === "/") {
          e.preventDefault();
          const s = document.getElementById("globalSearch");
          if (s) s.focus();
        } else if (e.key === "?") {
          const h = document.getElementById("helpBtn");
          if (h) h.click();
        } else if (e.key === "t" || e.key === "T") {
          const th = document.getElementById("themeToggle");
          if (th) th.click();
        }
      });

      // PWA: cache the UI shell (network-first) for repeat visits.
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.register("/sw.js").catch(() => { /* SW unavailable */ });
      }

      window.addEventListener("hashchange", route);
      route();
    }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  global.route = route;

  global.UI = {
    refreshUserChip,
    setWorkspace(ws) {
      if (global.DS) global.DS.toast({ type: "info", message: "Workspace set to " + ws + "…", duration: 3000 });
      console.log("Workspace:", ws);
    },
  };
})(typeof window !== "undefined" ? window : globalThis);