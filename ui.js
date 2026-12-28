/* Cluster view, Build / Inspect / Break panels, packet animation, mini kubectl. */
(function () {
'use strict';
const $ = id => document.getElementById(id);
const UI = window.UI = {};
const P = window.PANELS = window.PANELS || [];
const esc = UI.esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let S, tab = 'build', sel = null, paused = false, timer, toastT;
const seen = new Map();
const opts = (list, cur) => list.map(v => '<option' + (v === cur ? ' selected' : '') + '>' + esc(v) + '</option>').join('');
const validName = n => /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/.test(n);
const labelStr = l => Object.entries(l || {}).map(([k, v]) => k + '=' + v).join(',');
const parseLabels = s => Object.fromEntries(s.split(',').map(x => x.trim().split('=')).filter(x => x[0] && x[1]));

UI.toast = (msg, ok) => { const t = $('toast'); t.textContent = msg; t.className = ok === false ? 'bad' : ok ? 'ok' : ''; t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => t.style.display = 'none', 4000); };
/* On a phone the cluster is above the panel: scroll up to show the packets, then return */
const narrow = () => innerWidth <= 900;
UI.showCluster = () => { if (!narrow()) return () => {}; const y = scrollY; $('edge').scrollIntoView(); return () => setTimeout(() => scrollTo(0, y), 700); };

/* ---------- redrawing without losing clicks, focus, animations or open <details> ---------- */
const keyOf = n => n.dataset ? n.dataset.pick || n.dataset.anchor || n.dataset.tab : '';
function sync(a, b) {
  const wanted = new Set([...b.children].map(keyOf)), old = new Map();
  [...a.children].forEach(c => { const k = keyOf(c); if (k) wanted.has(k) ? old.set(k, c) : c.remove(); });
  let cur = a.firstChild;
  [...b.childNodes].forEach(n => {
    const k = keyOf(n), m = k ? old.get(k) : cur && !keyOf(cur) && cur.nodeName === n.nodeName ? cur : null;
    if (!m) return a.insertBefore(n, cur);
    if (m === cur) cur = cur.nextSibling; else a.insertBefore(m, cur);
    if (n.nodeType === 3) { if (m.data !== n.data) m.data = n.data; return; }
    [...m.attributes].forEach(x => { if (!n.hasAttribute(x.name)) m.removeAttribute(x.name); });
    [...n.attributes].forEach(x => { if (m.getAttribute(x.name) !== x.value) m.setAttribute(x.name, x.value); });
    sync(m, n);
  });
  while (cur) { const next = cur.nextSibling; cur.remove(); cur = next; }
}
const morph = (el, html) => { const t = document.createElement('template'); t.innerHTML = html; sync(el, t.content); };
/* remember what the user opened, scrolled and focused in a panel; call the result after rebuilding it */
UI.keep = el => {
  const a = document.activeElement, id = b => JSON.stringify(b.dataset);
  const focus = a && a.tagName === 'BUTTON' && el.contains(a) ? id(a) : null;
  const named = () => { const n = {}; return [...el.querySelectorAll('details')].map(d => { const t = d.querySelector('summary').textContent; return [t + (n[t] = (n[t] || 0) + 1), d]; }); };
  const open = new Set(named().filter(x => x[1].open).map(x => x[0])), boxes = () => [...el.querySelectorAll('.card,pre')], scroll = boxes().map(x => [x.scrollLeft, x.scrollTop]);
  return () => {
    named().forEach(([k, d]) => { if (open.has(k)) d.open = true; });
    boxes().forEach((x, i) => { if (scroll[i]) [x.scrollLeft, x.scrollTop] = scroll[i]; });
    const b = focus && [...el.querySelectorAll('button')].find(x => id(x) === focus); if (b) b.focus({ preventScroll: true });
  };
};
/* a redraw between press and release would swallow the click, so panels wait for the release */
UI.pressing = false;
let releaseT;
const release = () => { clearTimeout(releaseT); if (UI.pressing) releaseT = setTimeout(() => { UI.pressing = false; UI.refresh(); }, 50); };
addEventListener('pointerdown', () => { clearTimeout(releaseT); UI.pressing = true; }, true);
['pointerup', 'pointercancel'].forEach(ev => addEventListener(ev, release, true));
addEventListener('blur', release); // the window itself, not an input inside it
addEventListener('pointermove', e => { if (!e.buttons) release(); }, true);

const result = r => { if (r && !r.ok) UI.toast(r.error, false); return r; };

/* ---------- packet animation ---------- */
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs) { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); $('fx').appendChild(e); return e; }
function center(name) {
  const el = document.querySelector('[data-anchor="' + CSS.escape(name) + '"]'); if (!el) return null;
  const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 30) };
}
UI.fly = function (anchors, o) {
  o = o || {};
  const color = o.ok === false ? 'var(--bad)' : 'var(--ok)', names = anchors.filter((a, i) => a && a !== anchors[i - 1]);
  return new Promise(done => {
    if (!names.length) return done();
    const dot = svg('circle', { r: 7, style: 'fill:' + color }), text = svg('text', { style: 'fill:var(--text);font-size:11px' }), trail = [];
    text.textContent = o.label || '';
    let i = 0, t0 = null;
    const dur = reduce ? 1 : 420;
    const end = last => {
      dot.remove(); text.remove();
      if (last) {
        const ring = svg('circle', { cx: last.x, cy: last.y, r: 6, style: 'fill:none;stroke-width:4;stroke:' + color });
        const x = svg('text', { x: last.x, y: last.y + 6, 'text-anchor': 'middle', style: 'font-size:18px;font-weight:700;fill:' + color });
        x.textContent = o.ok === false ? '✕' : '✓';
        let n = 0; const grow = setInterval(() => { ring.setAttribute('r', 6 + ++n * 3); ring.style.opacity = 1 - n / 12; if (n >= 12) { clearInterval(grow); ring.remove(); x.remove(); } }, 45);
      }
      setTimeout(() => trail.forEach(l => l.remove()), 900); done();
    };
    const step = ts => {
      const a = center(names[i]), b = center(names[i + 1] || names[i]);
      if (!a || !b) { if (++i >= names.length - 1) return end(a); return requestAnimationFrame(step); }
      if (t0 === null) t0 = ts;
      const k = Math.min(1, (ts - t0) / dur), x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k;
      dot.setAttribute('cx', x); dot.setAttribute('cy', y); text.setAttribute('x', x + 10); text.setAttribute('y', y - 8);
      if (k < 1) return requestAnimationFrame(step);
      trail.push(svg('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, style: 'stroke-width:2;stroke-dasharray:4 4;opacity:.6;stroke:' + color }));
      t0 = null; if (++i >= names.length - 1) return end(b);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
};
/* show the API request path for the last create/delete */
let lastShown = null;
function animateApi() {
  const r = K.lastRequest; if (!r || r === lastShown) return; lastShown = r;
  const path = ['who', 'api'];
  if (r.ok) { path.push('etcd'); if (r.verb !== 'delete' && (r.kind === 'Deployment' || r.kind === 'Pod')) { if (r.kind === 'Deployment') path.push('cm'); path.push('sched'); } }
  UI.fly(path, { ok: r.ok, label: r.verb + ' ' + r.kind });
}

/* ---------- cluster view ---------- */
const CP = [['apiserver', 'api', 'API server'], ['etcd', 'etcd', 'etcd'], ['scheduler', 'sched', 'Scheduler'], ['controller', 'cm', 'Controllers'], ['coredns', 'coredns', 'kube-dns<br><span class="muted">CoreDNS pods</span>']];
const chip = (anchor, inner, pick, cls) => '<div class="chip ' + (cls || '') + (sel && sel === pick ? ' sel' : '') + '" data-anchor="' + esc(anchor) + '" data-pick="' + esc(pick || '') + '" tabindex="0">' + inner + '</div>';
function podHtml(p) {
  const now = performance.now(); if (!seen.has(p.id)) seen.set(p.id, now);
  const fresh = now - seen.get(p.id) < 400;
  const state = p.phase === 'Running' && !p.ready ? 'Running · not ready' : p.phase;
  return '<div class="pod ' + p.phase + (p.phase === 'Running' && !p.ready ? ' notready' : '') + (fresh ? ' new' : '') + (sel === 'pod|' + p.id ? ' sel' : '') + '" data-anchor="pod:' + p.id + '" data-pick="pod|' + p.id + '" tabindex="0"><b>' + esc(p.name) + '</b><br><span class="muted">' + esc(p.ns) + ' · ' + esc(state) + (p.restarts ? ' ↻' + p.restarts : '') + (p.privileged ? ' · ⚠ priv' : '') + '</span>' + (UI.life ? UI.life(p) : '') + '</div>';
}
function drawCluster() {
  $('clock').textContent = 't=' + Math.floor(S.t) + 's';
  morph($('who'), 'kubectl as <b>' + esc(S.actingAs) + '</b>'); $('who').dataset.anchor = 'who';
  morph($('edge'), chip('internet', '🌍 Internet', '') +
    Object.entries(S.ingresses).map(([k, i]) => chip('ingress', '🚪 Ingress<br><span class="muted">' + esc(i.host) + '</span>', 'Ingress|' + k)).join('') + chip('external', '☁ 8.8.8.8', ''));
  morph($('control'), CP.map(([k, a, label]) => chip(a, label + '<br><span class="' + (S.cp[k] ? 'ok' : 'bad') + '">' + (S.cp[k] ? '● up' : '● DOWN') + '</span>' + (UI.activity ? UI.activity(k) : ''), 'cp|' + k, S.cp[k] ? '' : 'down')).join(''));
  const pods = Object.values(S.pods), pending = pods.filter(p => !p.node);
  morph($('nodes'), Object.values(S.nodes).map(n => {
    const used = K.usedCpu(n.name), flags = [n.status !== 'Ready' ? 'NotReady' : '', n.down ? 'powered off' : '', n.cordoned ? 'cordoned' : '', !n.kubeProxy ? 'kube-proxy ✕' : '', n.kubelet === false ? 'kubelet ✕' : '', !n.netOK ? 'CNI ✕' : ''].filter(Boolean);
    return '<div class="node' + (n.down || n.status !== 'Ready' ? ' down' : n.cordoned ? ' cord' : '') + '" data-anchor="node:' + esc(n.name) + '"><div class="chip' + (sel === 'Node|' + n.name ? ' sel' : '') + '" data-pick="Node|' + esc(n.name) + '" tabindex="0"><b>🖥 ' + esc(n.name) + '</b> <span class="' + (flags.length ? 'bad' : 'ok') + '">' + esc(flags.join(', ') || 'Ready') + '</span></div><div class="muted">cpu ' + used + 'm / ' + n.cpu + 'm</div><div class="bar"><i style="width:' + Math.min(100, used / n.cpu * 100) + '%"></i></div>' + '<div class="chip agent' + (sel === 'kubelet|' + n.name ? ' sel' : '') + (n.kubelet !== false && !n.down ? '' : ' down') + '" data-pick="kubelet|' + esc(n.name) + '" tabindex="0">⚙ kubelet <span class="' + (n.kubelet !== false && !n.down ? 'ok">● runs ' + pods.filter(p => p.node === n.name).length + ' pods' : 'bad">✕ not reporting') + '</span></div>' + '<div class="chip agent' + (sel === 'proxy|' + n.name ? ' sel' : '') + (n.kubeProxy && !n.down ? '' : ' down') + '" data-pick="proxy|' + esc(n.name) + '" tabindex="0">🔧 kube-proxy <span class="' + (n.kubeProxy && !n.down ? 'ok">● rules in sync' : 'bad">✕ stopped · rules stale') + '</span></div>' + pods.filter(p => p.node === n.name).map(podHtml).join('') + '</div>';
  }).join('') + (pending.length ? '<div class="node"><b class="warn">⏳ Unscheduled</b>' + pending.map(podHtml).join('') + '</div>' : ''));
  morph($('svcs'), Object.entries(S.services).map(([k, s]) => chip('svc:' + k, '🔀 <b>' + esc(k) + '</b><br><span class="muted">' + s.type + ' :' + s.port + '</span><br><span class="' + (s.endpoints.length ? 'ok' : 'bad') + '">' + s.endpoints.length + ' endpoints</span>', 'Service|' + k)).join(''));
  const rb = (o, kind, id, icon, detail) => chip('rbac:' + id, icon + ' <b>' + esc(o.name) + '</b><br><span class="muted">' + esc(kind + (o.ns ? ' · ' + o.ns : ' · cluster-wide')) + (detail ? '<br>' + esc(detail) : '') + '</span>', kind + '|' + id);
  morph($('rbacview'), Object.entries(S.sas).map(([k, o]) => rb(o, 'ServiceAccount', k, '🪪', '')).join('') +
    Object.entries(S.roles).map(([k, o]) => rb(o, o.kind, k, '📜', (o.rules || []).length + ' rule(s)')).join('') +
    Object.entries(S.bindings).map(([k, o]) => rb(o, o.kind, k, '🔗', (o.subjects || []).map(s => s.name).join(', ') + ' → ' + o.roleRef.name)).join(''));
  morph($('log'), S.events.slice(0, 60).map(e => '<div class="' + ({ ok: 'ok', err: 'bad', warn: 'warn' }[e.type] || '') + '"><span class="muted">' + e.t.toFixed(0) + 's</span> ' + esc(e.msg) + '</div>').join(''));
}

/* ---------- panels: build / inspect / break ---------- */
const form = { kind: 'Deployment', name: 'worker', ns: 'shop', replicas: 2, labels: '', port: 80, type: 'ClusterIP', target: '', cpu: 250, image: 'healthy', pvc: '(none)', config: '(none)', sc: 'standard' };
const NONE = '(none)';
const field = (k, label, html) => '<label class="f">' + label + (html || '<input data-f="' + k + '" value="' + esc(form[k]) + '"' + (k === 'replicas' || k === 'port' || k === 'cpu' ? ' type="number"' : '') + '>') + '</label>';
const select = (k, label, list) => field(k, label, '<select data-f="' + k + '">' + opts(list, form[k]) + '</select>');
const KINDS = ['Deployment', 'Pod', 'Service', 'Ingress', 'PersistentVolumeClaim', 'ConfigMap', 'Namespace', 'Node'];
const build = { id: 'build', title: 'Build', render(el) {
  const k = form.kind, names = Object.keys(S.ns);
  if (!names.includes(form.ns)) form.ns = names[0] || '';
  const svcs = Object.values(S.services).filter(s => s.ns === form.ns).map(s => s.name);
  if (!svcs.includes(form.target)) form.target = svcs[0] || '';
  let f = select('kind', 'Kind', KINDS) + field('name', 'Name');
  if (!['Namespace', 'Node'].includes(k)) f += select('ns', 'Namespace', names);
  if (k === 'Deployment') f += field('replicas', 'Replicas');
  if (k === 'Deployment' || k === 'Pod') f += field('labels', 'Labels (k=v,…)') + field('cpu', 'CPU (m)') + select('image', 'Behaviour', ['healthy', 'crash', 'oom', 'badimage', 'unready']);
  if (k === 'Service') f += field('labels', 'Selector (k=v,…)') + field('port', 'Port') + select('type', 'Type', ['ClusterIP', 'NodePort', 'LoadBalancer']);
  if (k === 'Ingress') f += select('target', 'Backend service', svcs);
  if (k === 'Deployment' || k === 'Pod') {
    const mine = coll => [NONE].concat(Object.values(coll).filter(o => o.ns === form.ns).map(o => o.name));
    if (!mine(S.pvcs).includes(form.pvc)) form.pvc = NONE;
    if (!mine(S.configmaps).includes(form.config)) form.config = NONE;
    f += select('pvc', 'Mount volume claim', mine(S.pvcs)) + select('config', 'Mount ConfigMap', mine(S.configmaps));
  }
  if (k === 'PersistentVolumeClaim') f += select('sc', 'StorageClass', ['standard', 'fast-ssd']);
  el.innerHTML = '<div class="card"><h3>Quick add</h3><div class="row"><button class="btn primary" data-act="quickpod">+ Pod</button><button class="btn" data-act="quickdep">+ Deployment with Service</button><button class="btn" data-act="quicknode">+ Node</button></div></div>' +
    '<div class="card"><h3>Create a resource</h3><div class="row" style="align-items:flex-end">' + f + '<button class="btn primary" data-act="create">kubectl apply</button></div><p class="muted">Every apply travels: API server → authentication → RBAC → admission → etcd → controllers → scheduler → kubelet. Leave labels empty to get app=&lt;name&gt;.</p></div>' +
    '<div class="card"><h3>Try this</h3><ol><li>Click a pod to inspect it, or delete it and watch it come back.</li><li>Traffic tab: send a request and follow each hop.</li><li>NetworkPolicy tab: apply “default deny”, then send it again.</li><li>RBAC tab: act as bob and try to create something.</li><li>Break tab: power off a node.</li></ol></div>';
} };

const yamlLabels = (l, pad) => Object.entries(l || {}).map(([k, v]) => '\n' + pad + k + ': ' + v).join('') || ' {}';
function yaml(kind, o) {
  const meta = 'metadata:\n  name: ' + o.name + (o.ns && kind !== 'Namespace' ? '\n  namespace: ' + o.ns : '') + (o.deleting !== undefined || o.phase === 'Terminating' ? '\n  deletionTimestamp: t=' + Math.floor(o.deleting !== undefined ? o.deleting : o.since) + 's' : '') + ((o.finalizers || []).length ? '\n  finalizers:' + o.finalizers.map(f => '\n  - ' + f).join('') : '');
  if (kind === 'PersistentVolumeClaim') return 'apiVersion: v1\nkind: PersistentVolumeClaim\n' + meta + '\nspec:\n  accessModes: [ReadWriteOnce]\n  storageClassName: ' + o.sc + '\n  resources:\n    requests:\n      storage: ' + o.size + '\nstatus:\n  phase: ' + o.phase;
  if (kind === 'Deployment') return 'apiVersion: apps/v1\nkind: Deployment\n' + meta + '\nspec:\n  replicas: ' + o.replicas + '\n  selector:\n    matchLabels:' + yamlLabels(o.labels, '      ') + '\n  template:\n    metadata:\n      labels:' + yamlLabels(o.labels, '        ') + '\n    spec:\n      serviceAccountName: ' + o.sa + '\n      containers:\n      - name: ' + o.name + '\n        image: registry.local/' + o.name + ':1.0' + (o.privileged ? '\n        securityContext:\n          privileged: true' : '') + '\n        resources:\n          requests:\n            cpu: ' + o.cpu + 'm';
  if (kind === 'Service') return 'apiVersion: v1\nkind: Service\n' + meta + '\nspec:\n  type: ' + o.type + '\n  clusterIP: ' + o.clusterIP + '\n  selector:' + yamlLabels(o.selector, '    ') + '\n  ports:\n  - port: ' + o.port;
  if (kind === 'Ingress') return 'apiVersion: networking.k8s.io/v1\nkind: Ingress\n' + meta + '\nspec:\n  rules:\n  - host: ' + o.host + '\n    http:\n      paths:\n      - path: /\n        pathType: Prefix\n        backend:\n          service:\n            name: ' + o.service + '\n            port:\n              number: ' + ((S.services[o.ns + '/' + o.service] || {}).port || 80);
  if (kind === 'Pod') return 'apiVersion: v1\nkind: Pod\n' + meta + '\n  labels:' + yamlLabels(o.labels, '    ') + '\nspec:\n  nodeName: ' + (o.node || '~') + '\n  serviceAccountName: ' + o.sa + '\n  containers:\n  - name: app\n    securityContext:\n      privileged: ' + o.privileged + '\nstatus:\n  phase: ' + o.phase + '\n  podIP: ' + (o.ip || '~');
  return 'kind: ' + kind + '\n' + meta;
}
const btn = (act, label, cls, arg) => '<button class="btn sm ' + (cls || '') + '" data-act="' + act + '" data-arg="' + esc(arg || '') + '">' + label + '</button> ';
let lastOwner = '';
/* a live request from each pod on the node to each Service: shows whether traffic passes right now */
function probes(n) {
  const pods = Object.values(S.pods).filter(p => p.node === n.name && p.phase === 'Running');
  if (!pods.length || !K.trace) return '<p class="muted">No running pod on this node to test from.</p>';
  return '<h3 style="margin-top:12px">Live test from pods on ' + esc(n.name) + '</h3><table class="t"><tr><th>from → Service</th><th>result now</th></tr>' + pods.map(p => Object.entries(S.services).filter(([, s]) => !s.endpoints.includes(p.id)).map(([k, s]) => {
    const tries = (K.rulesOf(n)[k] || [0]).map((_, i) => K.trace({ type: 'pod', id: p.id }, { type: 'service', key: k }, s.port, { pick: i })), bad = tries.find(r => !r.ok);
    return '<tr><td>' + esc(p.name + ' → ' + k) + '</td><td class="' + (bad ? 'bad">✕ ' + (tries.every(r => !r.ok) ? '' : 'some requests: ') + esc(bad.summary) : 'ok">✓ passes') + '</td></tr>';
  }).join('')).join('') + '</table>';
}
const inspect = { id: 'inspect', title: 'Inspect', render(el) {
  /* the inspected pod was replaced or scaled away: keep showing its Deployment */
  if (sel && sel.startsWith('pod|') && !S.pods[sel.slice(4)] && S.deployments[lastOwner]) sel = 'Deployment|' + lastOwner;
  const [kind, key] = (sel || '').split('|'), o = sel && (kind === 'pod' ? S.pods[key] : kind === 'proxy' || kind === 'kubelet' ? S.nodes[key] : kind === 'cp' ? { name: key } : S[K.COLL[kind]][key]);
  if (!o) { el.innerHTML = '<div class="card muted">Click a pod, node, service or ingress in the cluster.</div>'; return; }
  let h = '<h3>' + esc(kind === 'kubelet' ? 'kubelet on ' + key : kind === 'proxy' ? 'kube-proxy on ' + key : kind === 'cp' ? 'Control plane: ' + key : kind + ' ' + o.name) + '</h3>';
  if (kind === 'pod' || kind === 'Deployment') {
    const owner = kind === 'pod' ? o.owner : key, d = owner && S.deployments[owner];
    lastOwner = owner || '';
    if (kind === 'pod') h += '<p>' + esc(o.phase) + (o.ready ? ' · ready' : ' · not ready') + ' · IP ' + (o.ip || 'none') + ' · node ' + esc(o.node || 'none') + (o.reason ? ' · <span class="warn">' + esc(o.reason) + '</span>' : '') + '<br>labels ' + esc(labelStr(o.labels) || 'none') + '</p><div class="row">' + btn('del', 'delete pod', 'danger', 'Pod|' + o.id) + btn('force', 'force delete', 'danger', o.id) + ((o.finalizers || []).length ? btn('unfin', 'remove finalizers', '', o.id) : btn('addfin', 'add finalizer', '', o.id)) + ['crash', 'oom', 'unready', 'healthy'].map(b => btn('podfault', b === 'healthy' ? 'fix' : b, '', b)).join('') + '</div>';
    if (d) h += '<h3 style="margin-top:12px">Deployment ' + esc(d.name) + ' · ' + d.replicas + ' replicas · ' + K.podsOf(owner).filter(p => p.ready).length + ' ready</h3><div class="row">' + btn('scale', '− scale', '', owner + '|-1') + btn('scale', '+ scale', '', owner + '|1') + btn('hpa', d.hpa ? 'HPA on ✓' : 'enable HPA', d.hpa ? 'on' : '', owner) + btn('load', d.load ? 'stop load' : 'traffic spike', '', owner) + btn('pdb', d.pdb ? 'PDB minAvailable=' + d.pdb : 'add PDB', d.pdb ? 'on' : '', owner) + btn('del', 'delete deployment', 'danger', 'Deployment|' + owner) + '</div>' + (d.hpa ? '<p class="muted">CPU ' + (d.util || 0) + '% · target 60% · ' + d.hpa.min + '–' + d.hpa.max + ' replicas</p>' : '') + (d.err ? '<p class="bad">' + esc(d.err) + '</p>' : '') + '<pre class="yaml">' + esc(yaml('Deployment', d)) + '</pre>';
  } else if (kind === 'proxy') h += '<p>A program on this node. It watches Services and their endpoints through the API server and writes packet rules, so a Service IP reaches a pod.</p>' + (o.kubeProxy && !o.down ? '' : '<p class="bad">Not running: this node keeps its last rules. New or restarted pods are not added, so traffic from here to the old pod IPs fails.</p>') +
    '<table class="t"><tr><th>Service IP:port</th><th>forwards to</th></tr>' + Object.entries(S.services).map(([k, s]) => '<tr><td class="mono">' + esc(s.clusterIP + ':' + s.port) + '<br><span class="muted">' + esc(k) + '</span></td><td class="mono">' + ((K.rulesOf(o)[k] || []).map(e => S.pods[e.id] && S.pods[e.id].ip === e.ip ? esc(e.ip) : '<span class="bad">' + esc(e.ip) + ' (pod gone)</span>').join('<br>') || '<span class="bad">no backend</span>') + '</td></tr>').join('') + '</table><div class="row">' + btn('kproxy', o.kubeProxy ? 'break kube-proxy' : 'fix kube-proxy', 'danger', o.name) + '</div>' + probes(o);
  else if (kind === 'kubelet') h += '<p>The agent on this node. It starts and stops containers for the pods scheduled here and reports their health and the node\'s heartbeat.</p>' + (o.kubelet !== false && !o.down ? '' : '<p class="bad">Not reporting. Containers already running keep running, but the node turns NotReady, replacements start elsewhere and old pods stay Terminating until it returns.</p>') +
    '<table class="t"><tr><th>pod</th><th>state</th></tr>' + Object.values(S.pods).filter(p => p.node === o.name).map(p => '<tr><td>' + esc(p.ns + '/' + p.name) + '</td><td>' + esc(p.phase) + '</td></tr>').join('') + '</table><div class="row">' + btn('klet', o.kubelet !== false ? 'stop kubelet' : 'start kubelet', 'danger', o.name) + '</div>';
  else if (kind === 'Node') h += '<div class="row">' + btn('nodepower', o.down ? 'power on' : 'power off', 'danger', o.name) + btn('cordon', o.cordoned ? 'uncordon' : 'cordon', '', o.name) + btn('drain', 'drain', '', o.name) + btn('kproxy', o.kubeProxy ? 'break kube-proxy' : 'fix kube-proxy', '', o.name) + btn('klet', o.kubelet !== false ? 'stop kubelet' : 'start kubelet', '', o.name) + btn('cni', o.netOK ? 'break CNI' : 'fix CNI', '', o.name) + btn('del', 'delete node', 'danger', 'Node|' + o.name) + '</div>';
  else if (kind === 'cp') h += '<p>' + CPHELP[key] + '</p>' + (key === 'coredns' ? '<table class="t"><tr><th>name</th><th>resolves to</th></tr>' + Object.values(S.services).map(s => '<tr><td class="mono">' + esc(s.name + '.' + s.ns + '.svc.cluster.local') + '</td><td class="mono">' + esc(s.clusterIP) + '</td></tr>').join('') + '</table>' : '') + btn('cp', S.cp[key] ? 'take it down' : 'bring it back', 'danger', key);
  else {
    if (kind === 'Service') h += '<p>Endpoints: ' + (o.endpoints.map(i => esc((S.pods[i] || {}).name || i)).join(', ') || '<span class="bad">none. Selector matches no ready pod.</span>') + '</p>';
    h += btn('del', 'delete', 'danger', kind + '|' + key);
  }
  if (/Role|ServiceAccount/.test(kind)) h += '<pre class="yaml">' + esc(JSON.stringify(o, null, 2)) + '</pre>';
  else if (!['cp', 'proxy', 'kubelet', 'Node', 'Deployment'].includes(kind)) h += '<pre class="yaml">' + esc(yaml(kind === 'pod' ? 'Pod' : kind, o)) + '</pre>';
  if (!['cp', 'proxy', 'kubelet'].includes(kind)) h += '<p>' + btn('record', 'view its etcd record', '', K.etcdKey(o.kind || (kind === 'pod' ? 'Pod' : kind), o)) + '</p>';
  el.innerHTML = '<div class="card">' + h + '</div>';
} };
const CPHELP = {
  apiserver: 'The only door into the cluster. Down: no kubectl, no controllers reacting. Running pods and kube-proxy rules keep working.',
  etcd: 'Stores all cluster state. Down: nothing can be written, so no new pods and no self-healing. Existing pods keep serving.',
  scheduler: 'Picks a node for each new pod. Down: new pods stay Pending.',
  controller: 'Reconciles desired and actual state: replaces pods, updates endpoints, marks dead nodes. Down: nothing self-heals.',
  coredns: 'The cluster DNS. kube-dns is the Service name; the pods behind it run CoreDNS. It resolves Service names. Down: requests by name fail, even though the pods are healthy.'
};
/* scenarios only ever break things (pressing twice must not repair) and return an error text if they cannot run */
const stop = c => { if (S.cp[c]) K.fail.cp(c); };
const SCEN = [
  ['Node dies', 'Power off node-1. After a few seconds it turns NotReady, pods are evicted and recreated elsewhere. Times are compressed: real clusters take about 40s and 5 min.', () => { const n = S.nodes['node-1']; if (!n) return 'node-1 does not exist'; if (!n.down) K.fail.node('node-1'); }],
  ['Bad release', 'Every shop/api pod starts crash-looping. Watch the endpoints drop to zero.', () => { const d = S.deployments['shop/api']; if (!d) return 'Deployment shop/api does not exist'; d.behaviour = 'crash'; K.podsOf('shop/api').forEach(p => K.fail.pod(p.id, 'crash')); }],
  ['DNS outage', 'CoreDNS goes down. Send a request from the Traffic tab.', () => stop('coredns')],
  ['Scheduler gone', 'Scheduler goes down and a web pod is deleted. The replacement stays Pending.', () => { stop('scheduler'); const p = K.podsOf('shop/web')[0]; if (!p) return 'shop/web has no pod to delete'; return K.remove('Pod', p.id).error; }],
  ['etcd lost', 'The cluster becomes read-only. Try creating something.', () => stop('etcd')],
  ['Out of capacity', 'Scale web to 12 replicas with big CPU requests and watch Unschedulable.', () => K.apply('Deployment', { ns: 'shop', name: 'web', replicas: 12, cpu: 600 }).error],
  ['Traffic spike', 'HPA on web plus heavy load: replicas climb to the maximum.', () => { const d = S.deployments['shop/web']; if (!d) return 'Deployment shop/web does not exist'; d.hpa = { min: 2, max: 8 }; d.load = 500; K.changed(); }]
];
const breakP = { id: 'break', title: 'Break it', render(el) {
  el.innerHTML = '<div class="card"><h3>Failure scenarios</h3>' + SCEN.map((s, i) => '<p><button class="btn danger" data-act="scen" data-arg="' + i + '">' + s[0] + '</button> <span class="muted">' + s[1] + '</span></p>').join('') + '<button class="btn primary" data-act="healall">✚ Heal all</button></div>' +
    '<div class="card"><h3>Control plane</h3><div class="row">' + CP.map(([k, , l]) => btn('cp', (S.cp[k] ? 'stop ' : 'start ') + l, S.cp[k] ? '' : 'on', k)).join('') + '</div></div><div class="card"><h3>Nodes</h3>' + Object.values(S.nodes).map(n => '<div class="row" style="margin-bottom:4px"><b>' + esc(n.name) + '</b>' + btn('nodepower', n.down ? 'power on' : 'power off', 'danger', n.name) + btn('drain', 'drain', '', n.name) + btn('cordon', n.cordoned ? 'uncordon' : 'cordon', '', n.name) + btn('kproxy', 'kube-proxy', n.kubeProxy ? '' : 'on', n.name) + btn('cni', 'CNI', n.netOK ? '' : 'on', n.name) + '</div>').join('') + '</div>';
} };

function createFromForm() {
  const k = form.kind, name = form.name.trim();
  if (!validName(name)) return UI.toast('Name must be lowercase letters, digits and dashes', false);
  const labels = parseLabels(form.labels), lab = Object.keys(labels).length ? labels : { app: name };
  const cpu = Math.max(50, +form.cpu || 250), o = { ns: form.ns, name };
  if (k === 'Deployment') { Object.assign(o, { replicas: Math.max(0, Math.min(12, +form.replicas || 0)), behaviour: form.image, cpu }); if (Object.keys(labels).length || !S.deployments[K.keyOf(k, o)]) o.labels = lab; }
  if (k === 'Pod') Object.assign(o, { labels: lab, behaviour: form.image, cpu });
  if (k === 'Service') Object.assign(o, { selector: lab, port: +form.port || 80, type: form.type });
  if (k === 'Ingress') { if (!form.target) return UI.toast('Create a Service first', false); Object.assign(o, { host: name + '.example.com', path: '/', service: form.target }); }
  if ((k === 'Deployment' || k === 'Pod') && (form.pvc !== NONE || form.config !== NONE)) o.volumes = { pvc: form.pvc === NONE ? null : form.pvc, configMap: form.config === NONE ? null : form.config };
  if (k === 'PersistentVolumeClaim') o.sc = form.sc;
  if (k === 'Namespace' || k === 'Node') delete o.ns;
  result(K.apply(k, o));
}
let auto = 0;
const firstNs = () => S.ns[form.ns] ? form.ns : Object.keys(S.ns)[0];
const ACT = {
  record: key => UI.showRecord(key),
  create: createFromForm,
  force: id => result(K.forceDelete(id)),
  unfin: id => result(K.unfinalize('Pod', id)),
  addfin: id => { const p = S.pods[id]; if (p && result(K.request('update', 'Pod', p)).ok) { p.finalizers = ['example.com/backup']; K.log('finalizer added to ' + p.name, 'warn'); K.changed(); } },
  quickpod: () => result(K.apply('Pod', { ns: firstNs(), name: 'pod-' + ++auto, labels: { app: 'pod-' + auto } })),
  quickdep: () => { const name = 'app-' + ++auto, ns = firstNs(); if (result(K.apply('Deployment', { ns, name, labels: { app: name } })).ok) result(K.apply('Service', { ns, name, selector: { app: name } })); },
  quicknode: () => { let i = 1; while (S.nodes['node-' + i]) i++; if (i > 8) return UI.toast('8 nodes is the limit', false); result(K.apply('Node', { name: 'node-' + i })); },
  del: a => { const [k, ...rest] = a.split('|'); result(K.remove(k, rest.join('|'))); },
  podfault: b => K.fail.pod(sel.split('|')[1], b),
  scale: a => { const [k, n] = a.split('|'); result(K.scale(k, S.deployments[k].replicas + +n)); },
  hpa: k => { const d = S.deployments[k]; result(K.apply('Deployment', { ns: d.ns, name: d.name, hpa: d.hpa ? null : { min: 2, max: 8 } })); },
  load: k => { const d = S.deployments[k]; d.load = d.load ? 0 : 500; K.log(d.name + (d.load ? ': traffic spike' : ': load back to normal'), 'warn'); K.changed(); },
  pdb: k => { const d = S.deployments[k]; result(K.apply('Deployment', { ns: d.ns, name: d.name, pdb: d.pdb ? 0 : Math.max(1, d.replicas - 1) })); },
  nodepower: n => K.fail.node(n),
  cordon: n => { const x = S.nodes[n]; const r = result(K.request('update', 'Node', x)); if (r.ok) { x.cordoned = !x.cordoned; x.draining = false; K.log('node/' + n + (x.cordoned ? ' cordoned' : ' uncordoned')); K.changed(); } return r; },
  drain: n => result(K.drain(n)),
  kproxy: n => K.fail.nodeFlag(n, 'kubeProxy'),
  klet: n => K.fail.nodeFlag(n, 'kubelet'),
  cni: n => K.fail.nodeFlag(n, 'netOK'),
  cp: c => K.fail.cp(c),
  scen: i => { const err = SCEN[i][2](); UI.toast(err || SCEN[i][1], err ? false : undefined); },
  healall: () => K.fail.healAll()
};

/* ---------- mini kubectl ---------- */
let capture = null;
function out(text, cls) { if (capture) capture.push(text); else UI.print(text, cls); }
const TYPES = { __proto__: null, po: 'pods', pod: 'pods', pods: 'pods', deploy: 'deployments', deployment: 'deployments', deployments: 'deployments', svc: 'services', service: 'services', services: 'services', no: 'nodes', node: 'nodes', nodes: 'nodes', ns: 'namespaces', namespace: 'namespaces', namespaces: 'namespaces', ing: 'ingresses', ingress: 'ingresses', ingresses: 'ingresses', pvc: 'persistentvolumeclaims', pvcs: 'persistentvolumeclaims', persistentvolumeclaim: 'persistentvolumeclaims', cm: 'configmaps', configmap: 'configmaps', configmaps: 'configmaps', netpol: 'networkpolicies', networkpolicy: 'networkpolicies', networkpolicies: 'networkpolicies', secrets: 'secrets' };
function kubectl(line) {
  const a = line.trim().split(/\s+/).flatMap((w, i) => i && /^[a-z]+\/[^/]+$/.test(w) && TYPES[w.split('/')[0]] && !/can-i/.test(line) ? w.split('/') : w); if (a[0] === 'kubectl' || a[0] === 'k') a.shift();
  let ns = 'default', all = false;
  for (let i = 0; i < a.length; i++) { if (a[i] === '-n' || a[i] === '--namespace') { ns = a[i + 1] || ns; a.splice(i--, 2); } else if (a[i] === '-A' || a[i] === '--all-namespaces') { all = true; a.splice(i--, 1); } }
  const force = a.includes('--force'); for (let i = a.length - 1; i >= 0; i--) if (a[i] === '--force' || a[i].startsWith('--grace-period')) a.splice(i, 1);
  const [verb, t, name] = a, type = TYPES[t], scoped = r => r === 'nodes' || r === 'namespaces' ? null : ns;
  const KIND = { persistentvolumeclaims: 'PersistentVolumeClaim', configmaps: 'ConfigMap', pods: 'Pod', deployments: 'Deployment', services: 'Service', ingresses: 'Ingress', networkpolicies: 'NetworkPolicy', nodes: 'Node', namespaces: 'Namespace' }[type];
  const can = (v, r, n) => { if (!S.cp.apiserver) { out('The connection to the server was refused', 'bad'); return false; } if (K.authorize && !K.authorize(S.actingAs, v, r, n).allowed) { out('Error from server (Forbidden): ' + S.actingAs + ' cannot ' + v + ' ' + r + (n ? ' in namespace ' + n : ' at the cluster scope'), 'bad'); return false; } return true; };
  const findPod = n => Object.values(S.pods).find(p => p.name === n && p.ns === ns);
  if (verb === 'help' || !verb) return out('get pods|deploy|svc|ing|nodes|ns|netpol|pvc|cm [-n NS | -A]\ndelete pod NAME --force --grace-period=0 -n NS\npatch pod|pvc|cm|ns NAME -p {"metadata":{"finalizers":null}} -n NS\nget TYPE NAME, describe TYPE NAME, delete TYPE NAME  (types: pod deploy svc ing netpol node ns)\nscale deploy NAME --replicas=N -n NS\ncordon|uncordon|drain NODE\nauth can-i VERB RESOURCE -n NS');
  /* what a sick etcd does to reads */
  if (['get', 'describe'].includes(verb) && type && S.cp.apiserver) {
    if (S.etcd.dbCorrupt) return out('Error from server: etcdserver: mvcc: database is corrupt', 'bad');
    const word = type === 'nodes' ? 'minions' : type === 'services' ? 'services/specs' : type === 'ingresses' ? 'ingress' : type;
    const rotten = Object.keys(S.etcd.corrupt).find(k => k.startsWith('/registry/' + word + '/') && (all || k.includes('/' + ns + '/') || type === 'nodes' || type === 'namespaces'));
    if (rotten) return out('Error from server: unable to decode "' + rotten + '" from storage (see the etcd tab)', 'bad');
  }
  if (verb === 'get' && type) {
    const cluster = type === 'nodes' || type === 'namespaces';
    if (!can('list', type, cluster || all ? null : ns)) return;
    if (type === 'secrets') return out('No secrets in this simulation (the RBAC check passed).');
    const coll = { pods: S.pods, deployments: S.deployments, services: S.services, nodes: S.nodes, namespaces: S.ns, networkpolicies: S.netpols, ingresses: S.ingresses, persistentvolumeclaims: S.pvcs, configmaps: S.configmaps }[type];
    const rows = Object.values(coll).filter(o => (cluster || all || o.ns === ns) && (!name || o.name === name));
    if (name && !rows.length) return out('Error from server (NotFound): ' + type + ' "' + name + '" not found', 'bad');
    return out(rows.length ? rows.map(o => (all && !cluster ? o.ns.padEnd(10) : '') + o.name.padEnd(20) + (type === 'pods' ? (o.ready ? '1/1 ' : '0/1 ') + o.phase.padEnd(18) + o.restarts + '  ' + (o.node || '<none>') : type === 'deployments' ? K.podsOf(o.ns + '/' + o.name).filter(p => p.ready).length + '/' + o.replicas : type === 'services' ? o.type.padEnd(13) + o.clusterIP + '  ' + o.port : type === 'ingresses' ? o.host + ' → ' + o.service : type === 'nodes' ? o.status + (o.cordoned ? ',SchedulingDisabled' : '') : type === 'namespaces' ? (o.deleting !== undefined ? 'Terminating' : 'Active') : type === 'persistentvolumeclaims' ? (o.deleting !== undefined ? 'Terminating' : o.phase).padEnd(13) + o.sc : o.deleting !== undefined ? 'Terminating' : '')).join('\n') : all || cluster ? 'No resources found' : 'No resources found in ' + ns + ' namespace.');
  }
  if (verb === 'describe' && type === 'pods') { if (!can('get', 'pods', ns)) return; const p = findPod(name); return out(p ? yaml('Pod', p) + '\nrestarts: ' + p.restarts + (p.reason ? '\nreason: ' + p.reason : '') + events(p.name) : 'pod not found'); }
  if (verb === 'describe' && KIND) { if (!can('get', type, scoped(type))) return; const o = S[K.COLL[KIND]][K.keyOf(KIND, { ns, name })]; return out(!o ? type + ' "' + name + '" not found' : KIND === 'NetworkPolicy' ? K.policyYaml(o) : yaml(KIND, o) + events(o.name) + (KIND === 'Service' ? '\nendpoints: ' + (o.endpoints.map(i => (S.pods[i] || {}).ip).join(', ') || '<none>') : KIND === 'Node' ? '\nstatus: ' + o.status + '\nunschedulable: ' + o.cordoned + '\ncpu requests: ' + K.usedCpu(o.name) + 'm / ' + o.cpu + 'm' : ''), o ? '' : 'bad'); }
  if (verb === 'delete' && type) {
    const kind = KIND; if (!kind) return out('delete does not support ' + t, 'bad');
    const p = kind === 'Pod' && findPod(name), r = force && p ? K.forceDelete(p.id) : K.remove(kind, kind === 'Pod' ? (p ? p.id : '') : K.keyOf(kind, { ns, name }));
    return out(r.ok ? kind.toLowerCase() + ' "' + name + '" deleted' : r.error, r.ok ? '' : 'bad');
  }
  if (verb === 'patch' && KIND) {
    if (!/finalizers/.test(line)) return out('only finalizer patches are simulated: -p {"metadata":{"finalizers":null}}', 'bad');
    const p = KIND === 'Pod' && findPod(name), r = K.unfinalize(KIND, KIND === 'Pod' ? (p ? p.id : '') : K.keyOf(KIND, { ns, name }));
    return out(r.ok ? type + '/' + name + ' patched' : r.error, r.ok ? '' : 'bad');
  }
  if (verb === 'scale' && type === 'deployments') { const n = String(a[3] || '').replace('--replicas=', ''); if (!/^\d+$/.test(n)) return out('usage: scale deploy NAME --replicas=N -n NS', 'bad'); const r = K.scale(ns + '/' + name, +n); return out(r.ok ? 'deployment scaled' : r.error, r.ok ? '' : 'bad'); }
  if (['cordon', 'uncordon', 'drain'].includes(verb)) {
    const node = Object.hasOwn(S.nodes, t || '') && S.nodes[t]; if (!node) return out('node "' + (t || '') + '" not found', 'bad');
    const r = verb === 'drain' ? K.drain(t) : node.cordoned === (verb === 'cordon') ? { ok: true } : ACT.cordon(t);
    return out(r.ok ? 'node/' + t + ' ' + { cordon: 'cordoned', uncordon: 'uncordoned', drain: 'draining' }[verb] : r.error, r.ok ? '' : 'bad');
  }
  if (verb === 'auth' && t === 'can-i') { const r = K.authorize && K.authorize(S.actingAs, name, TYPES[a[3]] || a[3], all ? null : scoped(TYPES[a[3]])); return out(r && r.allowed ? 'yes' : 'no', r && r.allowed ? 'ok' : 'bad'); }
  out('Unknown command. Type help.', 'bad');
}

const events = name => { const list = S.events.filter(e => e.msg.includes(name)).slice(0, 8).reverse(); return list.length ? '\nEvents:\n' + list.map(e => '  ' + Math.floor(e.t) + 's  ' + e.msg).join('\n') : ''; };
UI.exec = kubectl;
UI.openTab = id => { tab = id; drawPanel(true); };
UI.run = line => { capture = []; kubectl('kubectl ' + line); const text = capture.join('\n'); capture = null; return text; };

/* ---------- wiring ---------- */
const ORDER = ['net', 'netpol', 'rbac', 'guard', 'etcd', 'missions'];
const panels = () => [build, inspect].concat([...P].sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id)), [breakP]);
let drawn = '';
function drawPanel(force) {
  const el = $('panel'), a = document.activeElement;
  if (!force && UI.pressing) return;
  if (!force && a && el.contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName)) return;
  morph($('tabs'), panels().map(p => '<button class="btn sm' + (p.id === tab ? ' on' : '') + '" data-tab="' + p.id + '">' + p.title + '</button>').join(''));
  const p = panels().find(x => x.id === tab) || build;
  const y = window.scrollY, restore = drawn === tab ? UI.keep(el) : () => {};
  drawn = tab; p.render(el); restore(); if (window.scrollY !== y) window.scrollTo(0, y);
}
UI.refresh = () => { S = K.state; drawCluster(); drawPanel(); };
let queued = false;
K.onChange(() => { if (!queued) { queued = true; queueMicrotask(() => { queued = false; UI.refresh(); animateApi(); }); } });
function run() { clearInterval(timer); if (!paused) timer = setInterval(() => { K.tick(); $('clock').textContent = 't=' + Math.floor(K.state.t) + 's'; }, +$('speed').value); }

['edge', 'control', 'nodes', 'svcs', 'rbacview'].forEach(id => {
  const pick = e => { const t = e.target.closest('[data-pick]'); if (t && t.dataset.pick) { sel = t.dataset.pick; tab = sel === 'cp|etcd' ? 'etcd' : 'inspect'; drawCluster(); drawPanel(true); if (narrow()) $('tabs').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' }); } };
  $(id).addEventListener('click', pick);
  $(id).addEventListener('keydown', e => { if (e.key === 'Enter') pick(e); });
});
$('tabs').addEventListener('click', e => { const t = e.target.dataset.tab; if (t) { tab = t; drawPanel(true); } });
$('panel').addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && (tab === 'build' || tab === 'inspect' || tab === 'break') && ACT[b.dataset.act]) { ACT[b.dataset.act](b.dataset.arg); drawPanel(true); } });
$('panel').addEventListener('input', e => { const f = e.target.dataset.f; if (f && tab === 'build') form[f] = e.target.value; });
$('panel').addEventListener('change', e => { if (tab === 'build' && (e.target.dataset.f === 'kind' || e.target.dataset.f === 'ns')) drawPanel(true); });
$('pause').onclick = () => { paused = !paused; $('pause').textContent = paused ? '▶ Play' : '⏸ Pause'; run(); };
$('speed').onchange = run;
$('chaos').onclick = () => K.fail.chaos();
$('heal').onclick = () => K.fail.healAll();
$('reset').onclick = () => { sel = null; seen.clear(); $('term').textContent = ''; document.querySelectorAll('#fx line').forEach(l => l.remove()); K.reset(); S = K.state; drawPanel(true); };
K.reset(); S = K.state; UI.refresh(); run();
})();
/* packet trails are in viewport coordinates, so drop them when the page moves */
['scroll', 'resize'].forEach(ev => addEventListener(ev, () => document.querySelectorAll('#fx line').forEach(l => l.remove()), { passive: true }));
