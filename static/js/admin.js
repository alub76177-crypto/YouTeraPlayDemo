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

  function showLogin(message = "") {
    token = "";
    seq++;
    sessionStorage.removeItem(KEY);
    $("dash").hidden = true;
    $("usersPage").hidden = true;
    $("userList").replaceChildren();
    $("cookiesPage").hidden = true;
    $("cookieList").replaceChildren();
    $("cookieDialog").close();
    $("banDialog").close();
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
    if (r.status === 401 && path !== "login") showLogin("Session khatam ho gaya. Dobara login karein.");
    if (!r.ok) throw new Error(data.error || "Request fail ho gayi");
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
        if (type === "full" && !confirm("Full block karein? Home page par bhi play nahi hoga.")) return;
        b.disabled = true;
        try {
          await api(action, { surl, type });
          await load();
          $("msg").textContent = type ? LABEL[type] + " ho gaya" : "Unblock ho gaya";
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

  // Report card: kisne report ki + Dismiss button
  function reportItem(r) {
    const state = r.is_blocked ? "full" : r.is_hidden ? "normal" : "active";
    const card = item(r, state, `${r.reports} report(s)`);
    const list = el("div", "reporters");
    for (const u of r.reporters) {
      const who = u.id ? `User ID: ${u.id} (${u.username})\n${u.email}` : "Purani report (bina login)";
      list.append(el("p", "", `${who}\n${u.reason || "No reason"}\n${new Date(u.at).toLocaleString("en-IN")}`));
    }
    const dismiss = el("button", "", "Dismiss");
    dismiss.type = "button";
    dismiss.onclick = async () => {
      if (!confirm("Is video ki saari reports delete karein?")) return;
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
      $("msg").textContent = $("list").children.length ? "" : reports ? "Koi report nahi hai." : "Koi video nahi mila.";
      if (data.counts) {
        for (const b of $("stats").children) b.querySelector("b").textContent = data.counts[b.dataset.status || b.id];
      }
      // Link jo abhi site par nahi aaya, use pehle se block karne ka option
      if (!reports && !cards.length && !more && status === "all" && /^https?:\/\//i.test(q)) {
        const card = el("article", "item");
        const info = el("div");
        info.append(el("h3", "", "Is link ko pehle se block karein"), el("p", "meta", q));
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
    $("banTitle").textContent = u.username + (permanent ? " ko permanent ban karein?" : " ko kitni der ke liye ban karein?");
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
    const cookies = location.hash === "#cookies";
    $("dash").hidden = users || cookies;
    $("usersPage").hidden = !users;
    $("cookiesPage").hidden = !cookies;
    $("banDialog").close();
    $("cookieDialog").close();
    if (users) loadUsers();
    else if (cookies) loadCookies();
    else load();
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
      ? "Ban hai " + new Date(u.until).toLocaleString("en-IN") + " tak" : "Active";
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
      add("Unban", "primary", () => userAction("unban", { id: u.id }, "Unban ho gaya"));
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
      $("umsg").textContent = $("userList").children.length ? "" : "Koi user nahi mila.";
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
    filter = filter === b.dataset.filter ? "all" : b.dataset.filter; // dobara tap = sab users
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
    ban({ type: "temporary", hours: Number(b.value) }, b.value + " hr ke liye ban ho gaya");
  };
  $("banPermanent").onclick = () => ban({ type: "permanent" }, "Permanent ban ho gaya");

  // ---- TeraBox Cookies page (#cookies) ----
  let activeCookiePool = "premium";
  let cookieData = null;
  let editCookie = null;
  const COOKIE_STATUS_LABEL = { alive: "ALIVE", cooldown: "COOLDOWN", dead: "DEAD", unknown: "UNCHECKED", disabled: "DISABLED" };

  function fmtCookieTime(iso) {
    if (!iso) return "-";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("en-IN");
  }

  function openCookieDialog(item) {
    editCookie = item || null;
    $("cookieDialogTitle").textContent = item ? "Change / Edit Cookie" : "Add Cookie";
    $("cookiePoolSelect").value = item ? item.pool : activeCookiePool;
    $("cookiePoolSelect").disabled = Boolean(item);
    $("cookieLabelInput").value = item ? item.label : "";
    $("cookieValueInput").value = "";
    $("cookieValueInput").required = !item;
    $("cookieValueHint").textContent = item
      ? "Current: " + item.preview + " (Nayi cookie paste karein, ya sirf label badalne ke liye khali chhodein)"
      : "Poori cookie string paste karein (ndus=... hona zaroori hai)";
    $("cookieDialog").showModal();
  }

  function renderCookieCard(c) {
    const card = el("article", "item cookie-card");
    const top = el("div", "cookie-card-top");
    top.append(el("h3", "", c.label), el("span", "badge " + c.status, COOKIE_STATUS_LABEL[c.status] || c.status));

    const keyStr = c.keys && c.keys.length ? " | Keys: " + c.keys.join(", ") : "";
    const meta1 = el("p", "meta", c.preview + keyStr);
    const meta2 = el("p", "meta", "Fails: " + c.fail_count + " | Last OK: " + fmtCookieTime(c.last_ok_at) + " | Checked: " + fmtCookieTime(c.last_checked_at));
    card.append(top, meta1, meta2);

    if (c.cooldown_until) {
      card.append(el("p", "meta", "Cooldown till: " + fmtCookieTime(c.cooldown_until)));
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
      $("cmsg").textContent = c.label + " check ho rahi hai...";
      try {
        const res = await api("cookies/check", { pool: c.pool, id: c.id });
        cookieData = res;
        renderCookies();
        const updated = res.checked && res.checked[0];
        $("cmsg").textContent = updated ? updated.label + " -> " + (COOKIE_STATUS_LABEL[updated.status] || updated.status) : "Check complete";
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    addBtn("Change / Edit", "", () => openCookieDialog(c));

    addBtn(c.enabled ? "Disable" : "Enable", c.enabled ? "" : "primary", async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      try {
        await api("cookies/update", { pool: c.pool, id: c.id, enabled: !c.enabled });
        await loadCookies(c.enabled ? "Cookie disable ho gayi" : "Cookie enable ho gayi");
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    addBtn("Delete", "danger", async (ev) => {
      if (!confirm(c.label + " ko permanently delete karein?")) return;
      const b = ev.currentTarget;
      b.disabled = true;
      try {
        await api("cookies/delete", { pool: c.pool, id: c.id });
        await loadCookies("Cookie delete ho gayi");
      } catch (e) {
        $("cmsg").textContent = e.message;
        b.disabled = false;
      }
    });

    card.append(box);
    return card;
  }

  function renderCookies() {
    if (!cookieData) return;
    const ps = cookieData.summary.premium;
    const ns = cookieData.summary.normal;
    $("premAliveCount").textContent = ps.alive + "/" + ps.total;
    $("normAliveCount").textContent = ns.alive + "/" + ns.total;
    for (const b of $("cookiePoolTabs").children) {
      b.classList.toggle("on", b.dataset.pool === activeCookiePool);
    }
    $("cookieRoutingMode").value = cookieData.settings.routing_mode || "premium_first";
    $("cookieTestUrl").value = cookieData.settings.test_share_url || "";
    $("envFallbackInfo").textContent = cookieData.envFallback && cookieData.envFallback.configured
      ? ".env fallback: Ready (" + cookieData.envFallback.preview + ")"
      : ".env fallback: Not set";

    const curSummary = activeCookiePool === "premium" ? ps : ns;
    const pills = [
      el("span", "cookie-pill ok", "Alive: " + curSummary.alive),
      el("span", "cookie-pill warn", "Cooldown: " + curSummary.cooldown),
      el("span", "cookie-pill bad", "Dead: " + curSummary.dead),
      el("span", "cookie-pill", "Unchecked: " + curSummary.unknown),
      el("span", "cookie-pill", "Disabled: " + curSummary.disabled)
    ];
    $("cookieSummary").replaceChildren(...pills);

    const items = cookieData[activeCookiePool] || [];
    $("cookieList").replaceChildren(...items.map(renderCookieCard));
    if (!items.length) {
      $("cmsg").textContent = (activeCookiePool === "premium" ? "Premium" : "Normal") + " table me abhi koi cookie nahi hai.";
    }
  }

  async function loadCookies(doneMsg = "") {
    $("cmsg").textContent = "Loading...";
    try {
      cookieData = await api("cookies");
      $("cmsg").textContent = doneMsg;
      renderCookies();
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
  }

  $("cookiesBtn").onclick = () => { location.hash = "cookies"; };
  $("cookiesBack").onclick = () => { location.hash = ""; };
  $("cookiePoolTabs").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || !b.dataset.pool) return;
    activeCookiePool = b.dataset.pool;
    $("cmsg").textContent = "";
    renderCookies();
  };
  $("addCookieBtn").onclick = () => openCookieDialog(null);
  $("cookieCancelBtn").onclick = () => $("cookieDialog").close();
  $("refreshCookiesBtn").onclick = () => loadCookies("Refreshed");
  $("saveCookieSettings").onclick = async () => {
    $("saveCookieSettings").disabled = true;
    try {
      await api("cookies/settings", {
        routing_mode: $("cookieRoutingMode").value,
        test_share_url: $("cookieTestUrl").value.trim()
      });
      await loadCookies("Settings save ho gayi");
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
    $("saveCookieSettings").disabled = false;
  };
  $("checkAllCookiesBtn").onclick = async () => {
    $("checkAllCookiesBtn").disabled = true;
    $("cmsg").textContent = "Saari " + activeCookiePool + " cookies check ho rahi hain...";
    try {
      const res = await api("cookies/check", { pool: activeCookiePool });
      cookieData = res;
      renderCookies();
      $("cmsg").textContent = "Check complete (" + (res.checked ? res.checked.length : 0) + " tested)";
    } catch (e) {
      $("cmsg").textContent = e.message;
    }
    $("checkAllCookiesBtn").disabled = false;
  };
  $("cookieForm").onsubmit = async (e) => {
    e.preventDefault();
    $("cookieSaveBtn").disabled = true;
    try {
      const poolName = $("cookiePoolSelect").value;
      const label = $("cookieLabelInput").value.trim();
      const cookie = $("cookieValueInput").value.trim();
      if (editCookie) {
        await api("cookies/update", { pool: editCookie.pool, id: editCookie.id, label, ...(cookie ? { cookie } : {}) });
        $("cookieDialog").close();
        await loadCookies("Cookie update ho gayi");
      } else {
        await api("cookies/add", { pool: poolName, label, cookie });
        activeCookiePool = poolName;
        $("cookieDialog").close();
        await loadCookies("Cookie add ho gayi");
      }
    } catch (err) {
      $("cmsg").textContent = err.message;
    }
    $("cookieSaveBtn").disabled = false;
  };

  if (token) showDash();
  else showLogin();
})();