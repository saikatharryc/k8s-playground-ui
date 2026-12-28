/* etcd: browse the records, see who may touch them, and break the database in the ways it really breaks. */
(function () {
'use strict';
const $ = id => document.getElementById(id), esc = UI.esc;
const S = () => K.state;
const SNAP = 'kube-playground-etcd-snapshot';
let snapshot = null, picked = '', filter = '', whereOpen = false;
try { snapshot = JSON.parse(localStorage.getItem(SNAP)); } catch (e) {}

const KINDS = { ns: 'Namespace', nodes: 'Node', deployments: 'Deployment', pods: 'Pod', services: 'Service', ingresses: 'Ingress', netpols: 'NetworkPolicy', sas: 'ServiceAccount', roles: 'Role', bindings: 'RoleBinding', pvcs: 'PersistentVolumeClaim', configmaps: 'ConfigMap' };
function records() {
  return Object.entries(KINDS).flatMap(([coll, kind]) => Object.entries(S()[coll]).map(([id, o]) => { const k = o.kind || kind; return { key: K.etcdKey(k, o), kind: k, coll, id, o }; })).sort((a, b) => a.key.localeCompare(b.key));
}
const value = r => JSON.stringify(Object.assign({ kind: r.kind }, r.o), null, 2);
const changed = (msg, type) => { K.log(msg, type); K.changed(); };

/* ---------- operations ---------- */
const E = K.etcd = {
  member(i) { const e = S().etcd; e.members[i] = !e.members[i]; const up = e.members.filter(Boolean).length, had = S().cp.etcd; S().cp.etcd = up >= 2;
    changed('etcd-' + i + (e.members[i] ? ' rejoined' : ' went down') + ': ' + up + '/3 members' + (had && up < 2 ? ', quorum LOST' : !had && up >= 2 ? ', quorum restored' : ''), up >= 2 ? (e.members[i] ? 'ok' : 'warn') : 'err'); },
  corrupt(key) { S().etcd.corrupt[key] = true; changed('etcd record corrupted: ' + key, 'err'); },
  del(key) {
    const r = records().find(x => x.key === key); if (!r) return 0;
    delete S()[r.coll][r.id]; delete S().etcd.corrupt[key]; changed('etcdctl del ' + key + ' (bypassed the API server: no finalizers, no admission, no RBAC)', 'warn'); return 1;
  },
  corruptDb() { S().etcd.dbCorrupt = true; changed('etcd database file is corrupt', 'err'); },
  fill() { S().etcd.nospace = true; changed('etcd alarm NOSPACE: database quota exceeded', 'err'); },
  defrag() { S().etcd.compacted = true; changed('etcd compacted and defragmented. The alarm stays until you disarm it.', 'ok'); },
  disarm() { const e = S().etcd; if (e.nospace && !e.compacted) return 'alarm raised again: compact and defrag first'; e.nospace = false; e.compacted = false; changed('etcd alarm disarmed', 'ok'); return 'alarm disarmed'; },
  save() {
    if (S().etcd.dbCorrupt || !S().cp.etcd) return 'Error: cannot snapshot an unhealthy etcd';
    if (Object.keys(S().etcd.corrupt).length) return 'Error: snapshot would contain corrupt records';
    snapshot = JSON.parse(JSON.stringify(Object.assign(S(), { ipn: K.counter() }))); try { localStorage.setItem(SNAP, JSON.stringify(snapshot)); } catch (e) {}
    changed('etcd snapshot saved', 'ok'); return 'Snapshot saved at t=' + Math.floor(snapshot.t) + 's';
  },
  restore() {
    if (!snapshot) return 'Error: no snapshot. Take one while etcd is healthy.';
    const data = JSON.parse(JSON.stringify(snapshot)), keep = { scenario: S().scenario, events: S().events, t: S().t };
    Object.assign(data, keep, { etcd: fresh() }); data.cp.etcd = true; K.load(data);
    changed('etcd restored from snapshot: everything changed after it is gone', 'warn'); return 'Restored';
  }
};
const fresh = () => ({ members: [true, true, true], corrupt: {}, dbCorrupt: false, nospace: false });

/* ---------- etcdctl in the terminal ---------- */
UI.etcdctl = line => {
  const a = line.trim().split(/\s+/).slice(1).filter(x => !/^--(cacert|cert|key|endpoints)/.test(x)), [verb, arg] = a, out = UI.print;
  if (!verb || verb === 'help') return out('etcdctl get /registry --prefix --keys-only\netcdctl get KEY\netcdctl del KEY\netcdctl member list | endpoint health\netcdctl snapshot save | snapshot restore\netcdctl compact | defrag | alarm list | alarm disarm');
  if (S().actingAs !== 'admin') return out('Error: tls: bad certificate. etcd only accepts its own client certificates (kube-apiserver and control-plane admins), not Kubernetes RBAC identities like "' + S().actingAs + '".', 'bad');
  const e = S().etcd;
  if (verb === 'member' || verb === 'endpoint') return out(e.members.map((up, i) => 'etcd-' + i + '  https://10.0.0.' + (10 + i) + ':2379  ' + (up ? 'healthy' : 'unreachable')).join('\n'));
  if (verb === 'snapshot') { const r = arg === 'restore' ? E.restore() : E.save(); return out(r, r.startsWith('Error') ? 'bad' : 'ok'); }
  if (verb === 'compact' || verb === 'defrag') { E.defrag(); return out('done'); }
  if (verb === 'alarm') return out(arg === 'disarm' ? E.disarm() : e.nospace ? 'memberID:1 alarm:NOSPACE' : 'no alarms');
  if (e.dbCorrupt) return out('Error: etcdserver: mvcc: database is corrupt', 'bad');
  if (!S().cp.etcd) return out('Error: context deadline exceeded (no quorum)', 'bad');
  if (verb === 'get' && arg) {
    const list = records().filter(r => a.includes('--prefix') ? r.key.startsWith(arg) : r.key === arg);
    if (!list.length) return out('(no keys)', 'muted');
    return out(list.map(r => a.includes('--keys-only') ? r.key : r.key + '\n' + (e.corrupt[r.key] ? '\\x6b\\x38\\x73\\x00\\x0a\\xff\\xfe?? (bytes do not decode)' : value(r))).join('\n'));
  }
  if (verb === 'del' && arg) return out(String(E.del(arg)));
  out('unknown etcdctl command', 'bad');
};

/* ---------- panel ---------- */
const b = (act, label, arg, cls) => '<button class="btn sm ' + (cls || '') + '" data-etcd="' + act + '" data-arg="' + esc(arg ?? '') + '">' + label + '</button> ';
const WHERE = '<details class="card"><summary><b>What lives where?</b></summary><p><b>Records in etcd</b> (data, does nothing by itself)</p><ul><li>Service: <code>/registry/services/specs/&lt;ns&gt;/&lt;name&gt;</code></li><li>RBAC: <code>/registry/roles/</code>, <code>rolebindings/</code>, <code>clusterroles/</code>, <code>clusterrolebindings/</code></li><li>ServiceAccount: <code>/registry/serviceaccounts/</code></li></ul><p><b>Programs that act on those records</b></p><ul><li><b>API server</b> checks RBAC on every request.</li><li><b>kube-proxy</b> runs on every node, watches Services and their endpoints, and writes the node\'s iptables, IPVS or nftables rules so a Service IP reaches a pod.</li><li><b>CoreDNS</b> runs as pods behind the Service named <code>kube-dns</code>. It turns <code>api.shop.svc.cluster.local</code> into the Service IP.</li></ul></details>';
function access(r) {
  const who = [['admin', 'admin'], ['alice', 'alice'], ['bob', 'bob'], ['ci-deployer', 'system:serviceaccount:shop:ci-deployer']];
  const ns = r.o.ns && r.kind !== 'Namespace' ? r.o.ns : null;
  return '<table class="t"><tr><th>Through the API (RBAC)</th><th>get</th><th>update</th><th>delete</th></tr>' + who.map(([label, id]) => '<tr><td>' + label + '</td>' + ['get', 'update', 'delete'].map(v => { const ok = K.authorize(id, v, K.RES[r.kind], ns, r.o.name).allowed; return '<td class="' + (ok ? 'ok' : 'bad') + '">' + (ok ? '✓' : '✕') + '</td>'; }).join('') + '</tr>').join('') + '</table>' +
    '<p class="muted">Directly in etcd: only holders of etcd client certificates (kube-apiserver, control-plane admins). They skip RBAC, admission and finalizers entirely.</p>';
}
function render(el) {
  const s = S(), e = s.etcd, all = records(), list = all.filter(r => r.key.includes(filter)), r = all.find(x => x.key === picked);
  const bad = e.dbCorrupt ? 'Database corrupt: the API server cannot read or write. Running pods keep serving. Restore from a snapshot.' : !s.cp.etcd ? 'No quorum (needs 2 of 3): the cluster cannot change.' : e.nospace ? 'NOSPACE alarm: only reads and deletes work. Compact, defrag, then disarm.' : Object.keys(e.corrupt).length ? 'A corrupt record: listing that resource type fails, and its controller stops acting on it.' : '';
  const restore = window.UI.keep(el);
  el.innerHTML = '<div class="card"><h3>etcd cluster <span class="pill ' + (bad ? 'bad">unhealthy' : 'ok">healthy') + '</span></h3>' + (bad ? '<p class="bad">' + bad + '</p>' : '') +
    '<div class="row">' + e.members.map((up, i) => b('member', (up ? '● ' : '○ ') + 'etcd-' + i + (up ? ' stop' : ' start'), i, up ? '' : 'danger')).join('') + '</div>' +
    '<div class="row" style="margin-top:8px">' + b('save', 'snapshot save') + b('restore', 'snapshot restore') + '<span class="muted">' + (snapshot ? 'last snapshot t=' + Math.floor(snapshot.t) + 's' : 'no snapshot yet') + '</span></div>' +
    '<div class="row" style="margin-top:8px"><span class="muted">Break it:</span>' + b('dbcorrupt', 'corrupt the database', '', 'danger') + b('fill', 'fill the disk quota', '', 'danger') + (e.nospace ? b('defrag', 'compact + defrag', '', 'primary') + b('disarm', 'alarm disarm', '', 'primary') : '') + '</div></div>' +
    '<div class="card"><h3>Records (' + list.length + ' of ' + all.length + ')</h3><input id="etcdfilter" placeholder="filter, e.g. pods/shop" value="' + esc(filter) + '" style="width:100%"><div class="keys">' +
    (e.dbCorrupt ? '<p class="bad">cannot read: database is corrupt</p>' : list.map(x => '<button class="key' + (x.key === picked ? ' on' : '') + (e.corrupt[x.key] ? ' bad' : '') + '" data-etcd="pick" data-arg="' + esc(x.key) + '">' + (e.corrupt[x.key] ? '⚠ ' : '') + esc(x.key) + '</button>').join('')) + '</div></div>' +
    (r && !e.dbCorrupt ? '<div class="card"><h3 class="mono">' + esc(r.key) + '</h3><div class="row">' + (e.corrupt[r.key] ? '' : b('corrupt', 'corrupt this record', r.key, 'danger')) + b('del', 'etcdctl del', r.key, 'danger') + '</div><pre class="yaml">' + (e.corrupt[r.key] ? '?? bytes do not decode ??' : esc(value(r))) + '</pre>' + access(r) + '<p class="muted">Real etcd stores protobuf, shown here as JSON.</p></div>' : '');
  el.insertAdjacentHTML('beforeend', WHERE); el.lastChild.open = whereOpen; el.lastChild.ontoggle = e => { whereOpen = e.target.open; };
  restore();
  const f = $('etcdfilter'); f.oninput = () => { filter = f.value; const at = f.selectionStart; f.blur(); render(el); const n = $('etcdfilter'); n.focus(); n.setSelectionRange(at, at); };
}
window.PANELS.push({ id: 'etcd', title: 'etcd', render });
$('panel').addEventListener('click', ev => {
  const t = ev.target.closest('[data-etcd]'); if (!t) return;
  const a = t.dataset.arg, act = t.dataset.etcd;
  t.blur();
  if (act === 'pick') picked = a;
  else if (act === 'member') E.member(+a);
  else if (act === 'corrupt') E.corrupt(a);
  else if (act === 'del') E.del(a);
  else if (act === 'dbcorrupt') E.corruptDb();
  else if (act === 'fill') E.fill();
  else if (act === 'defrag') E.defrag();
  else UI.toast(act === 'disarm' ? E.disarm() : act === 'save' ? E.save() : E.restore());
  UI.openTab('etcd');
});
UI.showRecord = key => { picked = key; filter = ''; UI.openTab('etcd'); };

/* ---------- scenarios ---------- */
UI.scenarios.push(
  { id: 'etcdrec', title: 'etcd: corrupted record', story: 'kubectl get pods suddenly fails, although the apps still answer.', look: ['get pods -n shop', 'get deploy -n shop'],
    setup() { const p = Object.values(S().pods).find(x => x.ns === 'shop'); E.corrupt(K.etcdKey('Pod', p)); picked = K.etcdKey('Pod', p); UI.openTab('etcd'); },
    why: 'The API server cannot decode one stored object, so every list that includes it fails.',
    fixes: [['Delete the bad key with etcdctl', () => Object.keys(S().etcd.corrupt).forEach(E.del)]], done: () => !Object.keys(S().etcd.corrupt).length },
  { id: 'etcdfull', title: 'etcd: out of space', story: 'Every create and update is rejected.', look: ['get pods -n shop'],
    setup() { E.save(); E.fill(); UI.openTab('etcd'); }, why: 'etcd hit its storage quota and raised the NOSPACE alarm.',
    fixes: [['Try disarm only', () => UI.toast(E.disarm())], ['Compact, defrag, then disarm', () => { E.defrag(); E.disarm(); }]], done: () => !S().etcd.nospace },
  { id: 'etcddb', title: 'etcd: database corrupt, restore', story: 'The etcd data file is damaged. A snapshot was taken just before.', look: ['get nodes', 'get pods -A'],
    setup() { E.save(); E.corruptDb(); UI.openTab('etcd'); }, why: 'Nothing can be read or written. Containers keep running because kubelet does not need etcd for that.',
    fixes: [['Restore the snapshot', () => E.restore()]], done: () => !S().etcd.dbCorrupt }
);
K.changed();
})();
