(function () {
    const $ = (id) => document.getElementById(id);
    const kind = document.body.dataset.page;            // "history" | "bookmarks"
    const isHistory = kind === "history";
    const lib = $("lib"), list = $("list"), box = $("state"), count = $("count"), clearBtn = $("clearHistoryBtn");
    const token = () => localStorage.getItem("ytp_auth_token") || "";
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    let videos = [];

    const drawer = $("sideDrawer"), backdrop = $("drawerBackdrop");
    const setDrawer = (open) => { drawer.classList.toggle("open", open); backdrop.classList.toggle("open", open); drawer.setAttribute("aria-hidden", String(!open)); };
    $("moreMenuBtn").addEventListener("click", () => setDrawer(true));
    $("drawerCloseBtn").addEventListener("click", () => setDrawer(false));
    backdrop.addEventListener("click", () => setDrawer(false));

    const when = (v) => (isHistory ? v.watched_at : v.bookmarked_at) || v.created_at;
    const duration = (s) => { s = Math.floor(Number(s) || 0); if (s <= 0) return ""; const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s % 60).padStart(2, "0"); };
    const size = (mb) => { mb = Number(mb) || 0; return !mb ? "" : mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : Math.round(mb) + " MB"; };
    const views = (n) => new Intl.NumberFormat("en", { notation: "compact" }).format(n || 0) + (Number(n) === 1 ? " view" : " views");
    const title = (v) => String(v.title || "Untitled video").replace(/\.(mp4|mkv|avi|mov|webm|m4v)$/i, "").replace(/_+/g, " ");
    function group(v) {
        const d = new Date(when(v)), today = new Date();
        today.setHours(0, 0, 0, 0);
        const days = Math.ceil((today - d) / 86400000);
        return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "This week" : "Earlier";
    }

    // Remember exactly how this list looked, so Back shows the same thing
    function remember(v) {
        history.replaceState({ top: lib.scrollTop, order: videos.map((x) => [x.surl, when(x)]) }, "");
        try { sessionStorage.setItem("ytp_handoff", JSON.stringify({ from: kind, video: v })); } catch (_) {}
    }

    function item(v) {
        const card = el("article", "item");
        const link = el("a", "item-link");
        link.href = "/public?v=" + encodeURIComponent(v.surl) + "&from=" + kind;
        link.addEventListener("click", () => remember(v));
        const shot = el("div", "shot");
        if (v.thumbnail_url) {
            const img = el("img");
            img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
            img.onerror = () => img.remove();
            img.src = v.thumbnail_url;
            shot.append(img);
        }
        if (duration(v.duration_s)) shot.append(el("span", "len", duration(v.duration_s)));
        const text = el("div", "text");
        text.append(el("h3", "", title(v)), el("p", "", [views(v.views), size(v.size_mb)].filter(Boolean).join(", ")));
        const date = new Date(when(v));
        if (!isNaN(date)) text.append(el("p", "date", (isHistory ? "Watched " : "Saved ") +
            date.toLocaleDateString("en-IN", { day: "numeric", month: "short" })));
        link.append(shot, text);
        card.append(link);
        if (!isHistory) {
            const b = el("button", "unsave");
            b.type = "button";
            b.setAttribute("aria-label", "Remove bookmark: " + title(v));
            b.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
            b.addEventListener("click", () => unsave(v, b));
            card.append(b);
        }
        return card;
    }

    async function unsave(v, b) {
        b.disabled = true;
        try {
            const r = await fetch("/api/bookmarks/toggle", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token() }, body: JSON.stringify({ surl: v.surl }) });
            const d = await r.json().catch(() => ({}));
            if (r.ok && d.ok && !d.bookmarked) { videos = videos.filter((x) => x.surl !== v.surl); return render(); }
            if (!r.ok || !d.ok) alert(d.error || "Could not remove bookmark. Please try again.");
        } catch (_) {
            alert("Network error. Could not remove bookmark.");
        }
        b.disabled = false;
    }

    function message(head, body, label, action) {
        list.replaceChildren();
        const b = el("button", "cta", label);
        b.type = "button";
        b.addEventListener("click", action);
        box.replaceChildren(el("strong", "", head), el("p", "", body), b);
        box.hidden = false;
        count.textContent = "";
        if (clearBtn) clearBtn.hidden = true;
    }

    function render() {
        if (!videos.length) return isHistory
            ? message("No watch history yet", "Videos you watch while logged in appear here.", "Browse public videos", () => location.assign("/public"))
            : message("No bookmarks yet", "Tap Save on any public video to keep it here.", "Browse public videos", () => location.assign("/public"));
        box.hidden = true;
        count.textContent = videos.length + (videos.length === 1 ? " video" : " videos");
        if (clearBtn) clearBtn.hidden = false;
        const groups = new Map();
        for (const v of videos) {
            const key = isHistory ? group(v) : "";
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(v);
        }
        list.replaceChildren(...[...groups].map(([name, items]) => {
            const section = el("section", "group");
            if (name) section.append(el("h2", "", name));
            const grid = el("div", "grid");
            grid.append(...items.map(item));
            section.append(grid);
            return section;
        }));
    }

    const loginNeeded = () => message(isHistory ? "Log in to see your history" : "Log in to see your bookmarks",
        "Your videos are linked to your account.", "Log in or sign up", () => location.assign("/?login=1"));

    async function load(silent) {
        if (!token()) return loginNeeded();
        if (!silent) {
            box.hidden = true;
            list.replaceChildren(el("div", "grid loading"));
            list.firstChild.append(...Array.from({ length: 6 }, () => el("div", "ghost")));
        }
        try {
            const res = await fetch("/api/" + kind, { headers: { Authorization: "Bearer " + token() } });
            if (res.status === 401) return loginNeeded();
            const data = await res.json();
            if (!data.ok) throw new Error();
            videos = data.videos || [];
        } catch (_) {
            return message("Couldn't load videos", "Check your connection and try again.", "Retry", () => load());
        }
        const saved = history.state;
        if (saved && saved.order) {
            const pos = new Map(saved.order.map(([id, at], i) => [id, { at, i }]));
            for (const v of videos) {
                const old = pos.get(v.surl);
                if (old) v[isHistory ? "watched_at" : "bookmarked_at"] = old.at;
            }
            const rank = (v) => pos.has(v.surl) ? pos.get(v.surl).i : pos.size;
            videos.sort((a, b) => rank(a) - rank(b));
        }
        render();
        if (saved) lib.scrollTop = saved.top || 0;
    }

    if (clearBtn) {
        const modal = $("clearConfirmModal"), ok = $("clearConfirmOkBtn");
        clearBtn.addEventListener("click", () => modal.classList.add("open"));
        modal.addEventListener("click", (e) => { if (e.target === modal || e.target.id === "clearCancelBtn") modal.classList.remove("open"); });
        ok.addEventListener("click", async () => {
            ok.disabled = true;
            try {
                const r = await fetch("/api/history", { method: "DELETE", headers: { Authorization: "Bearer " + token() } });
                const d = await r.json().catch(() => ({}));
                if (r.ok && d.ok) { videos = []; history.replaceState(null, ""); modal.classList.remove("open"); render(); }
                else alert(d.error || "Could not clear history. Please try again.");
            } catch (_) {
                alert("Network error. Could not clear history.");
            }
            ok.disabled = false;
        });
    }

    document.addEventListener("keydown", (e) => { if (e.key === "Escape") setDrawer(false); });
    window.addEventListener("pageshow", (e) => { if (e.persisted) load(true); });
    window.addEventListener("storage", (e) => { if (e.key === "ytp_auth_token") load(); });

    // Old /history?v=... links now open on the public page
    const old = new URLSearchParams(location.search).get("v");
    if (old) location.replace("/public?v=" + encodeURIComponent(old) + "&from=" + kind);
    else load();
})();