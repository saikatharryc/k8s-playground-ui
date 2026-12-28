/* Terminal: visible scrollback, arrow-key history, tab completion, aliases, and etcdctl. */
(function () {
'use strict';
const $ = id => document.getElementById(id), input = $('cmd'), screen = $('term');
const KEY = 'kube-playground-term';
let mem = { history: [], aliases: { k: 'kubectl' } };
try { mem = Object.assign(mem, JSON.parse(localStorage.getItem(KEY)) || {}); } catch (e) { /* storage blocked: history lasts until reload */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch (e) {} };
let pos = mem.history.length;

function print(text, cls) { const d = document.createElement('div'); d.textContent = text; if (cls) d.className = cls; screen.appendChild(d); $('termbox').scrollTop = 1e9; }
UI.print = print;
const HELP = 'kubectl ...            (kubectl help lists the verbs)\netcdctl ...            (etcdctl help)\nalias k=kubectl        alias kgp="kubectl get pods -A"\nalias | unalias NAME | history | clear\n↑ ↓ walk history, Tab completes, Ctrl+L clears';

function expand(line) {
  const seen = new Set();
  for (;;) {
    const word = line.split(/\s+/)[0];
    if (!Object.hasOwn(mem.aliases, word) || seen.has(word)) return line;
    seen.add(word); line = mem.aliases[word] + line.slice(word.length);
  }
}
function run(raw) {
  const line = raw.trim();
  print('$ ' + line, 'cmdline');
  if (!line) return;
  if (mem.history[mem.history.length - 1] !== line) mem.history.push(line);
  mem.history = mem.history.slice(-100); pos = mem.history.length; save();
  const word = line.split(/\s+/)[0];
  if (word === 'clear') { screen.textContent = ''; return; }
  if (word === 'help') return print(HELP);
  if (word === 'history') return print(mem.history.map((h, i) => String(i + 1).padStart(4) + '  ' + h).join('\n'));
  if (word === 'alias') {
    const rest = line.slice(5).trim();
    if (!rest) return print(Object.entries(mem.aliases).map(([n, v]) => "alias " + n + "='" + v + "'").join('\n') || 'no aliases');
    const m = rest.match(/^([\w.-]+)=(?:'([^']*)'|"([^"]*)"|(.+))$/);
    if (!m) return print('usage: alias name="command"', 'bad');
    mem.aliases[m[1]] = m[2] || m[3] || m[4] || ''; save(); return;
  }
  if (word === 'unalias') { const n = line.split(/\s+/)[1]; if (!Object.hasOwn(mem.aliases, n || '')) return print('unalias: ' + (n || '') + ': not found', 'bad'); delete mem.aliases[n]; save(); return; }
  const full = expand(line), cmd = full.split(/\s+/)[0];
  if (cmd === 'kubectl') return UI.exec(full);
  if (cmd === 'etcdctl' && UI.etcdctl) return UI.etcdctl(full);
  print('bash: ' + cmd + ': command not found' + (/^(get|describe|delete)$/.test(cmd) ? ' (did you mean kubectl ' + cmd + '?)' : ''), 'bad');
}
function complete() {
  const words = input.value.split(' '), last = words.pop();
  if (!last) return;
  const s = K.state, pool = words.length ? ['get', 'describe', 'delete', 'scale', 'patch', 'drain', 'cordon', 'uncordon', 'pods', 'deploy', 'svc', 'nodes', 'pvc', 'netpol', '-n', '-A']
    .concat(Object.keys(s.ns), Object.values(s.pods).map(p => p.name), Object.keys(s.nodes), Object.values(s.deployments).map(d => d.name)) : ['kubectl', 'etcdctl', 'alias', 'history', 'clear', 'help'].concat(Object.keys(mem.aliases));
  const hits = [...new Set(pool.filter(x => x.startsWith(last)))];
  if (hits.length === 1) input.value = words.concat(hits[0]).join(' ') + ' ';
  else if (hits.length) print(hits.join('  '), 'muted');
}
input.addEventListener('keydown', e => {
  if (e.key === 'Enter') { const v = input.value; input.value = ''; run(v); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); pos = Math.max(0, Math.min(mem.history.length, pos + (e.key === 'ArrowUp' ? -1 : 1))); input.value = mem.history[pos] || ''; }
  else if (e.key === 'Tab' && input.value.trim()) { e.preventDefault(); complete(); }
  else if (e.key === 'l' && e.ctrlKey) { e.preventDefault(); screen.textContent = ''; }
});
$('termbox').addEventListener('click', () => { if (!String(getSelection())) input.focus({ preventScroll: true }); });
print('Kube Playground shell. Type help. "k" is already an alias for kubectl.', 'muted');
})();
