(function () {
  let info = null;       // server check: report email + user id/gmail
  let activeTarget = { surl: "", title: "", onSuccess: null };

  const REASONS = [
    "Copyright",
    "DMCA Takedown",
    "Adult / 18+ Content",
    "Illegal / Harmful Content",
    "Broken / Not Playing",
    "Spam / Misleading",
    "Other"
  ];

  function loadStyles() {
    if (document.getElementById("ytpReportCss")) return;
    const link = document.createElement("link");
    link.id = "ytpReportCss";
    link.rel = "stylesheet";
    link.href = "/static/css/report.css";
    document.head.appendChild(link);
  }

  const authHeaders = () => ({ Authorization: "Bearer " + (localStorage.getItem("ytp_auth_token") || "") });

  function needLogin() {
    document.getElementById("ytpReportModal")?.classList.remove("open");
    if (typeof window.openAuthModal === "function") window.openAuthModal("login");
    else alert("Please log in to report a video.");
  }

  function ensureModal() {
    loadStyles();
    if (document.getElementById("ytpReportModal")) return;

    const modal = document.createElement("div");
    modal.id = "ytpReportModal";

    const radiosHtml = REASONS.map(
      (r, i) => `
      <label>
        <input type="radio" name="ytpReportReason" value="${r}" ${i === 0 ? "checked" : ""}>
        <span>${r}</span>
      </label>`
    ).join("");

    modal.innerHTML = `
      <div class="ytp-report-card">
        <div class="ytp-report-head">
          <h3>Report Video</h3>
          <button type="button" id="ytpReportClose">&times;</button>
        </div>
        <p id="ytpReportTitle"></p>
        <div class="ytp-report-reasons">${radiosHtml}</div>
        <textarea id="ytpReportDetails" rows="3" maxlength="400" placeholder="Describe your reason (optional)..."></textarea>
        <div id="ytpReportMsg"></div>
        <div class="ytp-report-actions">
          <button type="button" id="ytpReportCopy">Copy Details</button>
          <div class="ytp-report-btns">
            <button type="button" id="ytpReportCancel">Cancel</button>
            <button type="button" id="ytpReportSubmit">Email Report</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const close = () => { modal.classList.remove("open"); };
    modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
    document.getElementById("ytpReportClose").onclick = close;
    document.getElementById("ytpReportCancel").onclick = close;

    document.getElementById("ytpReportCopy").onclick = async () => {
      if (!info) return;
      const text = `To: ${info.email}\n${mailBody()}`;
      try {
        await navigator.clipboard.writeText(text);
        setMsg("Details copied!", "#4ade80");
      } catch (_) {
        prompt("Copy report details:", text);
      }
    };

    document.getElementById("ytpReportSubmit").onclick = handleSubmit;
  }

  function readForm() {
    const checked = document.querySelector('input[name="ytpReportReason"]:checked');
    const reason = checked ? checked.value : "Other";
    const details = (document.getElementById("ytpReportDetails").value || "").trim();
    return { reason, details };
  }

  function setMsg(text, color) {
    const el = document.getElementById("ytpReportMsg");
    if (!el) return;
    el.style.color = color || "#fbbf24";
    el.textContent = text || "";
  }

  function mailBody() {
    const { reason, details } = readForm();
    return `Video Title: ${activeTarget.title}\n` +
      `SURL / ID: ${activeTarget.surl}\n` +
      `Reason: ${reason}\n` +
      `Details: ${details || "N/A"}\n` +
      `User ID: ${info.user_id}\n` +
      `User Email: ${info.user_email}\n` +
      `Video Link: ${location.origin}/public?v=${encodeURIComponent(activeTarget.surl)}`;
  }

  // Ek hi click: report save + email app open (await nahi, warna popup block hota hai)
  function handleSubmit() {
    if (!info) return;
    const { reason } = readForm();
    saveReport();
    const subject = encodeURIComponent(`Video Report: ${reason} (${activeTarget.surl}) - User ${info.user_id}`);
    const body = encodeURIComponent(mailBody());
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
      window.location.href = `mailto:${info.email}?subject=${subject}&body=${body}`;
    } else {
      window.open(`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(info.email)}&su=${subject}&body=${body}`, "_blank", "noopener,noreferrer");
    }
  }

  async function saveReport() {
    const btn = document.getElementById("ytpReportSubmit");
    const { reason, details } = readForm();
    const target = activeTarget;
    btn.disabled = true;
    try {
      const r = await fetch("/api/report", {
        method: "POST",
        keepalive: true, // email app khulne par bhi request poori ho
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ surl: target.surl, reason: details ? `${reason} - ${details}` : reason })
      });
      const data = await r.json().catch(() => ({}));
      if (r.status === 401) return needLogin();
      if (!r.ok) {
        setMsg(data.error || "Could not save report. Please try again.", "#f87171");
        btn.disabled = false;
        return;
      }
      if (target.onSuccess) target.onSuccess();
      setMsg("Report submitted.", "#4ade80");
    } catch (_) {
      setMsg("Network error. Please try again.", "#f87171");
      btn.disabled = false;
    }
  }

  async function checkAllowed(target) {
    const btn = document.getElementById("ytpReportSubmit");
    try {
      const r = await fetch("/api/report/check?surl=" + encodeURIComponent(target.surl), { headers: authHeaders() });
      const data = await r.json().catch(() => ({}));
      if (target !== activeTarget) return;
      if (r.status === 401) return needLogin();
      if (!r.ok) return setMsg(data.error || "Reporting is unavailable right now. Please try again later.", "#f87171");
      if (!data.email) return setMsg("Reporting is temporarily unavailable.", "#f87171");
      info = data;
      btn.disabled = false;
    } catch (_) {
      setMsg("Network error. Please try again.", "#f87171");
    }
  }

  window.openReportModal = function (surl, title, onSuccess) {
    if (!localStorage.getItem("ytp_auth_token")) return needLogin();
    ensureModal();
    activeTarget = {
      surl: surl || "",
      title: title || "Video",
      onSuccess: typeof onSuccess === "function" ? onSuccess : null
    };
    document.getElementById("ytpReportTitle").textContent = activeTarget.title;
    document.getElementById("ytpReportDetails").value = "";
    setMsg("");
    info = null;
    const btn = document.getElementById("ytpReportSubmit");
    btn.disabled = true;
    document.getElementById("ytpReportModal").classList.add("open");
    checkAllowed(activeTarget);
  };
})();
