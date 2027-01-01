(function () {
  var body = document.body;
  if (!body) return;

  // 1. Light theme turant lagayein (header paint hone se pehle)
  try {
    if (localStorage.getItem("ytp_theme") === "light") {
      document.documentElement.classList.add("light-theme");
      body.classList.add("light-theme");
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", "#ffffff");
    }
  } catch (_) {}

  // 2. Saved session ho to LOGIN/SIGNUP button flash rokein
  var initial = "";
  try {
    var token = localStorage.getItem("ytp_auth_token");
    var rawUser = localStorage.getItem("ytp_auth_user");
    if (token && rawUser) {
      var user = JSON.parse(rawUser);
      if (user && typeof user === "object") {
        body.classList.add("ytp-has-auth");
        var name = String(user.username || user.email || "U").trim();
        initial = name ? name.charAt(0).toUpperCase() : "U";
      }
    }
  } catch (_) {}

  if (!body.classList.contains("ytp-has-auth")) return;

  // Avatar letter ko parse hote hi user ke initial par set karein
  var obs = null;
  function fillLetter() {
    var el = document.getElementById("headerAvatarLetter");
    if (!el) return false;
    if (initial) el.textContent = initial;
    return true;
  }
  if (!fillLetter() && typeof MutationObserver !== "undefined") {
    obs = new MutationObserver(function () {
      if (fillLetter() && obs) {
        obs.disconnect();
        obs = null;
      }
    });
    obs.observe(body, { childList: true, subtree: true });
  }

  // auth.js run hone ke baad temporary class hata dein
  document.addEventListener("DOMContentLoaded", function () {
    if (obs) {
      obs.disconnect();
      obs = null;
    }
    setTimeout(function () {
      body.classList.remove("ytp-has-auth");
    }, 0);
  });
})();
