# ⎈ Kube Playground

A Kubernetes cluster simulator that runs entirely in your browser. Create resources, send traffic, lock things down, break them, and see which component does what.

**▶ Open it: https://saikatharryc.github.io/k8s-playground-ui/**

No cluster, install, account or backend needed.

## Try this first

1. Click **+ Pod**. "Who does what" starts glowing; open it to follow the request.
2. In the **NetworkPolicy** tab apply "default deny", then send a request from the **Traffic** tab.
3. In the **RBAC** tab act as `bob` and try to create something.
4. Pick **Pod stuck Terminating** from the scenario bar and work out the fix.

## What's inside

| Area | What you can do |
|---|---|
| Workloads | Pods, Deployments, rolling updates, autoscaling, node drain with PodDisruptionBudgets |
| Networking | Services, Ingress, DNS, kube-proxy, NetworkPolicies, hop-by-hop request tracing |
| Security | Users and ServiceAccounts, Roles and bindings, Pod Security, quotas |
| Storage and config | PersistentVolumeClaims, ConfigMaps, finalizers, stuck deletions |
| etcd | Browse the stored records, see who can access them, lose quorum, corrupt data, snapshot and restore |
| Failures | Guided scenarios with commands to investigate and fixes to apply |

## Terminal

```
k get pods -A
alias kgp="kubectl get pods -A"
kgp
etcdctl get /registry/services --prefix --keys-only
history
```

`k` is already an alias for `kubectl`. Use ↑/↓ for history, Tab to complete, Ctrl+L to clear. Type `help` for more.

## What lives where

- **Services, Roles, RoleBindings, ServiceAccounts** are records in etcd.
- **API server** checks RBAC on each request.
- **kube-proxy** runs on every node and turns Services into packet forwarding rules. Stop it and the node keeps its old rules.
- **kubelet** runs on every node and starts and watches its pods.
- **CoreDNS**, behind the `kube-dns` Service, resolves Service names.

## Your changes are saved

The cluster, command history and aliases are kept in your browser's `localStorage`. Nothing is sent anywhere. **Reset** starts the cluster over.

## This is a simulation

It is built for learning, not as a reference for exact behaviour:

- Timings are compressed (a dead node is noticed in seconds).
- Scheduling considers CPU only.
- There are no StatefulSets, DaemonSets, Jobs or rollbacks.
- kubectl and etcdctl support a subset of commands.
- etcd records are shown as JSON; real etcd stores protobuf.

## Run or change it

Plain HTML and JavaScript, with no build step and no dependencies. Clone and open `index.html`.

| File | Contents |
|---|---|
| `core.js` | Simulation engine |
| `net.js` | Traffic, DNS and NetworkPolicy |
| `sec.js` | RBAC, admission and missions |
| `ui.js` | Cluster view, panels and kubectl |
| `fx.js` | "Who does what" and the traffic map |
| `res.js` | Lifecycle, storage and scenarios |
| `etcd.js` | etcd explorer, failures and etcdctl |
| `term.js` | Terminal, history and aliases |
| `save.js` | Saving in the browser |

GitHub Pages serves the `gh-pages` branch, so push there as well as to `main`.
