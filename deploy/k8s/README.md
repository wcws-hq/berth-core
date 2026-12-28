# Kubernetes dev cluster and agent permissions

Everything the Kubernetes driver (`packages/runtime-k8s`) needs to run and be tested on a Mac.

## Cluster workflow

```bash
scripts/kind-up.sh      # create or repair the cluster, then prove NetworkPolicy enforcement
scripts/kind-down.sh    # delete the cluster, the local registry and its data volume
```

`kind-up.sh` is idempotent: run it again at any time to repair a half-built setup. It needs Docker
(running), `helm` and `curl` in `PATH`. It installs nothing globally and never reads or writes
`~/.kube/config`.

| Piece          | Detail                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`         | v0.33.0 downloaded to `.tools/kind`, sha256 checked against the release checksum                                                                                     |
| Cluster        | `wcws-dev`, one node, Kubernetes v1.37.0 (node image pinned by digest)                                                                                               |
| Kubeconfig     | `data/kind/kubeconfig` (mode 600). Always pass it explicitly                                                                                                         |
| Ingress        | Traefik chart 42.4.0 in namespace `wcws-ingress`, NodePort 30080/30443, dashboard off. Values: `deploy/k8s/traefik-values.yaml`                                      |
| Host ports     | HTTP `127.0.0.1:8090`, HTTPS `127.0.0.1:8453`. If another local process already owns one, the next free port is used and recorded in `data/kind/ports.env`           |
| Registry       | `wcws-registry` (`registry:2.8.3`) on `127.0.0.1:5001`, wired into containerd: pods can pull `localhost:5001/<image>`                                                |
| metrics-server | v0.9.1 with `--kubelet-insecure-tls` (kind kubelets use self-signed certificates)                                                                                    |
| Docker network | If Docker has no free address pool for the `kind` network (many compose projects), `kind-up.sh` creates it with subnet `10.90.0.0/24` (`WCWS_KIND_SUBNET` overrides) |

```bash
export KUBECONFIG="$PWD/data/kind/kubeconfig"        # this shell only
kubectl get pods -A
curl -H 'Host: whoami.k8s.localhost' http://127.0.0.1:8090/
```

### NetworkPolicy is enforced

kindnet, the default CNI of this kind release, enforces `NetworkPolicy`, so no Calico or Cilium is
installed. This is checked rather than assumed: every `kind-up.sh` run creates two throwaway
namespaces, confirms traffic flows, applies a default-deny policy, confirms the connection now times
out, then applies an allow rule and confirms traffic returns. The run fails if any step does not
behave. The integration tests (`packages/runtime-k8s/test/security.integration.test.ts`) repeat the
proof with the policies the runtime itself creates: another namespace cannot reach a workload, a
workload cannot reach other namespaces, while the ingress controller, same-namespace pods, DNS and
the public internet still work.

## Agent permissions (`agent-rbac.yaml`)

```bash
kubectl apply -f deploy/k8s/agent-rbac.yaml
```

Creates namespace `wcws-system`, ServiceAccount `wcws-agent`, and a `ClusterRole`/`ClusterRoleBinding`
holding exactly what the driver uses. Every rule is commented in the file. The integration test
`rbac.integration.test.ts` applies this file, mints a token for the ServiceAccount, and runs the whole
runtime (every strategy, rollback, status, logs, exec, metrics, remove) with nothing else, and asserts
that dangerous requests are refused with 403.

Not granted on purpose: RBAC changes, `nodes/proxy`, deleting namespaces, quotas or limit ranges,
creating pods directly, `watch` and events. `configmaps` are granted for config file mounts (a mount
that contains a secret file becomes a `Secret` instead). `delete` on `networkpolicies` exists only to
remove the per-workload `<name>-published` policy; the environment's default-deny set carries no
workload label and is never deleted.

Verb notes:

- `create` + `patch`: the driver applies objects with server-side apply (field manager `wcws-agent`),
  which is a `PATCH` that creates a missing object.
- `pods/exec` lists `get` and `create` because Kubernetes before 1.31 authorizes the exec WebSocket
  as `get` and later versions as `create`.

### Residual risk, stated plainly

A `ClusterRole` that reads Secrets and execs into pods applies to every namespace, including ones
Berth does not manage (the API server cannot scope a cluster-wide rule to a name prefix). If the agent
shares a cluster with other workloads, either run Berth on a dedicated cluster or replace the
`ClusterRoleBinding` with a `RoleBinding` per environment namespace that is created by a cluster
administrator, and keep only the cluster-scoped rules (namespaces, nodes, ingressclasses,
`metrics.k8s.io`) in the `ClusterRole`. The driver itself works unchanged in that mode, as long as an
administrator creates the namespace and the binding first.

## Using the runtime

```ts
import { K8sRuntime } from "@wcws/runtime-k8s";

const rt = await K8sRuntime.create({ kubeconfigPath: "data/kind/kubeconfig" });
await rt.prepare({ httpPort: 80, httpsPort: 443 }); // verifies Traefik; installing it is out of band (Helm)
```

`create` never falls back to the ambient kubeconfig or current-context. It requires either
`inCluster: true` or an explicit `kubeconfigPath` (plus `context` when the file defines several).

## Behaviour worth knowing

- One namespace per environment (`scopeName`), labelled for Pod Security Admission
  (`enforce=<podSecurityEnforce>`, `audit`/`warn=restricted`). The namespace uses the weakest level any
  workload in it needs and tightens again when the last baseline workload leaves.
- Default-deny `NetworkPolicy` for ingress and egress, with allows for same namespace, the Traefik
  pods, kube-dns, and the public internet (private, link-local and CGNAT ranges are excluded).
- Published ports (`ports[].publish`) become a `NodePort` Service `<name>-published` that selects the
  same pods as the primary Service. The host port is used 1:1 as the nodePort, so it must lie in the
  NodePort range 30000-32767 (the agent refuses anything else) and a NodePort listens on every node
  interface, so the agent refuses it unless the organization policy allows publishing on all
  interfaces; `bindAddress` has no effect. A `NetworkPolicy` `<name>-published` admits traffic from
  anywhere to exactly those container ports, because the namespace denies ingress by default. Both are
  deleted when the ports are unpublished and when the workload is removed.
- Config file mounts are mounted read-only (mode 0440, no subPath, `fsGroup` = the container group) from
  a ConfigMap, or a Secret when any file of the mount is secret. Names carry a content hash
  (`<name>-cfg-<mount>-<hash>`) and the pod template carries a config hash annotation, so a content
  change rolls the pods. Superseded objects are deleted after a successful rollout and everything is
  deleted on `remove`.
- Custom certificates are `kubernetes.io/tls` Secrets referenced from the TLS Ingress (`spec.tls[].secretName`,
  or `tls.secretName` on canary IngressRoutes) instead of the ACME resolver. Basic auth is a Traefik
  `Middleware` over an Opaque Secret (`users`, htpasswd lines); redirects are `redirectRegex`
  Middlewares behind their own high-priority Ingresses, which carry no basic auth. These need the
  Traefik CRDs.
- Workloads that mount volumes always roll as `recreate`, whatever the requested strategy, so two
  instances never write the same volume. The progress log says so.
- A canary needs a public domain (traffic is split in Traefik) and an existing stable revision;
  otherwise the driver says so and does a rolling update.
- `remove` deletes the workload's objects and waits for its pods to terminate. It keeps volumes unless
  `purgeVolumes`, and it keeps the environment namespace, because other workloads and retained volumes
  live there.
