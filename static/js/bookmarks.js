(function () {
    const $ = (id) => document.getElementById(id);
    const page = $("page"), feed = $("feed"), grid = $("grid"), stateBox = $("state");
    const sectionTitle = $("sectionTitle"), countLabel = $("countLabel");
    const videoEl = $("videoPlayer"), urlInput = $("videoUrl"), playBtn = $("playButton");
    const vTitle = $("videoTitle"), vMeta = $("videoMeta");
    const drawer = $("sideDrawer"), backdrop = $("drawerBackdrop");

    const openDrawer = () => { drawer.classList.add("open"); backdrop.classList.add("open"); drawer.setAttribute("aria-hidden", "false"); };
    const closeDrawer = () => { drawer.classList.remove("open"); backdrop.classList.remove("open"); drawer.setAttribute("aria-hidden", "true"); };
    if ($("moreMenuBtn")) $("moreMenuBtn").addEventListener("click", openDrawer);
    if ($("drawerCloseBtn")) $("drawerCloseBtn").addEventListener("click", closeDrawer);
    if (backdrop) backdrop.addEventListener("click", closeDrawer);

    let videos = [], current = null, status = "loading", wantedTitle = "";

    const fmtDur = (s) => { s = Math.max(0, Math.floor(Number(s) || 0)); if (!s) return ""; const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60; return (h ? h + ":" : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(sec).padStart(2, "0"); };
    const fmtViews = (n) => { n = Number(n) || 0; if (n < 1000) return n + (n === 1 ? " view" : " views"); if (n < 1e6) return (n / 1000).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "") + "K views"; return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M views"; };
    const fmtAgo = (iso) => { if (!iso) return ""; const d = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000); if (isNaN(d)) return ""; if (d < 60) return "just now"; if (d < 3600) return Math.floor(d / 60) + "m ago"; if (d < 86400) return Math.floor(d / 3600) + "h ago"; if (d < 2592000) return Math.floor(d / 86400) + "d ago"; if (d < 31536000) return Math.floor(d / 2592000) + "mo ago"; return Math.floor(d / 31536000) + "y ago"; };
    const fmtSize = (mb) => { mb = Number(mb) || 0; if (!mb) return ""; return mb >= 1024 ? (mb / 1024).toFixed(2).replace(/\.00$/, "") + " GB" : Math.round(mb) + " MB"; };
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

    function makeUnbookmarkBtn(surl, onRemoved) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ytp-bm-btn";
        btn.title = "Remove bookmark";
        btn.setAttribute("aria-label", "Remove bookmark");
        btn.dataset.bmSurl = surl;
        btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="#a855f7" stroke="#a855f7" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
        btn.addEventListener("click", async (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            const tok = localStorage.getItem("ytp_auth_token") || "";
            if (!tok || !surl) return;
            btn.disabled = true;
            try {
                const r = await fetch("/api/bookmarks/toggle", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
                    body: JSON.stringify({ surl })
                });
                const d = await r.json();
                if (d && d.ok) {
                    if (!d.bookmarked) {
                        videos = videos.filter((item) => item.surl !== surl);
                        document.querySelectorAll('[data-bm-surl="' + surl + '"]').forEach((el) => {
                            el.classList.add("is-removed");
                            const svg = el.querySelector("svg");
                            if (svg) { svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); }
                        });
                        if (typeof onRemoved === "function") onRemoved();
                        render();
                    } else {
                        btn.classList.remove("is-removed");
                        const svg = btn.querySelector("svg");
                        if (svg) { svg.setAttribute("fill", "#a855f7"); svg.setAttribute("stroke", "#a855f7"); }
                        render();
                    }
                }
            } catch (_) {}
            btn.disabled = false;
        });
        return btn;
    }

    function buildCard(v) {
        const card = el("article", "card" + (v.surl === current ? " playing" : ""));
        card.dataset.surl = v.surl;
        card.tabIndex = 0;
        card.setAttribute("role", "button");
        card.setAttribute("aria-label", "Play " + (v.title || "video"));

        const thumb = el("div", "thumb");
        if (v.thumbnail_url) {
            const img = el("img");
            img.src = v.thumbnail_url;
            img.alt = "";
            img.loading = "lazy";
            img.decoding = "async";
            img.referrerPolicy = "no-referrer";
            img.onerror = () => img.remove();
            thumb.appendChild(img);
        }
        const dur = fmtDur(v.duration_s);
        if (dur) thumb.appendChild(el("span", "badge dur", dur));
        if (v.surl === current) thumb.appendChild(el("span", "badge now", "Now playing"));

        const body = el("div", "ci");
        body.appendChild(el("h3", "", v.title || "Untitled video"));
        const sub = [fmtViews(v.views), fmtAgo(v.bookmarked_at || v.watched_at || v.created_at), fmtSize(v.size_mb)].filter(Boolean).join(" · ");
        const metaRow = el("div", "ytp-bm-row");
        metaRow.appendChild(el("div", "sub", sub || "Saved"));
        metaRow.appendChild(makeUnbookmarkBtn(v.surl));
        body.appendChild(metaRow);
        card.append(thumb, body);
        return card;
    }

    function showSkeleton() {
        grid.replaceChildren(...Array.from({ length: 6 }, () => {
            const c = el("div", "card sk");
            c.append(el("div", "thumb"), el("div", "l1"), el("div", "l2"));
            return c;
        }));
        stateBox.hidden = true;
        countLabel.textContent = "";
    }

    function showState(title, text, actionLabel, action) {
        grid.replaceChildren();
        stateBox.replaceChildren(el("strong", "", title), document.createTextNode(text || ""));
        if (actionLabel) {
            const b = el(typeof action === "string" ? "a" : "button", "", actionLabel);
            if (typeof action === "string") b.href = action;
            else { b.type = "button"; b.addEventListener("click", action); }
            stateBox.append(document.createElement("br"), b);
        }
        stateBox.hidden = false;
    }

    function render() {
        sectionTitle.firstChild.nodeValue = "Your bookmarks ";
        if (status === "loading") return showSkeleton();
        if (status === "login_required") {
            countLabel.textContent = "";
            return showState("Login to view your bookmarks", "Sign in to bookmark videos and access them anytime.", "Login / Sign Up", () => {
                if (typeof window.openAuthModal === "function") {
                    window.openAuthModal("login");
                } else {
                    const m = document.getElementById("authModal");
                    const b = document.querySelector("#drawerFooter button");
                    if (m) { m.classList.add("open"); }
                    else if (b) { b.click(); }
                    else { window.location.href = "/?login=1"; }
                }
            });
        }
        if (status === "error") {
            countLabel.textContent = "";
            return showState("Couldn't load videos", "Check your connection and try again.", "Retry", load);
        }
        if (!videos.length) {
            countLabel.textContent = "";
            return showState("No bookmarks yet", "Tap the bookmark icon while watching or browsing public videos to save them here.", "Go to Home", "/");
        }
        const visibleVideos = current ? videos.filter((item) => item.surl !== current) : videos;
        stateBox.hidden = true;
        countLabel.textContent = "";
        grid.replaceChildren(...visibleVideos.map(buildCard));
    }

    const titleEl = $("videoTitle"), statusEl = $("status");
    const syncTitle = () => { if (wantedTitle && titleEl.textContent !== wantedTitle) titleEl.textContent = wantedTitle; };
    new MutationObserver(syncTitle).observe(titleEl, { childList: true, characterData: true, subtree: true });
    new MutationObserver(() => {
        if (statusEl.textContent.startsWith("Loaded from cache") || statusEl.textContent.startsWith("Stream ready")) statusEl.textContent = "";
    }).observe(statusEl, { childList: true, characterData: true, subtree: true });

    function play(v, fromHistory) {
        if (!v) return;
        current = v.surl;
        wantedTitle = v.title || "Untitled video";
        titleEl.textContent = wantedTitle;
        const activeSub = [fmtViews(v.views), fmtAgo(v.bookmarked_at || v.watched_at || v.created_at), fmtSize(v.size_mb)].filter(Boolean).join(" · ");
        vMeta.textContent = "";
        vMeta.classList.add("ytp-bm-row");
        vMeta.appendChild(el("span", "", activeSub));
        vMeta.appendChild(makeUnbookmarkBtn(v.surl));
        page.classList.add("watching");
        videos = [v, ...videos.filter((item) => item.surl !== v.surl)];
        render();
        feed.scrollTop = 0;
        if (!fromHistory) {
            try { history.pushState({ watch: v.surl }, "", "/bookmarks?v=" + encodeURIComponent(v.surl)); } catch (_) {}
        }
        urlInput.value = v.share_url || ("https://1024terabox.com/s/" + v.surl);
        playBtn.click();
    }

    function closeWatch() {
        if (!current) return;
        current = null; wantedTitle = "";
        try { videoEl.pause(); } catch (_) {}
        page.classList.remove("watching");
        render();
    }
    window.addEventListener("popstate", (e) => {
        const wanted = e.state && e.state.watch;
        if (!wanted) return closeWatch();
        const v = videos.find((x) => x.surl === wanted);
        if (v && v.surl !== current) play(v, true);
    });

    const byId = (surl) => videos.find((v) => v.surl === surl);
    grid.addEventListener("click", (e) => {
        const card = e.target.closest(".card[data-surl]");
        const v = card && byId(card.dataset.surl);
        if (v) play(v);
    });
    grid.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const card = e.target.closest(".card[data-surl]");
        const v = card && byId(card.dataset.surl);
        if (v) { e.preventDefault(); play(v); }
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });

    async function load() {
        status = "loading";
        render();
        const tok = localStorage.getItem("ytp_auth_token");
        if (!tok) {
            videos = [];
            status = "login_required";
            render();
            return;
        }
        try {
            const res = await fetch("/api/bookmarks", {
                headers: { Accept: "application/json", Authorization: "Bearer " + tok }
            });
            if (res.status === 401) {
                videos = [];
                status = "login_required";
                render();
                return;
            }
            if (!res.ok) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (!data.ok) throw new Error("API error");
            videos = Array.isArray(data.videos) ? data.videos : [];
            status = "ready";
        } catch (_) {
            status = "error";
        }
        render();
        if (status === "ready" && !current) {
            const wanted = new URLSearchParams(location.search).get("v");
            const v = wanted && byId(wanted);
            if (v) {
                try { history.replaceState(null, "", location.pathname); } catch (_) {}
                play(v);
            }
        }
    }

    window.addEventListener("storage", (e) => {
        if (e.key === "ytp_auth_token") load();
    });

    load();
})();
