/**
 * Login / Register screen — local user accounts (POST /auth/login,
 * POST /auth/register, GET /auth/config). On success the returned
 * per-user API key becomes this browser's x-api-key (see js/api.js)
 * and the session is stored via UIStore for the router guard and the
 * header user chip. Seed account chips (local dev) autofill credentials.
 */
(function (global) {
  "use strict";

  const state = {
    mode: "login",
    error: null,
    busy: false,
    seeds: [],
    registration: true,
  };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function icon(name, cls) {
    return `<svg class="icon ${cls || ""}" aria-hidden="true"><use href="#${name}"/></svg>`;
  }

  function hasDevKey() {
    try { return !!localStorage.getItem("sowftApiKey"); } catch (e) { return false; }
  }

  function renderSeeds() {
    const el = document.getElementById("seedAccounts");
    if (!el) return;
    if (!state.seeds.length) {
      el.innerHTML = "";
      return;
    }
    el.innerHTML = `
      <div class="label mt-3">Demo accounts (local dev seeds)</div>
      <div class="seed-chips">
        ${state.seeds.map((s) => `
          <button type="button" class="seed-chip" data-seed-user="${esc(s.username)}" data-seed-pass="${esc(s.password || "")}" title="Autofill ${esc(s.username)} (${esc(s.role)})">
            ${icon("i-user")}<span>${esc(s.username)}</span><span class="badge neutral">${esc(s.role)}</span>
          </button>`).join("")}
      </div>`;
    el.querySelectorAll("[data-seed-user]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setMode("login");
        const u = document.getElementById("loginUsername");
        const p = document.getElementById("loginPassword");
        if (u) u.value = btn.dataset.seedUser || "";
        if (p) p.value = btn.dataset.seedPass || "";
        if (p) p.focus();
      });
    });
  }

  function renderDevKeyOption() {
    const el = document.getElementById("devKeyWrap");
    if (!el) return;
    el.innerHTML = hasDevKey() ? `
      <button type="button" class="btn ghost sm mt-3" id="devKeyBtn">
        ${icon("i-key")} Continue with the local dev API key instead
      </button>` : "";
    const btn = document.getElementById("devKeyBtn");
    if (btn) {
      btn.addEventListener("click", () => {
        try { localStorage.setItem("sowftDevBypass", "1"); } catch (e) { /* ignore */ }
        location.hash = "#/overview";
        if (global.route) global.route();
      });
    }
  }

  function renderError() {
    const el = document.getElementById("authError");
    if (el) el.innerHTML = state.error ? `<div class="alert error mb-3">${esc(state.error)}</div>` : "";
  }

  function setMode(mode) {
    state.mode = mode;
    state.error = null;
    renderError();
    const loginForm = document.getElementById("loginForm");
    const registerForm = document.getElementById("registerForm");
    const tabLogin = document.getElementById("tabLogin");
    const tabRegister = document.getElementById("tabRegister");
    if (loginForm) loginForm.hidden = mode !== "login";
    if (registerForm) registerForm.hidden = mode !== "register";
    if (tabLogin) tabLogin.classList.toggle("active", mode === "login");
    if (tabRegister) tabRegister.classList.toggle("active", mode === "register");
  }

  function onSession(payload) {
    const user = (payload && payload.user) || {};
    if (global.UIStore) {
      global.UIStore.setSession({
        token: payload.token,
        apiKey: payload.apiKey,
        username: user.username,
        displayName: user.displayName || user.username,
        role: user.role,
      });
    }
    if (global.API && payload.apiKey) global.API.setApiKey(payload.apiKey);
    try { localStorage.removeItem("sowftDevBypass"); } catch (e) { /* ignore */ }
    if (global.DS) global.DS.toast({ type: "success", message: `Welcome${user.displayName ? ", " + user.displayName : ""}` });
    location.hash = "#/overview";
    if (global.route) global.route();
  }

  async function submitLogin(event) {
    event.preventDefault();
    if (state.busy) return;
    const username = (document.getElementById("loginUsername") || {}).value || "";
    const password = (document.getElementById("loginPassword") || {}).value || "";
    state.busy = true;
    state.error = null;
    renderError();
    try {
      const res = await global.API.postJson("/auth/login", { username: username.trim(), password });
      onSession(res);
    } catch (err) {
      state.error = err.message || "Sign-in failed";
      renderError();
    } finally {
      state.busy = false;
    }
  }

  async function submitRegister(event) {
    event.preventDefault();
    if (state.busy) return;
    const displayName = (document.getElementById("regDisplayName") || {}).value || "";
    const username = (document.getElementById("regUsername") || {}).value || "";
    const password = (document.getElementById("regPassword") || {}).value || "";
    state.busy = true;
    state.error = null;
    renderError();
    try {
      const res = await global.API.postJson("/auth/register", { username: username.trim(), password, displayName: displayName.trim() });
      onSession(res);
    } catch (err) {
      state.error = err.message || "Registration failed";
      renderError();
    } finally {
      state.busy = false;
    }
  }

  function bindEvents() {
    const tabLogin = document.getElementById("tabLogin");
    const tabRegister = document.getElementById("tabRegister");
    if (tabLogin) tabLogin.addEventListener("click", () => setMode("login"));
    if (tabRegister) tabRegister.addEventListener("click", () => setMode("register"));

    const loginForm = document.getElementById("loginForm");
    if (loginForm) loginForm.addEventListener("submit", submitLogin);
    const registerForm = document.getElementById("registerForm");
    if (registerForm) registerForm.addEventListener("submit", submitRegister);

    const pwToggle = document.getElementById("pwToggle");
    const pwInput = document.getElementById("loginPassword");
    if (pwToggle && pwInput) {
      pwToggle.addEventListener("click", () => {
        pwInput.type = pwInput.type === "password" ? "text" : "password";
        pwInput.focus();
      });
    }
  }

  function render() {
    const root = document.getElementById("screen-root");
    if (!root) return;
    root.innerHTML = `
      <div class="auth-wrap">
        <div class="auth-card card">
          <div class="auth-brand">
            <span class="brand-logo lg">${icon("i-scan")}</span>
            <h1 class="auth-title">Sowft DocuCore</h1>
            <p class="text-2 auth-sub">Enterprise OCR Workspace — sign in to continue</p>
          </div>
          <div class="tabs auth-tabs">
            <button type="button" class="tab active" id="tabLogin">Sign in</button>
            <button type="button" class="tab" id="tabRegister">Register</button>
          </div>
          <div id="authError"></div>
          <form id="loginForm" autocomplete="on">
            <div class="field">
              <label class="label" for="loginUsername">Username</label>
              <div class="input-icon">${icon("i-user")}<input class="input" id="loginUsername" type="text" placeholder="e.g. admin" autocomplete="username" required></div>
            </div>
            <div class="field">
              <label class="label" for="loginPassword">Password</label>
              <div class="input-icon">${icon("i-lock")}<input class="input" id="loginPassword" type="password" placeholder="••••••••" autocomplete="current-password" required>
              <button type="button" class="btn icon ghost pw-toggle" id="pwToggle" title="Show/hide password">${icon("i-eye")}</button></div>
            </div>
            <button type="submit" class="btn primary lg auth-submit">${icon("i-login")} Sign in</button>
          </form>
          <form id="registerForm" autocomplete="on" hidden>
            <div class="field">
              <label class="label" for="regDisplayName">Display name</label>
              <div class="input-icon">${icon("i-user")}<input class="input" id="regDisplayName" type="text" placeholder="Your name" autocomplete="name"></div>
            </div>
            <div class="field">
              <label class="label" for="regUsername">Username</label>
              <div class="input-icon">${icon("i-user-plus")}<input class="input" id="regUsername" type="text" placeholder="3-32 chars: letters, digits, . _ -" autocomplete="username" required></div>
            </div>
            <div class="field">
              <label class="label" for="regPassword">Password</label>
              <div class="input-icon">${icon("i-lock")}<input class="input" id="regPassword" type="password" placeholder="At least 8 characters" autocomplete="new-password" required></div>
            </div>
            <p class="small text-muted mb-3">New accounts get the <strong>reader</strong> role (read-only). An administrator can grant more.</p>
            <button type="submit" class="btn primary lg auth-submit">${icon("i-user-plus")} Create account</button>
          </form>
          <div id="seedAccounts"></div>
          <div id="devKeyWrap" class="text-center"></div>
          <p class="small text-3 text-center mt-4">Passwords are stored hashed (scrypt). Sessions expire after 24h.</p>
        </div>
      </div>`;
    bindEvents();
    setMode(state.mode);
    renderError();
    renderSeeds();
    renderDevKeyOption();
  }

  async function load() {
    render();
    try {
      const cfg = await global.API.get("/auth/config");
      state.seeds = Array.isArray(cfg.seedUsers) ? cfg.seedUsers : [];
      state.registration = cfg.registration !== false;
      const tabRegister = document.getElementById("tabRegister");
      if (tabRegister) tabRegister.style.display = state.registration ? "" : "none";
      renderSeeds();
    } catch (e) { /* config unavailable: seeds/dev-key options stay hidden */ }
  }

  global.SCREENS = global.SCREENS || {};
  global.SCREENS["login"] = { load, render, state };
})(typeof window !== "undefined" ? window : globalThis);
