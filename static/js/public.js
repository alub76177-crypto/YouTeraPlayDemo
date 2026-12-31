(() => {
    "use strict";
    const $ = (id) => document.getElementById(id);
    const page = $("page"), feed = $("feed"), grid = $("grid"), stateBox = $("state");
    const searchForm = $("searchForm"), qInput = $("q"), clearBtn = $("clearBtn");
    const sectionTitle = $("sectionTitle");
    const video = $("videoPlayer"), urlInput = $("videoUrl"), backBtn = $("backBtn"), unmuteBtn = $("unmuteBtn");

    /* ---------- Drawer ---------- */
    const sideDrawer = $("sideDrawer"), backdrop = $("drawerBackdrop");
    function openDrawer() { sideDrawer.classList.add("open"); backdrop.classList.add("open"); sideDrawer.setAttribute("aria-hidden", "false"); }
    function closeDrawer() { sideDrawer.classList.remove("open"); backdrop.classList.remove("open"); sideDrawer.setAttribute("aria-hidden", "true"); }
    $("moreMenuBtn").addEventListener("click", openDrawer);
    $("drawerCloseBtn").addEventListener("click", closeDrawer);
    backdrop.addEventListener("click", closeDrawer);

    /* ---------- Opened from History / Bookmarks ---------- */
    const from = new URLSearchParams(location.search).get("from");
    const returnTo = from === "history" || from === "bookmarks" ? from : null;
    let handoff = null, extra = null;   // extra: a video that is not in the public list
    if (returnTo) try { handoff = JSON.parse(sessionStorage.getItem("ytp_handoff")); } catch (_) {}

    /* ---------- State ---------- */
    const PAGE_SIZE = 24;
    let videos = [];
    let seenIds = new Set();
    let offset = 0;
    let hasMore = true;
    let loadingMore = false;
    let loadMoreErr = false;
    let emptyStreak = 0;
    let feedSeed = "";
    let reqGen = 0;
    let activeCtrl = null;
    let current = null;      // surl of the video being played
    let query = "";
    let status = "loading";  // loading | ready | error

    const newSeed = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

    /* ---------- Helpers ---------- */
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const feedMore = el("div", "feed-more");
    feedMore.hidden = true;
    const feedSentinel = el("div", "feed-sentinel");
    feedSentinel.setAttribute("aria-hidden", "true");
    if (grid.parentNode) grid.parentNode.append(feedMore, feedSentinel);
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
    // "... Hindi Dubbed 480p" -> small tags shown next to views and size
    const tags = (v) => {
        const t = cleanTitle(v.title);
        const lang = /\bhindi\b/i.test(t) ? "Hindi" : "";
        const res = t.match(/\b(2160|1080|720|480|360)p\b/i);
        return [lang, res ? res[1] + "p" : ""];
    };
    const metaText = (v) => [fmtViews(v.views), ...tags(v), fmtSize(v.size_mb)].filter(Boolean).join(" · ");

    /* ---------- Bookmarks ---------- */
    let bookmarkedIds = new Set();
    const getAuthTok = () => localStorage.getItem("ytp_auth_token") || "";
    const BM_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';

    function paintBookmarks() {
        document.querySelectorAll("[data-bm-surl]").forEach((b) => {
            const saved = bookmarkedIds.has(b.dataset.bmSurl);
            b.classList.toggle("is-saved", saved);
            b.setAttribute("aria-pressed", String(saved));
            const label = b.querySelector(".bm-label");
            if (label) label.textContent = saved ? "Saved" : "Save";
        });
    }

    async function toggleBookmark(b) {
        const tok = getAuthTok(), surl = b.dataset.bmSurl;
        if (!tok) { if (window.openAuthModal) window.openAuthModal("login"); return; }
        b.disabled = true;
        try {
            const res = await fetch("/api/bookmarks/toggle", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
                body: JSON.stringify({ surl })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data && data.ok) {
                if (data.bookmarked) bookmarkedIds.add(surl);
                else bookmarkedIds.delete(surl);
                paintBookmarks();
            } else {
                alert(data.error || "Could not update bookmark. Please try again.");
            }
        } catch (_) {
            alert("Network error. Could not update bookmark.");
        }
        b.disabled = false;
    }

    function makeBookmarkBtn(surl, cls, label) {
        const b = el("button", cls);
        b.type = "button";
        b.dataset.bmSurl = surl;
        b.innerHTML = BM_ICON;
        if (label) b.append(el("span", "bm-label", label));
        else b.setAttribute("aria-label", "Bookmark video");
        const saved = bookmarkedIds.has(surl);
        b.classList.toggle("is-saved", saved);
        b.setAttribute("aria-pressed", String(saved));
        if (label && saved) b.querySelector(".bm-label").textContent = "Saved";
        b.addEventListener("click", (ev) => { ev.stopPropagation(); toggleBookmark(b); });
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
        if (getAuthTok()) metaRow.append(makeBookmarkBtn(v.surl, "ytp-pub-bm-btn"));
        const h = el("h3", "", cleanTitle(v.title));
        h.title = cleanTitle(v.title);
        info.append(h, metaRow);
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
    
    /* ---------- Chips: none by default, one at a time, tap again to clear ---------- */
    let chip = null;
    const chips = $("chips");

    function syncChips() {
        chips.querySelectorAll(".chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.filter === chip)));
    }
    function resetFilters() { chip = null; syncChips(); feed.scrollTop = 0; load(); }
    chips.addEventListener("click", (e) => {
        const c = e.target.closest(".chip");
        if (!c) return;
        chip = chip === c.dataset.filter ? null : c.dataset.filter;
        syncChips();
        feed.scrollTop = 0;
        load();
    });

    const byViews = (a, b) => (Number(b.views || 0) - Number(a.views || 0)) || byDate(a, b);
    const byDate = (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0);

    function updateFeedMore() {
        if (status !== "ready" || (!loadingMore && !loadMoreErr)) {
            feedMore.hidden = true;
            feedMore.replaceChildren();
            return;
        }
        feedMore.hidden = false;
        if (loadingMore) {
            const sp = el("span", "feed-spinner");
            sp.setAttribute("aria-hidden", "true");
            feedMore.replaceChildren(sp, document.createTextNode("Loading more videos..."));
        } else {
            const btn = el("button", "feed-retry", "Retry");
            btn.type = "button";
            btn.addEventListener("click", () => loadMore());
            feedMore.replaceChildren(document.createTextNode("Couldn't load more videos. "), btn);
        }
    }

    function visibleVideos() {
        const cur = current && byId(current);
        if (cur) {
            // Watch screen: "Up next" is every other video, most related first
            return videos.filter((v) => v.surl !== current).sort(byViews)
                .map((v, i) => ({ v, i, s: relatedScore(cur, v) }))
                .sort((x, y) => (y.s - x.s) || (x.i - y.i)).map((x) => x.v);
        }
        return videos; // filtered, searched, and shuffled/sorted on server
    }

    function render() {
        sectionTitle.hidden = !current;
        if (status === "loading") { updateFeedMore(); return showSkeleton(); }
        if (status === "error") { updateFeedMore(); return showState("Couldn't load videos", "Check your connection and try again.", "Retry", load); }
        const list = visibleVideos();
        if (!list.length) {
            updateFeedMore();
            if (current) return showState("No more videos", "You've seen everything for now.");
            if (query) return showState("No results", `Nothing matched “${query}”.`, "Clear search", clearSearch);
            if (chip) return showState("No videos here", "Nothing matches this filter yet.", "Show all videos", resetFilters);
            return showState("No public videos yet", "Play a TeraBox link from Home to get started.", "Go to Home", "/");
        }
        stateBox.hidden = true;
        grid.replaceChildren(...list.map(buildCard));
        updateFeedMore();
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
    function renderActions(v) {
        const save = makeBookmarkBtn(v.surl, "action", "Save");

        const share = el("button", "action", "Share");
        share.type = "button";
        share.addEventListener("click", async () => {
            const url = location.origin + "/public?v=" + encodeURIComponent(v.surl);
            try {
                if (navigator.share) return await navigator.share({ title: cleanTitle(v.title), url });
                await navigator.clipboard.writeText(url);
                share.textContent = "Link copied";
                setTimeout(() => { share.textContent = "Share"; }, 2000);
            } catch (e) {
                if (e && e.name !== "AbortError") prompt("Copy this link", url);
            }
        });

        const report = el("button", "action", "Report");
        report.type = "button";
        report.addEventListener("click", () => {
            window.openReportModal(v.surl, cleanTitle(v.title), () => {
                report.disabled = true;
                report.textContent = "Reported";
            });
        });

        const download = el("button", "action", "Download");
        download.type = "button";
        download.addEventListener("click", () => {
            if (typeof window.openDownloadModal === "function") {
                window.openDownloadModal({
                    surl: v.surl,
                    title: cleanTitle(v.title),
                    size_mb: Number(v.size_mb || 0),
                    duration_s: Number(v.duration_s || 0)
                });
            }
        });

        $("actions").replaceChildren(save, share, download, report);
    }

    let loadedSurl = null;   // video the player is holding right now
    let skipLeave = false;   // true when this script itself closes picture-in-picture
    let parked = false;      // picture-in-picture was closed while the list was open
    const inPip = () => document.pictureInPictureElement === video;

    let savedScroll = 0;   // feed position to restore when the player is closed with Back
    function play(v, fromHistory) {
        // Same video is still loaded behind the list: just show it again, no reload and no extra play count
        const reuse = !page.classList.contains("watching") && loadedSurl === v.surl && Boolean(video.getAttribute("src"));
        if (inPip()) {
            skipLeave = true;
            document.exitPictureInPicture().catch(() => { skipLeave = false; });
        }
        parked = false;
        page.classList.remove("pip-away");
        if (!reuse) try {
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
        $("videoMeta").textContent = metaText(v);
        renderActions(v);
        document.title = lockedTitle + " - YouTeraPlay";
        if (!reuse) {
            // Old video must not keep playing under the new title
            if (typeof stopPlayer === "function") stopPlayer();
            unmuteBtn.hidden = true;
            if (/^https?:\/\//i.test(v.thumbnail_url || "")) video.poster = v.thumbnail_url;
            else video.removeAttribute("poster");
            statusEl.hidden = true;
            // qualities known for cached videos -> player.js builds the settings (quality) menu from them
            window.ytpPreset = (v.cached_12h && v.play_url) ? { qualities: v.qualities || {}, quality: v.quality } : null;
            $("videoUrl").value = (v.cached_12h && v.play_url) ? v.play_url : "https://1024terabox.com/s/" + v.surl;
            $("playButton").click();
            loadedSurl = v.surl;
        } else {
            if (typeof setLoading === "function") setLoading(false);
            if (video.paused) video.play().catch(() => { });
        }
        render();
        feed.scrollTop = 0;
        page.scrollTop = 0;
        if (!fromHistory) {
            // First video adds one history entry (so Back closes the player); switching videos just updates it.
            const st = { watch: v.surl }, url = "?v=" + encodeURIComponent(v.surl) + (returnTo ? "&from=" + returnTo : "");
            try { wasWatching ? history.replaceState(st, "", url) : history.pushState(st, "", url); } catch (_) { }
        }
    }

    // Back from the player -> return to the normal public videos list, exactly as it was
    function closeWatch() {
        if (!page.classList.contains("watching")) return;
        try { if (typeof exitFs === "function") exitFs(); } catch (_) { }
        const keep = inPip();         // picture-in-picture ends only when the user closes it
        if (!keep) {
            try { if (typeof stopPlayer === "function") stopPlayer(); } catch (_) { }
            try { if (typeof setLoading === "function") setLoading(false); } catch (_) { }
            loadedSurl = null;
        }
        page.classList.toggle("pip-away", keep);
        page.classList.remove("watching");
        current = null;
        lockedTitle = "";
        urlInput.value = "";          // a play that is still waiting will not start after Back
        if (!keep) video.removeAttribute("poster");
        unmuteBtn.hidden = true;
        $("actions").replaceChildren();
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

    const byId = (surl) => videos.find((v) => v.surl === surl) || (extra && extra.surl === surl ? extra : undefined);
    grid.addEventListener("click", (e) => {
        const card = e.target.closest(".card[data-surl]");
        const v = card && byId(card.dataset.surl);
        if (v) play(v);
    });
    grid.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (e.target.closest("button")) return;   // bookmark button keeps its own Enter/Space
        const card = e.target.closest(".card[data-surl]");
        const v = card && byId(card.dataset.surl);
        if (v) { e.preventDefault(); e.stopPropagation(); play(v); }
    });

    /* ---------- Coming back from picture-in-picture ---------- */
    function wakePlayer() {
        if (typeof setLoading === "function") setLoading(false);
        if (video.paused) { if (typeof showUI === "function") showUI(); return; }   // play button visible
        const t = video.currentTime;
        setTimeout(() => {                       // picture frozen although "playing": nudge the stream
            if (!video.paused && video.currentTime === t) { video.currentTime = t; video.play().catch(() => { }); }
        }, 1500);
    }
    video.addEventListener("leavepictureinpicture", () => {
        if (skipLeave) { skipLeave = false; return; }
        // Closing the window pauses the video, "expand" keeps it playing: wait a moment to tell them apart
        setTimeout(() => {
            if (inPip()) return;
            if (page.classList.contains("watching")) return wakePlayer();
            if (video.paused) { parked = true; return; }
            const v = byId(loadedSurl);
            if (v) play(v);
        }, 400);
    });
    // A closed picture-in-picture video must never start again out of sight
    video.addEventListener("play", () => { if (parked && !page.classList.contains("watching")) video.pause(); });
    // Play / pause buttons inside the picture-in-picture window
    if ("mediaSession" in navigator) {
        navigator.mediaSession.setActionHandler("play", () => { video.play().catch(() => { }); });
        navigator.mediaSession.setActionHandler("pause", () => { video.pause(); });
    }

    /* ---------- Search (expandable in topbar) ---------- */
    const topbar = document.querySelector(".topbar");
    const searchToggleBtn = $("searchToggleBtn");
    const searchBackBtn = $("searchBackBtn");
    let timer = null;
    function syncSearchIndicator() {
        if (searchToggleBtn) searchToggleBtn.classList.toggle("has-query", Boolean(query));
    }
    function openSearchBar() {
        if (!topbar || page.classList.contains("watching")) return;
        const dd = $("avatarDropdownMenu");
        if (dd) dd.classList.remove("open");
        topbar.classList.add("search-open");
        if (searchToggleBtn) searchToggleBtn.setAttribute("aria-expanded", "true");
        clearBtn.hidden = !qInput.value;
        qInput.focus();
    }
    function closeSearchBar() {
        if (!topbar) return;
        topbar.classList.remove("search-open");
        if (searchToggleBtn) searchToggleBtn.setAttribute("aria-expanded", "false");
    }
    function syncWatchSearch() {
        const watching = page.classList.contains("watching");
        if (searchToggleBtn) searchToggleBtn.hidden = watching;
        if (watching) closeSearchBar();
    }
    new MutationObserver(syncWatchSearch).observe(page, { attributes: true, attributeFilter: ["class"] });
    syncWatchSearch();
    if (searchToggleBtn) searchToggleBtn.addEventListener("click", openSearchBar);
    if (searchBackBtn) searchBackBtn.addEventListener("click", () => { qInput.blur(); closeSearchBar(); });
    function applyQuery(value) {
        const nextQ = value.trim();
        clearBtn.hidden = !qInput.value;
        if (nextQ === query && status === "ready") { syncSearchIndicator(); return; }
        query = nextQ;
        syncSearchIndicator();
        if (status === "ready") { feed.scrollTop = 0; load(); }
    }
    function clearSearch() {
        qInput.value = "";
        applyQuery("");
        if (topbar && topbar.classList.contains("search-open")) qInput.focus();
    }
    qInput.addEventListener("input", () => {
        clearBtn.hidden = !qInput.value;
        clearTimeout(timer);
        timer = setTimeout(() => applyQuery(qInput.value), 250);
    });
    qInput.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
            if (qInput.value) clearSearch();
            else { qInput.blur(); closeSearchBar(); }
        }
    });
    clearBtn.addEventListener("click", clearSearch);
    searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        clearTimeout(timer);
        applyQuery(qInput.value);
        qInput.blur();   // closes the mobile keyboard
        closeSearchBar();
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
        if (e.key === "Escape") { closeDrawer(); closeSearchBar(); }
        if (e.key === "/" && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { e.preventDefault(); openSearchBar(); }
    });

    /* ---------- Data & Infinite Scroll ---------- */
    function buildApiUrl(pageOffset) {
        const params = new URLSearchParams();
        params.set("limit", String(PAGE_SIZE));
        params.set("offset", String(pageOffset));
        if (chip) params.set("filter", chip);
        if (query) params.set("q", query);
        if (!chip && !query) {
            if (!feedSeed) feedSeed = newSeed();
            params.set("seed", feedSeed);
        }
        if (chip === "today") {
            const start = new Date();
            start.setHours(0, 0, 0, 0);
            const end = new Date(start);
            end.setDate(end.getDate() + 1);
            params.set("todayStart", start.toISOString());
            params.set("todayEnd", end.toISOString());
        }
        return "/api/public?" + params.toString();
    }

    function maybeFillFeed() {
        if (status !== "ready" || loadingMore || loadMoreErr || !hasMore) return;
        const rect = feedSentinel.getBoundingClientRect();
        const feedRect = feed.getBoundingClientRect();
        if (rect.top <= Math.max(window.innerHeight, feedRect.bottom) + 500) {
            loadMore();
        }
    }

    async function loadMore() {
        if (status !== "ready" || loadingMore || !hasMore) return;
        const myGen = reqGen;
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        activeCtrl = ctrl;
        loadingMore = true;
        loadMoreErr = false;
        updateFeedMore();
        let gotNew = false;
        try {
            const res = await fetch(buildApiUrl(offset), {
                headers: { Accept: "application/json" },
                ...(ctrl ? { signal: ctrl.signal } : {})
            });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (!data.ok) throw new Error("API error");
            if (myGen !== reqGen) return;
            const raw = Array.isArray(data.videos) ? data.videos : [];
            offset += raw.length;
            hasMore = Boolean(data.hasMore) && raw.length > 0;
            const fresh = [];
            for (const v of raw) {
                if (!v || !v.surl || seenIds.has(v.surl)) continue;
                seenIds.add(v.surl);
                videos.push(v);
                fresh.push(v);
            }
            if (fresh.length) {
                gotNew = true;
                emptyStreak = 0;
                idfCache = null;
                const cur = current && byId(current);
                const toAppend = cur
                    ? fresh.filter((v) => v.surl !== current).sort(byViews)
                        .map((v, i) => ({ v, i, s: relatedScore(cur, v) }))
                        .sort((x, y) => (y.s - x.s) || (x.i - y.i)).map((x) => x.v)
                    : fresh;
                if (toAppend.length) {
                    stateBox.hidden = true;
                    grid.append(...toAppend.map(buildCard));
                }
            } else if (hasMore) {
                emptyStreak += 1;
            }
        } catch (_) {
            if (myGen !== reqGen) return;
            loadMoreErr = true;
        } finally {
            if (myGen === reqGen) {
                loadingMore = false;
                updateFeedMore();
                if (!loadMoreErr && hasMore && (gotNew || emptyStreak < 3)) {
                    requestAnimationFrame(maybeFillFeed);
                }
            }
        }
    }

    let scrollRaf = 0;
    function onFeedScroll() {
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            maybeFillFeed();
        });
    }

    function initInfiniteScroll() {
        if ("IntersectionObserver" in window) {
            const io = new IntersectionObserver((entries) => {
                if (entries.some((e) => e.isIntersecting)) maybeFillFeed();
            }, { root: feed, rootMargin: "0px 0px 500px 0px" });
            io.observe(feedSentinel);
        }
        feed.addEventListener("scroll", onFeedScroll, { passive: true });
        page.addEventListener("scroll", onFeedScroll, { passive: true });
        window.addEventListener("resize", onFeedScroll, { passive: true });
    }

    async function load() {
        if (activeCtrl) { try { activeCtrl.abort(); } catch (_) {} activeCtrl = null; }
        const myGen = ++reqGen;
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        activeCtrl = ctrl;
        videos = [];
        seenIds = new Set();
        offset = 0;
        hasMore = true;
        loadingMore = false;
        loadMoreErr = false;
        emptyStreak = 0;
        idfCache = null;
        feedSeed = (!chip && !query) ? newSeed() : "";
        status = "loading";
        render();
        try {
            const res = await fetch(buildApiUrl(0), {
                headers: { Accept: "application/json" },
                ...(ctrl ? { signal: ctrl.signal } : {})
            });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (!data.ok) throw new Error("API error");
            if (myGen !== reqGen) return;
            if (data.seed && !feedSeed) feedSeed = data.seed;
            const raw = Array.isArray(data.videos) ? data.videos : [];
            offset = raw.length;
            hasMore = Boolean(data.hasMore) && raw.length > 0;
            for (const v of raw) {
                if (!v || !v.surl || seenIds.has(v.surl)) continue;
                seenIds.add(v.surl);
                videos.push(v);
            }
            idfCache = null;
            status = "ready";
        } catch (_) {
            if (myGen !== reqGen) return;
            status = "error";
        }
        render();
        if (status === "ready" && !current) {
            const wanted = new URLSearchParams(location.search).get("v");
            if (wanted && !byId(wanted)) {
                if (returnTo && handoff && handoff.video && handoff.video.surl === wanted) {
                    extra = handoff.video;
                    extra._tok = titleTokens(extra.title);
                } else {
                    try {
                        const r1 = await fetch("/api/public?surl=" + encodeURIComponent(wanted), { headers: { Accept: "application/json" } });
                        if (r1.ok) {
                            const d1 = await r1.json();
                            if (d1 && d1.ok && Array.isArray(d1.videos) && d1.videos[0]) {
                                extra = d1.videos[0];
                                extra._tok = titleTokens(extra.title);
                            }
                        }
                    } catch (_) {}
                }
            }
            if (myGen !== reqGen) return;
            const v = wanted && byId(wanted);
            if (v) {
                // player.js must be loaded before a shared link can start playing
                if (document.readyState === "loading") await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
                try {
                    if (returnTo) history.replaceState({ watch: v.surl }, "");   // Back leaves straight to that list
                    else history.replaceState(null, "", location.pathname);
                } catch (_) { }
                play(v, Boolean(returnTo));
            }
        }
        if (status === "ready") requestAnimationFrame(maybeFillFeed);
    }
    /* ---------- Watch screen controls ---------- */
    backBtn.addEventListener("click", () => {
        if (returnTo) {
            if (handoff && handoff.from === returnTo && history.length > 1) history.back();
            else location.replace("/" + returnTo);
        }
        else if (history.state && history.state.watch) history.back();
        else closeWatch();
    });
    const syncVideoUi = () => {
        $("videoContainer").classList.toggle("is-playing", !video.paused);
        unmuteBtn.hidden = !(current && video.muted && !video.paused);
    };
    ["play", "playing", "pause", "ended", "emptied", "volumechange"].forEach((ev) => video.addEventListener(ev, syncVideoUi));
    unmuteBtn.addEventListener("click", () => {
        video.muted = false;
        if (!video.volume) video.volume = 1;
    });
    // Typing in the login popup must not trigger the player's keyboard shortcuts
    $("authModal").addEventListener("keydown", (e) => e.stopPropagation());

    document.addEventListener("DOMContentLoaded", () => {
        // after the player controls, so Back can fade together with them (see public.css)
        $("videoContainer").append(backBtn);
        // Limit reached: say so inside the player instead of leaving it blank
        const quota = window.YTPQuota;
        if (!quota) return;
        const canPlay = quota.canPlay;
        quota.canPlay = async () => {
            const ok = await canPlay();
            if (!ok && current && typeof showError === "function") {
                let isLoggedIn = false;
                try { isLoggedIn = Boolean(localStorage.getItem("ytp_auth_token")); } catch (_) {}
                showError(isLoggedIn
                    ? "Play limit reached. Please try again after the reset."
                    : "Play limit reached. Log in for more plays, or try again after the reset.");
            }
            return ok;
        };
    });

    let lastTok = getAuthTok();
    window.addEventListener("ytp:auth-change", () => {
        if (getAuthTok() === lastTok) return;
        lastTok = getAuthTok();
        loadBookmarkIds().then(() => {
            render();
            const v = current && byId(current);
            if (v) renderActions(v);
        });
    });

    initInfiniteScroll();
    loadBookmarkIds().then(() => { load(); });
    window.addEventListener("storage", () => { loadBookmarkIds().then(() => { if (typeof render === "function") render(); }); });
})();
