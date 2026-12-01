(function () {
  var stored = null;
  try { stored = localStorage.getItem('fx-theme'); } catch (e) {}
  var light = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  var theme = stored === 'dark' || stored === 'light' ? stored : light ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
})();
