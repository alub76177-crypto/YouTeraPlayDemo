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
    $("dash").hidden = users;
    $("usersPage").hidden = !users;
    $("banDialog").close();
    if (users) loadUsers();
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

  if (token) showDash();
  else showLogin();
})();