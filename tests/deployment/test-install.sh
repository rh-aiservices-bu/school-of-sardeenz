#!/usr/bin/env bash
# Exercises deployment/install.sh against fake `oc` and `helm` executables: no cluster, no Helm.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$TEST_DIR"; }
trap cleanup EXIT

mkdir -p "$TEST_DIR/bin"
export FAKE_HELM_LOG="$TEST_DIR/helm.log"
export FAKE_OC_LOG="$TEST_DIR/oc.log"
INSTALL="$ROOT_DIR/deployment/install.sh"

# shellcheck disable=SC2016 # The single-quoted strings are the generated fake executable.
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "$*" >>"$FAKE_HELM_LOG"' \
  'case "$1" in status) [[ "${FAKE_RELEASE_EXISTS:-true}" == true ]] ;; esac' >"$TEST_DIR/bin/helm"

# A cluster-admin on an OpenShift cluster with one GPU. FAKE_SIGNING_CONFIGMAP=true adds the
# signing-key ConfigMap; FAKE_OPENSHIFT=false turns it into a plain Kubernetes cluster.
# shellcheck disable=SC2016
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "$*" >>"$FAKE_OC_LOG"' \
  'case "$*" in' \
  '  "api-resources --api-group=route.openshift.io"*) [[ "${FAKE_OPENSHIFT:-true}" == true ]] && echo routes.route.openshift.io ;;' \
  '  "api-resources --api-group=admissionregistration.k8s.io"*) echo validatingadmissionpolicies.admissionregistration.k8s.io ;;' \
  '  "get nodes"*) printf "1\n\n" ;;' \
  '  "get configmap sardeenz-sif-signing-pubkey"*) [[ "${FAKE_SIGNING_CONFIGMAP:-false}" == true ]] ;;' \
  '  "get namespace"*) exit 1 ;;' \
  '  "get ingresses.config.openshift.io cluster"*) printf apps.example.com ;;' \
  '  "get storageclass missing"*) exit 1 ;;' \
  '  *) exit 0 ;;' \
  'esac' >"$TEST_DIR/bin/oc"
chmod +x "$TEST_DIR/bin/helm" "$TEST_DIR/bin/oc"
export PATH="$TEST_DIR/bin:$PATH"

# `! grep …` never trips `set -e`, so negative assertions go through this helper.
refute() { # <description> <command...>
  local description="$1"
  shift
  if "$@"; then
    echo "FAIL: $description" >&2
    exit 1
  fi
}
reset_logs() { : >"$FAKE_HELM_LOG"; : >"$FAKE_OC_LOG"; }
expect_failure() { # <message fragment> <install.sh args...>
  local fragment="$1" output
  shift
  if output="$("$INSTALL" "$@" 2>&1)"; then
    echo "FAIL: expected '$*' to fail" >&2
    exit 1
  fi
  grep -Fq -- "$fragment" <<<"$output" || {
    echo "FAIL: '$*' failed without mentioning '$fragment':" >&2
    echo "$output" >&2
    exit 1
  }
}

# 1. Argument validation happens before anything touches the cluster.
reset_logs
expect_failure 'mutually exclusive' --signing-key "$INSTALL" --unsigned-runners
expect_failure 'only applies together with --uninstall' --purge
expect_failure 'invalid namespace name' --namespace 'Not_Valid'
expect_failure 'unknown option' --frobnicate
[[ ! -s "$FAKE_HELM_LOG" && ! -s "$FAKE_OC_LOG" ]]

# 2. A first install with no signing decision is refused by the preflight, before Helm runs.
reset_logs
expect_failure 'no runner signing key' --namespace demo
expect_failure "StorageClass 'missing' does not exist" --unsigned-runners --rwx-storage-class missing
refute 'helm ran despite a failed preflight' grep -q '^upgrade' "$FAKE_HELM_LOG"

# 3. A full install: namespace created, values assembled, public URL derived from the cluster.
reset_logs
output="$("$INSTALL" --namespace demo --unsigned-runners --rwx-storage-class cephfs \
  --image-tag 0.2.1 --gpu-toleration --expose-inference --set worker.replicas=2 2>&1)"
grep -Fxq 'create namespace demo' "$FAKE_OC_LOG"
install_line="$(grep '^upgrade --install sardeenz ' "$FAKE_HELM_LOG")"
for fragment in \
  '--namespace demo' \
  '--set worker.replicas=2' \
  '--set-string storage.modules.storageClassName=cephfs' \
  '--set-string storage.weights.storageClassName=cephfs' \
  '--set-string image.tag=0.2.1' \
  '--set sifVerification.enabled=false' \
  '--set routes.inference.enabled=true' \
  'worker.tolerations=[{"key":"nvidia.com/gpu","operator":"Exists","effect":"NoSchedule"}]' \
  '--set-string routes.dashboard.host=sardeenz-dashboard-demo.apps.example.com' \
  '--set-string dashboard.publicUrl=https://sardeenz-dashboard-demo.apps.example.com'; do
  grep -Fq -- "$fragment" <<<"$install_line" || {
    echo "FAIL: helm was not called with '$fragment': $install_line" >&2
    exit 1
  }
done
grep -Fq 'rollout status deployment/sardeenz-worker -n demo --timeout=10m' "$FAKE_OC_LOG"
grep -Fq 'Dashboard:  https://sardeenz-dashboard-demo.apps.example.com' <<<"$output"

# 4. An existing signing-key ConfigMap satisfies the preflight; an explicit public URL is kept.
reset_logs
FAKE_SIGNING_CONFIGMAP=true "$INSTALL" --set dashboard.publicUrl=https://gpu.example.com >/dev/null 2>&1
install_line="$(grep '^upgrade --install sardeenz ' "$FAKE_HELM_LOG")"
grep -Fq -- '--set dashboard.publicUrl=https://gpu.example.com' <<<"$install_line"
refute 'the installer overrode an explicit public URL' grep -Fq 'routes.dashboard.host' "$FAKE_HELM_LOG"

# 5. --signing-key is handed to Helm as a file.
reset_logs
"$INSTALL" --signing-key "$INSTALL" >/dev/null 2>&1
grep -Fq -- "--set-file sifVerification.publicKey=$INSTALL" "$FAKE_HELM_LOG"

# 6. --dry-run renders and touches nothing.
reset_logs
"$INSTALL" --dry-run --unsigned-runners >/dev/null
grep -q '^template sardeenz ' "$FAKE_HELM_LOG"
refute '--dry-run installed' grep -q '^upgrade' "$FAKE_HELM_LOG"
[[ ! -s "$FAKE_OC_LOG" ]]

# 7. Uninstall keeps data unless --purge is given.
reset_logs
"$INSTALL" --uninstall --yes --namespace demo >/dev/null
grep -Fxq 'uninstall sardeenz -n demo --wait' "$FAKE_HELM_LOG"
refute 'uninstall without --purge deleted data' grep -q '^delete' "$FAKE_OC_LOG"

reset_logs
"$INSTALL" --uninstall --purge --yes --namespace demo >/dev/null
grep -Fq 'delete pvc -n demo --ignore-not-found sardeenz-modules sardeenz-weights sardeenz-postgres sardeenz-redis' "$FAKE_OC_LOG"
grep -Fq 'delete secret -n demo --ignore-not-found sardeenz-service-tokens' "$FAKE_OC_LOG"

# 8. Without confirmation nothing is removed.
reset_logs
expect_failure 'aborted' --uninstall --namespace demo </dev/null
refute 'uninstall ran without confirmation' grep -q '^uninstall' "$FAKE_HELM_LOG"

echo "install.sh: all checks passed"
