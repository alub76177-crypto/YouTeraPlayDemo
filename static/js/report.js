(function () {
  let cachedEmail = null;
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

  async function fetchReportEmail() {
    if (cachedEmail !== null) return cachedEmail;
    try {
      const r = await fetch("/api/report/config");
      const d = await r.json();
      if (d && d.ok && d.email) {
        cachedEmail = d.email;
        return cachedEmail;
      }
    } catch (_) {}
    return "";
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
        <textarea id="ytpReportDetails" rows="3" maxlength="400" placeholder="Apna reason type karein (optional)..."></textarea>
        <div id="ytpReportMsg"></div>
        <div class="ytp-report-actions">
          <button type="button" id="ytpReportCopy">Copy Details</button>
          <div class="ytp-report-btns">
            <button type="button" id="ytpReportCancel">Cancel</button>
            <button type="button" id="ytpReportSubmit">Send Report</button>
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
      const email = await fetchReportEmail();
      const { reason, details } = readForm();
      const text =
        `To: ${email || "(not configured)"}\n` +
        `Video Title: ${activeTarget.title}\n` +
        `SURL: ${activeTarget.surl}\n` +
        `Reason: ${reason}\n` +
        `Details: ${details || "N/A"}\n` +
        `Link: ${location.origin}/public?v=${encodeURIComponent(activeTarget.surl)}`;
      try {
        await navigator.clipboard.writeText(text);
        setMsg("Details copy ho gayi hain!", "#4ade80");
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

  async function handleSubmit() {
    const btn = document.getElementById("ytpReportSubmit");
    const { reason, details } = readForm();
    const combinedReason = details ? `${reason} - ${details}` : reason;

    btn.disabled = true;
    btn.textContent = "Submitting...";
    setMsg("");

    let email = cachedEmail || "";
    try {
      const r = await fetch("/api/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ surl: activeTarget.surl, reason: combinedReason })
      });
      const data = await r.json().catch(() => ({}));
      if (data && data.report_email) {
        email = data.report_email;
        cachedEmail = email;
      }
      if (!r.ok && r.status !== 409) {
        setMsg(data.error || "Report save nahi hua, phir try karein.", "#f87171");
      } else if (typeof activeTarget.onSuccess === "function") {
        activeTarget.onSuccess();
      }
    } catch (_) {
      setMsg("Network error, email open kiya ja raha hai...", "#fbbf24");
    }

    if (!email) email = await fetchReportEmail();

    if (email) {
      const pageUrl = `${location.origin}/public?v=${encodeURIComponent(activeTarget.surl)}`;
      const subject = encodeURIComponent(`Video Report: ${reason} (${activeTarget.surl})`);
      const body = encodeURIComponent(
        `Video Title: ${activeTarget.title}\n` +
        `SURL / ID: ${activeTarget.surl}\n` +
        `Reason: ${reason}\n` +
        `Details: ${details || "N/A"}\n` +
        `Video Link: ${pageUrl}`
      );

      const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
      if (isMobile) {
        window.location.href = `mailto:${email}?subject=${subject}&body=${body}`;
      } else {
        const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}&su=${subject}&body=${body}`;
        window.open(gmailUrl, "_blank", "noopener,noreferrer");
      }
    } else {
      setMsg("REPORT_EMAIL .env mein set nahi hai.", "#f87171");
    }

    btn.disabled = false;
    btn.textContent = "Send Report";
    document.getElementById("ytpReportModal").classList.remove("open");
  }

  window.openReportModal = function (surl, title, onSuccess) {
    ensureModal();
    activeTarget = {
      surl: surl || "",
      title: title || "Video",
      onSuccess: typeof onSuccess === "function" ? onSuccess : null
    };
    document.getElementById("ytpReportTitle").textContent = activeTarget.title;
    document.getElementById("ytpReportDetails").value = "";
    setMsg("");
    document.getElementById("ytpReportModal").classList.add("open");
    fetchReportEmail();
  };
})();
