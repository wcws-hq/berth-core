---

title: Connect a Kubernetes cluster
summary: Give {{app}} limited access to a Kubernetes cluster, either a small local test cluster or a real one, and understand exactly what that access allows.
order: 20
tags: [server, kubernetes, rbac, security]
audience: advanced
---

Kubernetes is a system that runs containers across one or more machines. If you already have a cluster, {{app}} can deploy to it instead of to a single Docker server. {{app}} talks to the cluster through an agent, and the agent acts through a Kubernetes identity (a service account) with a fixed list of permissions.

Read the security note below before you connect a cluster. It matters more here than for a Docker server.

## What you need

- A Kubernetes cluster you can administer, and `kubectl` set up to talk to it.
- Traefik installed in the cluster, with its ingress class `traefik` and its custom resource definitions (CRDs, the extra object types Traefik adds). The agent checks that Traefik has a running pod, that the class exists and that the CRDs exist, but it does not install Traefik for you.
- A Linux machine (amd64, with systemd) that can reach the cluster's API server. The agent runs on this machine, not inside the cluster. It also needs outbound access to your {{app}} address on port 4443.
- The agent package (`berth-agent-<version>-linux-amd64.tar.gz`) and the file `deploy/k8s/agent-rbac.yaml` from the {{app}} release or source.
- For a local test: Docker, `helm` and `curl`, and the `scripts/kind-up.sh` script, which creates a small cluster with kind (Kubernetes in Docker).

## The honest security note

The permission list in `agent-rbac.yaml` is a cluster-wide `ClusterRole`. It can read Secrets and open a shell inside pods in every namespace, including namespaces {{app}} does not manage. Kubernetes cannot limit a cluster-wide rule to namespaces with a certain name prefix. A compromised agent would be close to cluster administrator on that cluster.

So:

- Use a cluster that is dedicated to {{app}}. Do not connect a shared production cluster that holds unrelated workloads.
- If you must share a cluster, a cluster administrator can replace the `ClusterRoleBinding` with one `RoleBinding` per namespace that {{app}} uses, and keep only the cluster-wide rules (namespaces, nodes, ingress classes, metrics) in the `ClusterRole`. The driver works unchanged in that mode as long as the administrator creates the namespace and the binding first. {{app}} does not do this for you.
- Database backups on Kubernetes pass the database password in the command arguments of an exec call. That can show up in the Kubernetes API server request log. If this matters to you, run databases on a Docker server.

## What the agent can do

The file `deploy/k8s/agent-rbac.yaml` creates a namespace `wcws-system`, a service account `wcws-agent`, and a role with these permissions. Every rule is commented in the file.

- Namespaces: read, create and update. One namespace is created per environment.
- Nodes, ingress classes and pod metrics: read only.
- Resource quotas and limit ranges: read, create, update.
- Network policies, service accounts, secrets, config maps, services, volume claims, deployments and ingresses: read, create, update and delete.
- Traefik objects (ingress routes, services, middlewares): read, create, update, delete.
- Pods: read. Pod logs: read. Pod exec: allowed (used for the terminal and for database backups).

What it does not get on purpose: changing RBAC, deleting namespaces, creating pods directly, `nodes/proxy`, and watching events.

What {{app}} does with that access:

- Each environment gets its own namespace, labelled for the restricted Pod Security profile.
- A default-deny network policy is applied, with allowances for the same namespace, the Traefik pods, DNS and the public internet. Private, link-local and carrier-grade NAT ranges are excluded. One namespace cannot reach another.
- Services that mount volumes always roll out with the "recreate" strategy, so two copies never write to the same volume.
- Published ports become NodePorts (host ports from 30000 to 32767) and only work after an organization admin enables them in **Settings**, **Policy**.
- A canary release needs a public domain and an existing stable revision. Otherwise {{app}} says so and does a rolling update.

## Step 1: Try it on a local kind cluster (optional)

If you only want to test, the repository can build a throwaway cluster:

```bash
scripts/kind-up.sh      # creates the cluster, Traefik and a local registry
scripts/kind-down.sh    # deletes all of it
```

The kubeconfig is written to `data/kind/kubeconfig`. Always pass it explicitly, for example `export KUBECONFIG="$PWD/data/kind/kubeconfig"` in the current shell. The script never touches your `~/.kube/config`.

## Step 2: Prepare a real cluster

1. Install a Traefik ingress controller in the cluster. The file `deploy/k8s/traefik-values.yaml` is a Helm values file written for the kind cluster. For a real cluster, change `service.spec.type` to `LoadBalancer`. The values must also enable the JSON access log, or the **Requests** page stays empty.
2. Create the agent identity:

   ```bash
   kubectl apply -f deploy/k8s/agent-rbac.yaml
   ```

3. Create a long-lived token for that service account:

   ```bash
   kubectl -n wcws-system apply -f - <<'EOF'
   apiVersion: v1
   kind: Secret
   metadata:
     name: wcws-agent-token
     annotations:
       kubernetes.io/service-account.name: wcws-agent
   type: kubernetes.io/service-account-token
   EOF
   ```

4. Build a kubeconfig file that contains only this identity:

   ```bash
   SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
   CA="$(kubectl -n wcws-system get secret wcws-agent-token -o jsonpath='{.data.ca\.crt}')"
   TOKEN="$(kubectl -n wcws-system get secret wcws-agent-token -o jsonpath='{.data.token}' | base64 -d)"
   umask 077
   cat > agent.kubeconfig <<EOF
   apiVersion: v1
   kind: Config
   clusters: [{name: prod, cluster: {server: "$SERVER", certificate-authority-data: "$CA"}}]
   users: [{name: wcws-agent, user: {token: "$TOKEN"}}]
   contexts: [{name: wcws, context: {cluster: prod, user: wcws-agent}}]
   current-context: wcws
   EOF
   ```

   Treat `agent.kubeconfig` like a password. It holds the token for everything the agent may do.

## Step 3: Create the join token

1. Open **Servers and Clusters** and click **Add server**.
2. Type a **Name**, for example `k8s-prod-eu`.
3. Under **Runtime**, choose **Kubernetes**. Two extra fields appear: **Kubeconfig path** (on the machine that will run the agent) and **Context** (needed when the file holds several clusters). You can leave them as they are. The installer asks for the real file in the next step.
4. Click **Create join token** and copy the token. It works once and expires in 15 minutes.

## Step 4: Install the agent

On the Linux machine that can reach the cluster, copy over the agent package and `agent.kubeconfig`, unpack the package, and run:

```bash
sudo WCWS_JOIN_TOKEN='paste-the-token-here' ./install-agent.sh \
  --runtime kubernetes --kubeconfig ./agent.kubeconfig --context wcws
shred -u agent.kubeconfig
```

The installer keeps its own private copy at `/etc/wcws-agent/kubeconfig` (mode 0600, owned by the agent user). That is why you can safely shred your copy afterwards. The agent never falls back to your own `~/.kube/config`. It uses only the file you gave it. The systemd service for this runtime does not get Docker group access.

## What you should see

- The **Add server** dialog changes to the server name followed by "is online".
- In **Servers and Clusters** the new entry shows the runtime **Kubernetes** and the status **Online**.
- On the server page, the **Edge proxy** section reports "Edge proxy ready" with the ports. The **Overview** tab shows the cluster name and Kubernetes version.
- The **Cleanup** tab says "Kubernetes cleans up after itself". Cleanup is only offered for Docker servers.

## Running the agent inside the cluster

The agent can run as a pod and use the pod's own service account. This path is not shipped as a ready-made image or manifest, and it was not tested end to end for this release. It needs you to build an image from the agent package, enroll once from a one-off pod with a persistent volume, and run a single-replica deployment with the same volume. Without a persistent volume the agent loses its certificate every time it restarts. For most people the host-based setup above is the better choice.

## Updating the agent

A Kubernetes agent does not offer the **Update agent** button. The server page shows **Update the cluster image** instead. For the host-based setup, run `install-agent.sh` from a newer package on the host machine with the same options. It keeps the existing enrollment.

## Limits to know about

- Scale to zero is not available on Kubernetes. A service that asks for it is refused, because nothing in a cluster would answer requests and wake it up. Autoscaling between one replica and the maximum does work.
- Domains that need a DNS challenge are not available per service on Kubernetes. That includes wildcard domains without a certificate. Attach a custom certificate to the domain instead.
- Plan for the same 365 day agent certificate lifetime as Docker servers. See [Add and manage a Docker server](docker-servers.md#agent-certificate-renew-once-a-year).
- The Kubernetes setup flow in the dashboard was not exercised end to end in the original build. Try it on the kind cluster before you rely on it.

## Common problems

- **The edge proxy fails with "IngressClass traefik is missing" or "Traefik CRDs are missing".** Reinstall Traefik with `ingressClass.enabled=true` and the CRDs enabled, then press **Prepare** on the server page.
- **Requests page is empty.** Enable the JSON access log in the Traefik Helm values.
- **The agent cannot reach the cluster.** Test from the agent machine with `kubectl --kubeconfig /etc/wcws-agent/kubeconfig get nodes` as root. A firewall rule or an API server address that only works inside a private network is the usual cause.
- **A service with a published port is refused.** Published ports must be enabled in **Settings**, **Policy**, and Kubernetes NodePorts also need "Allow publishing on all interfaces". See [Deployment policy](deployment-policy.md).
