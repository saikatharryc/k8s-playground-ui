/* "Who does what": every action becomes numbered steps, one arrow per step between component columns.
   Also a small traffic map (one lane per route). Nothing is drawn over the cluster. */
(function () {
'use strict';
const $ = id => document.getElementById(id), esc = UI.esc;
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const ACTORS = { you: 'You (kubectl)', internet: 'Internet', client: 'Client pod', dns: 'CoreDNS', api: 'API server', etcd: 'etcd', cm: 'Controller manager', sched: 'Scheduler', kubelet: 'kubelet (on node)', proxy: 'kube-proxy', cni: 'CNI plugin', ingress: 'Ingress controller', server: 'Target pod', ext: 'Outside world' };
/* a step: [from, to, what happens, anchor to outline, failed?] */
const st = (from, to, text, anchor, bad) => ({ from, to, text, anchor, bad });
const nodesOf = (ns, name) => [...new Set(Object.values(K.state.pods).filter(p => p.node && p.ns === ns && (p.owner === ns + '/' + name || p.name === name)).map(p => p.node))].join(', ');

/* ---------- stories for API actions ---------- */
function apiSteps(req, obj) {
  const S = K.state, kind = req.kind, name = obj.name, what = kind + ' "' + name + '"';
  const s = [st('you', 'api', 'Sends “' + req.verb + ' ' + what + '” to the API server. Every change goes through this one door.', 'api')];
  const names = { 'Authentication': 'Authentication: who is calling?', 'Authorization (RBAC)': 'RBAC: is this identity allowed to do it?', 'Admission': 'Admission: Pod Security and quota checks.' };
  req.stages.forEach(g => {
    if (g.stage === 'etcd') s.push(st('api', 'etcd', g.ok ? 'Saves the object. etcd is the only place cluster state is stored.' : g.detail, 'etcd', !g.ok));
    else s.push(st('api', 'api', (names[g.stage] || g.stage) + ' ' + (g.ok ? '✓ ' + g.detail : '✕ ' + g.detail), 'api', !g.ok));
  });
  if (!req.ok) { if (!req.stages.length) s[0].bad = true; return s; }
  s.push(st('api', 'you', 'Replies “' + (req.verb === 'delete' ? 'deleted' : req.verb === 'create' ? 'created' : 'configured') + '”. The request ends here; the rest happens in the background.', 'who'));
  const down = (key, who, effect) => { if (S.cp[key]) return false; s.push(st(who, who, who === 'cm' || who === 'sched' || who === 'dns' ? ACTORS[who] + ' is DOWN, so ' + effect : effect, who === 'cm' ? 'cm' : who === 'sched' ? 'sched' : 'coredns', true)); return true; };
  const where = () => nodesOf(obj.ns, name) || 'a node';
  const startPods = () => {
    if (down('scheduler', 'sched', 'the pod stays Pending.')) return false;
    s.push(st('sched', 'api', 'Sees a pod with no node, checks free CPU, and writes the chosen node: ' + where() + '.', 'sched'));
    s.push(st('kubelet', 'api', 'kubelet on ' + where() + ' sees a pod assigned to its node.', null));
    s.push(st('kubelet', 'cni', 'Asks the CNI plugin to give the pod a network interface and IP.', null));
    s.push(st('kubelet', 'server', 'Starts the container, runs the readiness probe and reports status.', null));
    return true;
  };
  const rules = () => {
    if (down('controller', 'cm', 'Service endpoints are not updated.')) return;
    s.push(st('cm', 'api', 'Endpoints controller lists the ready pods that match each Service selector.', 'cm'));
    s.push(st('proxy', 'api', 'kube-proxy on every node watches endpoints and rewrites its forwarding rules.', null));
  };
  const gone = req.verb === 'delete';
  if (kind === 'Deployment') {
    if (down('controller', 'cm', 'no pods are ' + (gone ? 'removed.' : 'created.'))) return s;
    s.push(st('cm', 'api', gone ? 'Sees the Deployment is gone and marks its pods for deletion.' : 'Sees desired replicas differ from actual pods and creates the missing Pod objects.', 'cm'));
    if (gone) s.push(st('kubelet', 'server', 'Stops the containers.', null)); else if (!startPods()) return s;
    rules();
  } else if (kind === 'Pod') {
    if (gone) {
      s.push(st('kubelet', 'server', 'Sees the pod marked for deletion and stops its container.', null));
      if (obj.owner) { if (down('controller', 'cm', 'nothing replaces the pod.')) return s; s.push(st('cm', 'api', 'Notices one replica is missing and creates a new Pod.', 'cm')); startPods(); }
    } else if (!startPods()) return s;
    rules();
  } else if (kind === 'Service') {
    rules();
    if (!down('coredns', 'dns', 'the name does not resolve.')) s.push(st('dns', 'api', (gone ? 'Removes' : 'Adds') + ' the DNS name ' + name + '.' + obj.ns + '.svc.cluster.local.', 'coredns'));
  } else if (kind === 'NetworkPolicy') {
    if (S.cni === 'flannel') s.push(st('cni', 'cni', 'Flannel does not enforce NetworkPolicy: the object is stored but nothing filters traffic.', null, true));
    else s.push(st('cni', 'api', S.cni + ' on every node watches policies and programs packet filters. The API server itself filters nothing.', null));
  } else if (kind === 'Ingress') s.push(st('ingress', 'api', 'The ingress controller watches Ingress objects and reconfigures its proxy.', 'ingress'));
  else if (/Role|ServiceAccount/.test(kind)) s.push(st('api', 'api', 'No component has to react. The RBAC check uses this on the very next request.', 'api'));
  else s.push(st('cm', 'api', 'Controllers watching ' + kind + ' objects pick up the change.', 'cm'));
  return s;
}

/* ---------- stories for failures ---------- */
function failSteps(what, arg) {
  const S = K.state;
  if (what === 'node') {
    const n = S.nodes[arg];
    if (!n.down) return [st('kubelet', 'api', arg + ' is back: its kubelet sends heartbeats again and the node turns Ready.', 'node:' + arg)];
    return [st('kubelet', 'api', arg + ' loses power. Its kubelet stops sending heartbeats.', 'node:' + arg, true),
      st('cm', 'api', 'Node controller misses heartbeats and marks ' + arg + ' NotReady (about 5s here, 40s for real).', 'cm'),
      st('cm', 'api', 'Removes its pods from Service endpoints, then evicts them (about 12s here, 5 min for real).', 'cm'),
      st('cm', 'api', 'ReplicaSet logic creates replacement pods.', 'cm'),
      st('sched', 'api', 'Assigns the replacements to healthy nodes.', 'sched'),
      st('kubelet', 'server', 'kubelet on the healthy node starts them.', null)];
  }
  const effect = { apiserver: 'No kubectl and no controller can read or change anything. Running pods keep serving.', etcd: 'The API server cannot save anything, so the cluster is read-only.', scheduler: 'New pods stay Pending; running pods are unaffected.', controller: 'Nothing replaces lost pods or updates endpoints.', coredns: 'Service names stop resolving, although the pods are healthy.' };
  const id = { apiserver: 'api', etcd: 'etcd', scheduler: 'sched', controller: 'cm', coredns: 'dns' }[arg], anchor = { apiserver: 'api', etcd: 'etcd', scheduler: 'sched', controller: 'cm', coredns: 'coredns' }[arg];
  return [st(id, id, S.cp[arg] ? ACTORS[id] + ' is back and catches up on the missed work.' : ACTORS[id] + ' goes DOWN. ' + effect[arg], anchor, !S.cp[arg])];
}

/* ---------- stories for requests: taken from the engine's own hop list ---------- */
function trafficSteps(trace, src) {
  let at = src.type === 'internet' ? 'internet' : 'client';
  return trace.hops.flatMap(h => {
    const a = h.anchor || '', t = h.title + ' ' + h.detail;
    const to = a === 'coredns' ? 'dns' : a === 'ingress' ? 'ingress' : a === 'internet' ? 'internet' : a === 'external' ? 'ext' : a.startsWith('svc:') ? 'proxy' : a.startsWith('node:') ? (/polic/i.test(h.title) ? 'cni' : /proxy|DNAT|cilium/i.test(t) ? 'proxy' : 'cni') : /polic/i.test(h.title) ? 'cni' : a === 'pod:' + src.id ? 'client' : 'server';
    const step = st(at, to, h.title + '. ' + h.detail, a, !h.ok); at = to;
    if (to !== 'dns' || !h.ok) return step;
    at = 'client'; return [step, st('dns', 'client', 'Answers with the Service IP. The client now sends to that IP.', a)];
  });
}

/* ---------- player ---------- */
const stories = []; let cur = null, pos = 0, playing = false, timer;
const marks = document.head.appendChild(document.createElement('style'));
function outline() {
  const s = cur && cur.steps[pos];
  marks.textContent = $('storycard').open && s && s.anchor ? '[data-anchor="' + CSS.escape(s.anchor) + '"]{outline:3px solid var(' + (s.bad ? '--bad' : '--accent') + ')!important;outline-offset:2px}' : '';
}
/* what just happened, tagged with the component that reported it */
const WHO = [[/^Scheduled|FailedScheduling/, 'Scheduler'], [/etcd/i, 'etcd'], [/HPA|FailedCreate|Evicting|NotReady|Bound|Provisioning|rolling update/, 'Controller manager'], [/Forbidden|PodSecurity|quota|refused/, 'API server'], [/pull|CrashLoop|OOMKilled|Mount|Multi-Attach|Ready$/, 'kubelet'], [/Terminating|finalizer|is gone|marked for deletion|created|configured|deleted/, 'API server']];
const who = m => (WHO.find(w => w[0].test(m)) || [0, 'Cluster'])[1];
const feed = () => '<div class="feed"><b>Just happened</b>' + K.state.events.slice(0, 6).map(e => '<div class="' + (e.type === 'err' ? 'bad' : e.type === 'warn' ? 'warn' : '') + '"><span class="pill">' + who(e.msg) + '</span>' + esc(e.msg) + '</div>').join('') + '</div>';
function glow(text, bad) { const c = $('storycard'); if (c.open) return; c.classList.add('alert'); c.classList.toggle('err', !!bad); c.querySelector('summary').dataset.news = '⚠ ' + text + ' · click to see who did what'; }
let newest = null;
K.onChange(() => queueMicrotask(() => {
  const e = K.state.events[0]; if (!e || e === newest) return;
  const first = newest === null; newest = e;
  const trouble = K.state.events.slice(0, 5).find(x => x.type === 'err' || x.type === 'warn');
  if (!first && trouble === e) glow(who(e.msg) + ': ' + e.msg, e.type === 'err');
  if ($('storycard').open) draw();
}));
function draw() {
  const el = $('story');
  if (!cur) { el.innerHTML = feed() + '<p class="muted">Do anything (add a pod, apply a policy, send a request, power off a node) and each component’s part shows up here, one step at a time.</p>'; outline(); return; }
  const cols = Object.keys(ACTORS).filter(a => cur.steps.some(s => s.from === a || s.to === a)), n = cols.length;
  const rows = cur.steps.map((s, i) => {
    const a = cols.indexOf(s.from), b = cols.indexOf(s.to), lo = Math.min(a, b), span = Math.abs(a - b) + 1;
    const arrow = a === b ? '<i class="self" style="grid-column:' + (a + 1) + '">●</i>' : '<i class="arrow ' + (b > a ? 'r' : 'l') + '" style="grid-column:' + (lo + 1) + '/span ' + span + ';margin:0 ' + (50 / span) + '%"></i>';
    return '<li class="step' + (i === pos ? ' now' : i > pos ? ' later' : '') + (s.bad ? ' fail' : '') + '" data-step="' + i + '"><div class="cols" style="--n:' + n + '">' + arrow + '</div><p><b>' + (i + 1) + '. ' + ACTORS[s.from] + (s.from === s.to ? '' : ' → ' + ACTORS[s.to]) + '</b> ' + esc(s.text) + '</p></li>';
  }).join('');
  const b = (act, label) => '<button class="btn sm" data-story="' + act + '">' + label + '</button>';
  el.innerHTML = feed() + '<div class="row">' + b('prev', '◀ Back') + b('play', playing ? '⏸ Hold' : pos >= cur.steps.length - 1 ? '↺ Replay' : '▶ Play') + b('next', 'Next ▶') + '<span class="muted">step ' + (pos + 1) + ' of ' + cur.steps.length + '</span>' +
    (stories.length > 1 ? '<select id="storyPick" aria-label="Recent actions">' + stories.map((x, i) => '<option value="' + i + '"' + (x === cur ? ' selected' : '') + '>' + esc(x.title) + '</option>').join('') + '</select>' : '<b>' + esc(cur.title) + '</b>') + '</div>' +
    '<div class="seq" style="min-width:' + n * 66 + 'px"><div class="cols heads" style="--n:' + n + '">' + cols.map(c => '<span>' + ACTORS[c] + '</span>').join('') + '</div><ol>' + rows + '</ol></div>';
  const list = el.querySelector('ol'), now = list.querySelector('.now');
  list.scrollTop = now.offsetTop - list.clientHeight / 2 + now.offsetHeight / 2;
  outline();
}
function play(on) {
  playing = on; clearInterval(timer);
  if (on) timer = setInterval(() => { if (pos < cur.steps.length - 1) { pos++; if (pos === cur.steps.length - 1) play(false); else draw(); } else play(false); }, 2200);
  draw();
}
function show(story) { cur = story; pos = 0; play(!reduce && story.steps.length > 1); }
function tell(title, steps) {
  if (!steps.length) return;
  const story = { title, steps }, batch = stories[0] && Date.now() - stories[0].at < 100;
  story.at = Date.now(); stories.unshift(story); stories.length = Math.min(stories.length, 8);
  if (!batch) show(story); else draw(); // one click can make two objects: play the first, list both
  glow(title, steps.some(x => x.bad));
}

/* only narrate what the person just did, not timers, live traffic or background checks */
let acted = 0;
['pointerup', 'keydown'].forEach(ev => addEventListener(ev, e => { if (e.isTrusted && !(e.target.closest && e.target.closest('#storycard,#reset'))) acted = Date.now(); }, true));
const recent = () => Date.now() - acted < 600;
const wrap = (obj, key, after) => { const f = obj[key]; obj[key] = function () { const args = arguments, before = K.lastRequest, r = f.apply(this, args); after(args, r, before); return r; }; };
const told = before => recent() && K.lastRequest && K.lastRequest !== before;
wrap(K, 'apply', ([kind, obj], r, before) => { if (told(before)) tell(K.lastRequest.verb + ' ' + kind + ' ' + obj.name, apiSteps(K.lastRequest, obj)); });
const removing = K.remove;
K.remove = function (kind, key) {
  const obj = Object.assign({ name: key }, K.state[K.COLL[kind]][key]), before = K.lastRequest, r = removing.apply(this, arguments);
  if (told(before)) tell('delete ' + kind + ' ' + obj.name, apiSteps(K.lastRequest, obj));
  return r;
};
wrap(K.fail, 'node', ([n]) => { if (recent()) tell((K.state.nodes[n].down ? 'power off ' : 'power on ') + n, failSteps('node', n)); });
wrap(K.fail, 'cp', ([c]) => { if (recent()) tell((K.state.cp[c] ? 'start ' : 'stop ') + c, failSteps('cp', c)); });
let traces = [];
wrap(K, 'trace', ([src, dst, port, opts], r) => { if (!opts) { traces.unshift({ r, src, port }); traces.length = Math.min(traces.length, 20); } });
UI.fly = function (anchors) {
  const key = anchors.join(), t = traces.find(x => x.r.hops.map(h => h.anchor).join() === key);
  if (t && recent()) { acted = 0; tell('request :' + t.port + (t.r.ok ? ' ✓' : ' ✕ blocked or failed'), trafficSteps(t.r, t.src)); }
  return Promise.resolve();
};

$('storycard').addEventListener('click', e => {
  const act = e.target.closest('[data-story]'), row = e.target.closest('[data-step]');
  if (!cur) return;
  if (row) { pos = +row.dataset.step; return play(false); }
  if (!act) return;
  if (act.dataset.story === 'play') { if (playing) return play(false); if (pos >= cur.steps.length - 1) pos = 0; return play(true); }
  pos = Math.max(0, Math.min(cur.steps.length - 1, pos + (act.dataset.story === 'next' ? 1 : -1))); play(false);
});
$('storycard').addEventListener('change', e => { if (e.target.id === 'storyPick') show(stories[+e.target.value]); });
$('storycard').addEventListener('toggle', () => { if ($('storycard').open) $('storycard').classList.remove('alert', 'err'); draw(); });
$('reset').addEventListener('click', () => { stories.length = 0; cur = null; play(false); });

/* ---------- traffic map: one lane per route ---------- */
const COLORS = ['var(--accent)', 'var(--ok)', 'var(--warn)', 'var(--violet)', 'var(--teal)'];
function routes() {
  const S = K.state, out = [], seen = new Set();
  const add = (from, src, key, via) => {
    const s = S.services[key]; if (!s) return;
    const t = K.trace(src, via ? { type: 'ingress', key: via } : { type: 'service', key }, via ? 80 : s.port, { pick: 0 });
    seen.add(key); out.push({ from, via, key, s, ok: t.ok, why: t.summary });
  };
  const ready = key => Object.values(S.pods).find(p => p.owner === key && p.ready);
  Object.entries(S.ingresses).forEach(([k, i]) => add('🌍 Internet', { type: 'internet' }, i.ns + '/' + i.service, k));
  [['shop/web', 'shop/api'], ['shop/api', 'payments/db']].forEach(([a, b]) => { const p = ready(a); if (p) add(a, { type: 'pod', id: p.id }, b); });
  return out;
}
const box = t => '<div class="mbox">' + t + '</div>';
const wire = ok => '<div class="wire' + (ok ? '' : ' cut') + '" role="img" aria-label="' + (ok ? 'allowed' : 'blocked') + '">' + (ok ? '' : '<i>✕</i>') + '</div>';
let last = '';
function drawMap() {
  const html = routes().map((r, n) => '<div class="lane" style="--c:' + (r.ok ? COLORS[n % COLORS.length] : 'var(--bad)') + '">' + box(esc(r.from)) + (r.via ? wire(true) + box('Ingress') : '') + wire(r.ok) + box(esc(r.key) + ' :' + r.s.port) + (r.ok ? '' : '<p class="bad why">' + esc(r.why) + '</p>') + '</div>').join('') || '<p class="muted">No routes yet.</p>';
  if (html !== last) $('map').innerHTML = last = html;
}

const sel = $('motion');
const setMotion = v => { sel.value = v; document.body.classList.toggle('still', v === 'still'); };
sel.onchange = () => setMotion(sel.value);
setMotion(reduce ? 'still' : 'moving');
K.onChange(() => queueMicrotask(drawMap));
draw(); drawMap(); setInterval(drawMap, 1000);
})();
