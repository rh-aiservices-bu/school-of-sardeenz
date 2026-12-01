# deployment/control-plane

Deploys the control-plane API, its cluster-internal Service, leader-election RBAC, NetworkPolicy,
and runner-catalog storage mounts. PostgreSQL, Valkey, the two service tokens, and the shared SIF
runner PVCs must exist before the Pod becomes ready; the complete installation order is documented
in [`../README.md`](../README.md).

The control plane applies its SQL migrations at startup. It uses a Kubernetes Lease in its own
namespace; with two replicas the Lease elects the leader while both stay Ready (readiness is
dependency reachability; a follower answers the leader-gated routes `503 NOT_LEADER` and the proxy
and dashboard BFF retry it on a fresh connection — ADR-037). `SARDEENZ_LEASE_NAMESPACE` comes from
the Pod's namespace and the ServiceAccount has narrowly scoped Lease permissions — shared by both
replicas. `NODE_EXTRA_CA_CERTS` points Node.js at the mounted service-account CA so its direct
Kubernetes API requests validate the API server certificate.

## Apply

After creating `sardeenz-postgres-credentials` and `sardeenz-service-tokens`, apply this component
with its backing services and PVCs already installed:

```bash
oc apply -k deployment/control-plane/
oc rollout status deployment/sardeenz-control-plane -n sardeenz
```

Keep `sardeenz-control-plane:3000` cluster-internal. The NetworkPolicy admits only the proxy and
dashboard Pods.

## What the import path needs

The control plane loads the runner catalog and, on **Import**, pulls the SIF onto the shared module
store itself (no Kubernetes Job — so it works identically under Podman/VM). This requires:

1. **Read-write access to the module store.** The control-plane Pod mounts the `sardeenz-modules`
   PVC **read-write** (workers mount it read-only). On a Podman/VM deployment this is just a
   read-write bind mount of the shared directory into the control-plane container.
2. **The `sardeenz-control-plane` ServiceAccount.** The module-PVC write-protection
   ValidatingAdmissionPolicy ([`../sif-runner/module-pvc-write-protection.yaml`](../sif-runner/module-pvc-write-protection.yaml))
   exempts exactly two writers — `sardeenz-librarian` and `sardeenz-control-plane`. Run the
   control-plane Pod under that SA or the rw mount will be denied.
3. **Apptainer in the image** (when signature verification is enabled).
   `containers/control-plane/Dockerfile` installs the unprivileged CLI. The control plane streams
   the OCI layer itself and uses Apptainer only to verify the completed SIF, so no special SCC is
   needed.
4. **Registry credentials for private artifacts.** Mount a Docker-format auth file and set
   `APPTAINER_AUTH_FILE` to its path. The checked-in Deployment mounts
   `sardeenz-librarian-registry` read-only for this purpose.
5. **The weights volume, read-write.** Since #372 the control plane is the only read-write writer
   of `sardeenz-weights` ([ADR-042](../../docs/architecture/adrs/adr-042-weights-placement.md)):
   `POST /api/v1/weights/placements` extracts into `<weights>/.staging` and renames into
   `<weights>/<name>`. Every worker mounts the claim `readOnly` and
   `../sif-runner/weights-pvc-write-protection.yaml` denies any other Pod a read-write mount. If
   the pod cannot create a directory under `/weights` (CephFS ownership), add a pod-level
   `securityContext.fsGroup`/`supplementalGroups` set to the claim's owning GID **in your cluster
   overlay** — never relax the SCC or the admission guard.
6. **An air-gapped runner catalog**, if you use one: mount `runners.yaml` from a ConfigMap at
   `/etc/sardeenz/catalog` (`readOnly`) and set
   `SARDEENZ_RUNNER_CATALOG_URL=file:///etc/sardeenz/catalog/runners.yaml`. Do not use the weights
   volume — it is platform-written only and guarded (ADR-042, D12).
7. **The SIF signing public key** (when `SARDEENZ_VERIFY_SIF=true`, the default) so
   `apptainer verify` trusts pulled SIFs — same `sardeenz-sif-signing-pubkey` ConfigMap the workers
   use ([`../librarian/`](../librarian/)).

## Environment

| Var                           | Purpose                                                           | Default                                   |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------- |
| `SARDEENZ_RUNNER_CATALOG_URL` | Catalog source (http(s) URL or local file / `file://`)            | the official `school-of-sardeenz` raw URL |
| `SARDEENZ_MODULES_DIR`        | Module store mount path                                           | `/modules`                                |
| `SARDEENZ_SIF_IMPORTER`       | `oras` (OCI SIF stream) or `stub` (non-runnable test placeholder) | `oras`                                    |
| `SARDEENZ_APPTAINER_BIN`      | apptainer binary                                                  | `apptainer`                               |
| `SARDEENZ_VERIFY_SIF`         | `apptainer verify` pulled SIFs before publishing                  | `true`                                    |
| `APPTAINER_AUTH_FILE`         | Docker-format credentials for private OCI registries              | unset (public registries only)            |
| `SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH` | API-listener certificate (PEM); both-or-neither with the key | unset (plaintext)                         |
| `SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH`  | API-listener private key (PEM); both-or-neither with the cert | unset (plaintext)                         |
| `SARDEENZ_SERVICE_CA_PATH`    | PEM bundle trusted for platform Service TLS; no consumer until #371 | `/etc/sardeenz/service-ca/service-ca.crt` |
| `SARDEENZ_WEIGHTS_API_TOKEN`  | Dedicated credential of the weights placement write routes (fail-closed; the BFF holds the same value) | — (required) |
| `SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS` | Per-job pull+extract deadline (1–86400) | `3600` |
| `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES` | Hard ceiling on the extracted bytes, on top of 4x the layer's declared size | unset (4x) |

The Deployment serves HTTPS on `:3000` ([ADR-041](../../docs/architecture/adrs/adr-041-native-tls-service-hops.md)):
`service.yaml` carries `service.beta.openshift.io/serving-cert-secret-name:
sardeenz-control-plane-serving-cert` and `appProtocol: https` on the API port, and the pod mounts
that (required) Secret at `/etc/sardeenz/tls`. The admin listener on `:3001` stays plaintext. A
cluster without the service-ca operator must supply the Secret itself or clear both TLS path vars
and revert the clients' URLs — a missing Secret keeps the pod from starting on purpose.

Real OCI download is the default and does not itself require Apptainer. Set
`SARDEENZ_SIF_IMPORTER=stub` explicitly only for dev/CI checks that need a non-runnable placeholder
instead of a module. For local dev, point `SARDEENZ_RUNNER_CATALOG_URL` at the repo's `runners.yaml`
and `SARDEENZ_MODULES_DIR` at a scratch directory. When Apptainer is unavailable, signature
verification must be disabled explicitly with `SARDEENZ_VERIFY_SIF=false`.

## Pod snippet (Kubernetes)

```yaml
spec:
  serviceAccountName: sardeenz-control-plane
  containers:
    - name: control-plane
      image: quay.io/rh-aiservices-bu/sardeenz-control-plane:latest
      env:
        - { name: SARDEENZ_SIF_IMPORTER, value: oras }
        - { name: SARDEENZ_MODULES_DIR, value: /modules }
        - {
            name: SARDEENZ_RUNNER_CATALOG_URL,
            value: 'https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml',
          }
      volumeMounts:
        - { name: modules, mountPath: /modules } # read-write (control plane is a writer)
        - { name: signing-key, mountPath: /etc/sardeenz/keys, readOnly: true }
  volumes:
    - name: modules
      persistentVolumeClaim: { claimName: sardeenz-modules }
    - name: signing-key
      configMap: { name: sardeenz-sif-signing-pubkey, optional: true }
```

The control plane imports the signing public key on startup the same way the worker does (or bake
it into the image); with `SARDEENZ_VERIFY_SIF=true` an unsigned/untrusted SIF is refused at import.

The snippet shows the base image reference; to pin a release tag or digest in an environment overlay
and roll the workloads out, see
[Platform image publishing and rollout](../README.md#platform-image-publishing-and-rollout).

## Verifying failover (cluster-gated)

This procedure needs a cluster and is **not** locally verifiable: it is the acceptance measurement
for #329, not a CI gate. The same behaviour is proved in-process by the control-plane integration
suite (`Standby failover (#329)` in `failure-scenarios.integration.test.ts`).

```bash
# The Lease names the leader: holderIdentity is the pod's HOSTNAME.
oc get lease sardeenz-control-plane -n sardeenz -o jsonpath='{.spec.holderIdentity}{"\n"}'

# /readyz on each pod. Both replicas answer 200; checks.leader is informational after #329.
for p in $(oc get pods -l app.kubernetes.io/name=sardeenz-control-plane -o name); do
  echo "$p $(oc exec $p -- wget -qO- localhost:3001/readyz)"; done

# Park one request against a SLEEPING model through the proxy in another terminal, then kill the
# leader hard (SIGKILL: no Lease release, so the window is the full lease duration).
oc delete pod <leader-pod> --grace-period=0 --force

time curl -sS -o /dev/null -w '%{http_code}\n' <proxy>/openai/v1/chat/completions \
  -d '{"model":"<sleeping-model>","messages":[]}'

oc get lease sardeenz-control-plane -n sardeenz -o jsonpath='{.spec.holderIdentity}{"\n"}'   # new holder
```

Use the admin port `3001` for the probe: both listeners serve `/readyz`, but the admin port is the
kubelet-facing one.

Record exactly: the pod name and the kill instant; the parked request's terminal status and elapsed
time; the surviving replica's `checks.leader`; the `sardeenz_control_plane_leader_is_leader` and
`sardeenz_proxy_wake_herd_fastfail_total` deltas; and the `NOT_LEADER` / transport retry lines from
the proxy log.

Expected window: `0–30 s` lease expiry + `0–10 s` renew-tick acquisition + the client's retry
(attempts at 0, 2, 7, 17 and 37 s, the last one still in flight past 42 s), so a parked request is
either served after the handover or fast-fails `model_unavailable` and succeeds on the client's
next attempt. The measured number goes to the operator runbook (#250).
