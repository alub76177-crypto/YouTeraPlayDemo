(() => {
  const TOKEN_KEY = "ytp_auth_token";
  const PLAN_DETAILS = {
    starter_24h: {
      duration: "24 HOURS",
      title: "Starter Pass",
      cost: 100,
      popular: false,
      features: ["Ad-Free for 24 Hours", "Unlimited Video Plays", "Up to 480p Quality"]
    },
    weekly_7d: {
      duration: "7 DAYS",
      title: "Weekly Pro",
      cost: 600,
      popular: true,
      features: ["Zero Ads for 7 Days", "Unlimited Video Plays", "Full HD (up to 1080p)", "In-Browser Downloads (360p–1080p)"]
    },
    monthly_30d: {
      duration: "30 DAYS",
      title: "Monthly VIP",
      cost: 2300,
      popular: false,
      features: ["30 Days Ad-Free", "Unlimited Video Plays", "Full HD (up to 1080p)", "In-Browser Downloads (360p–1080p)"]
    },
    ultra_90d: {
      duration: "90 DAYS",
      title: "Ultra Pass",
      cost: 6500,
      popular: false,
      features: ["90 Days Ad-Free", "Unlimited Video Plays", "Full HD (up to 1080p)", "In-Browser Downloads (360p–1080p)"]
    }
  };

  let rewardState = {
    loggedIn: false,
    coins: 0,
    activeDay: 1,
    collectedDays: [],
    canClaim: false,
    nextClaimInSeconds: 0,
    tier: "free",
    premiumPlan: null,
    premiumUntil: null,
    allAccessUntil: null,
    starterUntil: null
  };
  let busy = false;
  let selectedPlanKey = "";
  let expiryTimerId = null;

  function getToken() {
    try {
      return localStorage.getItem(TOKEN_KEY) || "";
    } catch {
      return "";
    }
  }

  function authHeaders() {
    const t = getToken();
    return t
      ? { Authorization: "Bearer " + t, "Content-Type": "application/json" }
      : { "Content-Type": "application/json" };
  }

  function showToast(msg, isError = false) {
    let el = document.getElementById("ytpRewardToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "ytpRewardToast";
      el.style.cssText = [
        "position:fixed",
        "top:68px",
        "left:50%",
        "transform:translateX(-50%)",
        "z-index:2500",
        "max-width:90vw",
        "padding:10px 16px",
        "border-radius:12px",
        "font-size:0.86rem",
        "font-weight:700",
        "text-align:center",
        "box-shadow:0 12px 28px rgba(0,0,0,0.45)",
        "transition:opacity 0.22s ease"
      ].join(";");
      document.body.appendChild(el);
    }
    el.style.background = isError ? "#991b1b" : "#065f46";
    el.style.border = isError ? "1px solid #f87171" : "1px solid #34d399";
    el.style.color = "#ffffff";
    el.textContent = msg;
    el.style.opacity = "1";
    clearTimeout(el._timer);
    el._timer = setTimeout(() => {
      el.style.opacity = "0";
    }, 3000);
  }

  function promptLoginFirst(customMsg) {
    showToast(customMsg || "Please login first!", true);
    const openBtn = document.getElementById("openAuthModalBtn");
    const backdrop = document.getElementById("authModalBackdrop");
    if (openBtn) {
      openBtn.click();
    } else if (backdrop) {
      backdrop.classList.add("open");
    }
  }

  function pad2(n) {
    return String(Math.max(0, Math.floor(n))).padStart(2, "0");
  }

  function applyPremiumAvatarBadge(isActive) {
    const wrap = document.getElementById("headerAvatarWrap");
    const btn = document.getElementById("headerAvatarBtn");
    if (wrap) wrap.classList.toggle("has-crown", Boolean(isActive));
    if (btn) btn.classList.toggle("is-premium-avatar", Boolean(isActive));
    if (typeof window.YTPSetPremiumStatus === "function") {
      window.YTPSetPremiumStatus(isActive ? rewardState.premiumPlan : null, isActive ? rewardState.premiumUntil : null);
    }
  }

  let lastTransitionSyncMs = 0;

  function formatQueuedDuration(ms) {
    const totalMin = Math.max(1, Math.round(ms / 60000));
    const days = Math.floor(totalMin / 1440);
    const hrs = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days === 1 && hrs === 0 && mins === 0) return "24H";
    const parts = [];
    if (days > 0) parts.push(days + "D");
    if (hrs > 0) parts.push(pad2(hrs) + "H");
    if (mins > 0) parts.push(pad2(mins) + "M");
    return parts.join(" : ") || "1M";
  }

  function updateExpiryDisplay() {
    const box = document.getElementById("rewardExpiryBox");
    const labelEl = document.getElementById("rewardExpiryLabel");
    const valEl = document.getElementById("rewardExpiryValue");
    const nextBar = document.getElementById("rewardNextPlanBar");
    const nextText = document.getElementById("rewardNextPlanText");
    if (!box || !labelEl || !valEl) return;

    if (!rewardState.loggedIn) {
      box.classList.remove("is-visible");
      if (nextBar) nextBar.hidden = true;
      applyPremiumAvatarBadge(false);
      return;
    }

    const now = Date.now();
    const allAccessMs = rewardState.allAccessUntil ? new Date(rewardState.allAccessUntil).getTime() : 0;
    const starterMs = rewardState.starterUntil ? new Date(rewardState.starterUntil).getTime() : 0;
    const legacyMs = rewardState.premiumUntil ? new Date(rewardState.premiumUntil).getTime() : 0;

    let activeUntilMs = 0;
    let activePlanName = rewardState.premiumPlan || "current plan";
    let queuedDurationMs = 0;

    if (allAccessMs > now) {
      activeUntilMs = allAccessMs;
      activePlanName = rewardState.premiumPlan && rewardState.premiumPlan !== "Starter Pass"
        ? rewardState.premiumPlan
        : "current plan";
      if (starterMs > allAccessMs) {
        queuedDurationMs = starterMs - allAccessMs;
      }
    } else if (starterMs > now) {
      activeUntilMs = starterMs;
      activePlanName = "Starter Pass";
      if (rewardState.tier === "all_access" && allAccessMs > 0 && lastTransitionSyncMs !== allAccessMs) {
        lastTransitionSyncMs = allAccessMs;
        syncRewardState();
      }
    } else if (!allAccessMs && !starterMs && legacyMs > now) {
      activeUntilMs = legacyMs;
    }

    const diffMs = activeUntilMs - now;

    if (!activeUntilMs || diffMs <= 0) {
      box.classList.remove("is-visible");
      if (nextBar) nextBar.hidden = true;
      applyPremiumAvatarBadge(false);
      return;
    }

    box.classList.add("is-visible");
    applyPremiumAvatarBadge(true);

    if (nextBar && nextText) {
      if (queuedDurationMs > 0) {
        nextText.textContent =
          "Starter Pass (" + formatQueuedDuration(queuedDurationMs) + ") · Starts after " + activePlanName + " ends";
        nextBar.hidden = false;
      } else {
        nextBar.hidden = true;
      }
    }

    const totalSec = Math.floor(diffMs / 1000);
    const twentyFourHoursSec = 24 * 3600;

    if (totalSec <= twentyFourHoursSec) {
      const hrs = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      labelEl.textContent = "Expired After";
      valEl.textContent = pad2(hrs) + " : " + pad2(mins) + " : " + pad2(secs);
    } else {
      const days = Math.floor(totalSec / 86400);
      const hrs = Math.floor((totalSec % 86400) / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      labelEl.textContent = "Expires In";
      valEl.textContent = days + "D : " + pad2(hrs) + "H : " + pad2(mins) + "M";
    }
  }

  let nextClaimAtMs = 0;
  let lastClaimSyncTargetMs = 0;
  let lastClaimSyncAttemptMs = 0;
  let claimCheckInFlight = false;
  let claimVisibilityBound = false;

  function setClaimCooldown(seconds) {
    const secs = Number(seconds || 0);
    if (secs > 0) {
      nextClaimAtMs = Date.now() + secs * 1000;
      rewardState.nextClaimInSeconds = secs;
    } else {
      nextClaimAtMs = 0;
      rewardState.nextClaimInSeconds = 0;
    }
  }

  function getRemainingClaimSeconds() {
    if (!rewardState.loggedIn || rewardState.canClaim) return 0;
    if (nextClaimAtMs <= 0) return Math.max(0, Number(rewardState.nextClaimInSeconds || 0));
    return Math.max(0, Math.ceil((nextClaimAtMs - Date.now()) / 1000));
  }

  function updateClaimCooldownState() {
    if (!rewardState.loggedIn || rewardState.canClaim || nextClaimAtMs <= 0) return;
    const remSec = Math.max(0, Math.ceil((nextClaimAtMs - Date.now()) / 1000));
    rewardState.nextClaimInSeconds = remSec;

    if (remSec === 0 && !claimCheckInFlight) {
      const now = Date.now();
      if (now - lastClaimSyncAttemptMs < 5000) return;
      if (lastClaimSyncTargetMs === nextClaimAtMs && now - lastClaimSyncAttemptMs < 30000) return;
      lastClaimSyncTargetMs = nextClaimAtMs;
      lastClaimSyncAttemptMs = now;
      claimCheckInFlight = true;
      syncRewardState().finally(() => {
        claimCheckInFlight = false;
      });
    }
  }

  function startExpiryTicker() {
    if (expiryTimerId) clearInterval(expiryTimerId);
    updateExpiryDisplay();
    updateClaimCooldownState();
    expiryTimerId = setInterval(() => {
      updateExpiryDisplay();
      updateClaimCooldownState();
    }, 1000);
    if (!claimVisibilityBound) {
      claimVisibilityBound = true;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && rewardState.loggedIn) {
          updateClaimCooldownState();
          if (rewardState.canClaim && !claimCheckInFlight) {
            const now = Date.now();
            if (now - lastClaimSyncAttemptMs >= 15000) {
              lastClaimSyncAttemptMs = now;
              claimCheckInFlight = true;
              syncRewardState().finally(() => {
                claimCheckInFlight = false;
              });
            }
          }
        }
      });
    }
  }

  function playCrownToAvatarAnimation() {
    const avatarBtn = document.getElementById("headerAvatarBtn");
    const stage = document.createElement("div");
    stage.className = "flying-crown-stage";

    const crown = document.createElement("div");
    crown.className = "flying-crown-el";
    crown.innerHTML = `
      <svg viewBox="0 0 64 48" width="100%" height="100%" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="flyCrownG" x1="0" y1="0" x2="64" y2="48" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#FEF9C3"/>
            <stop offset="45%" stop-color="#FBBF24"/>
            <stop offset="100%" stop-color="#D97706"/>
          </linearGradient>
        </defs>
        <path d="M6 38L2 12L19 24L32 6L45 24L62 12L58 38H6Z" fill="url(#flyCrownG)" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
        <rect x="6" y="40" width="52" height="5" rx="2.5" fill="url(#flyCrownG)"/>
        <circle cx="32" cy="5" r="3.2" fill="#FFFFFF"/>
        <circle cx="2" cy="11" r="2.6" fill="#FFFFFF"/>
        <circle cx="62" cy="11" r="2.6" fill="#FFFFFF"/>
      </svg>`;

    stage.appendChild(crown);
    document.body.appendChild(stage);

    // Step 1: Pop big & shiny in the center of screen
    requestAnimationFrame(() => {
      crown.style.opacity = "1";
      crown.style.transform = "translate(-50%, -50%) scale(1.15)";
    });

    // Step 2: Fly smoothly to top-right user avatar crown position
    setTimeout(() => {
      if (avatarBtn) {
        const rect = avatarBtn.getBoundingClientRect();
        const targetX = rect.left + rect.width / 2;
        const targetY = rect.top - 4;
        crown.style.left = targetX + "px";
        crown.style.top = targetY + "px";
        crown.style.transform = "translate(-50%, -50%) scale(0.22)";
      } else {
        crown.style.opacity = "0";
      }
    }, 520);

    // Step 3: Land on avatar and ignite golden ring
    setTimeout(() => {
      applyPremiumAvatarBadge(true);
      crown.style.opacity = "0";
    }, 1320);

    setTimeout(() => {
      stage.remove();
    }, 1600);
  }

  function renderUI() {
    const balEl = document.getElementById("userCoinBalance");
    if (balEl) {
      balEl.textContent = String(rewardState.loggedIn ? rewardState.coins : 0);
    }

    const boxes = document.querySelectorAll("#dailyCheckinStrip .checkin-day-box");
    boxes.forEach((box) => {
      const day = Number(box.dataset.day || 0);
      box.classList.remove("is-available", "is-collected");

      if (!rewardState.loggedIn) {
        if (day === 1) box.classList.add("is-available");
        return;
      }

      if (rewardState.collectedDays && rewardState.collectedDays.includes(day)) {
        box.classList.add("is-collected");
      } else if (day === rewardState.activeDay && rewardState.canClaim) {
        box.classList.add("is-available");
      }
    });

    updateExpiryDisplay();
  }

  async function syncRewardState() {
    try {
      const res = await fetch("/api/rewards/state", {
        headers: authHeaders(),
        cache: "no-store"
      });
      const data = await res.json();
      if (data && data.ok) {
        rewardState = data;
        setClaimCooldown(data.loggedIn && !data.canClaim ? data.nextClaimInSeconds : 0);
        renderUI();
      }
    } catch {
      renderUI();
    }
  }

  function openPlanModal(planKey) {
    const plan = PLAN_DETAILS[planKey];
    if (!plan) return;
    selectedPlanKey = planKey;

    const backdrop = document.getElementById("planConfirmBackdrop");
    const card = document.getElementById("planModalCard");
    const durEl = document.getElementById("planModalDuration");
    const titleEl = document.getElementById("planModalTitle");
    const costEl = document.getElementById("planModalCost");
    const listEl = document.getElementById("planModalFeatures");
    const noteEl = document.getElementById("planModalNote");
    const confirmBtn = document.getElementById("planModalConfirmBtn");

    if (card) card.classList.toggle("is-popular", Boolean(plan.popular));
    if (durEl) durEl.textContent = plan.duration;
    if (titleEl) titleEl.textContent = plan.title;
    if (costEl) costEl.textContent = plan.cost.toLocaleString("en-US");
    if (listEl) {
      listEl.innerHTML = plan.features
        .map((f) => `<li><span class="plan-check">&#10003;</span><span>${f}</span></li>`)
        .join("");
    }
    if (noteEl) {
      const nowMs = Date.now();
      const hasAllAccess = rewardState.allAccessUntil && new Date(rewardState.allAccessUntil).getTime() > nowMs;
      const hasActive = hasAllAccess || (rewardState.premiumUntil && new Date(rewardState.premiumUntil).getTime() > nowMs);
      if (planKey === "starter_24h" && hasAllAccess) {
        noteEl.textContent = "You have an active All-Access pass — Starter Pass will be queued as your Next Plan and start after it ends.";
      } else {
        noteEl.textContent = hasActive
          ? "You already have an active pass — this duration will be added to your current timer."
          : "Your pass activates immediately after clicking Redeem.";
      }
    }
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Redeem";
    }
    if (backdrop) backdrop.classList.add("open");
  }

  function closePlanModal() {
    const backdrop = document.getElementById("planConfirmBackdrop");
    if (backdrop) backdrop.classList.remove("open");
    selectedPlanKey = "";
  }

  async function handleCheckinClick(e) {
    const box = e.target.closest(".checkin-day-box");
    if (!box) return;

    if (!getToken() || !rewardState.loggedIn) {
      promptLoginFirst("Login first to claim daily coins!");
      return;
    }

    const clickedDay = Number(box.dataset.day || 0);
    if (rewardState.collectedDays && rewardState.collectedDays.includes(clickedDay)) {
      showToast("Day " + clickedDay + " already collected!", true);
      return;
    }

    if (!rewardState.canClaim) {
      if (clickedDay !== rewardState.activeDay) {
        return;
      }
      let remSec = getRemainingClaimSeconds();
      if (remSec <= 0) {
        await syncRewardState();
        if (rewardState.canClaim && clickedDay === rewardState.activeDay) {
          return handleCheckinClick(e);
        }
        remSec = getRemainingClaimSeconds();
        if (remSec <= 0) return;
      }
      const totalMins = Math.ceil(remSec / 60);
      const hrs = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      showToast(hrs + "h " + mins + "m left", true);
      return;
    }

    if (clickedDay !== rewardState.activeDay) {
      showToast("Claim Day " + rewardState.activeDay + " first!", true);
      return;
    }

    if (busy) return;
    busy = true;
    try {
      const res = await fetch("/api/rewards/checkin", {
        method: "POST",
        headers: authHeaders()
      });
      const data = await res.json();
      if (res.status === 401 || data.requireLogin) {
        promptLoginFirst("Login first to claim daily coins!");
        return;
      }
      if (!data.ok) {
        showToast(data.error || "Unable to claim reward", true);
        return;
      }
      rewardState = {
        ...rewardState,
        loggedIn: true,
        coins: data.coins,
        activeDay: data.activeDay,
        collectedDays: data.collectedDays,
        canClaim: data.canClaim,
        nextClaimInSeconds: data.nextClaimInSeconds
      };
      setClaimCooldown(data.canClaim ? 0 : data.nextClaimInSeconds);
      renderUI();
      showToast("+" + data.addedCoins + " Coin(s) claimed! Next day unlocks in 23 hours.");
    } catch {
      showToast("Network error while claiming check-in", true);
    } finally {
      busy = false;
    }
  }

  function loadAdsScript() {
    if (window.YTPAds) return Promise.resolve();
    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = "/static/ads.js";
      s.onload = () => resolve();
      s.onerror = () => resolve();
      document.head.appendChild(s);
    });
  }

  // Ad dikhata hai aur server-verified coins laata hai. Ads off ho to coins nahi milte.
  async function watchAdForCoins() {
    await loadAdsScript();
    if (!window.YTPAds) return { ok: false, error: "Ads are not available right now. Please try again later." };
    return await window.YTPAds.run("coins");
  }

  async function handleWatchAdClick() {
    if (!getToken() || !rewardState.loggedIn) {
      promptLoginFirst("Login first to watch ads and earn coins!");
      return;
    }
    if (busy) return;
    busy = true;
    const btn = document.getElementById("watchRewardAdBtn");
    if (btn) btn.disabled = true;

    try {
      const data = await watchAdForCoins();
      const res = { status: data.status || 200 };
      if (res.status === 401 || data.requireLogin) {
        promptLoginFirst("Login first to watch ads and earn coins!");
        return;
      }
      if (!data.ok) {
        showToast(data.error || "Unable to add coins", true);
        return;
      }
      rewardState.coins = data.coins;
      renderUI();
      showToast("+" + (data.added_coins || 5) + " Coins added to Your Coins!");
    } catch {
      showToast("Network error while adding ad reward", true);
    } finally {
      busy = false;
      if (btn) btn.disabled = false;
    }
  }

  function handlePlanCardTap(e) {
    const cardOrBtn = e.target.closest("[data-plan]");
    if (!cardOrBtn) return;

    if (!getToken() || !rewardState.loggedIn) {
      promptLoginFirst("Login first to redeem premium plans!");
      return;
    }

    const planKey = cardOrBtn.dataset.plan || "";
    if (!PLAN_DETAILS[planKey]) return;
    openPlanModal(planKey);
  }

  async function confirmPlanRedeem() {
    if (!selectedPlanKey) return;
    if (!getToken() || !rewardState.loggedIn) {
      closePlanModal();
      promptLoginFirst("Login first to redeem premium plans!");
      return;
    }

    const plan = PLAN_DETAILS[selectedPlanKey];
    if (!plan) return;

    if (rewardState.coins < plan.cost) {
      showToast("Not enough coins! Need " + plan.cost + " coins (Available: " + rewardState.coins + ")", true);
      return;
    }

    if (busy) return;
    busy = true;
    const confirmBtn = document.getElementById("planModalConfirmBtn");
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Activating...";
    }

    try {
      const res = await fetch("/api/rewards/redeem", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ plan: selectedPlanKey })
      });
      const data = await res.json();
      if (res.status === 401 || data.requireLogin) {
        closePlanModal();
        promptLoginFirst("Login first to redeem premium plans!");
        return;
      }
      if (!data.ok) {
        showToast(data.error || "Redeem failed", true);
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = "Redeem";
        }
        return;
      }

      rewardState.coins = data.coins;
      rewardState.tier = data.tier || "free";
      rewardState.premiumPlan = data.premiumPlan || null;
      rewardState.premiumUntil = data.premiumUntil || null;
      rewardState.allAccessUntil = data.allAccessUntil || null;
      rewardState.starterUntil = data.starterUntil || null;
      closePlanModal();
      renderUI();
      playCrownToAvatarAnimation();
      const bought = data.redeemedPlan || plan.title || data.premiumPlan;
      showToast(data.queued ? bought + " queued after your current plan!" : bought + " activated!");
    } catch {
      showToast("Network error while redeeming plan", true);
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Redeem";
      }
    } finally {
      busy = false;
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    renderUI();
    startExpiryTicker();
    syncRewardState();

    const strip = document.getElementById("dailyCheckinStrip");
    if (strip) strip.addEventListener("click", handleCheckinClick);

    const watchBtn = document.getElementById("watchRewardAdBtn");
    if (watchBtn) watchBtn.addEventListener("click", handleWatchAdClick);

    const redeemSec = document.getElementById("redeemPremiumSection");
    if (redeemSec) redeemSec.addEventListener("click", handlePlanCardTap);

    const closeBtn = document.getElementById("planModalCloseBtn");
    if (closeBtn) closeBtn.addEventListener("click", closePlanModal);

    const backdrop = document.getElementById("planConfirmBackdrop");
    if (backdrop) {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closePlanModal();
      });
    }

    const confirmBtn = document.getElementById("planModalConfirmBtn");
    if (confirmBtn) confirmBtn.addEventListener("click", confirmPlanRedeem);

    const origFetch = window.fetch;
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        const url = typeof args[0] === "string" ? args[0] : (args[0]?.url || "");
        if (url.includes("/api/auth/login") || url.includes("/api/auth/signup") || url.includes("/api/auth/me")) {
          setTimeout(syncRewardState, 120);
        }
      } catch {}
      return response;
    };

    const logoutBtn = document.getElementById("logoutBtn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", () => {
        rewardState = {
          loggedIn: false,
          coins: 0,
          activeDay: 1,
          collectedDays: [],
          canClaim: false,
          nextClaimInSeconds: 0,
          tier: "free",
          premiumPlan: null,
          premiumUntil: null,
          allAccessUntil: null,
          starterUntil: null
        };
        setClaimCooldown(0);
        renderUI();
      });
    }
  });
})();
