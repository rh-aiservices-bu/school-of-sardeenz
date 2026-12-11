#!/usr/bin/env bash
# Sardeenz installer: checks the cluster, installs (or upgrades) the Helm chart in
# deployment/helm/sardeenz, waits for the rollout and prints how to log in.
#
# Guide: docs/usage/installation.md. Run `deployment/install.sh --help` for the options.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="${SARDEENZ_CHART_DIR:-$SCRIPT_DIR/helm/sardeenz}"
RELEASE="sardeenz"

NAMESPACE="sardeenz"
RWX_STORAGE_CLASS=""
DB_STORAGE_CLASS=""
IMAGE_TAG=""
UNSIGNED_RUNNERS=false
SIGNING_KEY=""
GPU_TOLERATION=false
EXPOSE_INFERENCE=false
TIMEOUT="10m"
DRY_RUN=false
UNINSTALL=false
PURGE=false
ASSUME_YES=false
SKIP_PREFLIGHT=false
HELM_ARGS=()

usage() {
  cat <<'USAGE'
Usage: deployment/install.sh [options]

Installs or upgrades Sardeenz with Helm. Safe to re-run: generated passwords and tokens are
kept. Pass the same options each time (or keep them in a values file) — an option you drop
returns to its default.

Options:
  -n, --namespace NAME          Namespace to install into (default: sardeenz; created if absent)
      --rwx-storage-class NAME  ReadWriteMany StorageClass for the runner and weights volumes
                                (default: the cluster's default StorageClass)
      --storage-class NAME      StorageClass for the bundled PostgreSQL and Valkey volumes
      --image-tag TAG           Tag for the four Sardeenz images (default: latest)
      --signing-key FILE        Public key that runner SIFs are verified against
      --unsigned-runners        Turn SIF signature verification OFF (trusted evaluation only)
      --gpu-toleration          Let workers schedule on nodes tainted nvidia.com/gpu
      --expose-inference        Also create a Route for the inference API
  -f, --values FILE             Extra Helm values file (repeatable)
      --set KEY=VALUE           Extra Helm value (repeatable)
      --timeout DURATION        How long to wait for each rollout (default: 10m)
      --dry-run                 Print the manifests that would be applied; change nothing
      --skip-preflight          Skip the cluster checks
      --uninstall               Remove the release (data volumes and Secrets are kept)
      --purge                   With --uninstall: also delete the data volumes and Secrets
  -y, --yes                     Do not ask for confirmation
  -h, --help                    Show this help

Exactly one of --signing-key / --unsigned-runners is needed on a first install, unless the
sardeenz-sif-signing-pubkey ConfigMap already exists in the namespace.
USAGE
}

info() { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

need_value() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value (see --help)"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    -n | --namespace) need_value "$@"; NAMESPACE="$2"; shift 2 ;;
    --rwx-storage-class) need_value "$@"; RWX_STORAGE_CLASS="$2"; shift 2 ;;
    --storage-class) need_value "$@"; DB_STORAGE_CLASS="$2"; shift 2 ;;
    --image-tag) need_value "$@"; IMAGE_TAG="$2"; shift 2 ;;
    --signing-key) need_value "$@"; SIGNING_KEY="$2"; shift 2 ;;
    --unsigned-runners) UNSIGNED_RUNNERS=true; shift ;;
    --gpu-toleration) GPU_TOLERATION=true; shift ;;
    --expose-inference) EXPOSE_INFERENCE=true; shift ;;
    -f | --values) need_value "$@"; HELM_ARGS+=(--values "$2"); shift 2 ;;
    --set) need_value "$@"; HELM_ARGS+=(--set "$2"); shift 2 ;;
    --timeout) need_value "$@"; TIMEOUT="$2"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    --skip-preflight) SKIP_PREFLIGHT=true; shift ;;
    --uninstall) UNINSTALL=true; shift ;;
    --purge) PURGE=true; shift ;;
    -y | --yes) ASSUME_YES=true; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ "$NAMESPACE" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || die "invalid namespace name: $NAMESPACE"
if [[ "$UNSIGNED_RUNNERS" == true && -n "$SIGNING_KEY" ]]; then
  die "--signing-key and --unsigned-runners are mutually exclusive"
fi
if [[ -n "$SIGNING_KEY" && ! -r "$SIGNING_KEY" ]]; then
  die "cannot read signing key file: $SIGNING_KEY"
fi
if [[ "$PURGE" == true && "$UNINSTALL" != true ]]; then
  die "--purge only applies together with --uninstall"
fi
[[ -f "$CHART_DIR/Chart.yaml" ]] || die "Helm chart not found at $CHART_DIR"

# --- Tools ---------------------------------------------------------------------------------------
command -v helm >/dev/null 2>&1 || die "helm is not installed (https://helm.sh/docs/intro/install/)"
if command -v oc >/dev/null 2>&1; then
  KUBECTL=oc
elif command -v kubectl >/dev/null 2>&1; then
  KUBECTL=kubectl
else
  die "neither oc nor kubectl is installed"
fi

confirm() {
  [[ "$ASSUME_YES" == true ]] && return 0
  local answer
  read -r -p "$1 [y/N] " answer
  [[ "$answer" == y || "$answer" == Y || "$answer" == yes ]]
}

# --- Uninstall -----------------------------------------------------------------------------------
if [[ "$UNINSTALL" == true ]]; then
  confirm "Uninstall Sardeenz from namespace '$NAMESPACE'?" || die "aborted"
  if helm status "$RELEASE" -n "$NAMESPACE" >/dev/null 2>&1; then
    helm uninstall "$RELEASE" -n "$NAMESPACE" --wait
  else
    info "No Helm release '$RELEASE' in namespace '$NAMESPACE'."
  fi
  if [[ "$PURGE" == true ]]; then
    confirm "Delete ALL Sardeenz data in '$NAMESPACE' (models, runners, database, passwords)?" ||
      die "aborted — the release is removed, data volumes and Secrets are kept"
    "$KUBECTL" delete pvc -n "$NAMESPACE" --ignore-not-found \
      sardeenz-modules sardeenz-weights sardeenz-postgres sardeenz-redis
    "$KUBECTL" delete secret -n "$NAMESPACE" --ignore-not-found \
      sardeenz-service-tokens sardeenz-dashboard-auth \
      sardeenz-postgres-credentials sardeenz-redis-credentials
    info "Sardeenz and its data are removed. The namespace '$NAMESPACE' itself was left in place."
  else
    info "Sardeenz is removed. Data volumes and Secrets were kept; re-installing reuses them."
    info "For a full wipe, run again with --uninstall --purge."
  fi
  exit 0
fi

# --- Helm arguments ------------------------------------------------------------------------------
[[ -n "$RWX_STORAGE_CLASS" ]] && HELM_ARGS+=(
  --set-string "storage.modules.storageClassName=$RWX_STORAGE_CLASS"
  --set-string "storage.weights.storageClassName=$RWX_STORAGE_CLASS"
)
[[ -n "$DB_STORAGE_CLASS" ]] && HELM_ARGS+=(
  --set-string "postgresql.storage.storageClassName=$DB_STORAGE_CLASS"
  --set-string "valkey.storage.storageClassName=$DB_STORAGE_CLASS"
)
[[ -n "$IMAGE_TAG" ]] && HELM_ARGS+=(--set-string "image.tag=$IMAGE_TAG")
[[ "$UNSIGNED_RUNNERS" == true ]] && HELM_ARGS+=(--set "sifVerification.enabled=false")
[[ -n "$SIGNING_KEY" ]] && HELM_ARGS+=(--set-file "sifVerification.publicKey=$SIGNING_KEY")
[[ "$EXPOSE_INFERENCE" == true ]] && HELM_ARGS+=(--set "routes.inference.enabled=true")
[[ "$GPU_TOLERATION" == true ]] && HELM_ARGS+=(
  --set-json 'worker.tolerations=[{"key":"nvidia.com/gpu","operator":"Exists","effect":"NoSchedule"}]'
)

if [[ "$DRY_RUN" == true ]]; then
  helm template "$RELEASE" "$CHART_DIR" --namespace "$NAMESPACE" --kube-version 1.31.0 \
    ${HELM_ARGS[@]+"${HELM_ARGS[@]}"}
  exit 0
fi

# --- Preflight -----------------------------------------------------------------------------------
"$KUBECTL" version --request-timeout=10s >/dev/null 2>&1 ||
  die "cannot reach the cluster — log in first (oc login … / kubectl config use-context …)"

IS_OPENSHIFT=false
if "$KUBECTL" api-resources --api-group=route.openshift.io -o name 2>/dev/null | grep -q '^routes'; then
  IS_OPENSHIFT=true
fi

if [[ "$SKIP_PREFLIGHT" != true ]]; then
  info "Checking the cluster"
  problems=0
  problem() {
    printf '  x %s\n' "$*" >&2
    problems=$((problems + 1))
  }
  ok() { printf '  ok %s\n' "$*"; }

  if [[ "$IS_OPENSHIFT" == true ]]; then
    ok "OpenShift / OKD detected"
  else
    warn "this is not OpenShift/OKD. Plain Kubernetes is experimental and untested: add"
    warn "'--set openshift.enabled=false' and read \"Plain Kubernetes\" in the chart README first."
  fi

  if "$KUBECTL" api-resources --api-group=admissionregistration.k8s.io -o name 2>/dev/null |
    grep -q '^validatingadmissionpolicies'; then
    ok "ValidatingAdmissionPolicy API available (Kubernetes 1.30+ / OpenShift 4.17+)"
  else
    problem "the cluster has no ValidatingAdmissionPolicy API: Kubernetes 1.30+ / OpenShift 4.17+ is required"
  fi

  if "$KUBECTL" auth can-i create validatingadmissionpolicies.admissionregistration.k8s.io >/dev/null 2>&1; then
    ok "you may create cluster-scoped objects"
  else
    problem "you may not create cluster-scoped objects (SCC, admission policies): log in as a cluster admin, or have one install them and pass --set openshift.createScc=false --set moduleGuard.enabled=false"
  fi

  if [[ -n "$RWX_STORAGE_CLASS" ]]; then
    if "$KUBECTL" get storageclass "$RWX_STORAGE_CLASS" >/dev/null 2>&1; then
      ok "StorageClass '$RWX_STORAGE_CLASS' exists (it must support ReadWriteMany)"
    else
      problem "StorageClass '$RWX_STORAGE_CLASS' does not exist ($KUBECTL get storageclass lists them)"
    fi
  else
    warn "no --rwx-storage-class given: the runner and weights volumes use the cluster default,"
    warn "which must support ReadWriteMany (CephFS, NFS, EFS…) or the volumes stay Pending."
  fi

  gpus="$("$KUBECTL" get nodes -o jsonpath='{range .items[*]}{.status.allocatable.nvidia\.com/gpu}{"\n"}{end}' 2>/dev/null |
    awk '{ total += $1 } END { print total + 0 }')"
  if [[ "${gpus:-0}" -gt 0 ]]; then
    ok "$gpus NVIDIA GPU(s) allocatable in the cluster"
  else
    warn "no node advertises nvidia.com/gpu: the worker pod will stay Pending until a GPU node"
    warn "(with the NVIDIA GPU Operator) is available. Everything else still installs."
  fi

  if [[ "$UNSIGNED_RUNNERS" != true && -z "$SIGNING_KEY" ]] &&
    ! "$KUBECTL" get configmap sardeenz-sif-signing-pubkey -n "$NAMESPACE" >/dev/null 2>&1; then
    problem "no runner signing key: pass --signing-key FILE (the public key your runner SIFs are signed with), or --unsigned-runners for a trusted evaluation cluster. Without one the worker refuses to start."
  fi

  [[ "$problems" -eq 0 ]] || die "$problems preflight check(s) failed — fix them, or re-run with --skip-preflight"
fi

# --- Namespace and public URL --------------------------------------------------------------------
if ! "$KUBECTL" get namespace "$NAMESPACE" >/dev/null 2>&1; then
  info "Creating namespace $NAMESPACE"
  "$KUBECTL" create namespace "$NAMESPACE"
fi

# The dashboard must know its public URL (secure cookies, OAuth redirects). On OpenShift the
# default Route host is predictable from the cluster's ingress domain, so set both in one pass.
DASHBOARD_URL=""
user_set_url=false
for arg in ${HELM_ARGS[@]+"${HELM_ARGS[@]}"}; do
  [[ "$arg" == dashboard.publicUrl=* || "$arg" == routes.dashboard.host=* ]] && user_set_url=true
done
if [[ "$IS_OPENSHIFT" == true && "$user_set_url" != true ]]; then
  domain="$("$KUBECTL" get ingresses.config.openshift.io cluster -o jsonpath='{.spec.domain}' 2>/dev/null || true)"
  if [[ -n "$domain" ]]; then
    host="sardeenz-dashboard-$NAMESPACE.$domain"
    DASHBOARD_URL="https://$host"
    HELM_ARGS+=(--set-string "routes.dashboard.host=$host" --set-string "dashboard.publicUrl=$DASHBOARD_URL")
  fi
fi

# --- Install -------------------------------------------------------------------------------------
info "Installing Sardeenz into namespace $NAMESPACE"
helm upgrade --install "$RELEASE" "$CHART_DIR" --namespace "$NAMESPACE" \
  ${HELM_ARGS[@]+"${HELM_ARGS[@]}"}

info "Waiting for the rollout (up to $TIMEOUT each)"
failed=()
for deployment in sardeenz-postgres sardeenz-redis sardeenz-control-plane sardeenz-proxy sardeenz-dashboard; do
  "$KUBECTL" get deployment "$deployment" -n "$NAMESPACE" >/dev/null 2>&1 || continue
  "$KUBECTL" rollout status "deployment/$deployment" -n "$NAMESPACE" --timeout="$TIMEOUT" ||
    failed+=("$deployment")
done
worker_ready=true
"$KUBECTL" rollout status deployment/sardeenz-worker -n "$NAMESPACE" --timeout="$TIMEOUT" || worker_ready=false

if [[ ${#failed[@]} -gt 0 ]]; then
  die "not ready: ${failed[*]}. Inspect with: $KUBECTL get pods -n $NAMESPACE; $KUBECTL describe pod <name> -n $NAMESPACE (troubleshooting: docs/usage/installation.md#troubleshooting)"
fi

# --- Summary -------------------------------------------------------------------------------------
if [[ -z "$DASHBOARD_URL" && "$IS_OPENSHIFT" == true ]]; then
  host="$("$KUBECTL" get route sardeenz-dashboard -n "$NAMESPACE" -o jsonpath='{.spec.host}' 2>/dev/null || true)"
  [[ -n "$host" ]] && DASHBOARD_URL="https://$host"
fi

echo
info "Sardeenz is installed."
if [[ -n "$DASHBOARD_URL" ]]; then
  echo "  Dashboard:  $DASHBOARD_URL"
else
  echo "  Dashboard:  $KUBECTL port-forward -n $NAMESPACE svc/sardeenz-dashboard 4000:4000  ->  http://localhost:4000"
fi
echo "  Username:   $KUBECTL get secret sardeenz-dashboard-auth -n $NAMESPACE -o jsonpath='{.data.ADMIN_USERNAME}' | base64 -d"
echo "  Password:   $KUBECTL get secret sardeenz-dashboard-auth -n $NAMESPACE -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d"
echo
if [[ "$worker_ready" != true ]]; then
  warn "the GPU worker is not ready yet. If its pod is Pending, no GPU node accepted it:"
  warn "  $KUBECTL describe pod -l app.kubernetes.io/name=sardeenz-worker -n $NAMESPACE"
  echo
fi
echo "Next: import a runner, add model weights and deploy your first model —"
echo "  docs/usage/installation.md#deploy-your-first-model"
