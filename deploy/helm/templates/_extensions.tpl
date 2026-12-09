{{- /*
Extension hooks. A build that installs extension modules (src/ext, see src/extensions/registry.ts)
replaces this file with one that calls each module's qm.ext.<module>.* templates. Both hooks
receive (dict "root" $ "name" <service> "svc" <service values> "wired" <env dict>).
  qm.extensions.wired               adds wired env vars to a service by setting keys on .wired
  qm.extensions.serviceAccountName  names the service account a service runs as ("" = default)
*/ -}}
{{- define "qm.extensions.wired" -}}
{{- end -}}

{{- define "qm.extensions.serviceAccountName" -}}
{{- end -}}
