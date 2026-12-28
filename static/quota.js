(function () {
  if (!window.__ytpHistoryFetchHooked) {
    window.__ytpHistoryFetchHooked = true;
    const _origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const res = await _origFetch(input, init);
      try {
        const reqUrl = typeof input === "string" ? input : (input && input.url) || "";
        if (reqUrl.includes("/create")) {
          const tok = localStorage.getItem("ytp_auth_token");
          if (tok && res.ok) {
            res.clone().json().then((data) => {
              let surl = data && data.surl ? String(data.surl).trim() : "";
              if (!surl) {
                const uEl = document.getElementById("videoUrl");
                const m1 = uEl && String(uEl.value || "").match(/\/s\/([A-Za-z0-9_-]+)/);
                const m2 = location.search.match(/[?&]v=([A-Za-z0-9_-]+)/);
                surl = (m1 && m1[1]) || (m2 && m2[1]) || "";
              }
              if (surl) {
                _origFetch("/api/history", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
                  body: JSON.stringify({ surl })
                }).catch(() => {});
              }
            }).catch(() => {});
          }
        }
      } catch (_) {}
      return res;
    };
  }

    const TOKEN_KEY = "ytp_auth_token";
  const USER_KEY = "ytp_auth_user";
  const DEV_KEY = "ytp_device_id";

    function getBrowserFingerprint() {
    try {
      const parts = [
        navigator.platform || "",
        navigator.language || "",
        screen.width + "x" + screen.height + "x" + screen.colorDepth,
        Intl.DateTimeFormat().resolvedOptions().timeZone || "",
        navigator.hardwareConcurrency || "",
        navigator.deviceMemory || ""
      ];
      return parts.join("|");
    } catch {
      return "fp_fallback";
    }
  }

  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEV_KEY);
      if (!id) {
        const m = document.cookie.match(/(?:^|;\s*)ytp_did=([^;]+)/);
        if (m) id = decodeURIComponent(m[1]);
      }
      if (!id) {
        id = "dev_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
      localStorage.setItem(DEV_KEY, id);
      document.cookie = "ytp_did=" + encodeURIComponent(id) + "; path=/; max-age=31536000; SameSite=Lax";
      return id;
    } catch {
      return "dev_fallback";
    }
  }

  function authHeaders(extra = {}) {
    const h = { "X-Device-Id": getDeviceId(), "X-Browser-Fp": getBrowserFingerprint(), ...extra };
    try {
      const tok = localStorage.getItem(TOKEN_KEY);
      if (tok) h["Authorization"] = "Bearer " + tok;
    } catch {}
    return h;
  }

  function isLoggedIn() {
    try {
      return Boolean(localStorage.getItem(TOKEN_KEY) && localStorage.getItem(USER_KEY));
    } catch {
      return false;
    }
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    const remS = s % 60;
    return `${m}m ${remS}s`;
  }

    const STATE_CACHE_KEY = "ytp_quota_state_v1";

  function loadCachedState() {
    try {
      const raw = localStorage.getItem(STATE_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const expectedRole = isLoggedIn() ? "user" : "guest";
      if (parsed && parsed.role === expectedRole && typeof parsed.used === "number") {
        return parsed;
      }
    } catch {}
    return null;
  }

  function saveCachedState(s) {
    try {
      localStorage.setItem(STATE_CACHE_KEY, JSON.stringify(s));
    } catch {}
  }

  let state = loadCachedState() || {
    role: isLoggedIn() ? "user" : "guest",
    used: 0,
    limit: isLoggedIn() ? 35 : 10,
    remaining: isLoggedIn() ? 35 : 10,
    exceeded: false,
    reset_in_seconds: 0
  };

  function openLoginModal() {
    if (typeof window.openAuthModal === "function") {
      window.openAuthModal("login");
      return;
    }
    const modal = document.getElementById("authModal");
    if (modal) {
      modal.classList.add("open");
      return;
    }
    window.location.href = "/?login=1";
  }

  function ensurePopupDom() {
    if (document.getElementById("quotaLimitPopup")) return;
    const div = document.createElement("div");
    div.id = "quotaLimitPopup";
    div.className = "quota-popup-backdrop";
    div.innerHTML = `
      <div class="quota-popup-card">
        <div class="guest-quota-icon quota-popup-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
          </svg>
        </div>
        <h3 id="quotaPopupTitle">Guest Limit Reached (10/10)</h3>
        <p id="quotaPopupDesc">You have used all 10 guest video plays. Login or create a free account for more plays, or wait for the 6-hour reset.</p>
        <div class="quota-popup-btns">
          <button type="button" class="guest-login-cta" id="quotaPopupLoginBtn">Login for More Plays</button>
          <button type="button" class="quota-popup-close" id="quotaPopupCloseBtn">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(div);
    document.getElementById("quotaPopupLoginBtn").addEventListener("click", () => {
      div.classList.remove("open");
      openLoginModal();
    });
    document.getElementById("quotaPopupCloseBtn").addEventListener("click", () => {
      div.classList.remove("open");
    });
    div.addEventListener("click", (e) => {
      if (e.target === div) div.classList.remove("open");
    });
  }

  function showLimitPopup(customState) {
    const s = customState || state;
    ensurePopupDom();
    const titleEl = document.getElementById("quotaPopupTitle");
    const descEl = document.getElementById("quotaPopupDesc");
    const loginBtn = document.getElementById("quotaPopupLoginBtn");

    if (s.role === "user") {
      titleEl.textContent = `Play Limit Reached (${s.used}/${s.limit})`;
      descEl.textContent = `You have used all ${s.limit} plays for this 6-hour window. Resets in ${formatCountdown(s.reset_in_seconds)}.`;
      loginBtn.style.display = "none";
    } else {
      titleEl.textContent = `Guest Limit Reached (${s.used}/${s.limit})`;
      descEl.textContent = `You have played ${s.used}/${s.limit} guest videos. Resets in ${formatCountdown(s.reset_in_seconds)}.`;
      loginBtn.style.display = "inline-block";
    }
    document.getElementById("quotaLimitPopup").classList.add("open");
  }

  function renderGuestCard() {
    const wrap = document.getElementById("guestQuotaCardWrap");
    if (!wrap) return;
    if (isLoggedIn() || state.role === "user") {
      wrap.innerHTML = "";
      return;
    }
    wrap.innerHTML = `
      <div class="guest-quota-card">
        <div class="guest-quota-top">
          <div class="guest-quota-icon">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
            </svg>
          </div>
          <div class="guest-quota-info">
            <h4>Guest Limit: ${state.used}/${state.limit} plays</h4>
            <p id="guestQuotaCountdown">${state.used > 0 && state.reset_in_seconds > 0 ? state.remaining + " left • Resets in " + formatCountdown(state.reset_in_seconds) : state.remaining + " plays remaining"}</p>
          </div>
        </div>
        <div class="guest-quota-actions">
          <button type="button" class="guest-login-cta" id="guestCardLoginBtn">Login for More Plays</button>
        </div>
      </div>
    `;
    const btn = document.getElementById("guestCardLoginBtn");
    if (btn) btn.addEventListener("click", openLoginModal);
  }

  async function refreshStatus() {
    try {
      const r = await fetch("/api/quota/status?_t=" + Date.now(), {
        cache: "no-store",
        headers: authHeaders()
      });
      const data = await r.json();
      if (data && data.ok) {
        state = data;
        saveCachedState(state);
        renderGuestCard();
      }
    } catch {}
    return state;
  }

  async function canPlay() {
    const s = await refreshStatus();
    if (s.exceeded) {
      // Ads on hon to block nahi karte: /create par ad dikhaya jayega (har play se pehle)
      if (s.ads_enabled) return true;
      showLimitPopup(s);
      return false;
    }
    return true;
  }

  // Live countdown ticker every second
  setInterval(() => {
    if (state.used > 0 && state.reset_in_seconds > 0) {
      state.reset_in_seconds -= 1;
      const el = document.getElementById("guestQuotaCountdown");
      if (el) el.textContent = `${state.remaining} left • Resets in ${formatCountdown(state.reset_in_seconds)}`;
      if (state.reset_in_seconds === 0) refreshStatus();
    }
  }, 1000);

  window.YTPQuota = {
    getDeviceId,
    authHeaders,
    refreshStatus,
    canPlay,
    showLimitPopup,
    getState: () => state
  };

  window.addEventListener("pageshow", () => { refreshStatus(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshStatus(); });

  document.addEventListener("DOMContentLoaded", () => {
    renderGuestCard();
    refreshStatus();
    if (new URLSearchParams(location.search).get("login") === "1") {
      openLoginModal();
    }
  });
})();
