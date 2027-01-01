(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = "ytp_admin_token";
  const LABEL = { active: "Active", normal: "Normal block", full: "Full block" };
  let token = sessionStorage.getItem(KEY) || "";
  let status = "all", offset = 0, seq = 0, timer;

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  function closeAllDialogs() {
    for (const id of ["banDialog", "poolDialog", "routingDialog", "confirmDialog"]) {
      const d = $(id);
      if (d && d.open) d.close();
    }
  }

  function askConfirm({ title, text, confirmText = "Confirm", danger = false }) {
    return new Promise((resolve) => {
      const dlg = $("confirmDialog");
      const okBtn = $("confirmOkBtn");
      const cancelBtn = $("confirmCancelBtn");
      $("confirmTitle").textContent = title;
      $("confirmText").textContent = text;
      okBtn.textContent = confirmText;
      okBtn.className = danger ? "danger" : "primary";

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        dlg.oncancel = null;
        dlg.onclose = null;
        if (dlg.open) dlg.close();
        resolve(val);
      };

      okBtn.onclick = () => done(true);
      cancelBtn.onclick = () => done(false);
      dlg.oncancel = (e) => { e.preventDefault(); done(false); };
      dlg.onclose = () => done(false);
      dlg.showModal();
    });
  }

  function showLogin(message = "") {
    token = "";
    seq++;
    sessionStorage.removeItem(KEY);
    $("dash").hidden = true;
    $("usersPage").hidden = true;
    $("userList").replaceChildren();
    $("poolPage").hidden = true;
    $("poolList").replaceChildren();
    closeAllDialogs();
    $("login").hidden = false;
    $("list").replaceChildren();
    $("loginError").textContent = message;
  }

  async function api(path, body) {
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (body) headers["Content-Type"] = "application/json";
    const r = await fetch("/api/admin/" + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && path !== "login") showLogin("Session expired. Please log in again.");
    if (!r.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  async function showDash() {
    try {
      const me = await api("me");
      $("who").textContent = me.username;
      $("login").hidden = true;
      route();
    } catch (e) {
      showLogin(e.message);
    }
  }

  function actions(surl, current) {
    const box = el("div", "actions");
    const add = (text, action, type, cls) => {
      const b = el("button", cls, text);
      b.type = "button";
      b.onclick = async () => {
        if (type === "full") {
          const ok = await askConfirm({
            title: "Apply full block?",
            text: "This video will not play on the home page either.",
            confirmText: "Full block",
            danger: true
          });
          if (!ok) return;
        }
        b.disabled = true;
        try {
          await api(action, { surl, type });
          await load();
          $("msg").textContent = type ? LABEL[type] + " applied" : "Unblocked successfully";
        } catch (e) {
          $("msg").textContent = e.message;
          b.disabled = false;
        }
      };
      box.append(b);
    };
    if (current !== "normal") add("Normal block", "block", "normal");
    if (current !== "full") add("Full block", "block", "full", "danger");
    if (current !== "active") add("Unblock", "unblock", undefined, "primary");
    return box;
  }

  // Report card: reporter details and Dismiss button
  function reportItem(r) {
    const state = r.is_blocked ? "full" : r.is_hidden ? "normal" : "active";
    const card = item(r, state, `${r.reports} report(s)`);
    const list = el("div", "reporters");
    for (const u of r.reporters) {
      const who = u.id ? `User ID: ${u.id} (${u.username})\n${u.email}` : "Legacy report (guest)";
      list.append(el("p", "", `${who}\n${u.reason || "No reason"}\n${new Date(u.at).toLocaleString("en-IN")}`));
    }
    const dismiss = el("button", "", "Dismiss");
    dismiss.type = "button";
    dismiss.onclick = async () => {
      const ok = await askConfirm({
        title: "Dismiss reports?",
        text: "Delete all reports for this video?",
        confirmText: "Dismiss",
        danger: true
      });
      if (!ok) return;
      dismiss.disabled = true;
      try {
        await api("reports/dismiss", { surl: r.surl });
        const count = $("reports").querySelector("b");
        count.textContent = Math.max(0, Number(count.textContent) - 1);
        await load();
      } catch (e) {
        $("msg").textContent = e.message;
        dismiss.disabled = false;
      }
    };
    const box = card.querySelector(".actions");
    box.before(list);
    box.append(dismiss);
    return card;
  }

  function item(v, state, meta) {
    const card = el("article", "item");
    const img = el(v.thumbnail_url ? "img" : "div", "thumb");
    if (v.thumbnail_url) {
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.src = v.thumbnail_url;
    }
    const info = el("div");
    info.append(el("h3", "", v.title || v.surl), el("p", "meta", meta), el("span", "badge " + state, LABEL[state]));
    card.append(img, info, actions(v.surl, state));
    return card;
  }

  async function load(more) {
    const mine = ++seq;
    const reports = $("reports").getAttribute("aria-pressed") === "true";
    const q = $("search").value.trim();
    if (!more) offset = 0;
    $("msg").textContent = "Loading...";
    try {
      const data = await api(reports ? "reports" : "videos?" + new URLSearchParams({ status, q, offset }));
      if (mine !== seq) return;
      const cards = reports
        ? data.reports.map(reportItem)
        : data.videos.map((v) => item(v, v.status, `${v.views} views, ${Number(v.size_mb)} MB, ${v.surl}`));
      if (more) $("list").append(...cards);
      else $("list").replaceChildren(...cards);
      offset += cards.length;
      $("more").hidden = reports || !data.has_more;
      $("msg").textContent = $("list").children.length ? "" : reports ? "No reports found." : "No videos found.";
      if (data.counts) {
        for (const b of $("stats").children) b.querySelector("b").textContent = data.counts[b.dataset.status || b.id];
      }
      // Option to pre-block a link that has not been indexed yet
      if (!reports && !cards.length && !more && status === "all" && /^https?:\/\//i.test(q)) {
        const card = el("article", "item");
        const info = el("div");
        info.append(el("h3", "", "Pre-block this link"), el("p", "meta", q));
        card.append(el("div", "thumb"), info, actions(q, "active"));
        $("list").append(card);
      }
    } catch (e) {
      if (mine === seq) $("msg").textContent = e.message;
    }
  }

  $("loginForm").onsubmit = async (e) => {
    e.preventDefault();
    $("loginBtn").disabled = true;
    $("loginError").textContent = "";
    try {
      const data = await api("login", { username: $("username").value.trim(), password: $("password").value });
      token = data.token;
      sessionStorage.setItem(KEY, token);
      $("password").value = "";
      await showDash();
    } catch (err) {
      $("loginError").textContent = err.message;
    }
    $("loginBtn").disabled = false;
  };

  $("logout").onclick = async () => {
    try { await api("logout", {}); } catch (_) {}
    showLogin();
  };

  function setView(next, reports) {
    status = next;
    $("reports").setAttribute("aria-pressed", String(reports));
    for (const b of $("stats").children) b.classList.toggle("on", !reports && b.dataset.status === next);
    load();
  }
  $("stats").onclick = (e) => {
    const b = e.target.closest("button");
    if (b && b.dataset.status) setView(b.dataset.status, false);
  };
  $("reports").onclick = () => setView("all", $("reports").getAttribute("aria-pressed") !== "true");
  $("search").oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => setView(status, false), 400);
  };
  $("more").onclick = () => load(true);

  // ---- Users page (#users) ----
  let filter = "all", uOffset = 0, uSeq = 0, uTimer, banId;

  function openBan(u, permanent) {
    banId = u.id;
    $("banTitle").textContent = u.username + (permanent ? " — apply permanent ban?" : " — select temporary ban duration:");
    $("banReason").value = "";
    $("hours").hidden = permanent;
    $("banPermanent").hidden = !permanent;
    $("banDialog").showModal();
  }

  function ban(body, done) {
    const reason = $("banReason").value.trim();
    $("banDialog").close();
    userAction("ban", { id: banId, reason, ...body }, done);
  }

  function route() {
    if (!token) return;
    const users = location.hash === "#users";
    const pools = location.hash === "#pools" || location.hash === "#cookies";
    $("dash").hidden = users || pools;
    $("usersPage").hidden = !users;
    $("poolPage").hidden = !pools;
    closeAllDialogs();
    if (users) loadPoolsOrUsers("users");
    else if (pools) loadPoolsOrUsers("pools");
    else load();
  }

  function loadPoolsOrUsers(target) {
    if (target === "users") loadUsers();
    else loadPools();
  }

  async function userAction(action, body, done) {
    try {
      await api("users/" + action, body);
      await loadUsers();
      $("umsg").textContent = done;
    } catch (e) {
      $("umsg").textContent = e.message;
    }
  }

  function userCard(u) {
    const card = el("article", "item user");
    const state = u.permanent ? "full" : u.until ? "normal" : "active";
    const label = u.permanent ? "Permanent ban" : u.until
      ? "Banned until " + new Date(u.until).toLocaleString("en-IN") : "Active";
    const box = el("div", "actions");
    const add = (text, cls, fn) => {
      const b = el("button", cls, text);
      b.onclick = fn;
      box.append(b);
    };
    if (!u.permanent) {
      add("Permanent ban", "danger", () => openBan(u, true));
    }
    if (state === "active") {
      add("Temporary ban", "", () => openBan(u, false));
    } else {
      add("Unban", "primary", () => userAction("unban", { id: u.id }, "User unbanned"));
    }
    card.append(el("h3", "", u.username), el("p", "meta", u.email), el("span", "badge " + state, label));
    if (u.reason) card.append(el("p", "meta", "Reason: " + u.reason));
    card.append(box);
    return card;
  }

  async function loadUsers(more) {
    const mine = ++uSeq;
    if (!more) uOffset = 0;
    $("umsg").textContent = "Loading...";
    try {
      const q = $("userSearch").value.trim();
      const data = await api("users?" + new URLSearchParams({ filter, q, offset: uOffset }));
      if (mine !== uSeq) return;
      const cards = data.users.map(userCard);
      if (more) $("userList").append(...cards);
      else $("userList").replaceChildren(...cards);
      uOffset += cards.length;
      $("userMore").hidden = !data.has_more;
      $("umsg").textContent = $("userList").children.length ? "" : "No users found.";
      for (const b of $("banStats").children) b.querySelector("b").textContent = data.counts[b.dataset.filter];
    } catch (e) {
      if (mine === uSeq) $("umsg").textContent = e.message;
    }
  }

  $("users").onclick = () => { location.hash = "users"; };
  $("back").onclick = () => { location.hash = ""; };
  window.addEventListener("hashchange", route);
  $("banStats").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    filter = filter === b.dataset.filter ? "all" : b.dataset.filter; // toggle off to show all users
    for (const x of $("banStats").children) x.classList.toggle("on", x.dataset.filter === filter);
    loadUsers();
  };
  $("userSearch").oninput = () => {
    clearTimeout(uTimer);
    uTimer = setTimeout(() => loadUsers(), 400);
  };
  $("userMore").onclick = () => loadUsers(true);
  $("banCancel").onclick = () => $("banDialog").close();
  $("hours").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    ban({ type: "temporary", hours: Number(b.value) }, "User banned for " + b.value + " hours");
  };
  $("banPermanent").onclick = () => ban({ type: "permanent" }, "User permanently banned");

  // ---- TeraBox Cookies page (#pools) ----
  let activePool = "premium";
  let poolData = null;
  let editItem = null;
  let dialogPool = "premium";
  let selectedRoutingMode = "premium_first";
  const POOL_STATUS_LABEL = { alive: "ALIVE", cooldown: "COOLDOWN", dead: "DEAD", unknown: "UNCHECKED", disabled: "DISABLED" };
  const ROUTING_LABELS = {
    premium_first: "Premium first, Normal backup",
    normal_first: "Normal first, Premium backup",
    premium_only: "Premium only",
    normal_only: "Normal only"
  };

  function fmtTime(iso) {
    if (!iso) return "-";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("en-IN");
  }

  function syncRoutingLabel() {
    $("routingPickLabel").textContent = ROUTING_LABELS[selectedRoutingMode] || ROUTING_LABELS.premium_first;
  }

  function syncDialogPoolPicker(locked) {
    for (const b of $("poolTypePicker").children) {
      b.classList.toggle("on", b.dataset.pool === dialogPool);
      b.disabled = Boolean(locked);
    }
  }

  function openPoolDialog(item) {
    editItem = item || null;
    dialogPool = item ? item.pool : activePool;
    $("poolDialogTitle").textContent = item ? "Change / Edit Cookie" : "Add Cookie";
    syncDialogPoolPicker(Boolean(item));
    $("poolLabelInput").value = item ? item.label : "";
    $("poolValueInput").value = "";
    $("poolValueInput").required = !item;
    $("poolValueHint").textContent = item
      ? "Current: " + item.preview + " (Paste a new cookie, or leave blank to update label only)"
      : "Paste the full cookie string (must include ndus=...)";
    $("poolDialog").showModal();
  }

  function renderPoolCard(c) {
    const card = el("article", "item pool-card");
    const top = el("div", "pool-card-top");
    top.append(el("h3", "", c.label), el("span", "badge " + c.status, POOL_STATUS_LABEL[c.status] || c.status));

    const keyStr = c.keys && c.keys.length ? " | Keys: " + c.keys.join(", ") : "";
    const meta1 = el("p", "meta", c.preview + keyStr);
    const meta2 = el("p", "meta", "Fails: " + c.fail_count + " | Last OK: " + fmtTime(c.last_ok_at) + " | Checked: " + fmtTime(c.last_checked_at));
    card.append(top, meta1, meta2);

    if (c.cooldown_until) {
      card.append(el("p", "meta", "Cooldown till: " + fmtTime(c.cooldown_until)));
    }
    if (c.last_error || c.last_errno) {
      const errLine = [c.last_errno ? "errno: " + c.last_errno : "", c.last_error].filter(Boolean).join(" — ");
      card.append(el("p", "meta", "Last error: " + errLine));
    }

    const box = el("div", "actions");
    const addBtn = (text, cls, fn) => {
      const b = el("button", cls, text);
      b.type = "button";
      b.onclick = fn;
      box.append(b);
      return b;
    };

    addBtn("Check", "", async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      $("cmsg").textContent = "Checking " + c.label + "...";
      try {
        const res = await api("cookies/check", { pool: c.pool, id: c.id });
        poolData = res;
        renderPools();
        const updated = res.checked && res.checked[0];
        $("cmsg").textContent = updated ? updated.label + " -> " + (POOL_STATUS_LABEL[updated.status] || updated.status) : "Check complete";
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    addBtn("Change / Edit", "", () => openPoolDialog(c));

    addBtn(c.enabled ? "Disable" : "Enable", c.enabled ? "" : "primary", async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      try {
        await api("cookies/update", { pool: c.pool, id: c.id, enabled: !c.enabled });
        await loadPools(c.enabled ? "Cookie disabled" : "Cookie enabled");
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    addBtn("Delete", "danger", async (ev) => {
      const ok = await askConfirm({
        title: "Delete cookie?",
        text: "Permanently delete " + c.label + "?",
        confirmText: "Delete",
        danger: true
      });
      if (!ok) return;
      const b = ev.currentTarget;
      b.disabled = true;
      try {
        await api("cookies/delete", { pool: c.pool, id: c.id });
        await loadPools("Cookie deleted");
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    card.append(box);
    return card;
  }

  function renderPools() {
    if (!poolData) return;
    const ps = poolData.summary.premium;
    const ns = poolData.summary.normal;
    $("premAliveCount").textContent = ps.alive + "/" + ps.total;
    $("normAliveCount").textContent = ns.alive + "/" + ns.total;
    for (const b of $("poolTabs").children) {
      b.classList.toggle("on", b.dataset.pool === activePool);
    }
    selectedRoutingMode = poolData.settings.routing_mode || "premium_first";
    syncRoutingLabel();
    $("poolTestUrl").value = poolData.settings.test_share_url || "";
    $("envFallbackInfo").textContent = poolData.envFallback && poolData.envFallback.configured
      ? ".env fallback: Ready (" + poolData.envFallback.preview + ")"
      : ".env fallback: Not set";

    const curSummary = activePool === "premium" ? ps : ns;
    const pills = [
      el("span", "pool-pill ok", "Alive: " + curSummary.alive),
      el("span", "pool-pill warn", "Cooldown: " + curSummary.cooldown),
      el("span", "pool-pill bad", "Dead: " + curSummary.dead),
      el("span", "pool-pill", "Unchecked: " + curSummary.unknown),
      el("span", "pool-pill", "Disabled: " + curSummary.disabled)
    ];
    $("poolSummary").replaceChildren(...pills);

    const items = poolData[activePool] || [];
    $("poolList").replaceChildren(...items.map(renderPoolCard));
    if (!items.length) {
      $("cmsg").textContent = (activePool === "premium" ? "Premium" : "Normal") + " pool has no cookies yet.";
    }
  }

  async function loadPools(doneMsg = "") {
    $("cmsg").textContent = "Loading...";
    try {
      poolData = await api("cookies");
      $("cmsg").textContent = doneMsg;
      renderPools();
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
  }

  $("poolBtn").onclick = () => { location.hash = "pools"; };
  $("poolBack").onclick = () => { location.hash = ""; };
  $("poolTabs").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || !b.dataset.pool) return;
    activePool = b.dataset.pool;
    $("cmsg").textContent = "";
    renderPools();
  };
  $("routingPickBtn").onclick = () => {
    for (const b of $("routingOptions").children) {
      b.classList.toggle("on", b.dataset.mode === selectedRoutingMode);
    }
    $("routingDialog").showModal();
  };
  $("routingOptions").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || !b.dataset.mode) return;
    selectedRoutingMode = b.dataset.mode;
    syncRoutingLabel();
    $("routingDialog").close();
  };
  $("routingCancelBtn").onclick = () => $("routingDialog").close();
  $("poolTypePicker").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled || !b.dataset.pool) return;
    dialogPool = b.dataset.pool;
    syncDialogPoolPicker(false);
  };
  $("addPoolBtn").onclick = () => openPoolDialog(null);
  $("poolCancelBtn").onclick = () => $("poolDialog").close();
  $("refreshPoolBtn").onclick = () => loadPools("Refreshed");
  $("savePoolSettings").onclick = async () => {
    $("savePoolSettings").disabled = true;
    try {
      await api("cookies/settings", {
        routing_mode: selectedRoutingMode,
        test_share_url: $("poolTestUrl").value.trim()
      });
      await loadPools("Settings saved");
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
    $("savePoolSettings").disabled = false;
  };
  $("checkAllPoolBtn").onclick = async () => {
    $("checkAllPoolBtn").disabled = true;
    $("cmsg").textContent = "Checking all " + activePool + " cookies...";
    try {
      const res = await api("cookies/check", { pool: activePool });
      poolData = res;
      renderPools();
      $("cmsg").textContent = "Check complete (" + (res.checked ? res.checked.length : 0) + " tested)";
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
    $("checkAllPoolBtn").disabled = false;
  };
  $("poolForm").onsubmit = async (e) => {
    e.preventDefault();
    $("poolSaveBtn").disabled = true;
    try {
      const label = $("poolLabelInput").value.trim();
      const cookie = $("poolValueInput").value.trim();
      if (editItem) {
        await api("cookies/update", { pool: editItem.pool, id: editItem.id, label, ...(cookie ? { cookie } : {}) });
        $("poolDialog").close();
        await loadPools("Cookie updated");
      } else {
        await api("cookies/add", { pool: dialogPool, label, cookie });
        activePool = dialogPool;
        $("poolDialog").close();
        await loadPools("Cookie added");
      }
    } catch (err) {
      $("cmsg").textContent = err.message;
    }
    $("poolSaveBtn").disabled = false;
  };

  if (token) showDash();
  else showLogin();
})();
