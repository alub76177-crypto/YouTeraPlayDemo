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
      $("dash").hidden = false;
      load();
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
        ? data.reports.map((r) => item(r, r.is_blocked ? "full" : r.is_hidden ? "normal" : "active",
            `${r.reports} report(s). ${r.reason || ""}`))
        : data.videos.map((v) => item(v, v.status, `${v.views} views, ${Number(v.size_mb)} MB, ${v.surl}`));
      if (more) $("list").append(...cards);
      else $("list").replaceChildren(...cards);
      offset += cards.length;
      $("more").hidden = reports || !data.has_more;
      $("msg").textContent = $("list").children.length ? "" : reports ? "Koi report nahi hai." : "Koi video nahi mila.";
      if (data.counts) {
        for (const b of $("stats").children) b.querySelector("b").textContent = data.counts[b.dataset.status];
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
    if (b) setView(b.dataset.status, false);
  };
  $("reports").onclick = () => setView("all", $("reports").getAttribute("aria-pressed") !== "true");
  $("search").oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => setView(status, false), 400);
  };
  $("more").onclick = () => load(true);

  if (token) showDash();
  else showLogin();
})();