(function () {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  document.title = path === "/premium"
    ? "Buy Premium — YouTeraPlay"
    : path === "/api-docs"
      ? "API — YouTeraPlay"
      : "Coming Soon — YouTeraPlay";

  document.querySelectorAll(".drawer-item[data-nav]").forEach((el) => {
    el.classList.toggle("active", el.dataset.nav === path);
  });
})();
