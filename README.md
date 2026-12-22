# Sardeenz

<p align="center">
  <img src="img/sardeenz-highlander.png" alt="Sardeenz" width="600">
</p>

**Serve more models than fit on your GPUs.**

Sardeenz is a GPU workload orchestration platform for OpenShift. You deploy as many LLMs and
predictive models as you like; Sardeenz keeps the ones in use loaded, puts idle ones to sleep, and
wakes a sleeping model the moment a request arrives for it — the request simply waits a little
longer. Clients see one stable OpenAI-compatible (or KServe V2) endpoint and never deal with
which model is loaded where.

It works by taking GPU memory scheduling away from Kubernetes. Instead of one pod per model, each
holding a whole GPU, long-running worker pods own the GPUs and Sardeenz packs, moves, sleeps and
evicts models inside them.

## What you get

- **One inference endpoint** for every model — OpenAI-compatible (`/openai/v1`) for vLLM, Open
  Inference Protocol (`/oip/v2`) for MLServer.
- **Sleep and wake on demand** — requests for a sleeping model are held and answered once it is
  back, instead of failing.
- **Automatic eviction and packing** — the least recently used model sleeps when another needs
  the memory; several models can share one GPU.
- **Automatic GPU rebalancing** (opt-in) — moves a model to another GPU when one runs under memory
  pressure.
- **An admin dashboard** — deploy models, watch GPUs and measured memory, read logs, test in a
  playground.
- **A runner catalog** — import ready-made, signed inference engines (vLLM, MLServer) with one
  click.

## Quick start

You need an OpenShift or OKD 4.17+ cluster with an NVIDIA GPU node, a ReadWriteMany StorageClass,
cluster-admin rights, and `helm`.

```bash
git clone https://github.com/rh-aiservices-bu/school-of-sardeenz.git
cd school-of-sardeenz

deployment/install.sh \
  --namespace sardeenz \
  --rwx-storage-class <your-rwx-storage-class> \
  --unsigned-runners   # evaluation; use --signing-key FILE to verify runner signatures
```

The installer checks the cluster, installs everything, and prints the dashboard address and how
to read the admin password. Then follow
**[the installation guide](docs/usage/installation.md)** to import a runner, add model weights
and deploy your first model — about 20 minutes end to end.

Prefer to drive it yourself? Sardeenz ships as a
[Helm chart](deployment/helm/sardeenz/README.md) and as
[Kustomize manifests](deployment/README.md); the installer is a thin wrapper around the chart.

## Documentation

The documentation is published at **<https://rh-aiservices-bu.github.io/school-of-sardeenz/>**.

| I want to…                                      | Read                                                                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install Sardeenz and deploy a first model       | [Installation](docs/usage/installation.md)                                                                                                                                       |
| Add inference engines                           | [Runner catalog](docs/usage/runner-catalog.md)                                                                                                                                   |
| Serve scikit-learn, ONNX or Hugging Face models | [Deploying models with MLServer](docs/usage/mlserver-models.md)                                                                                                                  |
| Let users log in with OpenShift accounts        | [OpenShift OAuth RBAC](docs/usage/openshift-rbac.md)                                                                                                                             |
| Harden an installation for production           | [Deployment Security](docs/usage/deployment-security.md)                                                                                                                         |
| Upgrade, monitor and recover a running system   | [Operations](docs/usage/operations.md)                                                                                                                                           |
| Call or automate the APIs                       | [API Reference](docs/usage/api-reference.md)                                                                                                                                     |
| Understand how it works                         | [Architecture Overview](docs/architecture/overview.md) and the [interactive flow visualizer](https://rh-aiservices-bu.github.io/school-of-sardeenz/architecture-visualizer.html) |
| Contribute code                                 | [Development Setup](docs/development/setup.md)                                                                                                                                   |

## How it works

Four components, decoupled through OpenAPI contracts:

| Component           | Role                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------- |
| **Routing Proxy**   | Receives inference requests, holds ("parks") them while a model wakes, forwards them.  |
| **Control Plane**   | Decides where models run: placement, sleep/wake, eviction, moves, GPU memory tracking. |
| **Admin Dashboard** | Web UI for models, workers, runners, weights, metrics and the playground.              |
| **Workers**         | Long-running GPU pods that launch one inference engine ("runner") per model.           |

The [Architecture Overview](docs/architecture/overview.md) has the diagrams and request flows;
individual design decisions are recorded as [ADRs](docs/architecture/adrs/).

## Contributing

Run the whole stack locally, without a GPU, using stub workers:

```bash
npm install
cp .env.example .env    # then set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true for local development
make services           # PostgreSQL + Valkey in containers
make dev-full           # proxy, control plane, dashboard and one stub worker
```

[Development Setup](docs/development/setup.md) has the prerequisites and everyday commands;
[`AGENTS.md`](AGENTS.md) maps the repository. Branch from `dev` and open pull requests against
`dev`. Report security issues as described in [`SECURITY.md`](SECURITY.md).

## Project status

Sardeenz v2 is under active development and is the successor to the
[v1 prototype](https://github.com/rh-aiservices-bu/sardeenz). `0.3.0` is recorded in
[`CHANGELOG.md`](CHANGELOG.md) and the `v0.3.0` tag is placed on the `dev` → `main` release merge;
`dev` carries everything since (`v0.2.0` is the latest tag on `main` until then). The bundled
PostgreSQL and Valkey are evaluation-grade — use external services for production. Delivered and
planned work is tracked in [`docs/project/status.md`](docs/project/status.md).

## License

[Apache License 2.0](LICENSE)
