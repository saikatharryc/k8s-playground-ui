/* Networking: NetworkPolicy evaluation, request tracing, Traffic and NetworkPolicy panels. */
(function (root) {
'use strict';
const K = root.K;
const PANELS = root.PANELS = root.PANELS || [];
const CLIENT_IP = '203.0.113.10', INGRESS_IP = '203.0.113.80', EXTERNAL_IP = '8.8.8.8';
const NS_LABEL = 'kubernetes.io/metadata.name';
/* Pods that every cluster has but the simulator does not draw as pods */
const COREDNS = { ns: 'kube-system', name: 'coredns', labels: { 'k8s-app': 'kube-dns' }, ip: '10.244.0.2' };
const INGRESS_POD = { ns: 'ingress-nginx', name: 'ingress-nginx-controller', labels: { 'app.kubernetes.io/name': 'ingress-nginx' }, ip: '10.244.0.9' };
const values = Object.values;

/* ---------- NetworkPolicy semantics ---------- */
const nsLabels = ns => Object.assign({ [NS_LABEL]: ns }, (K.state.ns[ns] || {}).labels);
const ipNum = ip => String(ip).split('.').reduce((n, part) => n * 256 + +part, 0);
function inCidr(ip, cidr) {
  const [base, bits = '32'] = String(cidr).split('/'), size = 2 ** (32 - bits);
  return !!ip && Math.floor(ipNum(ip) / size) === Math.floor(ipNum(base) / size);
}
const policyTypes = p => p.types && p.types.length ? p.types : p.egress && p.egress.length ? ['Ingress', 'Egress'] : ['Ingress'];

function peerMatches(peer, policyNs, other) {
  if (peer.ipBlock) {
    if (!other.external && K.state.cni === 'cilium') return false; // Cilium: ipBlock never matches pods
    const block = typeof peer.ipBlock === 'string' ? { cidr: peer.ipBlock } : peer.ipBlock;
    return inCidr(other.ip, block.cidr) && !(block.except || []).some(c => inCidr(other.ip, c));
  }
  if (other.external) return false;
  /* both selectors in one peer = AND; podSelector alone = the policy's own namespace */
  const nsOk = peer.namespaceSelector ? K.match(peer.namespaceSelector, nsLabels(other.ns)) : other.ns === policyNs;
  return nsOk && K.match(peer.podSelector, other.labels);
}
const ruleMatches = (rule, peers, policyNs, other, port) =>
  (!(peers || []).length || peers.some(p => peerMatches(p, policyNs, other))) &&
  (!(rule.ports || []).length || rule.ports.some(n => +n === +port));
const podName = p => p.external ? p.ip : p.ns + '/' + p.name;

/* src or dst may be null, meaning an address outside the cluster.
   Returns {allowed, isolated, ignored, policies, reason}. */
K.evalPolicy = function (src, dst, port, direction) {
  const ingress = String(direction).toLowerCase() === 'ingress', type = ingress ? 'Ingress' : 'Egress';
  const outside = ip => ({ external: true, ip });
  const subject = ingress ? dst : src, other = (ingress ? src : dst) || outside(ingress ? CLIENT_IP : EXTERNAL_IP);
  const open = reason => ({ allowed: true, isolated: false, ignored: false, policies: [], reason });
  if (!subject || subject.external) return open('Not a pod, so NetworkPolicy does not apply.');
  if (subject.id && subject.id === other.id) return open('A pod can always reach itself.');
  const selecting = values(K.state.netpols).filter(p => p.ns === subject.ns && policyTypes(p).includes(type) && K.match(p.podSelector, subject.labels));
  const names = list => list.map(p => p.name).join(', ');
  if (!selecting.length) return open('No policy selects ' + podName(subject) + ' for ' + type.toLowerCase() + ', so everything is allowed.');
  const allowing = selecting.filter(p => (p[type.toLowerCase()] || []).some(r => ruleMatches(r, ingress ? r.from : r.to, p.ns, other, port)));
  const allowed = allowing.length > 0;
  const denial = podName(subject) + ' is isolated for ' + type.toLowerCase() + ' by ' + names(selecting) + ', and no rule allows ' + (ingress ? 'from ' : 'to ') + podName(other) + ' on port ' + port + '.';
  if (K.state.cni === 'flannel') return { allowed: true, isolated: false, ignored: !allowed, policies: selecting, reason: 'Flannel does not enforce NetworkPolicy. ' + (allowed ? 'Traffic passes.' : 'With Calico or Cilium this would be dropped: ' + denial) };
  return { allowed, isolated: true, ignored: false, policies: allowed ? allowing : selecting, reason: allowed ? 'Allowed by policy ' + names(allowing) + '.' : denial };
};

/* ---------- request tracing ---------- */
const turns = {};
const nextOf = (key, list) => list[(turns[key] = (turns[key] === undefined ? 0 : turns[key] + 1)) % list.length];
const targetPort = s => +(s.targetPort || s.port);
const listenPorts = pod => values(K.state.services).filter(s => s.ns === pod.ns && Object.keys(s.selector).length && K.match(s.selector, pod.labels)).map(targetPort);
const proxyName = () => K.state.cni === 'cilium' ? 'Cilium agent (eBPF, replaces kube-proxy)' : 'kube-proxy';

/* opts.pick selects an endpoint by index without advancing the round robin.
   Returns {ok, hops, summary, endpoint: pod id, cause: ''|'policy'|'fault'}. */
K.trace = function (src, dst, port, opts) {
  const S = K.state, hops = [], STOP = {}, pick = (opts || {}).pick;
  const choose = (key, list) => pick === undefined ? nextOf(key, list) : list[pick % list.length];
  const pass = (anchor, title, detail) => hops.push({ anchor, title, detail, ok: true });
  let outcome = null, endpoint = null;
  const fail = (anchor, title, detail, summary, cause) => { hops.push({ anchor, title, detail, ok: false }); outcome = { summary, cause: cause || 'fault' }; throw STOP; };

  function checkPolicy(from, to, p, direction) {
    const r = K.evalPolicy(from, to, p, direction), own = direction === 'Egress' ? from : to, title = direction + ' policy on ' + own.name;
    if (r.allowed) pass('pod:' + own.id, title, r.reason);
    else fail('pod:' + own.id, title, r.reason, 'Timed out: ' + direction.toLowerCase() + ' NetworkPolicy dropped the packet', 'policy');
  }
  function startPod() {
    const pod = S.pods[src.id];
    if (!pod) fail('', 'Source pod', 'There is no running pod to send from.', 'No source pod');
    const at = 'pod:' + pod.id, node = S.nodes[pod.node];
    if (pod.phase !== 'Running') fail(at, 'Source pod', pod.name + ' is ' + pod.phase + ', so nothing in it can send a request.', 'Source pod is not running');
    if (!node || node.down) fail(at, 'Source pod', 'Its node ' + pod.node + ' is powered off.', 'Source node is down');
    pass(at, 'Request leaves ' + pod.name, 'From ' + pod.ip + ' on ' + pod.node + '.');
    return pod;
  }
  function lookup(pod, host, answer) {
    const node = S.nodes[pod.node], at = 'pod:' + pod.id, sum = 'Could not resolve host: ' + host;
    const egress = K.evalPolicy(pod, COREDNS, 53, 'Egress');
    if (!egress.allowed) fail(at, 'DNS lookup blocked', egress.reason + ' Name lookups need egress to kube-system on port 53.', sum, 'policy');
    if (!node.netOK) fail('node:' + node.name, 'DNS lookup', 'Pod networking (CNI) is broken on ' + node.name + ', so the query cannot reach CoreDNS.', sum);
    if (!S.cp.coredns) fail('coredns', 'DNS lookup', 'CoreDNS is down. The destination may be healthy, but its name cannot be resolved.', sum);
    if (!answer) fail('coredns', 'DNS lookup', host + ' does not exist (NXDOMAIN).', sum);
    pass('coredns', 'DNS lookup', host + ' → ' + answer + (egress.ignored ? '. ' + egress.reason : ''));
  }
  /* Service → one pod. Real iptables mode picks at random; round robin is easier to follow. */
  function chooseEndpoint(key, svc, how, emptySummary, node) {
    const at = 'svc:' + key;
    if (node && !node.kubeProxy && node.stale) {
      const old = node.stale[key];
      if (!old || !old.length) fail(at, 'Service ' + svc.name, proxyName() + ' is stopped on ' + node.name + ' and its old rules have no backend for this Service.', 'Timed out: no rule on this node');
      const e = choose(key, old), p = S.pods[e.id];
      if (!p || p.ip !== e.ip) fail(at, 'Stale rule on ' + node.name, proxyName() + ' is stopped, so ' + node.name + ' still sends to ' + e.ip + ', a pod that no longer exists.', 'Timed out: stale kube-proxy rule');
      endpoint = e.id;
      pass(at, 'Service ' + svc.name, 'Old rules on ' + node.name + ' send to ' + p.name + ' (' + p.ip + ').');
      return p;
    }
    if (!svc.endpoints.length) fail(at, 'Service ' + svc.name, 'No endpoints: the selector matches no ready pod.', emptySummary);
    endpoint = choose(key, svc.endpoints);
    const pod = S.pods[endpoint];
    if (!pod) fail(at, 'Service ' + svc.name, 'The endpoint list is stale and points at a pod that is gone. The controller manager normally removes it.', 'Timed out: stale endpoint');
    pass(at, 'Service ' + svc.name, how + ' ' + pod.name + ' (' + pod.ip + ':' + targetPort(svc) + '), 1 of ' + svc.endpoints.length + ' endpoints.');
    return pod;
  }
  /* fromNode null = traffic from the ingress controller, whose own node is assumed healthy */
  function deliver(from, fromNode, pod, p) {
    const node = S.nodes[pod.node], at = 'pod:' + pod.id;
    endpoint = pod.id;
    if (from && from.id) checkPolicy(from, pod, p, 'Egress');
    if (!node) fail(at, 'Destination pod', pod.name + ' is not scheduled on a node.', 'Destination has no IP');
    if (node.down) fail('node:' + node.name, 'Node ' + node.name, 'The node is powered off.' + (node.status === 'Ready' ? ' Kubernetes has not noticed yet, so it still sends traffic here.' : ''), 'Timed out: destination node is down');
    if (fromNode !== node) {
      const broken = [fromNode, node].find(n => n && !n.netOK);
      if (broken) fail('node:' + broken.name, 'Node to node', 'Pod networking (CNI) is broken on ' + broken.name + ', so pods on other nodes are unreachable.', 'Timed out: no route between nodes');
      pass('node:' + node.name, 'Node to node', (fromNode ? fromNode.name : 'ingress controller') + ' → ' + node.name + ' over the ' + S.cni + ' pod network.');
    }
    checkPolicy(from, pod, p, 'Ingress');
    if (pod.phase !== 'Running') fail(at, 'Destination pod', pod.name + ' is ' + pod.phase + ', so nothing is listening.', 'Connection refused');
    const open = listenPorts(pod);
    if (open.length && !open.includes(+p)) fail(at, 'Destination pod', pod.name + ' does not listen on port ' + p + ' (it listens on ' + open.join(', ') + ').', 'Connection refused');
    pass(at, 'Delivered to ' + pod.name, 'Port ' + p + ' answered. The reply returns on the same tracked connection, so it needs no policy rule of its own.' + (pod.ready ? '' : ' The pod is not ready: Services skip it, but its IP still answers.'));
  }
  const checkServicePort = (key, svc, extra) => {
    port = +(port || svc.port);
    if (port !== +svc.port && port !== extra) fail('svc:' + key, 'Service ' + svc.name, 'The Service exposes port ' + svc.port + ', not ' + port + '.', 'Timed out: wrong Service port');
  };

  function podToService(from) {
    const svc = S.services[dst.key], [ns, name] = dst.key.split('/'), node = S.nodes[from.node];
    lookup(from, name + '.' + ns + '.svc.cluster.local', svc && svc.clusterIP);
    checkServicePort(dst.key, svc);
    const pod = chooseEndpoint(dst.key, svc, proxyName() + ' on ' + node.name + ' rewrites ' + svc.clusterIP + ':' + port + ' to', 'Connection refused: Service has no endpoints', node);
    deliver(from, node, pod, targetPort(svc));
  }
  function internetToService() {
    const svc = S.services[dst.key], at = 'svc:' + dst.key;
    pass('internet', 'Request from the internet', 'Client ' + CLIENT_IP + '.');
    if (!svc) fail('internet', 'Service', dst.key + ' does not exist.', 'No such Service');
    if (svc.type === 'ClusterIP') fail(at, 'Service ' + svc.name, 'ClusterIP ' + svc.clusterIP + ' exists only inside the cluster. Use NodePort, LoadBalancer or an Ingress.', 'Unreachable: ClusterIP is internal');
    checkServicePort(dst.key, svc, +svc.nodePort);
    const lb = svc.type === 'LoadBalancer', usable = values(S.nodes).filter(n => !n.down && (!lb || n.kubeProxy));
    if (!usable.length) fail(at, lb ? 'Load balancer' : 'NodePort', 'No healthy node can accept the connection.', 'Timed out: no healthy node');
    const node = choose('node:' + dst.key, usable);
    pass('node:' + node.name, lb ? 'Load balancer' : 'NodePort', (lb ? 'The cloud load balancer picks healthy node ' : 'The client connects to ') + node.name + ', node port ' + svc.nodePort + '.');
    const pod = chooseEndpoint(dst.key, svc, proxyName() + ' on ' + node.name + ' forwards to', 'Connection refused: Service has no endpoints', node);
    deliver(null, node, pod, targetPort(svc));
  }
  function toIngress(from) {
    const ing = S.ingresses[dst.key], host = ing ? ing.host : dst.key;
    if (from) {
      lookup(from, host, ing && INGRESS_IP);
      port = +(port || 80);
      checkPolicy(from, { external: true, ip: INGRESS_IP }, port, 'Egress');
    } else pass('internet', 'Request from the internet', 'http://' + host + '/ from ' + CLIENT_IP + '.');
    if (!ing) fail('ingress', 'Ingress', dst.key + ' does not exist.', 'No such Ingress');
    port = +(port || 80);
    if (port !== 80 && port !== 443) fail('ingress', 'Ingress controller', 'It listens on 80 and 443, not ' + port + '.', 'Timed out: wrong port');
    const key = ing.ns + '/' + ing.service, svc = S.services[key];
    if (!svc) fail('ingress', 'Ingress controller', 'Backend Service ' + key + ' does not exist.', 'HTTP 503: backend Service not found');
    pass('ingress', 'Ingress controller', 'Host ' + host + ' matches, backend is Service ' + key + '. The controller is a pod in ingress-nginx.');
    deliver(INGRESS_POD, null, chooseEndpoint(key, svc, 'The controller connects straight to endpoint', 'HTTP 503: Service has no endpoints'), targetPort(svc));
  }
  function toExternal(from) {
    const node = S.nodes[from.node];
    port = +(port || 443);
    checkPolicy(from, { external: true, ip: EXTERNAL_IP }, port, 'Egress');
    if (!node.netOK) fail('node:' + node.name, 'Leaving the node', 'Pod networking (CNI) is broken on ' + node.name + '.', 'Timed out: no route out');
    pass('node:' + node.name, 'Leaving the node', 'Source address is rewritten from ' + from.ip + ' to the node address (SNAT).');
    pass('external', EXTERNAL_IP + ' answered', 'The reply is matched to the tracked connection and let back in.');
  }

  try {
    const fromPod = src.type === 'pod' ? startPod() : null;
    if (dst.type === 'service') fromPod ? podToService(fromPod) : internetToService();
    else if (dst.type === 'ingress') toIngress(fromPod);
    else if (dst.type === 'external') fromPod ? toExternal(fromPod) : fail('internet', 'Outside the cluster', 'Internet to ' + EXTERNAL_IP + ' never touches the cluster.', 'Not cluster traffic');
    else {
      const pod = S.pods[dst.id];
      if (!pod) fail(fromPod ? 'pod:' + fromPod.id : 'internet', 'Destination pod', 'That pod is gone, and its IP with it. This is why clients use Services.', 'Timed out: pod no longer exists');
      if (!fromPod) fail('internet', 'Destination pod', 'Pod IPs are private to the cluster and not routable from the internet.', 'Unreachable: pod IP is internal');
      deliver(fromPod, S.nodes[fromPod.node], pod, +(port || listenPorts(pod)[0] || 80));
    }
    const pod = S.pods[endpoint];
    outcome = { summary: 'Success: ' + (pod ? pod.name : EXTERNAL_IP) + ' answered', cause: '' };
  } catch (e) { if (e !== STOP) throw e; }
  return { ok: !outcome.cause, hops, summary: outcome.summary, cause: outcome.cause, endpoint };
};

/* ---------- YAML ---------- */
const scalar = v => /^[A-Za-z][\w./-]*$/.test(v) && !/^(true|false|yes|no|on|off|null|y|n)$/i.test(v) ? v : JSON.stringify(String(v));
function selectorYaml(sel, pad) {
  const pairs = Object.entries(sel || {});
  return pairs.length ? '\n' + pad + 'matchLabels:' + pairs.map(([k, v]) => '\n' + pad + '  ' + scalar(k) + ': ' + scalar(v)).join('') : ' {}';
}
function peerYaml(peer) {
  if (peer.ipBlock) return '\n    - ipBlock:\n        cidr: ' + (peer.ipBlock.cidr || peer.ipBlock) + ((peer.ipBlock.except || []).length ? '\n        except:' + peer.ipBlock.except.map(c => '\n        - ' + c).join('') : '');
  return '\n    - ' + ['namespaceSelector', 'podSelector'].filter(k => peer[k]).map(k => k + ':' + selectorYaml(peer[k], '        ')).join('\n      ');
}
function ruleYaml(rule, word) {
  const peers = rule[word] || [], parts = [];
  if (peers.length) parts.push(word + ':' + peers.map(peerYaml).join(''));
  if ((rule.ports || []).length) parts.push('ports:' + rule.ports.map(n => (+n === 53 ? ['UDP', 'TCP'] : ['TCP']).map(proto => '\n    - protocol: ' + proto + '\n      port: ' + n).join('')).join(''));
  return '\n  - ' + (parts.join('\n    ') || '{}');
}
const policyYaml = K.policyYaml = p => 'apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata:\n  name: ' + p.name + '\n  namespace: ' + p.ns +
  '\nspec:\n  podSelector:' + selectorYaml(p.podSelector, '    ') + '\n  policyTypes:' + policyTypes(p).map(t => '\n  - ' + t).join('') +
  policyTypes(p).map(t => { const k = t.toLowerCase(), rules = p[k] || []; return '\n  ' + k + ':' + (rules.map(r => ruleYaml(r, k === 'ingress' ? 'from' : 'to')).join('') || ' []'); }).join('');

/* ---------- panel plumbing ---------- */
const esc = s => root.UI.esc(s);
const mounted = {};
/* Rebuild only when the HTML changed, so a cluster tick does not swallow a click. */
function mount(id, el, html, handlers) {
  mounted[id] = el;
  const old = el.firstElementChild;
  if (old && old.netPanel === id && old.netHtml === html) return;
  const active = document.activeElement, focusKey = old && old.contains(active) && active.tagName === 'BUTTON' ? active.dataset.do + '|' + active.dataset.arg : null;
  const box = document.createElement('div');
  box.netPanel = id; box.netHtml = html; box.innerHTML = html;
  box.addEventListener('click', e => { const b = e.target.closest('[data-do]'); if (b) { handlers.act[b.dataset.do](b.dataset.arg); redraw(id, true); } });
  box.addEventListener('input', e => { if (e.target.dataset.set && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') handlers.set(e.target.dataset.set, e.target.value); });
  box.addEventListener('change', e => { const t = e.target; if (t.dataset.set) { handlers.set(t.dataset.set, t.type === 'checkbox' ? t.checked : t.value); if (t.tagName === 'SELECT') t.blur(); setTimeout(() => redraw(id, t.tagName === 'SELECT' || t.type === 'checkbox')); } });
  const restore = root.UI.keep(el);
  el.replaceChildren(box); restore();
  if (focusKey) { const b = [...box.querySelectorAll('button')].find(x => x.dataset.do + '|' + x.dataset.arg === focusKey); if (b) b.focus({ preventScroll: true }); }
}
function redraw(id, force) {
  const el = mounted[id], a = document.activeElement;
  if (root.UI.pressing && !force) return; // the panel is redrawn on release
  if (!el || !el.firstElementChild || el.firstElementChild.netPanel !== id) return; // another tab is open
  if (el.contains(a) && (a.tagName === 'SELECT' || a.tagName === 'INPUT' && a.type !== 'checkbox')) return;
  PANELS.find(p => p.id === id).render(el);
}
const button = (act, label, cls, arg) => '<button class="btn ' + (cls || '') + '" data-do="' + act + '" data-arg="' + esc(arg === undefined ? '' : arg) + '">' + label + '</button>';
const option = (v, label, cur) => '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(label) + '</option>';
const selectBox = (set, label, options) => '<label class="f">' + label + '<select data-set="' + set + '">' + options + '</select></label>';
const inputBox = (set, label, value, extra) => '<label class="f">' + label + '<input data-set="' + set + '" value="' + esc(value) + '" ' + (extra || '') + '></label>';

/* ---------- Traffic panel ---------- */
const traffic = { src: 'dep:shop/web', dst: 'svc:shop/api', port: 8080, busy: false, last: null, tally: null, timer: null, live: { ok: 0, bad: 0, was: null } };
const split = v => { const i = v.indexOf(':'); return i < 0 ? [v, ''] : [v.slice(0, i), v.slice(i + 1)]; };
const loosePods = () => values(K.state.pods).filter(p => !p.owner && p.phase !== 'Terminating');

function resolveSource(value) {
  const [kind, key] = split(value);
  if (kind === 'internet') return { type: 'internet' };
  if (kind === 'pod') return { type: 'pod', id: key };
  const pods = K.podsOf(key), running = pods.filter(p => p.phase === 'Running');
  return { type: 'pod', id: running.length ? nextOf('src:' + key, running).id : (pods[0] || {}).id };
}
function resolveDest(value) {
  const [kind, key] = split(value);
  return kind === 'svc' ? { type: 'service', key } : kind === 'ing' ? { type: 'ingress', key } : kind === 'pod' ? { type: 'pod', id: key } : { type: 'external' };
}
function defaultPort(value) {
  const [kind, key] = split(value), S = K.state;
  return kind === 'svc' ? (S.services[key] || {}).port || 80 : kind === 'pod' && S.pods[key] ? listenPorts(S.pods[key])[0] || 80 : kind === 'external' ? 443 : 80;
}
const labelOf = v => { const [kind, key] = split(v), pod = K.state.pods[key]; return kind === 'internet' ? 'Internet' : kind === 'external' ? EXTERNAL_IP : kind === 'pod' ? (pod ? podName(pod) : 'deleted pod') : key; };
const pairLabel = () => labelOf(traffic.src) + ' → ' + labelOf(traffic.dst) + ':' + traffic.port;
const sendOnce = () => K.trace(resolveSource(traffic.src), resolveDest(traffic.dst), traffic.port);
const fly = t => root.UI.fly(t.hops.map(h => h.anchor), { ok: t.ok, label: ':' + traffic.port });

const trafficActions = {
  async send() {
    if (traffic.busy) return;
    traffic.busy = true; traffic.tally = null;
    const result = sendOnce(), label = pairLabel(), S = K.state, back = root.UI.showCluster();
    await fly(result); back();
    traffic.busy = false; if (S !== K.state) return; // reset meanwhile
    traffic.last = { result, label, at: K.state.t };
    redraw('net');
  },
  async send10() {
    if (traffic.busy) return;
    traffic.busy = true;
    const results = Array.from({ length: 10 }, sendOnce), label = pairLabel(), counts = {}, S = K.state, back = root.UI.showCluster();
    results.forEach(r => { const pod = K.state.pods[r.endpoint], key = r.ok ? (pod ? pod.name : EXTERNAL_IP) : r.summary; (counts[key] = counts[key] || { n: 0, ok: r.ok }).n++; });
    await Promise.all(results.map((r, i) => new Promise(done => setTimeout(() => fly(r).then(done), i * 130)))); back();
    traffic.busy = false; if (S !== K.state) return;
    traffic.last = { result: results.find(r => !r.ok) || results[9], label, at: K.state.t }; traffic.tally = counts;
    redraw('net');
  },
  live() {
    if (traffic.timer) { clearInterval(traffic.timer); traffic.timer = null; return; }
    traffic.live = { ok: 0, bad: 0, was: null };
    traffic.timer = setInterval(() => {
      if (document.hidden) return;
      const r = sendOnce(), live = traffic.live;
      live[r.ok ? 'ok' : 'bad']++; fly(r);
      if (live.was !== null && live.was !== r.ok) { K.log('Live traffic ' + pairLabel() + ': ' + r.summary, r.ok ? 'ok' : 'err'); K.changed(); }
      live.was = r.ok; redraw('net');
    }, 1500);
  },
  probe(arg) { [traffic.src, traffic.dst] = arg.split('|'); traffic.port = defaultPort(traffic.dst); resetLive(); trafficActions.send(); }
};
/* Reset replaces K.state: forget results and stop the live traffic of the old cluster */
let lastState = null;
K.onChange(() => {
  if (K.state === lastState) return;
  lastState = K.state; clearInterval(traffic.timer);
  Object.assign(traffic, { src: 'dep:shop/web', dst: 'svc:shop/api', port: 8080, last: null, tally: null, timer: null });
  resetLive(); openYaml = '';
});
const resetLive = () => { traffic.live = { ok: 0, bad: 0, was: null }; };
function setTraffic(field, value) {
  traffic[field] = field === 'port' ? +value : value;
  if (field === 'dst') traffic.port = defaultPort(value);
  resetLive();
}

/* Each matrix cell pairs up every source pod and every endpoint at least once. */
function workloads() {
  const S = K.state, svcFor = labels => ns => Object.keys(S.services).find(k => { const s = S.services[k]; return s.ns === ns && Object.keys(s.selector).length && K.match(s.selector, labels); });
  const row = (value, name, ns, labels, pods) => { const svc = svcFor(labels)(ns); return { value, name, pods, dst: svc ? 'svc:' + svc : pods[0] ? 'pod:' + pods[0].id : '' }; };
  return Object.entries(S.deployments).map(([k, d]) => row('dep:' + k, k, d.ns, d.labels, K.podsOf(k)))
    .concat(loosePods().map(p => row('pod:' + p.id, podName(p), p.ns, p.labels, [p])));
}
function matrixCell(from, to) {
  if (!to.dst) return '<td class="muted">no pods</td>';
  let dst = to.dst;
  const S = K.state, key = split(dst)[1], ingress = from.value === 'internet' && Object.keys(S.ingresses).find(k => S.ingresses[k].ns + '/' + S.ingresses[k].service === key);
  if (ingress) dst = 'ing:' + ingress;
  const targets = dst.startsWith('pod:') ? 1 : ((S.services[key] || {}).endpoints || []).length;
  const running = from.pods.filter(p => p.phase === 'Running'), sources = from.value === 'internet' ? [{ type: 'internet' }] : (running.length ? running : from.pods.slice(0, 1)).map(p => ({ type: 'pod', id: p.id }));
  if (!sources.length) return '<td class="muted">no source</td>';
  const results = Array.from({ length: Math.max(sources.length, targets, 1) }, (_, i) => K.trace(sources[i % sources.length], resolveDest(dst), defaultPort(dst), { pick: i }));
  const bad = results.filter(r => !r.ok), state = !bad.length ? ['ok', '✓ allowed'] : bad.length < results.length ? ['warn', '◐ partly'] : ['bad', bad.some(r => r.cause === 'policy') ? '✕ policy' : '✕ no path'];
  return '<td><button class="btn sm ' + state[0] + '" data-do="probe" data-arg="' + esc(from.value + '|' + dst) + '" title="' + esc((bad[0] || results[0]).summary) + '">' + state[1] + '</button></td>';
}
function matrixHtml() {
  const all = workloads(), list = all.slice(0, 10), sources = [{ value: 'internet', name: 'Internet', pods: [] }].concat(list);
  return '<div class="card"><h3>Who can talk to whom</h3><table class="t"><tr><th>from ↓ to →</th>' + list.map(w => '<th>' + esc(w.name) + (w.dst ? '<br><span class="muted">:' + defaultPort(w.dst) + '</span>' : '') + '</th>').join('') + '</tr>' +
    sources.map(from => '<tr><th>' + esc(from.name) + '</th>' + list.map(to => matrixCell(from, to)).join('') + '</tr>').join('') + '</table><p class="muted">Updates live. Select a cell to send that request.' + (all.length > 10 ? ' Showing the first 10 workloads of ' + all.length + '.' : '') + '</p></div>';
}
function traceHtml() {
  if (!traffic.last) return '';
  const { result, label, at } = traffic.last, tally = traffic.tally;
  return '<div class="card"><h3>' + esc(label) + ' <span class="muted">sent at t=' + Math.floor(at) + 's</span></h3><p class="' + (result.ok ? 'ok' : 'bad') + '"><b>' + (result.ok ? '✓ ' : '✕ ') + esc(result.summary) + '</b></p>' +
    (tally ? '<table class="t"><tr><th>Answered by / error</th><th>Requests of 10</th></tr>' + Object.entries(tally).map(([k, c]) => '<tr><td class="' + (c.ok ? 'ok' : 'bad') + '">' + esc(k) + '</td><td><span class="mono">' + '█'.repeat(c.n) + '</span> ' + c.n + '</td></tr>').join('') + '</table><p class="muted">Path of one of them:</p>' : '') +
    '<ol class="steps">' + result.hops.map(h => '<li class="' + (h.ok ? 'ok' : 'bad') + '"><b>' + esc(h.title) + '</b><br><span class="muted">' + esc(h.detail) + '</span></li>').join('') + '</ol></div>';
}
PANELS.push({ id: 'net', title: 'Traffic', render(el) {
  const S = K.state, keys = (prefix, coll) => Object.keys(coll).map(k => [prefix + ':' + k, k]);
  const pods = values(S.pods).filter(p => p.phase !== 'Terminating').map(p => ['pod:' + p.id, podName(p) + (p.node ? ' (' + p.node + ')' : '')]);
  const sources = [['Outside', [['internet', 'Internet']]], ['Deployments', keys('dep', S.deployments)], ['Single pods', pods]];
  const dests = [['Services', keys('svc', S.services)], ['Ingresses', keys('ing', S.ingresses)], ['Outside', [['external', EXTERNAL_IP + ' (internet)']]], ['Pod IPs', pods]];
  const ensure = (field, groups) => { const all = groups.flatMap(g => g[1]); if (!all.some(o => o[0] === traffic[field])) setTraffic(field, all[0][0]); };
  ensure('src', sources); ensure('dst', dests);
  const grouped = (groups, cur) => groups.filter(g => g[1].length).map(([name, list]) => '<optgroup label="' + name + '">' + list.map(([v, l]) => option(v, l, cur)).join('') + '</optgroup>').join('');
  const live = traffic.live;
  mount('net', el, '<div class="card"><h3>Send traffic</h3><div class="row" style="align-items:flex-end">' + selectBox('src', 'From', grouped(sources, traffic.src)) + selectBox('dst', 'To', grouped(dests, traffic.dst)) + inputBox('port', 'Port', traffic.port, 'type="number" min="1" max="65535"') + '</div>' +
    '<div class="row" style="margin-top:8px">' + button('send', 'Send request', 'primary') + button('send10', 'Send 10') + button('live', traffic.timer ? '■ Stop live traffic' : '▶ Live traffic', traffic.timer ? 'on' : '') +
    (traffic.timer ? '<span class="ok">' + live.ok + ' ok</span><span class="bad">' + live.bad + ' failed</span>' : '') + '</div></div>' + traceHtml() + matrixHtml(), { act: trafficActions, set: setTraffic });
} });

/* ---------- NetworkPolicy panel ---------- */
const emptyRule = () => ({ peer: 'same', labels: '', cidr: '0.0.0.0/0', ports: '' });
const draft = { ns: 'shop', name: 'my-policy', target: 'app=api', Ingress: true, Egress: false, rules: { Ingress: [Object.assign(emptyRule(), { labels: 'app=web', ports: '8080' })], Egress: [] } };
let openYaml = '';
const words = s => s.split(',').map(x => x.trim()).filter(Boolean);
function parseLabels(text) {
  return Object.fromEntries(words(text).map(pair => {
    const m = /^([\w./-]+)=([\w.-]*)$/.exec(pair);
    if (!m) throw new Error('Label "' + pair + '" must look like key=value');
    return [m[1], m[2]];
  }));
}
function parsePorts(text) {
  return words(text).map(p => { if (!/^\d+$/.test(p) || +p < 1 || +p > 65535) throw new Error('Port "' + p + '" must be 1 to 65535'); return +p; });
}
function buildRule(r, word) {
  const rule = { [word]: [], ports: parsePorts(r.ports) };
  if (r.peer === 'ip') {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(r.cidr.trim());
    if (!m || m.slice(1, 5).some(n => +n > 255) || +m[5] > 32) throw new Error('"' + r.cidr + '" is not an IPv4 CIDR such as 10.0.0.0/8');
    rule[word].push({ ipBlock: { cidr: r.cidr.trim() } });
  } else if (r.peer !== 'all') {
    const peer = { podSelector: parseLabels(r.labels) };
    if (r.peer === 'any') peer.namespaceSelector = {};
    if (r.peer.startsWith('ns:')) peer.namespaceSelector = { [NS_LABEL]: r.peer.slice(3) };
    rule[word].push(peer);
  }
  return rule;
}
function buildPolicy() {
  if (!/^[a-z0-9]([a-z0-9-]{0,50}[a-z0-9])?$/.test(draft.name)) throw new Error('Name must be lowercase letters, digits and dashes');
  const types = ['Ingress', 'Egress'].filter(t => draft[t]);
  if (!types.length) throw new Error('Turn on ingress or egress');
  const rules = (t, word) => draft[t] ? draft.rules[t].map(r => buildRule(r, word)) : [];
  return { ns: draft.ns, name: draft.name, podSelector: parseLabels(draft.target), types, ingress: rules('Ingress', 'from'), egress: rules('Egress', 'to') };
}
function applyPolicy(p) {
  const r = K.apply('NetworkPolicy', p);
  root.UI.toast(r.ok ? 'networkpolicy/' + p.name + ' applied in ' + p.ns + (K.state.cni === 'flannel' ? ', but Flannel ignores it' : '') : r.error, r.ok);
  return r.ok;
}
const policy = (ns, name, podSelector, types, more) => Object.assign({ ns, name, podSelector, types, ingress: [], egress: [] }, more);
/* Allow A → B. If A is already egress-isolated, B's ingress rule alone is not enough, so add the other half. */
function allowPair(from, to, port) {
  const fromPeer = { podSelector: { app: from.app } }, toPeer = { podSelector: { app: to.app } };
  if (from.ns !== to.ns) { fromPeer.namespaceSelector = { [NS_LABEL]: from.ns }; toPeer.namespaceSelector = { [NS_LABEL]: to.ns }; }
  const name = from.app + '-to-' + to.app;
  if (!applyPolicy(policy(to.ns, 'allow-' + name, { app: to.app }, ['Ingress'], { ingress: [{ from: [fromPeer], ports: [port] }] }))) return;
  const sender = { ns: from.ns, name: from.app, labels: (K.state.deployments[from.ns + '/' + from.app] || { labels: { app: from.app } }).labels };
  const isolated = values(K.state.netpols).some(p => p.ns === from.ns && policyTypes(p).includes('Egress') && K.match(p.podSelector, sender.labels));
  if (isolated) applyPolicy(policy(from.ns, 'allow-' + name + '-egress', { app: from.app }, ['Egress'], { egress: [{ to: [toPeer], ports: [port] }] }));
}
const PRESETS = [
  ['Default deny ingress', () => applyPolicy(policy(draft.ns, 'default-deny-ingress', {}, ['Ingress'])), true],
  ['Default deny all', () => applyPolicy(policy(draft.ns, 'default-deny-all', {}, ['Ingress', 'Egress'])), true],
  ['Allow DNS egress', () => applyPolicy(policy(draft.ns, 'allow-dns', {}, ['Egress'], { egress: [{ to: [{ namespaceSelector: { [NS_LABEL]: 'kube-system' }, podSelector: { 'k8s-app': 'kube-dns' } }], ports: [53] }] })), true],
  ['Allow web → api', () => allowPair({ ns: 'shop', app: 'web' }, { ns: 'shop', app: 'api' }, 8080)],
  ['Allow api → db (shop to payments)', () => allowPair({ ns: 'shop', app: 'api' }, { ns: 'payments', app: 'db' }, 5432)]
];
const policyActions = {
  preset: i => PRESETS[i][1](),
  apply() { try { applyPolicy(buildPolicy()); } catch (e) { root.UI.toast(e.message, false); } },
  addRule: t => draft.rules[t].push(emptyRule()),
  dropRule: arg => { const [t, i] = arg.split('|'); draft.rules[t].splice(+i, 1); },
  yaml: key => { openYaml = openYaml === key ? '' : key; },
  remove: key => { const r = K.remove('NetworkPolicy', key); if (!r.ok) root.UI.toast(r.error, false); }
};
function setPolicy(field, value) {
  const [name, type, i] = field.split('|');
  if (name === 'cni') { K.state.cni = value; K.log('CNI is now ' + value + (value === 'flannel' ? ': NetworkPolicies are no longer enforced' : ''), value === 'flannel' ? 'warn' : 'info'); K.changed(); }
  else if (type) draft.rules[type][i][name] = value;
  else draft[name] = value;
  const preview = document.querySelector('[data-preview]'); // keeps up while an input has focus
  if (preview) preview.innerHTML = previewHtml();
}
const CNI_HELP = {
  calico: 'Routes pod traffic and enforces NetworkPolicy on every node. kube-proxy handles Services.',
  cilium: 'Uses eBPF programs in the kernel. Enforces NetworkPolicy, and here it also replaces kube-proxy, so “break kube-proxy” breaks the Cilium agent.',
  flannel: 'A simple overlay network. On its own it does not enforce NetworkPolicy: policies are accepted by the API and then silently ignored.'
};
function rulesHtml(t) {
  if (!draft[t]) return '';
  const spaces = [...new Set(Object.keys(K.state.ns).concat('kube-system', 'ingress-nginx'))], word = t === 'Ingress' ? 'from' : 'to';
  return '<h3 style="margin-top:10px">' + t + ': allow ' + word + '</h3>' + (draft.rules[t].map((r, i) => {
    const id = '|' + t + '|' + i, peers = [['same', 'Same namespace'], ['any', 'Any namespace'], ...spaces.map(n => ['ns:' + n, 'Namespace ' + n]), ['ip', 'IP block'], ['all', 'Anywhere']];
    return '<div class="row" style="align-items:flex-end;margin-bottom:6px">' + selectBox('peer' + id, word, peers.map(([v, l]) => option(v, l, r.peer)).join('')) +
      (r.peer === 'ip' ? inputBox('cidr' + id, 'CIDR', r.cidr) : r.peer === 'all' ? '' : inputBox('labels' + id, 'Pod labels (empty = all)', r.labels)) + inputBox('ports' + id, 'Ports (empty = all)', r.ports, 'size="9"') + button('dropRule', 'Remove', 'sm danger', t + '|' + i) + '</div>';
  }).join('') || '<p class="warn">No rules: all ' + t.toLowerCase() + ' is denied for the selected pods.</p>') + button('addRule', '+ Add ' + t.toLowerCase() + ' rule', 'sm', t);
}
function previewHtml() {
  try {
    const p = buildPolicy(), hit = values(K.state.pods).filter(x => x.ns === p.ns && x.phase !== 'Terminating' && K.match(p.podSelector, x.labels));
    return '<p>Selects <b>' + hit.length + '</b> pod' + (hit.length === 1 ? '' : 's') + ' in ' + esc(p.ns) + (hit.length ? ': <span class="muted">' + esc(hit.map(x => x.name).join(', ')) + '</span>' : '') + '</p><pre class="yaml">' + esc(policyYaml(p)) + '</pre>';
  } catch (e) { return '<p class="bad">' + esc(e.message) + '</p>'; }
}
PANELS.push({ id: 'netpol', title: 'NetworkPolicy', render(el) {
  const S = K.state, spaces = Object.keys(S.ns), policies = Object.entries(S.netpols);
  if (!spaces.includes(draft.ns)) draft.ns = spaces.includes('shop') ? 'shop' : spaces[0] || '';
  const nsOptions = spaces.map(n => option(n, n, draft.ns)).join('');
  const toggle = t => '<label><input type="checkbox" data-set="' + t + '"' + (draft[t] ? ' checked' : '') + '> ' + t + '</label>';
  const list = policies.map(([k, p]) => '<div style="margin-bottom:6px"><div class="row"><b>' + esc(k) + '</b>' + policyTypes(p).map(t => '<span class="pill">' + t + '</span>').join('') + button('yaml', openYaml === k ? 'Hide YAML' : 'YAML', 'sm', k) + button('remove', 'Delete', 'sm danger', k) + '</div>' + (openYaml === k ? '<pre class="yaml">' + esc(policyYaml(p)) + '</pre>' : '') + '</div>').join('');
  mount('netpol', el, '<div class="card"><h3>CNI plugin</h3><div class="row">' + selectBox('cni', 'Network plugin', ['calico', 'cilium', 'flannel'].map(c => option(c, c[0].toUpperCase() + c.slice(1), S.cni)).join('')) + '</div><p class="muted">' + CNI_HELP[S.cni] + ' Switching is instant here; on a real cluster it is a migration.</p>' + (S.cni === 'flannel' && policies.length ? '<p class="bad"><b>' + policies.length + (policies.length === 1 ? ' policy exists' : ' policies exist') + ', none enforced.</b></p>' : '') + '</div>' +
    '<div class="card"><h3>One-click policies</h3><div class="row" style="align-items:flex-end;margin-bottom:6px">' + selectBox('ns', 'Namespace', nsOptions) + PRESETS.map((p, i) => p[2] ? button('preset', p[0], '', i) : '').join('') + '</div><div class="row">' + PRESETS.map((p, i) => p[2] ? '' : button('preset', p[0], '', i)).join('') + '</div><p class="muted">Policies only add permissions. A pod is open until one policy selects it; then only listed traffic passes. A connection needs egress allowed at the sender and ingress allowed at the receiver. Apply the deny first, then DNS and the allow rules.</p></div>' +
    '<div class="card"><h3>Active policies (' + policies.length + ')</h3>' + (list || '<p class="muted">None. Every pod can reach every other pod.</p>') + '</div>' +
    '<div class="card"><h3>Build a policy</h3><div class="row" style="align-items:flex-end">' + inputBox('name', 'Name', draft.name) + selectBox('ns', 'Namespace', nsOptions) + inputBox('target', 'Applies to pods (empty = all)', draft.target) + '</div><div class="row" style="margin-top:8px">' + toggle('Ingress') + toggle('Egress') + '</div>' + rulesHtml('Ingress') + rulesHtml('Egress') + '<div style="margin-top:10px"><div data-preview>' + previewHtml() + '</div>' + button('apply', 'Apply policy', 'primary') + '</div></div>', { act: policyActions, set: setPolicy });
} });
})(typeof window !== 'undefined' ? window : globalThis);
