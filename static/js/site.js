    const moreBtn = document.getElementById("moreMenuBtn");
    const closeBtn = document.getElementById("drawerCloseBtn");
    const sideDrawer = document.getElementById("sideDrawer");
    const backdrop = document.getElementById("drawerBackdrop");

    moreBtn.addEventListener("click", () => { sideDrawer.classList.add("open"); backdrop.classList.add("open"); });
    function closeDrawer() { sideDrawer.classList.remove("open"); backdrop.classList.remove("open"); }
    closeBtn.addEventListener("click", closeDrawer);
    backdrop.addEventListener("click", closeDrawer);
    
(function () {
  const btn = document.getElementById("homeBookmarkBtn");
  const icon = document.getElementById("homeBookmarkIcon");
  const video = document.getElementById("videoPlayer");
  const urlInput = document.getElementById("videoUrl");
  if (!btn || !icon || !video) return;

  let currentSurl = "";
  let savedSet = new Set();

  function getTok() {
    return localStorage.getItem("ytp_auth_token") || "";
  }

  function extractSurl() {
    if (currentSurl) return currentSurl;
    const raw = (urlInput && urlInput.value) || "";
    const m = String(raw).match(/\/s\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    const q = new URLSearchParams(location.search).get("v");
    return q ? q.trim() : "";
  }

  function paintIcon(isSaved) {
    if (isSaved) {
      icon.setAttribute("fill", "#a855f7");
      icon.setAttribute("stroke", "#a855f7");
      btn.style.borderColor = "rgba(168, 85, 247, 0.55)";
      btn.style.background = "rgba(168, 85, 247, 0.16)";
    } else {
      icon.setAttribute("fill", "none");
      icon.setAttribute("stroke", "currentColor");
      btn.style.borderColor = "rgba(148, 163, 184, 0.28)";
      btn.style.background = "rgba(148, 163, 184, 0.1)";
    }
  }

  function showIfReady() {
    const tok = getTok();
    const surl = extractSurl();
    if (!tok || !surl) {
      btn.style.display = "none";
      return;
    }
    currentSurl = surl;
    btn.style.display = "inline-flex";
    paintIcon(savedSet.has(surl));
  }

  async function syncSavedIds() {
    const tok = getTok();
    if (!tok) {
      btn.style.display = "none";
      return;
    }
    try {
      const r = await fetch("/api/bookmarks/ids", { headers: { Authorization: "Bearer " + tok } });
      const d = await r.json();
      if (d && d.ok) savedSet = new Set(d.surls || []);
      showIfReady();
    } catch (_) {}
  }

  // Capture surl directly from /create API response as well
  const _origFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const res = await _origFetch(input, init);
    try {
      const u = typeof input === "string" ? input : (input && input.url) || "";
      if (u.includes("/create") && res.ok) {
        res.clone().json().then((d) => {
          if (d && d.surl) {
            currentSurl = String(d.surl).trim();
            showIfReady();
          }
        }).catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  video.addEventListener("playing", showIfReady);
  video.addEventListener("loadedmetadata", showIfReady);
  video.addEventListener("timeupdate", () => { if (btn.style.display !== "inline-flex") showIfReady(); });

  btn.addEventListener("click", async () => {
    const tok = getTok();
    const surl = extractSurl();
    if (!tok || !surl) return;
    btn.disabled = true;
    try {
      const r = await fetch("/api/bookmarks/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
        body: JSON.stringify({ surl })
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d && d.ok) {
        if (d.bookmarked) savedSet.add(surl);
        else savedSet.delete(surl);
        paintIcon(d.bookmarked);
      } else {
        alert(d.error || "Could not update bookmark. Please try again.");
      }
    } catch (_) {
      alert("Network error. Could not update bookmark.");
    }
    btn.disabled = false;
  });

  syncSavedIds();
  window.addEventListener("storage", syncSavedIds);
})();
  document.querySelectorAll("#ytpFaqList .ytp-faq-arrow").forEach((arrowBtn) => {
    arrowBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = arrowBtn.closest(".ytp-faq-item");
      const isOpen = item.classList.toggle("open");
      arrowBtn.setAttribute("aria-expanded", String(isOpen));
    });
  });
  const ckBtn = document.getElementById("ytpCookiePrefBtn");
  const ckNote = document.getElementById("ytpCookieNote");
  if (ckBtn && ckNote) {
    ckBtn.addEventListener("click", () => {
      ckNote.style.display = ckNote.style.display === "block" ? "none" : "block";
    });
  }
    (function () {
      const notice = document.getElementById("rewardAuthNotice");
      if (!notice) return;

      const warnIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
      const checkIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`;

      function setTextSafe(container, prefix, boldName, suffix) {
        container.textContent = "";
        container.appendChild(document.createTextNode(prefix));
        const b = document.createElement("strong");
        b.textContent = boldName;
        container.appendChild(b);
        container.appendChild(document.createTextNode(suffix));
      }

      function updateRewardNotice(user) {
        if (user && user.username) {
          notice.className = "reward-auth-notice is-logged-in";
          notice.innerHTML = checkIcon + "<span></span>";
          setTextSafe(notice.querySelector("span"), "Welcome, ", user.username, "! Your coins are saved.");
        } else {
          notice.className = "reward-auth-notice is-guest";
          notice.innerHTML = warnIcon + "<span>Log in to save your coins permanently.</span>";
        }
      }

      let initialUser = null;
      try {
        const raw = localStorage.getItem("ytp_auth_user");
        if (raw) initialUser = JSON.parse(raw);
      } catch {}
      updateRewardNotice(initialUser);

      window.addEventListener("ytp:auth-change", (e) => {
        updateRewardNotice(e.detail ? e.detail.user : null);
      });
    })();
    
