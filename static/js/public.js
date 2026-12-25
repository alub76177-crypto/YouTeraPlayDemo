(() => {
    "use strict";
    const $ = (id) => document.getElementById(id);
    const page = $("page"), feed = $("feed"), grid = $("grid"), stateBox = $("state");
    const searchForm = $("searchForm"), qInput = $("q"), clearBtn = $("clearBtn");
    const sectionTitle = $("sectionTitle"), countLabel = $("countLabel");

    /* ---------- Drawer ---------- */
    const sideDrawer = $("sideDrawer"), backdrop = $("drawerBackdrop");
    function openDrawer() { sideDrawer.classList.add("open"); backdrop.classList.add("open"); sideDrawer.setAttribute("aria-hidden", "false"); }
    function closeDrawer() { sideDrawer.classList.remove("open"); backdrop.classList.remove("open"); sideDrawer.setAttribute("aria-hidden", "true"); }
    $("moreMenuBtn").addEventListener("click", openDrawer);
    $("drawerCloseBtn").addEventListener("click", closeDrawer);
    backdrop.addEventListener("click", closeDrawer);

    /* ---------- State ---------- */
    let videos = [];
    let current = null;      // surl of the video being played
    let query = "";
    let status = "loading";  // loading | ready | error

    /* ---------- Helpers ---------- */
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

    function fmtDuration(s) {
        if (!s || s <= 0) return "";
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
        const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
        return (h > 0 ? h + ":" : "") + mm + ":" + String(sec).padStart(2, "0");
    }
    const fmtViews = (n) => { n = Number(n) || 0; return `${compact.format(n)} ${n === 1 ? "view" : "views"}`; };
    const fmtSize = (mb) => {
        mb = Number(mb) || 0;
        if (mb <= 0) return "";
        return mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : Math.round(mb) + " MB";
    };
    // "Jack_the_Giant_Slayer_[Hindi]_480P.mp4" -> "Jack the Giant Slayer [Hindi] 480P"
    function cleanTitle(raw) {
        let t = String(raw || "").trim().replace(/\.(mp4|mkv|avi|mov|webm|m4v|ts|flv|wmv|3gp)$/i, "").replace(/_+/g, " ");
        if (!/\s/.test(t)) t = t.replace(/\./g, " ");
        t = t.replace(/\s+/g, " ").trim();
        return t || "Untitled video";
    }
    const metaText = (v) => [fmtViews(v.views), fmtSize(v.size_mb)].filter(Boolean).join(" · ");
    let bookmarkedIds = new Set();
    const getAuthTok = () => localStorage.getItem("ytp_auth_token") || "";
    function makeBookmarkBtn(surl) {
        if (!getAuthTok() || !surl) return null;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ytp-pub-bm-btn" + (bookmarkedIds.has(surl) ? " is-saved" : "");
        b.title = "Bookmark video";
        b.setAttribute("aria-label", "Bookmark video");
        b.dataset.bmSurl = surl;
        const saved = bookmarkedIds.has(surl);
        b.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="' + (saved ? '#a855f7' : 'none') + '" stroke="' + (saved ? '#a855f7' : 'currentColor') + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
        b.addEventListener("click", async (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            const tok = getAuthTok();
            if (!tok) return;
            b.disabled = true;
            try {
                const res = await fetch("/api/bookmarks/toggle", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
                    body: JSON.stringify({ surl })
                });
                const data = await res.json();
                if (data && data.ok) {
                    if (data.bookmarked) bookmarkedIds.add(surl);
                    else bookmarkedIds.delete(surl);
                    document.querySelectorAll('[data-bm-surl="' + surl + '"]').forEach((el) => {
                        el.classList.toggle("is-saved", data.bookmarked);
                        const svg = el.querySelector("svg");
                        if (svg) {
                            svg.setAttribute("fill", data.bookmarked ? "#a855f7" : "none");
                            svg.setAttribute("stroke", data.bookmarked ? "#a855f7" : "currentColor");
                        }
                    });
                }
            } catch (_) {}
            b.disabled = false;
        });
        return b;
    }
    async function loadBookmarkIds() {
        const tok = getAuthTok();
        if (!tok) { bookmarkedIds = new Set(); return; }
        try {
            const r = await fetch("/api/bookmarks/ids", { headers: { Authorization: "Bearer " + tok } });
            const d = await r.json();
            if (d && d.ok) bookmarkedIds = new Set(d.surls || []);
        } catch (_) {}
    }

    /* ---------- Rendering ---------- */
    function buildCard(v) {
        const card = el("article", "card");
        card.tabIndex = 0;
        card.setAttribute("role", "button");
        card.dataset.surl = v.surl;
        card.setAttribute("aria-label", "Play " + cleanTitle(v.title));

        const thumb = el("div", "thumb");
        thumb.append(el("div", "thumb-fb", "▶"));
        if (v.thumbnail_url && /^https?:\/\//i.test(v.thumbnail_url)) {
            const img = new Image();
            img.alt = "";
            img.loading = "lazy";
            img.decoding = "async";
            img.onerror = () => img.remove();
            img.src = v.thumbnail_url;
            thumb.append(img);
        }
        const d = fmtDuration(v.duration_s);
        if (d) thumb.append(el("span", "dur", d));

        const info = el("div", "ci");
        const metaRow = el("div", "ytp-meta-row");
        metaRow.append(el("p", "", metaText(v)));
        const bmBtn = makeBookmarkBtn(v.surl);
        if (bmBtn) metaRow.append(bmBtn);
        info.append(el("h3", "", cleanTitle(v.title)), metaRow);
        card.append(thumb, info);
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
            if (typeof action === "string") b.href = action; else { b.type = "button"; b.addEventListener("click", action); }
            stateBox.append(document.createElement("br"), b);
        }
        stateBox.hidden = false;
    }

    /* ---------- Related videos: most similar title first, least similar last ---------- */
    const NOISE = new Set(("the a an of and in on to is for with mkv mp4 avi webm hevc avc web dl webdl webrip bluray brrip bdrip hdrip hdtv dvdrip " +
        "x264 x265 h264 h265 aac ac3 eac3 ddp5 ddp2 atmos hdr hdr10 sdr dual audio amzn nf dsnp hotstar zee5 esub esubs sub subs").split(" "));
    const titleTokens = (raw) => {
        const out = new Set();
        for (const w of cleanTitle(raw).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
            if (w.length < 2 || NOISE.has(w) || /^\d{3,4}p$/.test(w) || /^\d+(bit|mb|gb|kbps)$/.test(w)) continue;
            const se = w.match(/^s(\d{1,2})e(\d{1,3})$/);          // S01E07 -> season + episode tokens
            if (se) { out.add("s" + Number(se[1])); out.add("e" + Number(se[2])); } else out.add(w);
        }
        return out;
    };
    let idfCache = null;
    const idfOf = (t) => {
        if (!idfCache) {
            const df = new Map();
            for (const v of videos) { v._tok = titleTokens(v.title); for (const t of v._tok) df.set(t, (df.get(t) || 0) + 1); }
            idfCache = { df, n: videos.length };
        }
        return Math.log(1 + idfCache.n / (idfCache.df.get(t) || 1));
    };
    function relatedScore(a, b) {
        if (!a._tok) idfOf("");
        if (!b._tok) idfOf("");
        let shared = 0, wa = 0, wb = 0;
        for (const t of a._tok) { const w = idfOf(t); wa += w; if (b._tok.has(t)) shared += w; }
        for (const t of b._tok) wb += idfOf(t);
        return wa + wb ? (2 * shared) / (wa + wb) : 0;
    }
    
    let activeFilters = [];
    const filterBtn = $("filterBtn"), filterCard = $("filterCard"), filterBadge = $("filterBadge"), removeFilterBtn = $("removeFilterBtn");

    function syncFilterUI() {
        filterBtn.classList.toggle("active", activeFilters.length > 0);
        filterBadge.hidden = activeFilters.length === 0;
        filterBadge.textContent = String(activeFilters.length);
        removeFilterBtn.disabled = activeFilters.length === 0;
        filterCard.querySelectorAll(".filter-opt").forEach((btn) => {
            const key = btn.dataset.filter;
            const isChecked = activeFilters.includes(key);
            btn.classList.toggle("checked", isChecked);
            btn.querySelector(".filter-box").textContent = isChecked ? "✓" : "";
            btn.disabled = !isChecked && activeFilters.length >= 2;
        });
    }

    filterBtn.addEventListener("click", (e) => { e.stopPropagation(); filterCard.classList.toggle("open"); });
    document.addEventListener("click", (e) => { if (!e.target.closest("#filterWrap")) filterCard.classList.remove("open"); });
    removeFilterBtn.addEventListener("click", () => { activeFilters = []; syncFilterUI(); render(); });
    filterCard.querySelectorAll(".filter-opt").forEach((btn) => {
        btn.addEventListener("click", () => {
            const key = btn.dataset.filter;
            if (activeFilters.includes(key)) activeFilters = activeFilters.filter((k) => k !== key);
            else if (activeFilters.length < 2) activeFilters.push(key);
            syncFilterUI();
            render();
        });
    });

    function isToday(iso) {
        if (!iso) return false;
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return false;
        const now = new Date();
        return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    }

    function visibleVideos() {
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
        let list = videos.filter((v) => v.surl !== current && tokens.every((t) => (v.title + " " + cleanTitle(v.title)).toLowerCase().includes(t)));
        if (activeFilters.includes("trending")) list = list.filter((v) => isToday(v.last_viewed_at));
        if (activeFilters.includes("indian")) list = list.filter((v) => /\bindian\b/i.test(v.title + " " + cleanTitle(v.title)));
        if (activeFilters.includes("desi")) list = list.filter((v) => /\bdesi\b/i.test(v.title + " " + cleanTitle(v.title)));
        if (activeFilters.includes("popular") && activeFilters.includes("recent")) {
            list = [...list].sort((a, b) => (Number(b.views || 0) - Number(a.views || 0)) || (new Date(b.created_at || 0) - new Date(a.created_at || 0)));
        } else if (activeFilters.includes("popular")) {
            list = [...list].sort((a, b) => Number(b.views || 0) - Number(a.views || 0));
        } else if (activeFilters.includes("recent")) {
            list = [...list].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
        }
        const cur = !query && !activeFilters.length && current && byId(current);
        if (!cur) return list;
        // stable sort: equal scores keep the server order (most viewed first)
        return list.map((v, i) => ({ v, i, s: relatedScore(cur, v) }))
            .sort((x, y) => (y.s - x.s) || (x.i - y.i)).map((x) => x.v);
    }

    function render() {
        sectionTitle.firstChild.nodeValue = query ? "Search results " : (current ? "Related videos " : "Public videos ");
        if (status === "loading") return showSkeleton();
        if (status === "error") {
            countLabel.textContent = "";
            return showState("Couldn't load videos", "Check your connection and try again.", "Retry", load);
        }
        const list = visibleVideos();
        if (!list.length) {
            countLabel.textContent = "";
            if (query) return showState("No results", `Nothing matched “${query}”.`, "Clear search", clearSearch);
            if (!videos.length) return showState("No public videos yet", "Play a TeraBox link from Home to get started.", "Go to Home", "/");
            return showState("No more videos", "You've seen everything for now.");
        }
        stateBox.hidden = true;
        countLabel.textContent = "";
        grid.replaceChildren(...list.map(buildCard));
    }

    /* ---------- Keep the real title; player.js would replace it with the URL's file name ---------- */
    const titleEl = $("videoTitle"), statusEl = $("status");
    let lockedTitle = "";
    new MutationObserver(() => {
        if (lockedTitle && titleEl.textContent !== lockedTitle) titleEl.textContent = lockedTitle;
    }).observe(titleEl, { childList: true, characterData: true, subtree: true });

    // Show only errors under the title; hide routine messages like "Video is ready to play."
    new MutationObserver(() => {
        const isError = statusEl.style.color === "rgb(251, 113, 133)";
        statusEl.hidden = !(isError && statusEl.textContent.trim());
    }).observe(statusEl, { childList: true, characterData: true, subtree: true });
    statusEl.hidden = true;

    /* ---------- Playback (drives the existing player.js via its hidden controls) ---------- */
    let savedScroll = 0;   // feed position to restore when the player is closed with Back
    function play(v, fromHistory) {
        try {
            const _tok = localStorage.getItem("ytp_auth_token");
            if (_tok && v && v.surl) {
                fetch("/api/history", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: "Bearer " + _tok },
                    body: JSON.stringify({ surl: v.surl })
                }).catch(() => {});
            }
        } catch (_) {}
        const wasWatching = page.classList.contains("watching");
        if (!wasWatching) savedScroll = feed.scrollTop;
        current = v.surl;
        page.classList.add("watching");
        lockedTitle = cleanTitle(v.title);
        titleEl.textContent = lockedTitle;
        const vMeta = $("videoMeta");
        vMeta.textContent = "";
        vMeta.classList.add("ytp-meta-row");
        vMeta.append(el("span", "", metaText(v)));
        const activeBm = makeBookmarkBtn(v.surl);
        if (activeBm) vMeta.append(activeBm);
        const reportBtn = el("button", "ytp-pub-bm-btn", "⚑");
        reportBtn.type = "button";
        reportBtn.title = "Report video";
        reportBtn.setAttribute("aria-label", "Report video");
        reportBtn.addEventListener("click", async () => {
            if (!confirm("Is video ko report karein?")) return;
            try {
                const r = await fetch("/api/report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ surl: v.surl }) });
                if (r.ok) { reportBtn.disabled = true; reportBtn.textContent = "✓"; }
            } catch (_) {}
        });
        vMeta.append(reportBtn);
        statusEl.hidden = true;
        document.title = lockedTitle + " - YouTeraPlay";
        // qualities known for cached videos -> player.js builds the settings (quality) menu from them
        window.ytpPreset = (v.cached_12h && v.play_url) ? { qualities: v.qualities || {}, quality: v.quality } : null;
        $("videoUrl").value = (v.cached_12h && v.play_url) ? v.play_url : "https://1024terabox.com/s/" + v.surl;
        $("playButton").click();
        render();
        feed.scrollTop = 0;
        if (!fromHistory) {
            // First video adds one history entry (so Back closes the player); switching videos just updates it.
            const st = { watch: v.surl }, url = "?v=" + encodeURIComponent(v.surl);
            try { wasWatching ? history.replaceState(st, "", url) : history.pushState(st, "", url); } catch (_) { }
        }
    }

    // Back from the player -> return to the normal public videos list, exactly as it was
    function closeWatch() {
        if (!page.classList.contains("watching")) return;
        try { if (typeof exitFs === "function") exitFs(); } catch (_) { }
        try { if (typeof stopPlayer === "function") stopPlayer(); } catch (_) { }
        try { if (typeof setLoading === "function") setLoading(false); } catch (_) { }
        page.classList.remove("watching");
        current = null;
        lockedTitle = "";
        titleEl.textContent = "No video selected";
        $("videoMeta").textContent = "";
        statusEl.hidden = true;
        document.title = "Public Videos - YouTeraPlay";
        render();
        feed.scrollTop = savedScroll;
    }
    window.addEventListener("popstate", (e) => {
        const wanted = e.state && e.state.watch;
        if (!wanted) return closeWatch();
        const v = byId(wanted);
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

    /* ---------- Search ---------- */
    let timer = null;
    function applyQuery(value) {
        query = value.trim();
        clearBtn.hidden = !qInput.value;
        if (status === "ready") { render(); feed.scrollTop = 0; }
    }
    function clearSearch() { qInput.value = ""; applyQuery(""); qInput.focus(); }
    qInput.addEventListener("input", () => {
        clearBtn.hidden = !qInput.value;
        clearTimeout(timer);
        timer = setTimeout(() => applyQuery(qInput.value), 120);
    });
    qInput.addEventListener("keydown", (e) => { if (e.key === "Escape") clearSearch(); });
    clearBtn.addEventListener("click", clearSearch);
    searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        clearTimeout(timer);
        applyQuery(qInput.value);
        qInput.blur();   // closes the mobile keyboard
    });
    // Mobile: when the on-screen keyboard is dismissed, drop focus so the caret and focus ring go away
    const vv = window.visualViewport;
    if (vv) {
        let baseH = vv.height, kbShown = false;
        vv.addEventListener("resize", () => {
            if (document.activeElement !== qInput) { baseH = vv.height; kbShown = false; return; }
            if (vv.height < baseH - 120) kbShown = true;
            else if (kbShown) { kbShown = false; qInput.blur(); }
        });
        qInput.addEventListener("focus", () => { baseH = Math.max(baseH, vv.height); kbShown = false; });
    }
    // Tapping anywhere outside the search box also leaves it
    document.addEventListener("pointerdown", (e) => {
        if (document.activeElement === qInput && !searchForm.contains(e.target)) qInput.blur();
    }, true);

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeDrawer();
        if (e.key === "/" && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { e.preventDefault(); qInput.focus(); }
    });

    /* ---------- Data ---------- */
    async function load() {
        status = "loading";
        render();
        try {
            const res = await fetch("/api/public", { headers: { Accept: "application/json" } });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (!data.ok) throw new Error("API error");
            videos = Array.isArray(data.videos) ? data.videos : [];
            for (let i = videos.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [videos[i], videos[j]] = [videos[j], videos[i]];
            }
            idfCache = null;
            status = "ready";
        } catch (_) {
            status = "error";
        }
        render();
        if (status === "ready" && !current) {
            const wanted = new URLSearchParams(location.search).get("v");
            const v = wanted && byId(wanted);
            if (v) {
                try { history.replaceState(null, "", location.pathname); } catch (_) { }
                play(v);
            }
        }
    }
    loadBookmarkIds().then(() => { load(); });
    window.addEventListener("storage", () => { loadBookmarkIds().then(() => { if (typeof render === "function") render(); }); });
})();
