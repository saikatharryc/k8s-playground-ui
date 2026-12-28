# Kube Playground

A browser-only Kubernetes simulator for learning by breaking things. No build step, no server, no dependencies.

- Add pods, deployments, services, ingresses, volume claims and config maps
- Watch each pod's lifecycle and which component is acting on it
- NetworkPolicy, CNI, RBAC and Pod Security experiments
- Scenarios: stuck finalizers, Multi-Attach, FailedMount, CrashLoopBackOff and more
- A small simulated `kubectl`

It is a simulation: timings are compressed and several behaviours are simplified.

## Run it

Open `index.html`, or serve the folder:

    python3 -m http.server

Your cluster is saved in the browser's localStorage. **Reset** starts fresh.

## Files

| File | What it does |
| --- | --- |
| `core.js` | Cluster engine: controllers, scheduler, kubelet, finalizers, volumes |
| `sec.js` | RBAC, admission, missions |
| `net.js` | Traffic and NetworkPolicy |
| `ui.js` | Cluster view, panels, kubectl |
| `fx.js` | Step-by-step view and traffic map |
| `res.js` | Resource lifecycle, storage, scenarios |
| `save.js` | Auto-save |
