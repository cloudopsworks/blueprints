{{/* vim: set filetype=mustache: */}}
{{/*
Expand the name of the chart.
*/}}
{{- define "name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
fullnameOverride replaces the name outright, where nameOverride only swaps the suffix and
always leaves "<release>-<suffix>". That matters beyond cosmetics: this name becomes the
Deployment name, and CloudWatch derives the Application Signals service name from the
Kubernetes workload name for logs and traces alike, so "<release>-helm" is what shows up
there unless a release overrides it.
*/}}
{{- define "fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Preserve repository:tag consumers; use immutable references for digest builds. */}}
{{- define "cowk.imageReference" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%v" .Values.image.repository .Values.image.tag -}}
{{- end -}}
{{- end -}}
