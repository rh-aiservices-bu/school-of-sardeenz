#!/usr/bin/env bash
# publish-runner-sif.sh — one-command wrapper around the librarian SIF pipeline.
#
# Resolves the runner/version to its Containerfile and Quay repositories, submits the
# deployment/librarian Job, follows it, then prints the SIF digest and the runners.yaml
# entry. The build still happens in the cluster (Apptainer, /dev/fuse, node-local scratch);
# this script only removes the manual oc process/create/logs/read-back steps.
#
# Usage:
#   scripts/publish-runner-sif.sh <runner> <version> [options]
#
#   vllm 0.21 | 0.24 | 0.26 | 0.31, mlserver 1.7.1
#
# Options:
#   --tag TAG             OCI/ORAS tag (default <version>-ci-<sha7>, suffixed on collision)
#   --ref REF             git ref/sha the cluster builds (default HEAD; must be pushed)
#   --sign                Set SIGN_SIF=true (default false; needs the signing secret in-cluster)
#   --namespace NS        Librarian namespace (default $SARDEENZ_LIBRARIAN_NAMESPACE or sardeenz)
#   --builder-image REF   Digest-pinned worker-base for SIF conversion
#                         (default $SARDEENZ_SIF_BUILDER_IMAGE or sardeenz-worker-base:latest)
#   --allow-unpushed      Skip the "commit is on a remote branch" check
#   --dry-run             Render the Job with `oc process` and stop
#   --no-follow           Submit the Job and return
#   -h, --help            This text
#
# Env: QUAY_API_BASE (default https://quay.io/api/v1) — overridable for tests.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QUAY_API="${QUAY_API_BASE:-https://quay.io/api/v1}"
QUAY_NS="rh-aiservices-bu"
GIT_URI="https://github.com/rh-aiservices-bu/school-of-sardeenz.git"
JOB_TEMPLATE="$ROOT_DIR/deployment/librarian/job.yaml"
NAMESPACE="${SARDEENZ_LIBRARIAN_NAMESPACE:-sardeenz}"

die() {
  echo "Error: $*" >&2
  exit 1
}

usage_error() {
  echo "Error: $*" >&2
  exit 2
}

usage() {
  sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
}

RUNNER=""
VERSION=""
TAG=""
REF=""
SIGN=false
DRY_RUN=false
FOLLOW=true
ALLOW_UNPUSHED=false
BUILDER_IMAGE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --sign) SIGN=true; shift ;;
    --namespace) NAMESPACE="${2:-}"; shift 2 ;;
    --builder-image) BUILDER_IMAGE="${2:-}"; shift 2 ;;
    --allow-unpushed) ALLOW_UNPUSHED=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    --no-follow) FOLLOW=false; shift ;;
    -*) usage_error "unknown option: $1" ;;
    *)
      if [[ -z "$RUNNER" ]]; then
        RUNNER="$1"
      elif [[ -z "$VERSION" ]]; then
        VERSION="$1"
      else
        usage_error "unexpected argument: $1"
      fi
      shift
      ;;
  esac
done

if [[ -z "$RUNNER" || -z "$VERSION" ]]; then
  echo "Usage: $(basename "$0") <runner> <version> [options]" >&2
  echo "Run with --help for the runner/version list and options." >&2
  exit 2
fi

# runner/version -> Containerfile directory. Keep this table the single source of truth; the
# Quay repositories and SIF name derive from it (docs/usage/runner-catalog.md has the long form).
case "$RUNNER/$VERSION" in
  vllm/0.21 | vllm/0.21.0) VERSION="0.21"; DIR="containers/runners/vllm/0.21.0" ;;
  vllm/0.24 | vllm/0.24.0) VERSION="0.24"; DIR="containers/runners/vllm/0.24.0" ;;
  vllm/0.26 | vllm/0.26.0) VERSION="0.26"; DIR="containers/runners/vllm/0.26.0" ;;
  vllm/0.31 | vllm/0.31.0) VERSION="0.31"; DIR="containers/runners/vllm/0.31.0" ;;
  mlserver/1.7.1) VERSION="1.7.1"; DIR="containers/runners/mlserver/1.7.1" ;;
  *) usage_error "unknown runner/version '$RUNNER $VERSION' (supported: vllm 0.21|0.24|0.26|0.31, mlserver 1.7.1)" ;;
esac

command -v oc >/dev/null || die "oc is required"
command -v git >/dev/null || die "git is required"
command -v curl >/dev/null || die "curl is required"
command -v jq >/dev/null || die "jq is required"
[[ -f "$JOB_TEMPLATE" ]] || die "missing $JOB_TEMPLATE"

[[ -n "$REF" ]] || REF="HEAD"
SHA="$(git -C "$ROOT_DIR" rev-parse --verify "$REF^{commit}" 2>/dev/null)" ||
  die "'$REF' is not a git commit"
SHORT="${SHA:0:7}"

if [[ "$ALLOW_UNPUSHED" == false ]] && ! git -C "$ROOT_DIR" branch -r --contains "$SHA" 2>/dev/null | grep -q .; then
  die "commit $SHORT is not on any remote branch; the cluster cannot fetch it — push it, pass --ref <pushed ref>, or --allow-unpushed"
fi

SIF_NAME="$RUNNER-$VERSION"
OCI_REPO="quay.io/$QUAY_NS/sardeenz-runner-images/$RUNNER"
ORAS_REPO="quay.io/$QUAY_NS/sardeenz-runners/$RUNNER"

quay_tags() { # repo-name (without namespace), tag -> JSON (empty on any failure)
  curl -fsS "$QUAY_API/repository/$QUAY_NS/$1/tag/?specificTag=$2" 2>/dev/null || echo '{}'
}

if [[ -z "$TAG" ]]; then
  TAG="$VERSION-ci-$SHORT"
  if [[ "$(quay_tags "sardeenz-runner-images/$RUNNER" "$TAG" | jq -r '(.tags // []) | length')" != 0 ||
    "$(quay_tags "sardeenz-runners/$RUNNER" "$TAG" | jq -r '(.tags // []) | length')" != 0 ]]; then
    TAG="$TAG-$(date -u +%H%M%S)"
    echo "Tag $VERSION-ci-$SHORT already exists; using $TAG" >&2
  fi
fi
[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || usage_error "invalid OCI tag '$TAG'"

if [[ -z "$BUILDER_IMAGE" ]]; then
  BUILDER_IMAGE="${SARDEENZ_SIF_BUILDER_IMAGE:-}"
fi
if [[ -z "$BUILDER_IMAGE" ]]; then
  digest="$(quay_tags "sardeenz-worker-base" "latest" |
    jq -r '(.tags // []) | sort_by(.last_modified) | last | .manifest_digest // empty')"
  [[ -n "$digest" ]] ||
    die "cannot resolve sardeenz-worker-base:latest; pass --builder-image <ref>@sha256:<digest>"
  BUILDER_IMAGE="quay.io/$QUAY_NS/sardeenz-worker-base@$digest"
fi
[[ "$BUILDER_IMAGE" == *"@sha256:"* ]] || die "--builder-image must be digest-pinned (...@sha256:<digest>)"

PIPELINE_NAME="$RUNNER-${VERSION//./-}-ci-$SHORT-$(date -u +%H%M%S)"

PROCESS_ARGS=(
  oc process --local -f "$JOB_TEMPLATE"
  -p "PIPELINE_NAME=$PIPELINE_NAME"
  -p "GIT_URI=$GIT_URI"
  -p "GIT_REF=$SHA"
  -p "CONTEXT_DIR=."
  -p "CONTAINERFILE=$DIR/Containerfile"
  -p "OCI_REPOSITORY=$OCI_REPO"
  -p "OCI_TAG=$TAG"
  -p "SIF_NAME=$SIF_NAME"
  -p "ORAS_REPOSITORY=$ORAS_REPO"
  -p "ORAS_TAG=$TAG"
  -p "SIGN_SIF=$SIGN"
  -p "SIF_BUILDER_IMAGE=$BUILDER_IMAGE"
)

if [[ "$DRY_RUN" == true ]]; then
  "${PROCESS_ARGS[@]}"
  exit 0
fi

echo "Submitting $PIPELINE_NAME (namespace $NAMESPACE)"
echo "  source:  $SHA"
echo "  image:   $OCI_REPO:$TAG"
echo "  sif:     $ORAS_REPO:$TAG"
echo "  builder: $BUILDER_IMAGE"
"${PROCESS_ARGS[@]}" | oc create -f - -n "$NAMESPACE" >/dev/null || die "oc create failed"

if [[ "$FOLLOW" == false ]]; then
  echo "Submitted. Follow with: oc logs -f job/$PIPELINE_NAME -n $NAMESPACE --all-containers"
  exit 0
fi

job_state() {
  oc get "job/$PIPELINE_NAME" -n "$NAMESPACE" \
    -o jsonpath='{range .status.conditions[*]}{.type}={.status} {end}' 2>/dev/null || true
}

echo "Waiting for the Job (builds take tens of minutes; this prints a line a minute)"
start=$SECONDS
while :; do
  state="$(job_state)"
  case "$state" in
    *"Complete=True"*) break ;;
    *"Failed=True"*) break ;;
  esac
  if ((SECONDS - start > 10800)); then
    die "timed out after 3 h; inspect: oc describe job/$PIPELINE_NAME -n $NAMESPACE"
  fi
  if (((SECONDS - start) % 60 < 10)); then
    echo "  [$(printf '%d:%02d' $(((SECONDS - start) / 60)) $(((SECONDS - start) % 60)))] running…"
  fi
  sleep 10
done

if [[ "$(job_state)" != *"Complete=True"* ]]; then
  echo "Job failed. Logs:" >&2
  oc get pods -l "job-name=$PIPELINE_NAME" -n "$NAMESPACE" >&2 || true
  oc logs "job/$PIPELINE_NAME" -c build-oci -n "$NAMESPACE" --tail=40 >&2 || true
  oc logs "job/$PIPELINE_NAME" -c publish-sif -n "$NAMESPACE" --tail=40 >&2 || true
  exit 1
fi

SOURCE_COMMIT="$(oc logs "job/$PIPELINE_NAME" -c publish-sif -n "$NAMESPACE" 2>/dev/null |
  sed -n 's/.*Source commit:[[:space:]]*\([0-9a-f]\{40\}\).*/\1/p' | head -1)"
[[ -n "$SOURCE_COMMIT" ]] || SOURCE_COMMIT="$SHA"

DIGEST="$(quay_tags "sardeenz-runners/$RUNNER" "$TAG" |
  jq -r '(.tags // []) | sort_by(.last_modified) | last | .manifest_digest // empty')"

echo
echo "Published $PIPELINE_NAME"
echo "  Source commit: $SOURCE_COMMIT"
echo "  SIF:           oras://$ORAS_REPO:$TAG"
if [[ -n "$DIGEST" ]]; then
  echo "  Digest:        $DIGEST"
else
  echo "  Digest:        resolve with: skopeo inspect --format '{{.Digest}}' docker://$ORAS_REPO:$TAG"
fi
echo
echo "runners.yaml entry (bump image and shimSource together):"
echo
echo "- id: $SIF_NAME"
echo "  image: oras://$ORAS_REPO:$TAG${DIGEST:+@$DIGEST}"
echo "  shimSource: $SOURCE_COMMIT"
echo
echo "Then re-import the runner card in the dashboard and stop/start its models to use the new SIF."
