/* Cluster engine: state, controllers, scheduler, kubelet, admission. No DOM. */
(function (root) {
'use strict';
const K = root.K = {};
let S, uid = 0, ipn = 1;
const listeners = [];
K.onChange = f => listeners.push(f);
K.changed = () => { K.rev++; listeners.forEach(f => f()); };
K.rev = 0;
K.match = (sel, labels) => Object.entries(sel || {}).every(([k, v]) => (labels || {})[k] === v);
K.log = (msg, type) => { S.events.unshift({ t: S.t, msg, type: type || 'info' }); if (S.events.length > 150) S.events.pop(); };

const blank = () => ({
  t: 0, cni: 'calico', actingAs: 'admin', events: [],
  cp: { apiserver: true, etcd: true, scheduler: true, controller: true, coredns: true },
  users: { admin: { groups: ['system:masters'] }, alice: { groups: ['developers'] }, bob: { groups: ['viewers'] } },
  ns: {}, nodes: {}, deployments: {}, pods: {}, services: {}, ingresses: {}, netpols: {}, sas: {}, roles: {}, bindings: {}, pvcs: {}, configmaps: {}, gone: [], act: {}, etcd: { members: [true, true, true], corrupt: {}, dbCorrupt: false, nospace: false }
});

const COLL = { Namespace: 'ns', Node: 'nodes', Deployment: 'deployments', Pod: 'pods', Service: 'services', Ingress: 'ingresses', NetworkPolicy: 'netpols', ServiceAccount: 'sas', Role: 'roles', ClusterRole: 'roles', RoleBinding: 'bindings', ClusterRoleBinding: 'bindings', PersistentVolumeClaim: 'pvcs', ConfigMap: 'configmaps' };
const RES = { Namespace: 'namespaces', Node: 'nodes', Deployment: 'deployments', Pod: 'pods', Service: 'services', Ingress: 'ingresses', NetworkPolicy: 'networkpolicies', ServiceAccount: 'serviceaccounts', Role: 'roles', ClusterRole: 'clusterroles', RoleBinding: 'rolebindings', ClusterRoleBinding: 'clusterrolebindings', PersistentVolumeClaim: 'persistentvolumeclaims', ConfigMap: 'configmaps' };
K.COLL = COLL; K.RES = RES;
const CLUSTER_SCOPED = ['Namespace', 'Node', 'ClusterRole', 'ClusterRoleBinding'];
K.keyOf = (kind, o) => CLUSTER_SCOPED.includes(kind) ? (kind.startsWith('Cluster') ? kind + ':' + o.name : o.name) : (kind === 'Role' || kind === 'RoleBinding') ? kind + ':' + o.ns + '/' + o.name : o.ns + '/' + o.name;

function mkPod(o) {
  const id = 'p' + (++uid);
  return Object.assign({ id, name: o.name || id, ns: 'default', labels: {}, owner: null, node: null, phase: 'Pending', ready: false, restarts: 0, ip: null, sa: 'default', behaviour: 'healthy', privileged: false, cpu: 250, since: S.t, reason: '' }, o, { id });
}
/* what each component did last, shown on the component itself */
K.act = (who, text) => { S.act[who] = { t: S.t, text }; };
function bury(kind, o, why) { S.gone.unshift({ t: S.t, kind, ns: o.ns || '', name: o.name, why }); S.gone.length = Math.min(S.gone.length, 10); K.log(kind.toLowerCase() + '/' + o.name + ' is gone: ' + why); }
K.usersOf = pvc => Object.values(S.pods).filter(p => p.ns === pvc.ns && p.volumes && p.volumes.pvc === pvc.name);
const rand = () => Math.random().toString(36).slice(2, 7);
const podList = () => Object.values(S.pods);
K.podsOf = k => podList().filter(p => p.owner === k && p.phase !== 'Terminating');
K.usedCpu = n => podList().filter(p => p.node === n).reduce((a, p) => a + p.cpu, 0);

/* Pod Security Admission + ResourceQuota */
function admitPod(p) {
  const n = S.ns[p.ns];
  if (!n) return 'namespaces "' + p.ns + '" not found';
  if (p.privileged && n.psa !== 'privileged') return 'violates PodSecurity "' + n.psa + ':latest": privileged containers are not allowed';
  if (n.psa === 'restricted' && p.runAsRoot) return 'violates PodSecurity "restricted:latest": runAsNonRoot != true';
  if (n.quota && podList().filter(x => x.ns === p.ns).length >= n.quota) return 'exceeded quota: pods, limited: ' + n.quota;
  return null;
}
K.admitPod = admitPod;

function validate(verb, kind, o) {
  if (verb === 'create' && o.ns && S.ns[o.ns] && S.ns[o.ns].deleting !== undefined) return 'unable to create new content in namespace ' + o.ns + ' because it is being terminated';
  if (verb === 'delete') return kind === 'Namespace' && o.name === 'default' ? 'namespaces "default" is forbidden: this namespace may not be deleted' : null;
  if (kind === 'Pod' && verb !== 'create') return null;
  if (kind === 'Pod') return podList().some(p => p.ns === o.ns && p.name === o.name) ? 'pods "' + o.name + '" already exists' : admitPod(o);
  const d = kind === 'Deployment' && S.deployments[K.keyOf(kind, o)], flat = l => JSON.stringify(Object.entries(l).sort());
  if (d && o.labels && flat(o.labels) !== flat(d.labels)) return 'Deployment "' + o.name + '" is invalid: spec.selector: field is immutable (delete the Deployment to change its labels)';
  return null;
}

const PREFIX = { Node: 'minions', Service: 'services/specs', NetworkPolicy: 'networkpolicies', Ingress: 'ingress' };
K.etcdKey = (kind, o) => '/registry/' + (PREFIX[kind] || RES[kind]) + '/' + (o.ns && !CLUSTER_SCOPED.includes(kind) ? o.ns + '/' : '') + o.name;

/* API request path: authn -> authz (RBAC) -> admission -> etcd. K.authorize comes from sec.js */
K.request = function (verb, kind, o) {
  const stages = [], fail = (stage, error) => { stages.push({ stage, ok: false, detail: error }); K.log(error, 'err'); K.lastRequest = { verb, kind, name: o.name, stages, ok: false }; K.changed(); return { ok: false, error, stages }; };
  if (!S.cp.apiserver) return fail('API server', 'The connection to the server was refused (kube-apiserver is down)');
  stages.push({ stage: 'Authentication', ok: true, detail: 'identity: ' + S.actingAs });
  const clusterScoped = CLUSTER_SCOPED.includes(kind);
  if (K.authorize) {
    const a = K.authorize(S.actingAs, verb, RES[kind], clusterScoped ? null : o.ns, o.name);
    if (!a.allowed) return fail('Authorization (RBAC)', 'Error from server (Forbidden): User "' + S.actingAs + '" cannot ' + verb + ' resource "' + RES[kind] + '"' + (clusterScoped ? ' at the cluster scope' : ' in namespace "' + o.ns + '"'));
    stages.push({ stage: 'Authorization (RBAC)', ok: true, detail: a.reason });
  }
  if (!clusterScoped && !S.ns[o.ns]) return fail('Admission', 'namespaces "' + o.ns + '" not found');
  const invalid = validate(verb, kind, o); if (invalid) return fail('Admission', invalid);
  stages.push({ stage: 'Admission', ok: true, detail: 'passed' });
  if (!S.cp.etcd) return fail('etcd', 'etcdserver: request timed out (etcd is down, cluster is read-only)');
  if (S.etcd.dbCorrupt) return fail('etcd', 'etcdserver: mvcc: database is corrupt');
  if (S.etcd.nospace && verb !== 'delete') return fail('etcd', 'etcdserver: mvcc: database space exceeded');
  if (S.etcd.corrupt[K.etcdKey(kind, o)] && verb !== 'create') return fail('etcd', 'unable to decode "' + K.etcdKey(kind, o) + '" from storage');
  stages.push({ stage: 'etcd', ok: true, detail: 'persisted' });
  K.lastRequest = { verb, kind, name: o.name, stages, ok: true };
  return { ok: true, stages };
};

K.apply = function (kind, obj) {
  const key = K.keyOf(kind, obj), c = S[COLL[kind]];
  const exists = kind !== 'Pod' && !!c[key];
  const r = K.request(exists ? 'update' : 'create', kind, obj);
  if (!r.ok) return r;
  if (kind === 'Pod') {
    const p = mkPod(obj); S.pods[p.id] = p;
    K.act('api', 'stored pod ' + p.name);
  } else if (kind === 'PersistentVolumeClaim') c[key] = Object.assign({ kind, sc: 'standard', size: '1Gi', phase: 'Pending', node: null, created: S.t, finalizers: ['kubernetes.io/pvc-protection'] }, c[key], obj);
  else if (kind === 'Namespace') c[key] = Object.assign({ name: obj.name, labels: { 'kubernetes.io/metadata.name': obj.name }, psa: 'privileged', quota: 0 }, c[key], obj);
  else if (kind === 'Node') c[key] = Object.assign({ name: obj.name, down: false, status: 'Ready', cordoned: false, kubeProxy: true, kubelet: true, netOK: true, cpu: 2000, downAt: 0 }, c[key], obj);
  else if (kind === 'Deployment') {
    const old = c[key], d = c[key] = Object.assign({ replicas: 2, labels: { app: obj.name }, sa: 'default', behaviour: 'healthy', privileged: false, cpu: 250, hpa: null, pdb: 0, load: 0, rev: 1 }, old, obj);
    /* a changed pod template starts a rolling update; scaling, HPA and PDB do not */
    if (old && ['sa', 'behaviour', 'privileged', 'runAsRoot', 'cpu', 'volumes'].some(f => old[f] !== d[f])) { d.rev++; K.log('deployment/' + d.name + ': pod template changed, rolling update to revision ' + d.rev); }
  }
  else if (kind === 'Service') c[key] = Object.assign({ type: 'ClusterIP', port: 80, selector: {}, endpoints: [], clusterIP: '10.96.' + (ipn % 250) + '.' + (++ipn % 250), nodePort: 30000 + (ipn * 37) % 2700 }, c[key], obj);
  else c[key] = Object.assign({ kind }, c[key], obj);
  K.log(kind.toLowerCase() + '/' + obj.name + (exists ? ' configured' : ' created'), 'ok');
  K.changed(); return r;
};

K.remove = function (kind, key) {
  const c = S[COLL[kind]], o = c[key];
  if (!o) return { ok: false, error: 'not found' };
  const r = K.request('delete', kind, o);
  if (!r.ok) return r;
  if (kind === 'Pod') { terminate(o, 'kubectl delete'); K.log('pod/' + o.name + ' marked for deletion'); }
  else if (kind === 'Node') { delete c[key]; podList().filter(p => p.node === key).forEach(p => { bury('Pod', p, 'its node was deleted'); delete S.pods[p.id]; }); bury(kind, o, 'deleted'); }
  else if (kind === 'Namespace') {
    o.deleting = S.t; K.log('namespace/' + o.name + ' is Terminating: deleting everything inside first', 'warn');
    ['deployments', 'services', 'ingresses', 'netpols', 'sas', 'roles', 'bindings', 'configmaps', 'pvcs'].forEach(n => Object.entries(S[n]).forEach(([k, x]) => { if (x.ns === o.name) drop(n, k, x, 'namespace deletion'); }));
    podList().filter(p => p.ns === o.name).forEach(p => terminate(p, 'namespace deletion'));
  } else {
    drop(COLL[kind], key, o, 'kubectl delete');
    if (kind === 'Deployment') K.podsOf(key).forEach(p => terminate(p, 'its Deployment was deleted'));
  }
  reap(); K.changed(); return r;
};
const KIND_OF = { deployments: 'Deployment', services: 'Service', ingresses: 'Ingress', netpols: 'NetworkPolicy', sas: 'ServiceAccount', configmaps: 'ConfigMap', pvcs: 'PersistentVolumeClaim' };
/* objects with finalizers are only marked; they disappear when the list is empty */
function drop(coll, key, o, why) {
  const kind = KIND_OF[coll] || o.kind || coll;
  if (o.finalizers && o.finalizers.length) { if (o.deleting === undefined) { o.deleting = S.t; o.why = why; K.log(kind.toLowerCase() + '/' + o.name + ' Terminating: waiting for finalizer ' + o.finalizers.join(', '), 'warn'); } return; }
  delete S[coll][key]; bury(kind, o, why);
}
function reap() {
  if (!S.cp.apiserver || !S.cp.etcd) return;
  Object.entries(S.pvcs).forEach(([k, v]) => {
    if (v.deleting !== undefined && !K.usersOf(v).some(p => p.node)) v.finalizers = v.finalizers.filter(f => f !== 'kubernetes.io/pvc-protection');
  });
  ['deployments', 'services', 'ingresses', 'netpols', 'sas', 'roles', 'bindings', 'configmaps', 'pvcs'].forEach(n => Object.entries(S[n]).forEach(([k, x]) => { if (x.deleting !== undefined && !(x.finalizers || []).length) { delete S[n][k]; bury(KIND_OF[n] || x.kind || n, x, 'finalizers cleared'); } }));
  Object.entries(S.ns).forEach(([k, ns]) => {
    if (ns.deleting === undefined) return;
    const left = K.leftIn(k);
    if (!left.length && !(ns.finalizers || []).length) { delete S.ns[k]; bury('Namespace', ns, 'all content removed'); }
  });
}
K.leftIn = ns => ['pods', 'deployments', 'services', 'ingresses', 'netpols', 'sas', 'roles', 'bindings', 'configmaps', 'pvcs'].flatMap(n => Object.values(S[n]).filter(x => x.ns === ns).map(x => ({ kind: n === 'pods' ? 'Pod' : KIND_OF[n] || x.kind || n, o: x })));
function terminate(p, why) { if (p.phase !== 'Terminating') { p.phase = 'Terminating'; p.ready = false; p.since = S.t; p.why = why || 'controller'; K.act('api', 'marked ' + p.name + ' for deletion'); } }
function removePod(p, why) { delete S.pods[p.id]; bury('Pod', p, why); }
/* kubectl patch ... finalizers: null */
K.unfinalize = function (kind, key) {
  const o = S[COLL[kind]][key]; if (!o) return { ok: false, error: 'not found' };
  const r = K.request('update', kind, o); if (!r.ok) return r;
  o.finalizers = []; K.log('finalizers removed from ' + o.name, 'warn'); reap(); K.changed(); return r;
};
/* kubectl delete pod --force --grace-period=0: removes the API object without the kubelet, but never skips finalizers */
K.forceDelete = function (id) {
  const p = S.pods[id]; if (!p) return { ok: false, error: 'not found' };
  const r = K.request('delete', 'Pod', p); if (!r.ok) return r;
  terminate(p, 'force delete');
  if ((p.finalizers || []).length) K.log('pod/' + p.name + ': force delete does not remove finalizers', 'warn'); else removePod(p, 'force deleted');
  reap(); K.changed(); return r;
};

K.liveRules = () => Object.fromEntries(Object.entries(S.services).map(([k, s]) => [k, s.endpoints.filter(i => S.pods[i]).map(i => ({ id: i, ip: S.pods[i].ip }))]));
/* what a node's packet rules currently say */
K.rulesOf = n => n.kubeProxy || !n.stale ? K.liveRules() : n.stale;
K.scale = (key, n) => { const d = S.deployments[key]; if (!d) return { ok: false, error: 'not found' }; return K.apply('Deployment', { ns: d.ns, name: d.name, replicas: Math.max(0, Math.min(12, n)) }); };
K.drain = name => {
  const n = S.nodes[name]; if (!n) return;
  const r = K.request('update', 'Node', n); if (!r.ok) return r;
  n.cordoned = true; n.draining = true; n.blocked = false; K.log('node/' + name + ' cordoned, draining', 'warn'); K.changed(); return r;
};

/* failure injection: these are physical events, so they bypass the API */
K.fail = {
  node(n) { const x = S.nodes[n]; x.down = !x.down; x.downAt = S.t; K.log(x.down ? 'Node ' + n + ' lost power' : 'Node ' + n + ' is back', x.down ? 'err' : 'ok'); K.changed(); },
  cp(c) { S.cp[c] = !S.cp[c]; K.log(c + (S.cp[c] ? ' recovered' : ' went down'), S.cp[c] ? 'ok' : 'err'); K.changed(); },
  pod(id, behaviour) { const p = S.pods[id]; if (!p || p.phase === 'Terminating') return; p.behaviour = behaviour; p.since = S.t; if (behaviour === 'healthy') { p.phase = p.node ? 'ContainerCreating' : 'Pending'; p.ready = false; p.reason = ''; } else if (behaviour === 'unready') p.ready = false; K.log('pod ' + p.name + ': injected ' + behaviour, behaviour === 'healthy' ? 'ok' : 'err'); K.changed(); },
  nodeFlag(n, f) {
    const x = S.nodes[n]; x[f] = x[f] === false;
    if (f === 'kubelet' && !x[f]) x.downAt = S.t;
    /* a stopped kube-proxy leaves its last rules in the kernel: traffic keeps using them until it syncs again */
    if (f === 'kubeProxy') { if (x[f]) delete x.stale; else x.stale = K.liveRules(); }
    K.log('node ' + n + ': ' + f + (x[f] ? ' restored' : ' broken'), x[f] ? 'ok' : 'err'); K.changed(); },
  chaos() {
    const ps = podList().filter(p => p.phase === 'Running'), ns = Object.keys(S.nodes), pick = a => a[Math.floor(Math.random() * a.length)], r = Math.random();
    if (r < .35 && ps.length) { const p = pick(ps); K.log('chaos monkey killed ' + p.name, 'err'); terminate(p, 'chaos monkey'); K.changed(); }
    else if (r < .65 && ps.length) K.fail.pod(pick(ps).id, pick(['crash', 'oom', 'unready']));
    else if (r < .8 && ns.length) K.fail.node(pick(ns));
    else if (r < .9 && ns.length) K.fail.nodeFlag(pick(ns), pick(['kubeProxy', 'netOK']));
    else K.fail.cp(pick(['scheduler', 'controller', 'coredns', 'etcd']));
  },
  healAll() {
    S.etcd = { members: [true, true, true], corrupt: {}, dbCorrupt: false, nospace: false };
    Object.keys(S.cp).forEach(k => S.cp[k] = true);
    Object.values(S.nodes).forEach(n => Object.assign(n, { down: false, cordoned: false, draining: false, kubeProxy: true, kubelet: true, netOK: true, stale: undefined }));
    Object.values(S.deployments).forEach(d => { d.behaviour = 'healthy'; d.load = 0; });
    podList().forEach(p => { if (p.behaviour !== 'healthy') { p.behaviour = 'healthy'; p.reason = ''; if (p.phase !== 'Terminating') { p.phase = p.node ? 'ContainerCreating' : 'Pending'; p.ready = false; p.since = S.t; } } });
    K.log('All faults healed', 'ok'); K.changed();
  }
};

/* one tick = 0.5 simulated seconds */
K.tick = function () {
  S.t += 0.5;
  const before = snapshot(), cp = S.cp, store = cp.apiserver && cp.etcd && !S.etcd.nospace && !S.etcd.dbCorrupt;
  Object.values(S.nodes).forEach(n => {
    if ((n.down || n.kubelet === false) && S.t - n.downAt >= 5 && n.status === 'Ready' && store && cp.controller) { n.status = 'NotReady'; K.log('Node ' + n.name + ' NotReady (missed heartbeats)', 'warn'); }
    if (!n.down && n.kubelet !== false && n.status === 'NotReady' && store) { n.status = 'Ready'; K.log('Node ' + n.name + ' Ready', 'ok'); }
  });
  podList().forEach(p => {
    const n = p.node && S.nodes[p.node];
    if (n && (n.down || n.kubelet === false)) {
      p.ready = n.status === 'Ready' ? p.ready : false;
      /* a dead kubelet cannot confirm a deletion, so the pod stays Terminating until the node returns or you force it */
      if (n.status === 'NotReady' && S.t - n.downAt >= 12 && store && cp.controller && p.phase !== 'Terminating') { terminate(p, 'evicted from unreachable node'); K.act('controller', 'evicted ' + p.name); K.log('Evicting ' + p.name + ' from unreachable node', 'warn'); }
      return;
    }
    if (p.phase === 'Terminating') { if (store && S.t - p.since >= 4 && !(p.finalizers || []).length) removePod(p, p.why || 'deleted'); return; }
    if (p.phase === 'Pending') {
      if (!store || !cp.scheduler || S.t - p.since < 1) return;
      const claim = p.volumes && p.volumes.pvc;
      if (claim) {
        const v = S.pvcs[p.ns + '/' + claim], why = !v ? 'persistentvolumeclaim "' + claim + '" not found' : v.phase !== 'Bound' ? 'unbound PersistentVolumeClaim "' + claim + '"' : '';
        if (why) { if (p.reason !== why) { p.reason = why; K.act('scheduler', 'cannot place ' + p.name); K.log('FailedScheduling ' + p.name + ': ' + why, 'warn'); } return; }
      }
      const fit = Object.values(S.nodes).filter(x => !x.down && x.status === 'Ready' && !x.cordoned && K.usedCpu(x.name) + p.cpu <= x.cpu)
        .sort((a, b) => (podList().filter(q => q.node === a.name && q.owner === p.owner).length - podList().filter(q => q.node === b.name && q.owner === p.owner).length) || (K.usedCpu(a.name) - K.usedCpu(b.name)));
      if (fit.length) { p.node = fit[0].name; p.phase = 'ContainerCreating'; p.since = S.t; p.ip = '10.244.' + (Object.keys(S.nodes).indexOf(p.node) + 1) + '.' + (10 + (uid + ipn++) % 240); p.reason = ''; K.act('scheduler', p.name + ' → ' + p.node); K.log('Scheduled ' + p.name + ' → ' + p.node); }
      else if (p.reason !== 'Unschedulable') { p.reason = 'Unschedulable'; K.log('FailedScheduling ' + p.name + ': insufficient cpu / no schedulable node', 'warn'); }
      return;
    }
    if (p.phase === 'ContainerCreating' && S.t - p.since >= 2) {
      const vol = p.volumes || {}, v = vol.pvc && S.pvcs[p.ns + '/' + vol.pvc];
      let blocked = '';
      if (v && v.node && v.node !== p.node && K.usersOf(v).some(q => q.node === v.node)) blocked = 'Multi-Attach error: volume "' + v.name + '" is still attached to ' + v.node;
      else if (vol.pvc && !v) blocked = 'FailedMount: persistentvolumeclaim "' + vol.pvc + '" not found';
      else if (vol.configMap && !S.configmaps[p.ns + '/' + vol.configMap]) blocked = 'FailedMount: configmap "' + vol.configMap + '" not found';
      if (blocked) { if (p.reason !== blocked) { p.reason = blocked; K.log(p.name + ': ' + blocked, 'err'); } return; }
      if (v) v.node = p.node;
      p.reason = '';
      if (p.behaviour === 'badimage') { p.phase = 'ImagePullBackOff'; p.reason = 'ErrImagePull'; K.log(p.name + ': failed to pull image', 'err'); }
      else { p.phase = 'Running'; p.since = S.t; p.ready = p.behaviour === 'healthy'; K.act('kubelet', 'started ' + p.name); }
      return;
    }
    if (p.phase === 'Running') {
      if ((p.behaviour === 'crash' || p.behaviour === 'oom') && S.t - p.since >= 1.5) { p.phase = p.behaviour === 'oom' ? 'OOMKilled' : 'CrashLoopBackOff'; p.ready = false; p.restarts++; p.since = S.t; K.log(p.name + ': ' + p.phase + ' (restart ' + p.restarts + ')', 'err'); }
      else p.ready = p.behaviour === 'healthy'; // a readiness probe is assumed
      return;
    }
    if ((p.phase === 'CrashLoopBackOff' || p.phase === 'OOMKilled') && S.t - p.since >= Math.min(2 + p.restarts * 2, 12)) { p.phase = 'Running'; p.since = S.t; }
  });
  if (store && cp.controller) {
    Object.entries(S.deployments).forEach(([k, d]) => {
      if (S.etcd.corrupt[K.etcdKey('Deployment', d)]) return;
      if (d.hpa) {
        const n = K.podsOf(k).filter(p => p.ready).length || 1, util = Math.round(d.load / n), want = Math.max(d.hpa.min, Math.min(d.hpa.max, Math.ceil(n * util / 60) || d.hpa.min));
        d.util = util;
        if (want !== d.replicas && S.t - (d.scaledAt || -99) > (want > d.replicas ? 3 : 10)) { K.log('HPA ' + d.name + ': cpu ' + util + '% (target 60%), replicas ' + d.replicas + ' → ' + want, 'warn'); d.replicas = want; d.scaledAt = S.t; }
      }
      /* rolling update: one surge pod, and an old pod goes only when a new one is ready (maxUnavailable 0) */
      const mine = K.podsOf(k), old = mine.filter(p => p.rev !== d.rev), fresh = mine.filter(p => p.rev === d.rev);
      if (mine.length < d.replicas + (old.length ? 1 : 0) && fresh.length < d.replicas) {
        const p = { name: d.name + '-' + rand(), ns: d.ns, labels: Object.assign({}, d.labels), owner: k, rev: d.rev, sa: d.sa, behaviour: d.behaviour, privileged: d.privileged, runAsRoot: d.runAsRoot, cpu: d.cpu, volumes: d.volumes };
        const err = admitPod(p);
        if (!err) { const np = mkPod(p); S.pods[np.id] = np; K.act('controller', 'created ' + np.name); }
        else if (d.err !== err) K.log('FailedCreate ' + d.name + ': ' + err, 'err');
        d.err = err || '';
      } else d.err = '';
      if (old.length) { if (mine.length - fresh.filter(p => !p.ready).length > d.replicas) terminate(old.sort((a, b) => a.ready - b.ready)[0]); }
      else if (mine.length > d.replicas) mine.sort((a, b) => (a.ready - b.ready) || (b.since - a.since)).slice(0, mine.length - d.replicas).forEach(terminate);
    });
    Object.values(S.services).forEach(s => {
      s.endpoints = podList().filter(p => p.ns === s.ns && p.ready && p.phase === 'Running' && Object.keys(s.selector).length && K.match(s.selector, p.labels)).map(p => p.id);
    });
  }
  /* drain: evict one at a time, honouring PodDisruptionBudget (minAvailable) */
  if (store) Object.values(S.nodes).filter(n => n.draining).forEach(n => {
    const left = podList().filter(p => p.node === n.name && p.phase !== 'Terminating');
    if (!left.length) { n.draining = false; K.log('node/' + n.name + ' drained', 'ok'); return; }
    const p = left.find(x => { const d = x.owner && S.deployments[x.owner]; return !d || !d.pdb || !x.ready || K.podsOf(x.owner).filter(q => q.ready).length > d.pdb; });
    if (p) { K.log('Evicted ' + p.name); terminate(p); n.blocked = false; }
    else if (!n.blocked) { n.blocked = true; K.log('Cannot evict pod: it would violate the PodDisruptionBudget', 'warn'); }
  });
  /* volumes: bind claims, detach when the last pod on a node is gone */
  if (store && cp.controller) Object.values(S.pvcs).forEach(v => {
    if (v.phase === 'Pending') {
      if (v.sc === 'standard' && S.t - v.created >= 2) { v.phase = 'Bound'; K.act('controller', 'bound ' + v.name); K.log('PersistentVolumeClaim ' + v.name + ' Bound', 'ok'); }
      else if (v.sc !== 'standard' && !v.warned) { v.warned = true; K.log('ProvisioningFailed ' + v.name + ': storageclass "' + v.sc + '" not found', 'warn'); }
    }
    if (v.node && !K.usersOf(v).some(p => p.node === v.node)) v.node = null;
  });
  if (cp.controller) reap();
  if (snapshot() !== before) K.changed();
};
function snapshot() {
  return S.events.length + (S.events[0] ? S.events[0].msg : '') + podList().map(p => p.id + p.phase + p.ready + p.node).join() + Object.values(S.services).map(s => s.endpoints.join('.')).join() + Object.values(S.nodes).map(n => n.status + n.draining).join() + Object.values(S.deployments).map(d => d.replicas + ':' + d.util).join() + Object.values(S.pvcs).map(v => v.phase + v.node).join() + podList().map(p => p.reason).join() + S.gone.length + Object.keys(S.ns).join();
}

K.resume = data => { S = data; uid = Math.max(0, ...Object.keys(data.pods).map(id => +id.slice(1) || 0)); ipn = data.ipn || 200; };
K.counter = () => ipn;
K.reset = function () {
  S = K.state = blank(); uid = 0; ipn = 1;
  const auth = K.authorize; K.authorize = null;
  const A = (k, o) => K.apply(k, o);
  ['default', 'shop', 'payments'].forEach(name => A('Namespace', { name }));
  ['node-1', 'node-2', 'node-3'].forEach(name => A('Node', { name }));
  A('Deployment', { ns: 'shop', name: 'web', replicas: 3, labels: { app: 'web', tier: 'frontend' } });
  A('Deployment', { ns: 'shop', name: 'api', replicas: 2, labels: { app: 'api', tier: 'backend' } });
  A('Deployment', { ns: 'payments', name: 'db', replicas: 1, labels: { app: 'db', tier: 'data' } });
  A('Service', { ns: 'shop', name: 'web', selector: { app: 'web' }, type: 'LoadBalancer' });
  A('Service', { ns: 'shop', name: 'api', selector: { app: 'api' }, port: 8080 });
  A('Service', { ns: 'payments', name: 'db', selector: { app: 'db' }, port: 5432 });
  A('Ingress', { ns: 'shop', name: 'shop', host: 'shop.example.com', service: 'web' });
  if (K.seedSecurity) K.seedSecurity();
  K.authorize = auth;
  for (let i = 0; i < 14; i++) K.tick();
  S.events.length = 0; S.gone.length = 0; S.act = {}; S.t = 0; K.lastRequest = null;
  Object.values(S.pods).forEach(p => p.since = 0);
  K.log('Cluster ready. 3 nodes, namespaces shop and payments.', 'ok');
  K.changed();
};
if (typeof module !== 'undefined') module.exports = K;
})(typeof window !== 'undefined' ? window : globalThis);

/* restore a saved cluster; the id counters must continue past the restored objects */
(function (K) {
  K.load = function (data) {
    if (!data || !data.cp || !['ns', 'nodes', 'deployments', 'pods', 'services', 'netpols', 'roles', 'bindings', 'users', 'events'].every(k => data[k])) return false;
    ['pvcs', 'configmaps', 'act'].forEach(k => data[k] = data[k] || {}); data.gone = data.gone || []; data.etcd = data.etcd || { members: [true, true, true], corrupt: {}, dbCorrupt: false, nospace: false };
    K.state = data; K.lastRequest = null; K.resume(data);
    K.changed(); return true;
  };
})((typeof window !== 'undefined' ? window : globalThis).K);
