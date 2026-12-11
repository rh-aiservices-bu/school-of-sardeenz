# Usage

Guides for people who install, operate and use Sardeenz.

## Get started

- [**Installation**](installation.md) — prerequisites, the one-command installer (or Helm, or
  Kustomize), first login, first model, first request, upgrade, uninstall and troubleshooting

## Serve models

- [Runner catalog](runner-catalog.md) — import inference engines (vLLM, MLServer), run your own
  catalog, air-gapped clusters
- [Deploying models with MLServer](mlserver-models.md) — prepare and deploy scikit-learn, XGBoost,
  ONNX and Hugging Face models
- [Model export / import](model-export-import.md) — move the model catalogue between clusters as
  YAML or JSON
- [API Reference](api-reference.md) — where the API contracts live, request limits, and how to
  browse the specs

## Secure and operate

- [Deployment Security](deployment-security.md) — authentication, tokens, network isolation, TLS
  and the hardening checklist before production
- [OpenShift OAuth RBAC](openshift-rbac.md) — log in with OpenShift accounts; admin and read-only
  roles
- [Operations](operations.md) — the operator runbook: upgrade order, alerts, automatic GPU
  rebalancing, and recovery from every stuck state
- [Request IDs](request-ids.md) — follow one request through every component's logs

## Deployment reference

These live next to the manifests in the repository:

- [Helm chart](../../deployment/helm/sardeenz/README.md) — every chart value
- [Kustomize manifests](../../deployment/README.md) — bases, overlays, image pinning and rollout
