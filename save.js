/* Auto-save to this browser's localStorage, so a reload (or a static host like GitHub Pages) keeps your cluster. */
(function () {
'use strict';
const KEY = 'kube-playground-v1', badge = document.getElementById('saved');
let timer;
function save() {
  clearTimeout(timer); timer = null;
  try { K.state.ipn = K.counter(); localStorage.setItem(KEY, JSON.stringify(K.state)); badge.textContent = '✓ saved in this browser'; }
  catch (e) { badge.textContent = 'not saved: browser storage is blocked'; }
}
try { const raw = localStorage.getItem(KEY); if (raw && K.load(JSON.parse(raw))) { K.log('Restored your saved cluster. Reset starts fresh.', 'ok'); UI.refresh(); } }
catch (e) { /* unreadable or blocked storage: keep the fresh cluster */ }
/* throttled, not debounced: constant cluster activity must not postpone the save forever */
K.onChange(() => { if (!timer) timer = setTimeout(save, 600); });
addEventListener('pagehide', save);
})();
