/* What is happening, drawn on the resources themselves: pod lifecycle, storage, stuck deletions,
   recently deleted objects, and the guided scenarios. */
(function () {
'use strict';
const $ = id => document.getElementById(id), esc = UI.esc;
const S = () => K.state;

/* ---------- pod lifecycle: five segments plus who is acting right now ---------- */
UI.life = p => {
  const s = S(), v = p.volumes || {}, svc = Object.values(s.services).filter(x => x.endpoints.includes(p.id)).map(x => x.name);
  let names, at, bad = false, text;
  if (p.phase === 'Terminating') {
    names = ['Marked', 'Out of Service', 'Stopped', 'Finalizers', 'Gone'];
    const node = p.node && s.nodes[p.node], fin = (p.finalizers || []).join(', ');
    if (svc.length) { at = 1; text = 'endpoints controller: removing it from ' + svc.join(', '); }
    else if (node && node.down) { at = 2; bad = true; text = 'STUCK: ' + p.node + ' is unreachable, its kubelet cannot confirm the stop'; }
    else if (fin && s.t - p.since >= 4) { at = 3; bad = true; text = 'STUCK: waiting for finalizer ' + fin; }
    else { at = 2; text = 'kubelet: SIGTERM sent, grace period' + (fin ? ' (finalizer set)' : ''); }
  } else {
    names = ['Scheduled', 'Volume', 'Started', 'Ready', 'In Service'];
    if (p.phase === 'Pending') { at = 0; bad = !!p.reason; text = !s.cp.scheduler ? 'waiting: scheduler is down' : p.reason ? 'scheduler: ' + p.reason : 'scheduler: choosing a node'; bad = bad || !s.cp.scheduler; }
    else if (p.phase === 'ContainerCreating') { bad = !!p.reason; at = 1; text = p.reason ? (p.reason.startsWith('Multi-Attach') ? 'volume controller: ' : 'kubelet: ') + p.reason : 'kubelet: ' + (v.pvc || v.configMap ? 'mounting ' + [v.pvc, v.configMap].filter(Boolean).join(' + ') + ', ' : '') + 'pulling image, CNI adds IP'; }
    else if (p.phase !== 'Running') { at = 2; bad = true; text = p.phase === 'ImagePullBackOff' ? 'kubelet: cannot pull the image, backing off' : p.phase === 'OOMKilled' ? 'kernel killed it (out of memory), kubelet restarts' : 'app exits, kubelet restarts with back-off'; }
    else if (!p.ready) { at = 3; bad = true; text = 'readiness probe failing: gets no Service traffic'; }
    else if (svc.length) { at = 5; text = 'serving ' + svc.join(', '); }
    else { at = 4; text = 'running, no Service selects it'; }
  }
  return '<div class="life">' + names.map((n, i) => '<i title="' + n + '" class="' + (i < at ? 'done' : i === at ? (bad ? 'fail' : 'now') : '') + '"></i>').join('') + '</div><div class="doing ' + (bad ? 'bad' : 'muted') + '">' + (at < 5 ? '<b>' + names[at] + ':</b> ' : '') + esc(text) + '</div>';
};
UI.activity = key => {
  const who = { apiserver: 'api', scheduler: 'scheduler', controller: 'controller' }[key], a = who && S().act[who];
  return a && S().t - a.t < 6 && S().cp[key] ? '<div class="doing">' + esc(a.text) + '</div>' : '';
};

/* ---------- storage, config, terminating namespaces ---------- */
const btn = (act, label, arg, cls) => '<button class="btn sm ' + (cls || '') + '" data-res="' + act + '" data-arg="' + esc(arg) + '">' + label + '</button> ';
const fins = o => (o.finalizers || []).length ? '<div class="muted">finalizers: ' + esc(o.finalizers.join(', ')) + '</div>' : '';
function drawStorage() {
  const s = S(), cards = [];
  Object.entries(s.ns).filter(([, n]) => n.deleting !== undefined).forEach(([k, n]) => {
    const left = K.leftIn(k);
    cards.push('<div class="res stuck"><b>📦 namespace ' + esc(n.name) + '</b> <span class="pill bad">Terminating</span><div>still inside: ' + (left.map(x => esc(x.kind + '/' + x.o.name) + ((x.o.finalizers || []).length ? ' <span class="bad">(finalizer ' + esc(x.o.finalizers.join(', ')) + ')</span>' : '')).join(', ') || 'nothing') + '</div></div>');
  });
  Object.entries(s.pvcs).forEach(([k, v]) => {
    const users = K.usersOf(v), stuck = v.deleting !== undefined;
    const why = stuck ? (users.some(p => p.node) ? 'STUCK: a pod still uses it (pvc-protection)' : 'waiting for finalizers') : v.phase === 'Pending' ? (v.sc === 'standard' ? 'provisioner is creating the volume' : 'no storageclass "' + v.sc + '"') : '';
    cards.push('<div class="res' + (stuck ? ' stuck' : '') + '"><b>💾 ' + esc(k) + '</b> <span class="pill ' + (stuck || v.phase === 'Pending' ? 'bad' : 'ok') + '">' + (stuck ? 'Terminating' : v.phase) + '</span>' +
      '<div>' + (v.node ? 'attached to <b>' + esc(v.node) + '</b>' : 'not attached') + ' · used by ' + (users.map(p => esc(p.name)).join(', ') || 'no pod') + '</div>' + (why ? '<div class="bad">' + esc(why) + '</div>' : '') + fins(v) +
      btn('del', 'delete', 'PersistentVolumeClaim|' + k, 'danger') + (stuck ? btn('unfin', 'remove finalizers', 'PersistentVolumeClaim|' + k) : '') + '</div>');
  });
  Object.entries(s.configmaps).forEach(([k, c]) => cards.push('<div class="res' + (c.deleting !== undefined ? ' stuck' : '') + '"><b>📄 configmap ' + esc(k) + '</b>' + (c.deleting !== undefined ? ' <span class="pill bad">Terminating</span>' : '') + fins(c) + btn('del', 'delete', 'ConfigMap|' + k, 'danger') + (c.deleting !== undefined ? btn('unfin', 'remove finalizers', 'ConfigMap|' + k) : '') + '</div>'));
  put('storage', cards.join(''));
  put('gone', s.gone.length ? '<h3>Recently deleted</h3>' + s.gone.map(g => '<div><span class="muted">' + Math.floor(g.t) + 's</span> <s>' + esc(g.kind + ' ' + (g.ns ? g.ns + '/' : '') + g.name) + '</s> <span class="muted">' + esc(g.why) + '</span></div>').join('') : '');
  $('gone').hidden = !s.gone.length;
}
const shown = {};
function put(id, html) { if (shown[id] !== html) $(id).innerHTML = shown[id] = html; }
$('storage').addEventListener('click', e => {
  const b = e.target.closest('[data-res]'); if (!b) return;
  const [kind, key] = b.dataset.arg.split('|'), r = b.dataset.res === 'del' ? K.remove(kind, key) : K.unfinalize(kind, key);
  if (!r.ok) UI.toast(r.error, false);
});

/* ---------- scenarios ---------- */
const run = seconds => { for (let i = 0; i < seconds * 2; i++) K.tick(); };
const pod = name => Object.values(S().pods).find(p => p.name === name);
const readyOf = key => K.podsOf(key).filter(p => p.ready);
const claim = (name, sc) => K.apply('PersistentVolumeClaim', { ns: 'shop', name, sc: sc || 'standard' });
const store = extra => K.apply('Deployment', Object.assign({ ns: 'shop', name: 'store', replicas: 1, labels: { app: 'store' }, volumes: { pvc: 'data' } }, extra));
const reaches = () => { const p = readyOf('shop/api')[0]; return !!p && K.trace({ type: 'pod', id: p.id }, { type: 'service', key: 'payments/db' }, 5432, { pick: 0 }).ok; };
const dep = (ns, name, o) => K.apply('Deployment', Object.assign({ ns, name }, o));

const SCEN = [
  { id: 'finalizer', title: 'Pod stuck Terminating', story: 'You deleted the pod “report”, but it never goes away.', look: ['get pods -n shop', 'describe pod report -n shop'],
    setup() { K.apply('Pod', { ns: 'shop', name: 'report', labels: { app: 'report' }, finalizers: ['example.com/backup'] }); run(6); K.remove('Pod', pod('report').id); },
    why: 'A finalizer is a “do not delete until I have cleaned up” marker. The controller that should remove it is not running.',
    fixes: [['Force delete (try it)', () => { const p = pod('report'); if (p) K.forceDelete(p.id); }], ['Remove the finalizer', () => { const p = pod('report'); if (p) K.unfinalize('Pod', p.id); }]], done: () => !pod('report') },
  { id: 'ns', title: 'Namespace stuck Terminating', story: 'kubectl delete ns old-project was run, but the namespace is still there.', look: ['get ns', 'get cm -n old-project'],
    setup() { K.apply('Namespace', { name: 'old-project' }); K.apply('ConfigMap', { ns: 'old-project', name: 'keep-me', finalizers: ['example.com/cleanup'] }); dep('old-project', 'worker', { replicas: 1, labels: { app: 'worker' } }); run(6); K.remove('Namespace', 'old-project'); },
    why: 'A namespace is removed only when everything inside it is gone. One object has a finalizer nobody is handling.',
    fixes: [['Remove the configmap finalizer', () => K.unfinalize('ConfigMap', 'old-project/keep-me')]], done: () => !S().ns['old-project'] },
  { id: 'pvcdel', title: 'Volume claim will not delete', story: 'The claim “data” was deleted while the app still mounts it.', look: ['get pvc -n shop', 'describe pvc data -n shop'],
    setup() { claim('data'); run(3); store(); run(6); K.remove('PersistentVolumeClaim', 'shop/data'); },
    why: 'The kubernetes.io/pvc-protection finalizer keeps a claim alive while a pod uses it, so you cannot pull a disk from a running app.',
    fixes: [['Delete the app that uses it', () => K.remove('Deployment', 'shop/store')]], done: () => !S().pvcs['shop/data'] },
  { id: 'pvcpend', title: 'Pod Pending: volume not bound', story: 'The new app “store” never starts.', look: ['get pods -n shop', 'get pvc -n shop', 'describe pvc data -n shop'],
    setup() { claim('data', 'fast-ssd'); store(); run(4); },
    why: 'The claim asks for a StorageClass that does not exist, so no disk is created and the scheduler waits.',
    fixes: [['Recreate the claim with class “standard”', () => { K.remove('PersistentVolumeClaim', 'shop/data'); claim('data'); }]], done: () => readyOf('shop/store').length > 0 },
  { id: 'multi', title: 'Multi-Attach after node failure', story: 'The node running “store” lost power. Watch for about 15 seconds: the replacement pod cannot start.', look: ['get pods -n shop', 'get pvc -n shop', 'get nodes'],
    setup() { claim('data'); run(3); store(); run(6); K.fail.node(K.podsOf('shop/store')[0].node); },
    why: 'A ReadWriteOnce disk attaches to one node. The old pod is stuck Terminating on the dead node, so the disk is never released.',
    fixes: [['Force delete the old pod', () => { const p = Object.values(S().pods).find(x => x.owner === 'shop/store' && x.phase === 'Terminating'); if (p) K.forceDelete(p.id); else UI.toast('Wait until the old pod is Terminating', false); }], ['Power the node back on', () => Object.values(S().nodes).filter(n => n.down).forEach(n => K.fail.node(n.name))]], done: () => readyOf('shop/store').length > 0 && !Object.values(S().nodes).some(n => n.down && n.name === readyOf('shop/store')[0].node) && S().pvcs['shop/data'] && S().pvcs['shop/data'].node === readyOf('shop/store')[0].node },
  { id: 'mount', title: 'FailedMount: missing ConfigMap', story: 'The pod sits in ContainerCreating.', look: ['get pods -n shop', 'get cm -n shop'],
    setup() { dep('shop', 'settings', { replicas: 1, labels: { app: 'settings' }, volumes: { configMap: 'app-config' } }); run(5); },
    why: 'The pod mounts a ConfigMap that was never created. kubelet keeps retrying.',
    fixes: [['Create configmap app-config', () => K.apply('ConfigMap', { ns: 'shop', name: 'app-config' })]], done: () => readyOf('shop/settings').length > 0 },
  { id: 'crash', title: 'Bad release: CrashLoopBackOff', story: 'A new version of api was deployed. The new pod keeps crashing.', look: ['get pods -n shop', 'get deploy -n shop'],
    setup() { dep('shop', 'api', { behaviour: 'crash' }); run(8); }, why: 'The rollout stalls because the new pod never becomes ready, so the old pods keep serving.',
    fixes: [['Roll back', () => dep('shop', 'api', { behaviour: 'healthy' })]], done: () => S().deployments['shop/api'].behaviour === 'healthy' && readyOf('shop/api').length >= 2 },
  { id: 'image', title: 'ImagePullBackOff', story: 'web was updated with an image tag that does not exist.', look: ['get pods -n shop'],
    setup() { dep('shop', 'web', { behaviour: 'badimage' }); run(8); }, why: 'kubelet cannot download the image. Old pods stay up while the rollout waits.',
    fixes: [['Fix the image tag', () => dep('shop', 'web', { behaviour: 'healthy' })]], done: () => S().deployments['shop/web'].behaviour === 'healthy' && readyOf('shop/web').length >= 3 },
  { id: 'selector', title: 'Service has no endpoints', story: 'api pods are healthy, yet nothing answers on the api Service.', look: ['get pods -n shop', 'get svc -n shop'],
    setup() { K.apply('Service', { ns: 'shop', name: 'api', selector: { app: 'api-v2' } }); run(3); }, why: 'The Service selector matches no pod label.',
    fixes: [['Correct the selector to app=api', () => K.apply('Service', { ns: 'shop', name: 'api', selector: { app: 'api' } })]], done: () => S().services['shop/api'].endpoints.length > 0 },
  { id: 'netpol', title: 'NetworkPolicy blocks the database', story: 'After a security change, api can no longer reach db.', look: ['get netpol -n payments'],
    setup() { K.apply('NetworkPolicy', { ns: 'payments', name: 'default-deny', podSelector: {}, types: ['Ingress'], ingress: [] }); }, why: 'A default-deny policy isolates db, and no rule allows api in.',
    fixes: [['Allow api → db on 5432', () => K.apply('NetworkPolicy', { ns: 'payments', name: 'allow-api', podSelector: { app: 'db' }, types: ['Ingress'], ingress: [{ from: [{ namespaceSelector: { 'kubernetes.io/metadata.name': 'shop' }, podSelector: { app: 'api' } }], ports: [5432] }] })]], done: reaches },
  { id: 'drain', title: 'Drain blocked by a PodDisruptionBudget', story: 'You want to patch node-1, but the drain never finishes.', look: ['get pods -n shop', 'get nodes'],
    setup() { dep('shop', 'web', { pdb: 3 }); const n = K.podsOf('shop/web')[0].node; S().scenarioNode = n; K.drain(n); run(3); }, why: 'minAvailable equals the number of replicas, so no pod may be evicted.',
    fixes: [['Lower minAvailable to 2', () => dep('shop', 'web', { pdb: 2 })]], done: () => { const n = S().nodes[S().scenarioNode]; return !!n && n.cordoned && !n.draining; } },
  { id: 'cpu', title: 'Pending: not enough CPU', story: 'api was given bigger CPU requests and the new pods do not start.', look: ['get pods -n shop', 'get nodes'],
    setup() { dep('shop', 'api', { replicas: 4, cpu: 1600 }); run(5); }, why: 'No node has 1600m of unreserved CPU. The scheduler counts requests, not real usage.',
    fixes: [['Lower the request to 250m', () => dep('shop', 'api', { cpu: 250 })]], done: () => readyOf('shop/api').filter(p => p.cpu === 250).length >= 4 }
];
UI.scenarios = SCEN;

const MINE = 'kube-playground-mine';
let backup = null;
try { backup = localStorage.getItem(MINE); } catch (e) { /* storage blocked: keep the backup in memory only */ }
function start(x) {
  if (!S().scenario) { backup = JSON.stringify(Object.assign(S(), { ipn: K.counter() })); try { localStorage.setItem(MINE, backup); } catch (e) {} }
  $('reset').click(); x.setup(); S().scenario = x.id; S().solved = false; K.changed();
}
function drawScen() {
  const s = S(), x = SCEN.find(y => y.id === s.scenario);
  if (x && !s.solved && x.done()) { s.solved = true; K.log('Scenario solved: ' + x.title, 'ok'); }
  put('scenbar', '<b>Scenarios</b>' + SCEN.map(y => '<button class="btn sm' + (x === y ? ' on' : '') + '" data-scen="' + y.id + '">' + y.title + '</button>').join(''));
  $('scencard').hidden = !x;
  if (!x) return put('scencard', '');
  const open = $('scencard').querySelector('details'), was = open && open.open && open.dataset.id === x.id, out = $('scencard').querySelector('pre');
  const html = '<h3>' + (s.solved ? '<span class="ok">✓ Solved:</span> ' : '🔧 ') + esc(x.title) + '</h3><p>' + esc(x.story) + '</p><div class="row"><span class="muted">Investigate:</span>' + x.look.map(c => '<button class="btn sm mono" data-cmd="' + esc(c) + '">kubectl ' + esc(c) + '</button>').join('') + '</div>' +
    '<details data-id="' + x.id + '"' + (was ? ' open' : '') + '><summary>Why does this happen?</summary><p>' + esc(x.why) + '</p></details><div class="row"><span class="muted">Try a fix:</span>' + x.fixes.map((f, i) => '<button class="btn sm primary" data-fix="' + i + '">' + esc(f[0]) + '</button>').join('') + '<button class="btn sm" data-scen="' + x.id + '">↺ restart</button><button class="btn sm" data-leave="1">← back to my cluster</button></div>';
  if (shown.scencard !== html) { put('scencard', html); if (out && was !== undefined && out.dataset.id === x.id) $('scencard').appendChild(out); }
}
$('scenbar').addEventListener('click', e => { const b = e.target.closest('[data-scen]'); if (b) start(SCEN.find(y => y.id === b.dataset.scen)); });
$('scencard').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const x = SCEN.find(y => y.id === S().scenario);
  if (b.dataset.cmd) {
    const text = UI.run(b.dataset.cmd);
    let pre = $('scencard').querySelector('pre');
    if (!pre) pre = $('scencard').appendChild(document.createElement('pre'));
    pre.className = 'yaml'; pre.dataset.id = x.id; pre.textContent = '$ kubectl ' + b.dataset.cmd + '\n' + text;
  } else if (b.dataset.fix !== undefined) { x.fixes[+b.dataset.fix][1](); K.changed(); }
  else if (b.dataset.scen) start(x);
  else if (b.dataset.leave) { try { if (!K.load(JSON.parse(backup))) K.reset(); } catch (err) { K.reset(); } delete S().scenario; K.changed(); UI.refresh(); }
});

function draw() { drawStorage(); drawScen(); }
UI.drawResources = draw;
K.onChange(() => queueMicrotask(() => { draw(); }));
draw();
})();
