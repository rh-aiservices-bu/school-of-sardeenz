# Installation

This guide takes you from an empty OpenShift namespace to a model answering requests. Plan for
about 20 minutes, most of it waiting for images and weights to download.

1. [Check what you need](#what-you-need)
2. [Install Sardeenz](#install) — one command
3. [Log in to the dashboard](#log-in)
4. [Deploy your first model](#deploy-your-first-model)
5. [Call the model](#call-the-model)

Looking for a local development setup instead? See
[Development Setup](../development/setup.md).

## What you need

| You need                                       | How to check                                                           |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| An OpenShift or OKD cluster, version **4.17+** | `oc version`                                                           |
| To be logged in as a **cluster admin**         | `oc auth can-i create securitycontextconstraints` prints `yes`         |
| At least one node with an **NVIDIA GPU**       | `oc describe nodes \| grep nvidia.com/gpu` shows a non-zero count      |
| A **ReadWriteMany** StorageClass               | `oc get storageclass` — CephFS (OpenShift Data Foundation), NFS or EFS |
| `helm` 3.14 or newer on your machine           | `helm version`                                                         |
| This repository                                | `git clone https://github.com/rh-aiservices-bu/school-of-sardeenz.git` |

Notes:

- **Cluster admin** is needed for the first install only: Sardeenz creates one
  SecurityContextConstraints and two admission policies, which are cluster-wide objects.
- **GPU nodes** must expose `nvidia.com/gpu`, which the NVIDIA GPU Operator does. Sardeenz installs
  without a GPU, but the worker pod waits in `Pending` and no model can start.
- **ReadWriteMany storage** holds the runner files and the model weights, shared by all workers. A
  ReadWriteOnce-only class (most block storage, such as `gp3-csi`) leaves those volumes `Pending`.
- The **dashboard charts and alerts** use OpenShift
  [user-workload monitoring](https://docs.redhat.com/en/documentation/openshift_container_platform/latest/html/monitoring/configuring-user-workload-monitoring).
  It is optional: without it, add `--set monitoring.enabled=false` and the Metrics page stays empty.
- Plain Kubernetes is experimental and untested — see the
  [chart README](../../deployment/helm/sardeenz/README.md#plain-kubernetes-experimental).

### Decide how runners are verified

A _runner_ is the packaged inference engine (vLLM, MLServer) that a worker launches for each model.
Runners are distributed as signed files, and Sardeenz verifies the signature before running one.
You must pick one of two modes at install time:

| Mode                     | Installer option     | Use it when                                                            |
| ------------------------ | -------------------- | ---------------------------------------------------------------------- |
| **Verify** (recommended) | `--signing-key FILE` | You have the public key your runners are signed with.                  |
| **Do not verify**        | `--unsigned-runners` | You are evaluating on a trusted cluster, or your runners are unsigned. |

Without verification, anything that can write to the runner volume or the runner registry can run
code on your GPUs. You can switch modes later by re-running the installer.
[Details](runner-catalog.md#unsigned-sifs-experimentation-only).

## Install

From the root of the repository, logged in to the cluster:

```bash
deployment/install.sh \
  --namespace sardeenz \
  --rwx-storage-class <your-rwx-storage-class> \
  --unsigned-runners          # or: --signing-key path/to/runner-signing-key.pub
```

Add `--gpu-toleration` if your GPU nodes are tainted `nvidia.com/gpu` (the GPU Operator's usual
setup). `deployment/install.sh --help` lists every option.

The installer:

1. checks the cluster against the list above and stops with an explanation if something is missing;
2. creates the namespace;
3. installs the [Helm chart](../../deployment/helm/sardeenz/README.md), which generates every
   password and token for you;
4. waits until the pods are ready;
5. prints the dashboard address and how to read the admin password.

It is safe to run again — to change an option or to upgrade. Generated passwords are kept. Pass the
same options each time: an option you leave out returns to its default.

To see what would be applied without changing anything, add `--dry-run`.

### Other ways to install

| Method             | Choose it when                                                                                | Guide                                                    |
| ------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **Helm**, directly | You manage releases with Helm, Argo CD or Flux, or need values the installer does not expose. | [Chart README](../../deployment/helm/sardeenz/README.md) |
| **Kustomize**      | You prefer plain manifests and overlays, and create the Secrets yourself.                     | [`deployment/README.md`](../../deployment/README.md)     |

All three install the same resources.

## Log in

The installer ends by printing the dashboard address and two commands. Run the second one to read
the generated admin password:

```bash
oc get secret sardeenz-dashboard-auth -n sardeenz -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d
```

Open the address and log in as `admin`. To find the address again later:

```bash
echo "https://$(oc get route sardeenz-dashboard -n sardeenz -o jsonpath='{.spec.host}')"
```

The **Workers & GPUs** page should list one worker with its GPU and measured memory. If it is
empty, the worker pod is not running yet — see [Troubleshooting](#troubleshooting).

To let people log in with their OpenShift accounts instead of the shared admin password, follow
[OpenShift OAuth RBAC](openshift-rbac.md).

## Deploy your first model

A model needs two things on the shared storage: a **runner** to execute it and its **weights**.
Both are added from the dashboard.

### 1. Import a runner

Open **Runner Catalog**, pick a runner — for example the latest **vLLM** entry for LLMs — and
select **Import**. The page shows download progress; the runner is ready when its status is
`IMPORTED`.

If the import fails with a signature error, your runners are unsigned or signed with a different
key than the one you installed with — see
[Decide how runners are verified](#decide-how-runners-are-verified).

### 2. Place the model weights

Sardeenz loads weights from a container registry, as a digest-pinned
[ORAS](https://oras.land/) artifact. Publishing one is a single command, run from inside the
model directory on any machine with the [`oras` CLI](https://oras.land/docs/installation):

```bash
# Example: a model downloaded from Hugging Face into ./my-model
cd my-model
find . -type l -delete          # symlinks are refused; copy the real files in first if needed
oras push quay.io/<your-org>/<your-repo>:my-model .
# ...
# Digest: sha256:4f5a…          <- you need this value
```

Run `oras push` with `.` from inside the directory, exactly as shown: pushing the directory by
name nests the files one level too deep.

Then open **Weights** in the dashboard, select **Place weights**, and enter:

- **Artifact reference** — `oras://quay.io/<your-org>/<your-repo>:my-model@sha256:<digest>`
- **Target directory** — a name such as `my-model`

When the placement shows `Placed`, the weights are at `/weights/my-model`.

A private registry needs a pull credential: create a Secret named `sardeenz-librarian-registry`
of type `kubernetes.io/dockerconfigjson` in the namespace, then restart the control plane
(`oc rollout restart deployment/sardeenz-control-plane -n sardeenz`).

### 3. Deploy

Open **Models**, select **Deploy Model**, and fill in:

| Field                     | Value                                                                        |
| ------------------------- | ---------------------------------------------------------------------------- |
| **Model Name**            | The name clients will send in the `model` field, for example `my-model`.     |
| **Runner Type**           | `vllm` for LLMs; `mlserver` for predictive and Hugging Face pipeline models. |
| **Runtime Module**        | The runner you imported in step 1.                                           |
| **Model Path**            | `/weights/my-model`                                                          |
| **Required Memory (GiB)** | Your estimate of the GPU memory the model needs. Used only to pick a GPU.    |

Leave the other fields at their defaults and deploy. The model goes through `PENDING` and
`STARTING` to `ACTIVE`; the first start takes a few minutes while the engine loads the weights.
Open the model to follow its log.

Try it from the **Playground** page before calling it from outside.

MLServer models (scikit-learn, XGBoost, ONNX, Hugging Face pipelines) need a specific directory
layout: see [Deploying models with MLServer](mlserver-models.md).

## Call the model

Sardeenz serves two API families on the proxy:

- `/openai/v1/...` — OpenAI-compatible (vLLM runners)
- `/oip/v2/...` — KServe V2 Open Inference Protocol (MLServer runners)

The inference API is not reachable from outside the cluster until you expose it. Re-run the
installer with one more option:

```bash
deployment/install.sh --namespace sardeenz --rwx-storage-class <class> --unsigned-runners \
  --expose-inference
```

Every request must carry the generated API key:

```bash
PROXY="https://$(oc get route sardeenz-proxy -n sardeenz -o jsonpath='{.spec.host}')"
KEY="$(oc get secret sardeenz-service-tokens -n sardeenz \
  -o jsonpath='{.data.SARDEENZ_PROXY_INFERENCE_API_KEY}' | base64 -d)"

curl -s "$PROXY/openai/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model": "my-model", "messages": [{"role": "user", "content": "Hello!"}]}'
```

Any OpenAI client works the same way: set its base URL to `$PROXY/openai/v1` and its API key to
`$KEY`.

A request to a **sleeping** model is not rejected: the proxy holds it, wakes the model, and
answers when it is ready (up to two minutes by default). That is the point of Sardeenz — you can
deploy more models than fit in GPU memory at once, and the least recently used ones are put to
sleep to make room.

The API key is one shared secret, good for a demo or a team. For per-client identities, quotas or
rate limits, put an API gateway in front of the proxy —
[Deployment Security](deployment-security.md) explains the options.

## Upgrade

Re-run the installer with the same options and the new version:

```bash
git pull
deployment/install.sh --namespace sardeenz --rwx-storage-class <class> --unsigned-runners \
  --image-tag <new-tag>
```

Upgrading restarts the worker, which **stops every running model on it** — plan for that, or stop
the models from the dashboard first. Read
[Upgrade and migration order](operations.md#upgrade-and-migration-order) before upgrading a
cluster that serves real traffic.

## Uninstall

```bash
deployment/install.sh --namespace sardeenz --uninstall            # keeps models, runners, database
deployment/install.sh --namespace sardeenz --uninstall --purge    # deletes them too
```

## Troubleshooting

Start with `oc get pods -n sardeenz`, then `oc describe pod <name> -n sardeenz` and
`oc logs <name> -n sardeenz` for the pod that is not `Running`.

| Symptom                                                                                                                           | Cause and fix                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sardeenz-worker` pod is `Pending`, event `Insufficient nvidia.com/gpu`                                                           | No free GPU. Check the GPU Operator is healthy and a GPU is unallocated.                                                                                                                                                                                                                                                                                                                    |
| `sardeenz-worker` pod is `Pending`, event mentions an untolerated taint                                                           | Re-run the installer with `--gpu-toleration`.                                                                                                                                                                                                                                                                                                                                               |
| `sardeenz-worker` crash-loops with `no signing keys in keyring`                                                                   | Verification is on and no key was given. Re-run with `--signing-key FILE` or `--unsigned-runners`.                                                                                                                                                                                                                                                                                          |
| `sardeenz-worker` or `sardeenz-control-plane` stuck `ContainerCreating`; PVC `sardeenz-modules` / `sardeenz-weights` is `Pending` | The StorageClass does not support ReadWriteMany. Uninstall with `--purge` and re-install with a `--rwx-storage-class` that does.                                                                                                                                                                                                                                                            |
| `sardeenz-control-plane` stuck `ContainerCreating`, event `secret "sardeenz-control-plane-serving-cert" not found`                | The cluster's service-ca operator has not issued the certificate. Check `oc get clusteroperator service-ca`.                                                                                                                                                                                                                                                                                |
| Pods are rejected with `unable to validate against any security context constraint`                                               | The `sardeenz-sif-runner` SCC is missing: the install was not run as cluster admin.                                                                                                                                                                                                                                                                                                         |
| Dashboard address does not load                                                                                                   | Check `oc get route sardeenz-dashboard -n sardeenz` and that the `sardeenz-dashboard` pod is `Running`.                                                                                                                                                                                                                                                                                     |
| Login works but the **Metrics** page is empty                                                                                     | User-workload monitoring is not enabled on the cluster ([details](../../deployment/dashboard/README.md#openshift-monitoring)).                                                                                                                                                                                                                                                              |
| Runner import fails verifying the signature                                                                                       | The runner is unsigned or signed with another key. See [Decide how runners are verified](#decide-how-runners-are-verified).                                                                                                                                                                                                                                                                 |
| Weights placement fails with a permission error                                                                                   | The weights volume is not writable by the control plane. Re-run the installer with `--set controlPlane.podSecurityContext.fsGroup=<gid that owns the volume>`.                                                                                                                                                                                                                              |
| Inference requests answer `401`                                                                                                   | Missing or wrong `Authorization: Bearer` key — see [Call the model](#call-the-model).                                                                                                                                                                                                                                                                                                       |
| Inference requests answer `503`                                                                                                   | The proxy says why in the JSON body (`parking_timeout`, `model_unavailable`, …). Each reason has a section in the [operator runbook](operations.md). A **streaming** request (`"stream": true`) on a sleeping model instead answers `200` and reports the failure in-band as `: sardeenz:error <code>` — see the [operator runbook](operations.md#proxy-saturation-and-parking-rejections). |

## Where next

- [Runner catalog](runner-catalog.md) — runner versions, your own catalog, air-gapped clusters
- [Deploying models with MLServer](mlserver-models.md) — predictive and Hugging Face models
- [Deployment Security](deployment-security.md) — what to harden before production
- [Operations](operations.md) — upgrades, recovery, alerts and automatic GPU rebalancing
- [Model export / import](model-export-import.md) — move a model catalogue between clusters
