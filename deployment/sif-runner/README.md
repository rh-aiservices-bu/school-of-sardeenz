# deployment/sif-runner

The cluster-side security posture and workload for the SIF runner runtime (Phase 4 Task 8,
[ADR-016](../../docs/architecture/adrs/adr-016-sif-worker-security-posture.md)). Materializes the
spike's §5/§8 manifests as a reusable Kustomize base.

## Contents

| File                               | What it is                                                                                                                                                                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scc.yaml`                         | `sardeenz-sif-runner` SCC — restricted-v2 + two deliberate deltas: seccomp `Unconfined` (userns unlock), `fsGroup: RunAsAny` (gid-0 `/scratch`); `supplementalGroups: MustRunAs` is tighter than stock (the namespace's allocated group is assigned, no other may be requested). No privilege, no added caps.      |
| `rbac.yaml`                        | `sardeenz-worker` ServiceAccount + Role/RoleBinding granting `use` on the SCC.                                                                                                                                                           |
| `pvcs.yaml`                        | RWX `sardeenz-modules` (module store) + `sardeenz-weights` claims. Set `storageClassName` per cluster.                                                                                                                                   |
| `worker-deployment.yaml`           | The worker Pod: `/dev/fuse` annotation, seccomp `Unconfined`, no `hostUsers:false`, GPU limit, mem req/limit, `fsGroup:0`, `HOME=/scratch/home`, module (readOnly)/weights (readOnly)/scratch/`/dev/shm` mounts. Runs the agent `--mode=apptainer`. |
| `networkpolicy.yaml`               | Same-namespace ingress allow-list: control plane to worker API and runner management ports, proxy to runner HTTP engine ports.                                                                                                           |
| `module-pvc-write-protection.yaml` | ValidatingAdmissionPolicy denying non-librarian pods that mount the module PVC read-write (chosen mechanism; fallbacks documented inline).                                                                                               |

## Apply

```bash
oc apply -k deployment/sif-runner/
# Module write-protection ships active once the prereq base (../prereq/) has been applied — it
# owns the Namespace resource the binding selects on; on a cluster where prereq was not applied
# this binding matches nothing. Verify:
oc get namespace sardeenz -o jsonpath='{.metadata.labels.sardeenz\.io/module-guard}{"\n"}'
# -> enforce
```

The `sardeenz-worker` image is `worker-base` (Apptainer + Node) with the built TypeScript worker
agent layered on top at `/opt/sardeenz/worker-agent` (running `node dist/index.js --mode=apptainer`).
Its image definition and build instructions are in
[`containers/worker/`](../../containers/worker/). `worker-base` by itself is not deployable as a
worker because it intentionally contains no agent code.

`SARDEENZ_RUNNER_TYPES` is a comma- or whitespace-separated list of runner families the generic
worker may launch. The base advertises `vllm,mlserver`; overlays can extend this list when they add
another compatible SIF family. The older singular `SARDEENZ_RUNNER_TYPE` remains supported as a
fallback for existing deployments.

The worker reads the runner catalog once at startup from `SARDEENZ_RUNNER_CATALOG_URL` — an
http(s) URL, a local path, or a `file://` URL. Its default is the official `school-of-sardeenz`
raw `runners.yaml`, the same variable, default and `https`-only gate the control plane uses, so a
stock apply needs no catalog env. The catalog is where the worker's `kvCacheElasticSharing`
capability comes from; without a reachable catalog the worker still starts but advertises
`kvCacheElasticSharing: false`, which makes Phase 5 co-location unreachable for its runners (the
worker logs a `[dev-worker] … catalog …` warning naming each unresolved runner type). Air-gapped
clusters: mount `runners.yaml` from a ConfigMap at `/etc/sardeenz/catalog` (`readOnly`) and point
the variable at `file:///etc/sardeenz/catalog/runners.yaml` (a plain path works too; a plaintext
`http://` URL additionally requires `SARDEENZ_ALLOW_INSECURE_CATALOG=true`). Never the weights
volume: it is platform-written only (ADR-042). The catalog is read once — restart the worker after
changing it.

The worker mounts `/weights` **read-only**: since #372 the control plane is the only read-write
writer of the `sardeenz-weights` claim, and `weights-pvc-write-protection.yaml` (a
`ValidatingAdmissionPolicy` active through the `sardeenz.io/module-guard: enforce` namespace label,
the same one the module guard uses) denies any other Pod a read-write mount
([ADR-042](../../docs/architecture/adrs/adr-042-weights-placement.md)).

The Deployment also mounts `sardeenz-dashboard-service-ca` at `/etc/sardeenz/service-ca` (read-only)
and sets `SARDEENZ_SERVICE_CA_PATH=/etc/sardeenz/service-ca/service-ca.crt`. The worker has **no
consumer** for it yet: [#371](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/371)
(I3) wires its Redis client to that bundle, which is why the mount ships now
([ADR-041](../../docs/architecture/adrs/adr-041-native-tls-service-hops.md) decision 4). The volume
is `optional: true`, so a per-component apply never blocks on a ConfigMap the dashboard component
renders.

## Runner port policy

The Deployment pins `SARDEENZ_WORKER_PORT=9100`, `SARDEENZ_RUNNER_PORT_START=9101`, and
`SARDEENZ_MAX_RUNNERS=32`. They form the `[9101, 9229)` runner envelope in four-port blocks:
management (`base`), HTTP engine (`base + 1`), gRPC (`base + 2`), and metrics (`base + 3`).
`networkpolicy.yaml` admits the control plane to 9100 and the management ports, and the proxy to
the HTTP engine ports only. `SARDEENZ_WORKER_TOKEN` authenticates only the worker agent on 9100;
runner management endpoints on each base port and the engine listeners are unauthenticated. It
intentionally declares no dynamic runner `containerPort`s.

An overlay changing either runner-port environment variable **must patch both the Deployment and
NetworkPolicy together**. The policy uses explicit ports so that gRPC and metrics listeners remain
unreachable; do not widen it to the full envelope or use a port range. vLLM does not bind gRPC or
metrics listeners in these blocks. MLServer does bind both listeners without authentication, but
the policy denies ingress to them.

## SIF signing public key

The worker imports the SIF signing **public** key so `apptainer verify` trusts SIFs at exec. The
Deployment mounts an optional ConfigMap `sardeenz-sif-signing-pubkey` at
`/etc/sardeenz/keys/sardeenz-sif-signing.pub`. That ConfigMap is produced by the librarian key
setup — see [`../librarian/`](../librarian/) (Task 7). Until it exists the mount is skipped
(`optional: true`).

The container's entrypoint **fails fast** instead of silently running unverified: with
`SARDEENZ_VERIFY_SIF=true` (the default), after attempting the key import it checks
`apptainer key list` for at least one key and exits 1 with a clear error if the keyring is empty
— a Pod that would otherwise start serving with `apptainer verify` disabled by omission never
comes up. Distribute the ConfigMap before serving real modules, or set `SARDEENZ_VERIFY_SIF=false`
for environments (e.g. dev) that intentionally run unsigned SIFs.

## Runner logs

The worker writes every runner's stdout/stderr, startup and runtime, to its own pod log as
`[runner <runnerId> <modelName> <stdout|stderr>] <line>`. `SARDEENZ_RUNNER_LOGS_TO_STDOUT=false`
turns this off (default `true`, so the Deployment does not set it). The worker also keeps the last
`SARDEENZ_RUNNER_RUNTIME_LOG_LINES` (default 1000) runtime lines of each running runner in memory
for the dashboard's on-demand live view. How to read and filter both:
[Runner logs](../../docs/usage/operations.md#runner-logs).

## Prerequisites & caveats

- OpenShift/OKD **4.15+** (4.21 tested), `crun`, a shared RWX StorageClass, rights to create an SCC.
- **SELinux / volume labels** (spike §12): on some CSI drivers (NFS/EFS) the RWX volume can arrive
  with labels that block reads despite correct POSIX perms. If a worker gets "permission denied"
  reading a world-readable SIF, check the CSI relabeling behavior and the SCC `seLinuxContext`.
  CephFS/ODF handles this more gracefully — verify on the target backend (Task 10).
- Pre-4.15 **Managed** OpenShift (ROSA/ARO) is unsupported: the `/dev/fuse` path there needs a
  CRI-O MachineConfig that Managed OpenShift forbids (phase4.md platform caveat).
