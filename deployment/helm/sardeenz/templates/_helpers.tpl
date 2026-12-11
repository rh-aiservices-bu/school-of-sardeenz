{{/*
Resource names are fixed (`sardeenz-*`): the admission policies, NetworkPolicies and the
service-to-service URLs all reference them by name. Install one release per namespace.
*/}}

{{/* Labels applied to every object's metadata (never to selectors). */}}
{{- define "sardeenz.labels" -}}
app.kubernetes.io/part-of: sardeenz
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{/* Image reference. Call with (dict "root" . "image" .Values.<component>.image). */}}
{{- define "sardeenz.image" -}}
{{- $repo := printf "%s/%s" .root.Values.image.registry .image.repository -}}
{{- if .image.digest -}}
{{- printf "%s@%s" $repo .image.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo (.image.tag | default .root.Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{/* imagePullSecrets block for a pod spec (indent 6). */}}
{{- define "sardeenz.imagePullSecrets" -}}
{{- with .Values.image.pullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
{{- end }}
{{- end -}}

{{/* nodeSelector / tolerations / affinity for a pod spec (indent 6). Call with the component values. */}}
{{- define "sardeenz.scheduling" -}}
{{- with .nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
{{- end }}
{{- with .tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
{{- end }}
{{- with .affinity }}
      affinity:
        {{- toYaml . | nindent 8 }}
{{- end }}
{{- end -}}

{{/* A map of NAME: value rendered as container env entries (indent 12), sorted by name. */}}
{{- define "sardeenz.envMap" -}}
{{- range $name, $value := . }}
            - name: {{ $name }}
              value: {{ $value | toString | quote }}
{{- end }}
{{- end -}}

{{/* HTTPS URL of the control plane. The host is the TLS verification name, so it carries the namespace. */}}
{{- define "sardeenz.controlPlaneUrl" -}}
{{- printf "https://sardeenz-control-plane.%s.svc:3000" .Release.Namespace -}}
{{- end -}}

{{/* PVC annotations: keep the claim (and its data) on `helm uninstall`. */}}
{{- define "sardeenz.pvcAnnotations" -}}
{{- if .Values.storage.keepOnUninstall }}
  annotations:
    helm.sh/resource-policy: keep
{{- end }}
{{- end -}}

{{/* storageClassName line for a PVC spec (indent 2); omitted when empty so the cluster default applies. */}}
{{- define "sardeenz.storageClass" -}}
{{- with . }}
  storageClassName: {{ . | quote }}
{{- end }}
{{- end -}}

{{/* A fresh 64-character hex secret (URL-safe, accepted by the Valkey image's password check). */}}
{{- define "sardeenz.randomHex" -}}
{{- randAlphaNum 64 | sha256sum -}}
{{- end -}}

{{/*
Resolve one secret value, in order: the value from values.yaml, the value already stored in the
cluster (so upgrades never rotate a generated secret), a freshly generated one.
Call with (dict "value" <string> "existing" <Secret data map> "key" <key>). Returns PLAIN text.
*/}}
{{- define "sardeenz.secretValue" -}}
{{- if .value -}}
{{- .value -}}
{{- else if hasKey .existing .key -}}
{{- index .existing .key | b64dec -}}
{{- else -}}
{{- include "sardeenz.randomHex" . -}}
{{- end -}}
{{- end -}}

{{/* Data map of an existing Secret in the release namespace ({} when absent or rendering offline). */}}
{{- define "sardeenz.existingSecretData" -}}
{{- $secret := lookup "v1" "Secret" .root.Release.Namespace .name -}}
{{- if and $secret $secret.data -}}
{{- toYaml $secret.data -}}
{{- else -}}
{}
{{- end -}}
{{- end -}}

{{/* Secret metadata annotations. */}}
{{- define "sardeenz.secretAnnotations" -}}
{{- if .Values.secrets.keepOnUninstall }}
  annotations:
    helm.sh/resource-policy: keep
{{- end }}
{{- end -}}

{{/* Fail early on value combinations that would only surface as a crash-looping pod. */}}
{{- define "sardeenz.validate" -}}
{{- if not (has .Values.secrets.dashboard.authMode (list "simple" "oauth")) -}}
{{- fail "secrets.dashboard.authMode must be 'simple' or 'oauth'" -}}
{{- end -}}
{{- if not (has .Values.moduleGuard.selector (list "release" "label")) -}}
{{- fail "moduleGuard.selector must be 'release' or 'label'" -}}
{{- end -}}
{{- if .Values.secrets.create -}}
{{- if and (eq .Values.secrets.dashboard.authMode "oauth") (or (not .Values.secrets.dashboard.oauth.clientId) (not .Values.secrets.dashboard.oauth.clientSecret) (not .Values.secrets.dashboard.oauth.issuerUrl) (not .Values.dashboard.publicUrl)) -}}
{{- fail "authMode=oauth needs secrets.dashboard.oauth.clientId, .clientSecret, .issuerUrl and dashboard.publicUrl (see docs/usage/openshift-rbac.md)" -}}
{{- end -}}
{{- if and (not .Values.postgresql.enabled) (not .Values.secrets.externalDatabaseUrl) -}}
{{- fail "postgresql.enabled=false needs secrets.externalDatabaseUrl (or secrets.create=false and your own sardeenz-postgres-credentials Secret)" -}}
{{- end -}}
{{- if and (not .Values.valkey.enabled) (not .Values.secrets.externalRedisUrl) -}}
{{- fail "valkey.enabled=false needs secrets.externalRedisUrl (or secrets.create=false and your own sardeenz-redis-credentials Secret)" -}}
{{- end -}}
{{- end -}}
{{- if lt (int .Values.worker.maxRunners) 1 -}}
{{- fail "worker.maxRunners must be at least 1" -}}
{{- end -}}
{{- end -}}
