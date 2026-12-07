// Runs on my.nextdns.io logs pages. When the page was opened by this extension
// (the popup's "Open logs" button adds a #lens=… marker), it applies the
// configured filters once: device + "Blocked Queries Only".
//
// The NextDNS logs page keeps these filters in in-app React state only (not in
// the URL or storage), so they are set by driving the real controls. Clicking
// elements from this isolated-world script dispatches real DOM events that
// React's listeners handle (verified for both the dropdown items and the
// checkbox). Selectors are kept narrow and the marker is cleared afterward so a
// manual refresh or later manual filter change is never overridden.

(function () {
  function parseLens() {
    const m = location.hash.match(/[#&]lens=([^&]+)/);
    if (!m) return null;
    try { return JSON.parse(decodeURIComponent(m[1])); } catch (e) { return null; }
  }

  const lens = parseLens();
  if (!lens) return;                               // not launched by the extension
  if (!/\/logs\/?$/.test(location.pathname)) return; // not the logs page

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeoutMs, step) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let v;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(step || 250);
    }
  }

  function deviceToggle() {
    return [...document.querySelectorAll('button.dropdown-toggle')].find((b) => {
      const t = (b.textContent || '').trim();
      return t === 'All devices' || t === lens.device;
    });
  }
  function logOptionsBtn() {
    return document.querySelector('button[aria-label="Log options"]');
  }

  async function selectDevice(name) {
    const tg = deviceToggle();
    if (!tg) return false;
    if ((tg.textContent || '').trim() === name) return true; // already selected
    tg.click();
    const menu = await waitFor(() => document.querySelector('.dropdown-menu.show'), 3000);
    if (!menu) return false;
    // Exact match only — device names like "Laptop" / "Laptop-Work" overlap.
    const item = [...menu.querySelectorAll('a.dropdown-item, button.dropdown-item')]
      .find((el) => (el.textContent || '').trim() === name);
    if (!item) { tg.click(); return false; } // close the menu we opened
    item.click();
    await sleep(300);
    return true;
  }

  async function setBlockedOnly() {
    const btn = logOptionsBtn();
    if (!btn) return false;
    // Open the options popover if needed, then check the box. We deliberately
    // leave the popover open: on this page, collapsing it via its own button
    // cancels the "Blocked Queries Only" toggle. Its content is a small inline
    // row, not a blocking overlay, so leaving it open is unobtrusive.
    if (btn.getAttribute('aria-expanded') !== 'true') { btn.click(); await sleep(300); }
    const cb = await waitFor(() => document.getElementById('blocked-queries-only'), 2500);
    if (cb && !cb.checked) { cb.click(); await sleep(300); }
    return !!(cb && cb.checked);
  }

  (async function run() {
    const ready = await waitFor(() => logOptionsBtn() && deviceToggle(), 20000);
    if (!ready) return; // toolbar never appeared (e.g. redirected to login)
    if (lens.device) { try { await selectDevice(lens.device); } catch (e) { /* best effort */ } }
    if (lens.blockedOnly) { try { await setBlockedOnly(); } catch (e) { /* best effort */ } }
    // Remove the marker so refresh / later manual changes aren't re-applied.
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  })();
})();
