/* RBAC, admission panel and missions. No DOM access at load time. */
(function (root) {
'use strict';
const K = root.K;

/* ================= RBAC engine ================= */
const VERBS = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'];
const RESOURCES = Object.values(K.RES).concat('secrets', 'pods/log', 'pods/exec');
const has = (list, v) => (list || []).includes('*') || (list || []).includes(v);

function groupsOf(name) {
  const sa = /^system:serviceaccount:([^:]+):/.exec(name);
  if (sa) return ['system:serviceaccounts', 'system:serviceaccounts:' + sa[1], 'system:authenticated'];
  return ((K.state.users[name] || {}).groups || []).concat('system:authenticated');
}
/* returns a description of how the binding names this identity, or null */
function subjectHit(b, name, groups) {
  for (const s of b.subjects || []) {
    if (s.kind === 'User' && s.name === name) return 'user ' + name;
    if (s.kind === 'Group' && groups.includes(s.name)) return 'group ' + s.name;
    if (s.kind === 'ServiceAccount' && name === 'system:serviceaccount:' + (s.ns || b.ns) + ':' + s.name) return 'serviceaccount ' + (s.ns || b.ns) + '/' + s.name;
  }
  return null;
}
/* resourceNames never authorize list/watch/create here: those requests carry no object name */
function ruleAllows(rule, verb, resource, resourceName) {
  if (!has(rule.verbs, verb) || !has(rule.resources, resource)) return false;
  if (!(rule.resourceNames || []).length) return true;
  if (verb === 'list' || verb === 'watch' || (verb === 'create' && !resource.includes('/'))) return false;
  return !!resourceName && rule.resourceNames.includes(resourceName);
}
const findRole = b => K.state.roles[b.roleRef.kind === 'ClusterRole' ? 'ClusterRole:' + b.roleRef.name : 'Role:' + b.ns + '/' + b.roleRef.name];

K.authorize = function (name, verb, resource, ns, resourceName) {
  const groups = groupsOf(name), what = verb + ' ' + resource + (resourceName ? ' "' + resourceName + '"' : '') + (ns ? ' in ' + ns : ' cluster-wide');
  if (groups.includes('system:masters')) {
    const why = 'group system:masters bypasses RBAC';
    return { allowed: true, reason: why, chain: [{ binding: '(built into the API server)', role: 'system:masters', matched: true, subject: 'group system:masters', why }] };
  }
  const chain = Object.values(K.state.bindings).map(b => {
    const e = { binding: b.kind + ' ' + (b.ns ? b.ns + '/' : '') + b.name, role: b.roleRef.kind + ' ' + b.roleRef.name, matched: false, subject: subjectHit(b, name, groups), rule: null };
    const role = findRole(b);
    if (!e.subject) e.why = 'subject is not listed in this binding';
    else if (b.kind === 'RoleBinding' && b.ns !== ns) e.why = 'RoleBinding only grants inside namespace ' + b.ns;
    else if (b.kind === 'ClusterRoleBinding' && b.roleRef.kind !== 'ClusterRole') e.why = 'a ClusterRoleBinding cannot reference a Role';
    else if (!role) e.why = 'referenced role does not exist';
    else {
      e.rule = role.rules.find(r => ruleAllows(r, verb, resource, resourceName)) || null;
      e.matched = !!e.rule;
      e.why = e.matched ? 'a rule allows ' + what : 'no rule in this role allows ' + what;
    }
    return e;
  });
  const hit = chain.find(e => e.matched);
  return { allowed: !!hit, chain, reason: hit ? 'allowed by ' + hit.binding + ' → ' + hit.role : 'denied by default: no binding grants ' + what };
};

K.seedSecurity = function () {
  const A = (k, o) => K.apply(k, o);
  const read = ['get', 'list', 'watch'], write = ['create', 'update', 'patch', 'delete'];
  const app = ['pods', 'deployments', 'services', 'ingresses', 'networkpolicies', 'serviceaccounts'];
  A('ClusterRole', { name: 'view', rules: [{ verbs: read, resources: app.concat('pods/log', 'namespaces') }] });
  A('ClusterRole', { name: 'edit', rules: [{ verbs: read, resources: app.concat('pods/log', 'namespaces', 'secrets') }, { verbs: write, resources: app.concat('secrets') }, { verbs: ['create'], resources: ['pods/exec'] }] });
  A('Role', { ns: 'shop', name: 'pod-reader', rules: [{ verbs: read, resources: ['pods', 'pods/log'] }] });
  A('Role', { ns: 'shop', name: 'deployment-manager', rules: [{ verbs: read.concat(write), resources: ['deployments'] }] });
  ['default', 'shop', 'payments'].forEach(ns => A('ServiceAccount', { ns, name: 'default' }));
  A('ServiceAccount', { ns: 'shop', name: 'ci-deployer' });
  const ref = (kind, name) => ({ kind, name });
  A('RoleBinding', { ns: 'shop', name: 'developers-edit', roleRef: ref('ClusterRole', 'edit'), subjects: [{ kind: 'Group', name: 'developers' }] });
  A('ClusterRoleBinding', { name: 'viewers-view', roleRef: ref('ClusterRole', 'view'), subjects: [{ kind: 'Group', name: 'viewers' }] });
  A('RoleBinding', { ns: 'shop', name: 'ci-deploys', roleRef: ref('Role', 'deployment-manager'), subjects: [{ kind: 'ServiceAccount', name: 'ci-deployer', ns: 'shop' }] });
};

/* ================= YAML ================= */
const GROUP = { deployments: 'apps', ingresses: 'networking.k8s.io', networkpolicies: 'networking.k8s.io', roles: 'rbac.authorization.k8s.io', rolebindings: 'rbac.authorization.k8s.io', clusterroles: 'rbac.authorization.k8s.io', clusterrolebindings: 'rbac.authorization.k8s.io' };
const list = a => '[' + a.map(v => '"' + v + '"').join(', ') + ']';
function yaml(o) {
  if (o.kind === 'ServiceAccount') return 'apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: ' + o.name + '\n  namespace: ' + o.ns;
  let y = 'apiVersion: rbac.authorization.k8s.io/v1\nkind: ' + o.kind + '\nmetadata:\n  name: ' + o.name + (o.ns ? '\n  namespace: ' + o.ns : '');
  if (o.rules) {
    y += '\nrules:';
    o.rules.forEach(r => {
      const by = {};
      r.resources.forEach(x => { const g = x === '*' ? '*' : GROUP[x] || ''; (by[g] = by[g] || []).push(x); });
      Object.entries(by).forEach(([g, res]) => { y += '\n- apiGroups: ' + list([g]) + '\n  resources: ' + list(res) + '\n  verbs: ' + list(r.verbs) + ((r.resourceNames || []).length ? '\n  resourceNames: ' + list(r.resourceNames) : ''); });
    });
  } else {
    y += '\nroleRef:\n  apiGroup: rbac.authorization.k8s.io\n  kind: ' + o.roleRef.kind + '\n  name: ' + o.roleRef.name + '\nsubjects:';
    o.subjects.forEach(s => { y += '\n- kind: ' + s.kind + '\n  name: ' + s.name + (s.kind === 'ServiceAccount' ? '\n  namespace: ' + (s.ns || o.ns) : '\n  apiGroup: rbac.authorization.k8s.io'); });
  }
  return y;
}

/* ================= panel helpers ================= */
const esc = s => root.UI.esc(s);
const toast = (m, ok) => root.UI.toast(m, ok);
const validName = n => /^[a-z0-9]([a-z0-9.-]{0,40}[a-z0-9])?$/.test(n);
const f = {
  subject: 'alice', verb: 'delete', res: 'pods', ns: 'shop', obj: '',
  roleKind: 'Role', roleNs: 'shop', roleName: 'my-role', verbs: ['get', 'list'], resources: ['pods'], names: '',
  bindKind: 'RoleBinding', bindNs: 'shop', bindName: 'my-binding', ref: 'Role:pod-reader', subKind: 'User', subName: 'alice',
  saNs: 'shop', saName: 'robot', userName: 'carol', groups: '', psaName: 0
};
const opts = (items, cur) => items.map(v => { const [val, text] = Array.isArray(v) ? v : [v, v]; return '<option value="' + esc(val) + '"' + (val === cur ? ' selected' : '') + '>' + esc(text) + '</option>'; }).join('');
const sel = (key, label, items) => '<label class="f">' + label + '<select data-f="' + key + '">' + opts(items, f[key]) + '</select></label>';
const inp = (key, label, hint) => '<label class="f">' + label + '<input data-f="' + key + '" value="' + esc(f[key]) + '" placeholder="' + esc(hint || '') + '"></label>';
const checks = (key, items) => '<div class="row">' + items.map(v => '<label><input type="checkbox" data-c="' + key + '" value="' + v + '"' + (f[key].includes(v) ? ' checked' : '') + '> ' + v + '</label>').join('') + '</div>';
const button = (act, label, cls, arg) => '<button class="btn sm ' + (cls || '') + '" data-x="' + act + '" data-k="' + esc(arg === undefined ? '' : arg) + '">' + label + '</button>';
const card = (title, body) => '<div class="card"><h3>' + title + '</h3>' + body + '</div>';
/* each render builds a fresh wrapper, so handlers never leak into other tabs that share el */
function mount(el, html, actions) {
  const w = root.document.createElement('div'), again = () => mount(el, html, actions);
  const restore = root.UI.keep ? root.UI.keep(el) : () => {};
  w.innerHTML = html();
  w.addEventListener('input', e => { if (e.target.dataset.f) f[e.target.dataset.f] = e.target.value; });
  w.addEventListener('change', e => {
    const d = e.target.dataset;
    if (d.c) f[d.c] = e.target.checked ? f[d.c].concat(e.target.value) : f[d.c].filter(v => v !== e.target.value);
    else if (d.f) f[d.f] = e.target.value;
    if (d.f === 'actAs') { K.state.actingAs = e.target.value; e.target.blur(); K.changed(); }
    if (e.target.tagName === 'SELECT') again();
    else if (d.c) e.target.blur();
  });
  w.addEventListener('click', e => {
    const b = e.target.closest('[data-x]'); if (!b) return;
    actions[b.dataset.x](b.dataset.k);
    if (w.isConnected) again();
  });
  el.innerHTML = ''; el.appendChild(w); restore();
}
const apply = (kind, o) => { const r = K.apply(kind, o); toast(r.ok ? kind + ' ' + o.name + ' applied' : r.error, r.ok); return r; };
const subjects = () => Object.keys(K.state.users).concat(Object.values(K.state.sas).map(s => 'system:serviceaccount:' + s.ns + ':' + s.name));

/* ================= RBAC panel ================= */
function chainHtml(a) {
  const box = (text, ok) => '<span class="pill ' + (ok ? 'ok' : 'bad') + '">' + esc(text) + '</span>';
  const rows = a.chain.filter(e => e.subject).map(e => '<li class="' + (e.matched ? 'ok' : 'bad') + '">' + box(e.subject, true) + ' → ' + box(e.binding, !!e.rule || !/only grants|cannot reference/.test(e.why)) + ' → ' + box(e.role, e.why !== 'referenced role does not exist') + ' → ' + box(e.rule ? 'rule: ' + e.rule.verbs.join(', ') + ' on ' + e.rule.resources.join(', ') : 'no matching rule', !!e.rule || e.matched) + '<br><span class="muted">' + esc(e.why) + '</span></li>').join('');
  const skipped = a.chain.length - a.chain.filter(e => e.subject).length;
  return '<p class="' + (a.allowed ? 'ok' : 'bad') + '"><b>' + (a.allowed ? '✓ yes' : '✕ no (403 Forbidden)') + '</b> ' + esc(a.reason) + '</p>' + (rows ? '<ol class="steps">' + rows + '</ol>' : '<p class="muted">No binding names this identity, so RBAC denies it by default.</p>') + (skipped ? '<p class="muted">' + skipped + ' other binding(s) do not name this subject.</p>' : '');
}
function matrix() {
  const ns = f.ns || null;
  return '<table class="t"><tr><th>resource</th>' + VERBS.map(v => '<th>' + v + '</th>').join('') + '</tr>' + RESOURCES.map(r => '<tr><td>' + r + '</td>' + VERBS.map(v => { const ok = K.authorize(f.subject, v, r, ns).allowed; return '<td class="' + (ok ? 'ok' : 'muted') + '" data-x="cell" data-k="' + v + '|' + r + '" style="cursor:pointer;text-align:center">' + (ok ? '✓' : '·') + '</td>'; }).join('') + '</tr>').join('') + '</table>';
}
function rbacHtml() {
  const S = K.state, who = subjects(), nss = Object.keys(S.ns), scope = [['', '(cluster-wide)']].concat(nss);
  if (!who.includes(f.subject)) f.subject = 'admin';
  ['roleNs', 'bindNs', 'saNs'].forEach(k => { if (!nss.includes(f[k])) f[k] = nss[0]; });
  if (f.ns && !nss.includes(f.ns)) f.ns = '';
  f.actAs = S.actingAs;
  const refs = Object.values(S.roles).filter(r => r.kind === 'ClusterRole' || (f.bindKind === 'RoleBinding' && r.ns === f.bindNs)).map(r => [r.kind + ':' + r.name, r.kind + ' ' + r.name]);
  if (!refs.some(r => r[0] === f.ref)) f.ref = refs.length ? refs[0][0] : '';
  const objs = Object.entries(S.roles).concat(Object.entries(S.bindings)).map(([k, o]) => [o.kind, k, o]).concat(Object.entries(S.sas).map(([k, o]) => ['ServiceAccount', k, Object.assign({ kind: 'ServiceAccount' }, o)]));
  return card('Act as', '<div class="row">' + sel('actAs', 'Every create/delete in the UI runs as', who.includes(S.actingAs) ? who : who.concat(S.actingAs)) + '</div><p class="muted">Switch to bob or ci-deployer, then try to create or delete something. Groups: ' + esc(groupsOf(S.actingAs).join(', ')) + '</p>') +
    card('Can I?', '<div class="row">' + sel('subject', 'Subject', who) + sel('verb', 'Verb', VERBS) + sel('res', 'Resource', RESOURCES) + sel('ns', 'Namespace', scope) + inp('obj', 'Object name', 'optional') + button('test', 'Test', 'primary') + '</div>' + chainHtml(K.authorize(f.subject, f.verb, f.res, f.ns || null, f.obj || undefined))) +
    card('Permissions of ' + esc(f.subject) + (f.ns ? ' in ' + esc(f.ns) : ' cluster-wide'), matrix() + '<p class="muted">Click a cell to see why. RBAC is additive: there are no deny rules.</p>') +
    card('New Role / ClusterRole', '<div class="row">' + sel('roleKind', 'Kind', ['Role', 'ClusterRole']) + (f.roleKind === 'Role' ? sel('roleNs', 'Namespace', nss) : '') + inp('roleName', 'Name') + inp('names', 'resourceNames', 'optional, a,b') + '</div><p class="muted">verbs</p>' + checks('verbs', VERBS.concat('*')) + '<p class="muted">resources</p>' + checks('resources', RESOURCES.concat('*')) + '<p>' + button('role', 'Apply role', 'primary') + ' <span class="muted">An existing name is overwritten.</span></p>') +
    card('New RoleBinding / ClusterRoleBinding', '<div class="row">' + sel('bindKind', 'Kind', ['RoleBinding', 'ClusterRoleBinding']) + (f.bindKind === 'RoleBinding' ? sel('bindNs', 'Namespace', nss) : '') + inp('bindName', 'Name') + sel('ref', 'roleRef', refs) + sel('subKind', 'Subject kind', ['User', 'Group', 'ServiceAccount']) + inp('subName', 'Subject name', f.subKind === 'ServiceAccount' ? 'ns/name' : '') + button('bind', 'Apply binding', 'primary') + '</div>') +
    card('New identity', '<div class="row">' + sel('saNs', 'Namespace', nss) + inp('saName', 'ServiceAccount name') + button('sa', 'Create ServiceAccount') + '</div><div class="row">' + inp('userName', 'User name') + inp('groups', 'Groups', 'developers,viewers') + button('user', 'Create user') + '</div><p class="muted">Users and groups are not API objects in Kubernetes: they come from certificates or an identity provider.</p>' +
      '<div class="row">' + Object.entries(S.users).map(([n, u]) => '<span class="pill">' + esc(n) + ' (' + esc(u.groups.join(',') || 'no groups') + ') ' + (n === 'admin' ? '' : button('deluser', '✕', 'danger', n)) + '</span>').join('') + '</div>') +
    card('RBAC objects', objs.map(([kind, key, o]) => '<details><summary>' + kind + ' <b>' + esc((o.ns ? o.ns + '/' : '') + o.name) + '</b> ' + button('del', 'delete', 'danger', kind + '|' + key) + '</summary><pre class="yaml">' + esc(yaml(o)) + '</pre></details>').join(''));
}
const csv = s => s.split(',').map(x => x.trim()).filter(Boolean);
const rbacActions = {
  test() { if (root.UI.fly) root.UI.fly(['who', 'api'], { ok: K.authorize(f.subject, f.verb, f.res, f.ns || null, f.obj || undefined).allowed, label: 'can-i ' + f.verb }); },
  cell(k) { [f.verb, f.res] = k.split('|'); toast(K.authorize(f.subject, f.verb, f.res, f.ns || null).reason); },
  role() {
    if (!validName(f.roleName) || !f.verbs.length || !f.resources.length) return toast('Need a lowercase name, at least one verb and one resource', false);
    const rule = { verbs: f.verbs.slice(), resources: f.resources.slice() }, names = csv(f.names);
    if (names.length) rule.resourceNames = names;
    apply(f.roleKind, Object.assign({ name: f.roleName, rules: [rule] }, f.roleKind === 'Role' ? { ns: f.roleNs } : {}));
  },
  bind() {
    let [subNs, name] = f.subName.includes('/') ? f.subName.split('/') : [f.bindNs, f.subName];
    if (!validName(f.bindName) || !f.ref || !name) return toast('Need a binding name, a role and a subject', false);
    const [kind, refName] = f.ref.split(':'), subject = { kind: f.subKind, name: name.trim() };
    if (f.subKind === 'ServiceAccount') subject.ns = subNs;
    else subject.name = f.subName.trim();
    const o = Object.assign({ name: f.bindName, roleRef: { kind, name: refName }, subjects: [subject] }, f.bindKind === 'RoleBinding' ? { ns: f.bindNs } : {});
    const old = K.state.bindings[K.keyOf(f.bindKind, o)];
    if (old && (old.roleRef.kind !== kind || old.roleRef.name !== refName)) return toast('roleRef is immutable: delete the binding first', false);
    apply(f.bindKind, o);
  },
  sa() { if (!validName(f.saName)) return toast('Invalid name', false); apply('ServiceAccount', { ns: f.saNs, name: f.saName }); },
  user() {
    const name = f.userName.trim();
    if (!validName(name) || name === 'admin') return toast('Pick a lowercase name other than admin', false);
    K.state.users[name] = { groups: csv(f.groups) }; K.log('user ' + name + ' issued credentials', 'ok'); K.changed();
  },
  deluser(n) { delete K.state.users[n]; if (K.state.actingAs === n) K.state.actingAs = 'admin'; K.changed(); },
  del(a) { const i = a.indexOf('|'), r = K.remove(a.slice(0, i), a.slice(i + 1)); if (!r.ok) toast(r.error, false); }
};

/* ================= admission panel ================= */
const STAGES = ['Authentication', 'Authorization (RBAC)', 'Admission', 'etcd'];
function pipeline() {
  const r = K.lastRequest;
  if (!r) return '<p class="muted">No API request yet. Press one of the “try it” buttons.</p>';
  const items = STAGES.map(name => { const s = r.stages.find(x => x.stage === name); return s ? '<li class="' + (s.ok ? 'ok' : 'bad') + '"><b>' + name + '</b> ' + (s.ok ? '✓' : '✕') + ' <span class="muted">' + esc(s.detail) + '</span></li>' : '<li class="muted">' + name + ' (not reached)</li>'; }).join('');
  const down = r.stages.find(s => s.stage === 'API server');
  return '<p>' + esc(r.verb + ' ' + r.kind + ' ' + (r.name || '')) + ' <span class="pill ' + (r.ok ? 'ok' : 'bad') + '">' + (r.ok ? 'accepted' : 'rejected') + '</span></p>' + (down ? '<p class="bad">' + esc(down.detail) + '</p>' : '') + '<ol class="steps">' + items + '</ol>';
}
let tries = 0;
const guardActions = {
  psa(a) { const [name, psa] = a.split('|'); apply('Namespace', { name, psa }); },
  quota(a) { const [name, d] = a.split('|'); apply('Namespace', { name, quota: Math.max(0, K.state.ns[name].quota + +d) }); },
  quotaNow(name) { apply('Namespace', { name, quota: Object.values(K.state.pods).filter(p => p.ns === name).length }); },
  pod(a) {
    const [ns, type] = a.split('|'), o = { ns, name: type + '-' + ++tries, labels: { app: type } };
    if (type === 'privileged') o.privileged = true;
    if (type === 'root') o.runAsRoot = true;
    const r = K.apply('Pod', o); toast(r.ok ? 'pod ' + o.name + ' admitted' : r.error, r.ok);
  }
};
function guardHtml() {
  return card('API request pipeline', pipeline()) + Object.values(K.state.ns).map(n => {
    const used = Object.values(K.state.pods).filter(p => p.ns === n.name).length;
    return card(esc(n.name), '<div class="row">Pod Security: ' + ['privileged', 'baseline', 'restricted'].map(l => button('psa', l, n.psa === l ? 'on' : '', n.name + '|' + l)).join('') + '</div>' +
      '<div class="row">Pod quota: <b>' + (n.quota ? used + ' / ' + n.quota : 'none (' + used + ' pods)') + '</b> ' + button('quota', '−', '', n.name + '|-1') + button('quota', '+', '', n.name + '|1') + button('quotaNow', 'set to current', '', n.name) + '</div>' +
      '<div class="row">Try it: ' + ['normal', 'root', 'privileged'].map(t => button('pod', t + ' pod', t === 'normal' ? '' : 'danger', n.name + '|' + t)).join('') + '</div>');
  }).join('') + '<p class="muted">privileged allows anything, baseline blocks privileged containers, restricted also requires running as non-root. Changing a level does not evict pods that already run.</p>';
}

/* ================= missions ================= */
const state = () => K.state.missions || (K.state.missions = { armed: {}, done: {} });
const ready = key => K.podsOf(key).filter(p => p.ready && p.phase === 'Running');
const can = (s, v, r, ns) => K.authorize(s, v, r, ns).allowed;
/* mission set-up is lab tooling, not a user request: it skips RBAC and needs a writable API */
function asAdmin(fn) {
  const auth = K.authorize, who = K.state.actingAs;
  K.authorize = null; K.state.actingAs = 'admin'; K.state.cp.apiserver = K.state.cp.etcd = K.state.cp.controller = true;
  try { fn(); } finally { K.authorize = auth; K.state.actingAs = who; K.changed(); }
}
function reaches(from, key, port) { const p = ready(from)[0]; return p ? !!K.trace({ type: 'pod', id: p.id }, { type: 'service', key }, port, { pick: 0 }).ok : null; }

const MISSIONS = K.missions = [
  { id: 'scale', title: 'Handle more traffic', goal: 'Run 5 ready replicas of shop/web.', hint: 'Click a web pod and use “+ scale” in Inspect, or type: scale deploy web 5 -n shop',
    check: () => K.state.deployments['shop/web'].replicas >= 5 && ready('shop/web').length >= 5 },
  { id: 'selector', title: 'The service with no endpoints', goal: 'shop/api pods are healthy but the service sends them nothing. Fix it.', hint: 'Compare the Service selector with the pod labels. In Build, apply Service “api” in shop with the right selector (port 8080).',
    setup: () => K.apply('Service', { ns: 'shop', name: 'api', selector: { app: 'api-v2' }, port: 8080 }),
    check: () => ready('shop/api').length > 0 && K.state.services['shop/api'].endpoints.length > 0 },
  { id: 'node', title: 'Survive a node failure', goal: 'Power off a node and see shop/web get back to 3 or more ready pods on the surviving nodes.', hint: 'Break it tab → power off. Eviction takes a little while: keep the clock running.',
    check: () => Object.values(K.state.nodes).some(n => n.down && n.status === 'NotReady') && K.state.deployments['shop/web'].replicas >= 3 && ready('shop/web').filter(p => !K.state.nodes[p.node].down).length >= K.state.deployments['shop/web'].replicas },
  { id: 'least', title: 'Least privilege', goal: 'Create user carol who can list pods in payments, but cannot delete them, read secrets there, or list pods in shop.', hint: 'RBAC tab: create user carol, a Role in payments (get, list on pods) and a RoleBinding. No ClusterRoleBinding.',
    check: () => !!K.state.users.carol && can('carol', 'list', 'pods', 'payments') && !can('carol', 'delete', 'pods', 'payments') && !can('carol', 'get', 'secrets', 'payments') && !can('carol', 'list', 'pods', 'shop') },
  { id: 'ci', title: 'CI gets a 403', goal: 'The pipeline (ServiceAccount shop/ci-deployer) can no longer deploy. Let it create and update deployments in shop, and nothing wider.', hint: 'Test it in “Can I?”. Look at Role shop/deployment-manager: which verbs are missing? Re-apply it with the same name.',
    setup: () => {
      K.apply('ServiceAccount', { ns: 'shop', name: 'ci-deployer' });
      K.apply('Role', { ns: 'shop', name: 'deployment-manager', rules: [{ verbs: ['get', 'list', 'watch'], resources: ['deployments'] }] });
      K.apply('RoleBinding', { ns: 'shop', name: 'ci-deploys', roleRef: { kind: 'Role', name: 'deployment-manager' }, subjects: [{ kind: 'ServiceAccount', name: 'ci-deployer', ns: 'shop' }] });
    },
    check: () => { const s = 'system:serviceaccount:shop:ci-deployer'; return can(s, 'create', 'deployments', 'shop') && can(s, 'update', 'deployments', 'shop') && !can(s, 'update', 'deployments', 'payments') && !can(s, 'get', 'secrets', 'shop') && !can(s, 'create', 'rolebindings', 'shop'); } },
  { id: 'psa', title: 'Lock down payments', goal: 'Enforce Pod Security “restricted” on payments, get rid of the privileged workload, and keep db running.', hint: 'Admission tab sets the level. Existing pods are not evicted, so delete the debug-agent Deployment (not just its pod).',
    setup: () => {
      K.apply('Namespace', { name: 'payments', psa: 'privileged', quota: 0 });
      K.apply('Deployment', { ns: 'payments', name: 'debug-agent', replicas: 1, labels: { app: 'debug-agent' }, privileged: true });
    },
    check: () => K.state.ns.payments.psa === 'restricted' && ![...Object.values(K.state.pods), ...Object.values(K.state.deployments)].some(o => o.ns === 'payments' && o.privileged) && ready('payments/db').length > 0 },
  { id: 'pdb', title: 'Drain a node safely', goal: 'Protect shop/web with a PodDisruptionBudget (minAvailable 2 or more), then drain a node for maintenance.', hint: 'Inspect a web pod → add PDB. Then inspect a node → drain. A budget equal to the replica count blocks the drain.',
    check: () => { const d = K.state.deployments['shop/web']; return d.pdb >= 2 && ready('shop/web').length >= d.pdb && Object.values(K.state.nodes).some(n => n.cordoned && !n.draining && !n.down && !Object.values(K.state.pods).some(p => p.node === n.name && p.phase !== 'Terminating')); } },
  { id: 'netpol', title: 'Zero trust for the database', goal: 'Default-deny ingress in payments, then allow only shop/api to reach db on 5432. shop/web must be blocked.', hint: 'NetworkPolicy tab: apply default deny in payments, then an allow rule from namespace shop, pods app=api, port 5432. Verify both paths in Traffic.',
    check: () => !!K.trace && Object.values(K.state.netpols).some(p => p.ns === 'payments' && !Object.keys(p.podSelector || {}).length && (!p.types || p.types.includes('Ingress')) && !(p.ingress || []).length) && reaches('shop/api', 'payments/db', 5432) === true && reaches('shop/web', 'payments/db', 5432) === false }
];
K.checkMissions = function () {
  if (!K.state) return;
  const m = state();
  MISSIONS.forEach(x => {
    if (m.done[x.id] || (x.setup && !m.armed[x.id])) return;
    try { if (x.check()) { m.done[x.id] = true; K.log('Mission complete: ' + x.title, 'ok'); } } catch (e) { /* objects it needs were deleted */ }
  });
};
K.setupMission = function (id) {
  const x = MISSIONS.find(y => y.id === id), m = state();
  delete m.done[id]; delete m.armed[id];
  asAdmin(x.setup);
  /* arm only after the broken state is in place, then let controllers react */
  K.tick(); m.armed[id] = true; K.changed();
};
K.onChange(K.checkMissions);
function missionsHtml() {
  const m = state();
  return card('Missions: ' + MISSIONS.filter(x => m.done[x.id]).length + ' / ' + MISSIONS.length, '<p class="muted">Checked live against the cluster. Reset starts over.</p>') + MISSIONS.map((x, i) => card((m.done[x.id] ? '<span class="ok">✓</span> ' : '') + (i + 1) + '. ' + esc(x.title), '<p>' + esc(x.goal) + '</p><details><summary class="muted">Hint</summary><p>' + esc(x.hint) + '</p></details>' +
    (x.setup ? '<p>' + button('setup', m.armed[x.id] ? 'set up again' : 'set up', m.armed[x.id] ? '' : 'primary', x.id) + (m.armed[x.id] ? '' : ' <span class="muted">Press first to break things.</span>') + '</p>' : ''))).join('');
}

const PANELS = root.PANELS = root.PANELS || [];
PANELS.push({ id: 'rbac', title: 'RBAC', render: el => mount(el, rbacHtml, rbacActions) },
  { id: 'guard', title: 'Admission', render: el => mount(el, guardHtml, guardActions) },
  { id: 'missions', title: 'Missions', render: el => mount(el, missionsHtml, { setup: id => K.setupMission(id) }) });
})(typeof window !== 'undefined' ? window : globalThis);
