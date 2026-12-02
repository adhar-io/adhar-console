/**
 * GENERATED MIRROR of ./cis-baseline.yaml — the kubectl-apply artifact is the
 * .yaml file; this constant exists because the Vite MF remote (and
 * `deno check`) cannot import raw .yaml modules. Keep both in sync
 * (bundles_test.ts fails when they differ).
 */
export const CIS_BASELINE_YAML = `# ──────────────────────────────────────────────────────────────────────────
# Adhar policy pack: cis-k8s-baseline
# CIS Kubernetes Benchmark v1.9.0 — Section 5 (Policies)
#
# Kyverno 1.20 CEL policies (policies.kyverno.io/v1 ValidatingPolicy). Kyverno
# 1.20 deleted the legacy kyverno.io engine: a kyverno.io ClusterPolicy is
# inert there, so this pack ships only the CEL types Kyverno enforces.
#
# Audit-first: every policy ships with validationActions: [Audit] and
# failurePolicy: Ignore, so adopting the pack never blocks admission. Review
# the findings in the Deliver → Policy dashboard, then promote individual
# policies to Enforce (validationActions: [Deny]) from there.
#
# Apply:   kubectl apply -f cis-baseline.yaml
# Remove:  kubectl delete -f cis-baseline.yaml
#
# Every policy name carries the \`cis-baseline-\` prefix: the platform ships CEL
# policies of its own called disallow-privileged-containers and
# disallow-host-namespaces, and a ValidatingPolicy of the same name would
# overwrite them. The SOC 2 pack's runAsNonRoot policy is a separate object.
#
# Upgrading from the legacy pack: the old kyverno.io ClusterPolicies enforce
# and report nothing on Kyverno 1.20. Remove them with
#   kubectl delete clusterpolicy disallow-privileged-containers \\
#     disallow-host-namespaces disallow-host-network \\
#     disallow-privilege-escalation require-run-as-nonroot require-drop-net-raw \\
#     require-seccomp-profile require-ro-rootfs disallow-default-namespace \\
#     --ignore-not-found
#
# How the legacy rules carry over:
#   * a policy that matches only Pods is still applied to their controllers:
#     Kyverno generates the Deployment, StatefulSet, DaemonSet, ReplicaSet, Job
#     and CronJob variants itself (\`object.spec\` becomes the pod template's
#     spec), as the legacy autogen did;
#   * in a pattern, \`=(key)\` meant "if present", a bare key "must be present",
#     and a list pattern "every element"; each expression below names the
#     pattern it replaces;
#   * a CEL policy reports one result per policy and resource, not per rule.
#
# NOTE: mirrored as a string constant in ./cis-baseline.ts for the console
# UI (Vite MF remote cannot import .yaml). Keep both files in sync
# (bundles_test.ts fails when they differ).
# ──────────────────────────────────────────────────────────────────────────
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-disallow-privileged-containers
  annotations:
    policies.kyverno.io/title: Disallow Privileged Containers
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: critical
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.1
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        # \`kubectl debug\` adds an ephemeral container through the subresource.
        resources: ["pods", "pods/ephemeralcontainers"]
  variables:
    - name: allContainers
      expression: >-
        object.spec.containers +
        object.spec.?initContainers.orValue([]) +
        object.spec.?ephemeralContainers.orValue([])
  validations:
    # Legacy pattern: =(securityContext): { =(privileged): "false" } on every
    # container, initContainer and ephemeralContainer.
    - expression: >-
        variables.allContainers.all(c,
          c.?securityContext.?privileged.orValue(false) == false)
      message: >-
        Privileged mode is disallowed (CIS 5.2.1). Set
        securityContext.privileged to false or remove the field.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-disallow-host-namespaces
  annotations:
    policies.kyverno.io/title: Disallow Host Namespaces
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.2, CIS-5.2.3
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy pattern: =(hostPID): "false", =(hostIPC): "false".
    - expression: >-
        object.spec.?hostPID.orValue(false) == false &&
        object.spec.?hostIPC.orValue(false) == false
      message: >-
        Sharing the host PID or IPC namespace is disallowed
        (CIS 5.2.2 / 5.2.3). Set hostPID and hostIPC to false or remove
        the fields.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-disallow-host-network
  annotations:
    policies.kyverno.io/title: Disallow Host Network
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.4
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy pattern: =(hostNetwork): "false".
    - expression: >-
        object.spec.?hostNetwork.orValue(false) == false
      message: >-
        Sharing the host network namespace is disallowed (CIS 5.2.4). Set
        hostNetwork to false or remove the field.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-disallow-privilege-escalation
  annotations:
    policies.kyverno.io/title: Disallow Privilege Escalation
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.5
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        # \`kubectl debug\` adds an ephemeral container through the subresource.
        resources: ["pods", "pods/ephemeralcontainers"]
  variables:
    - name: allContainers
      expression: >-
        object.spec.containers +
        object.spec.?initContainers.orValue([]) +
        object.spec.?ephemeralContainers.orValue([])
  validations:
    # Legacy pattern: securityContext.allowPrivilegeEscalation: "false" on every
    # container, initContainer and ephemeralContainer. The field must be SET:
    # unset means true to the kubelet.
    - expression: >-
        variables.allContainers.all(c,
          c.?securityContext.?allowPrivilegeEscalation.orValue(true) == false)
      message: >-
        Privilege escalation is disallowed (CIS 5.2.5). Every container
        must set securityContext.allowPrivilegeEscalation to false.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-require-run-as-nonroot
  annotations:
    policies.kyverno.io/title: Require runAsNonRoot
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.6
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy anyPattern: the pod-level securityContext.runAsNonRoot is true, OR
    # every container (spec.containers only) sets it true itself.
    - expression: >-
        object.spec.?securityContext.?runAsNonRoot.orValue(false) == true ||
        object.spec.containers.all(c,
          c.?securityContext.?runAsNonRoot.orValue(false) == true)
      message: >-
        Running as root is disallowed (CIS 5.2.6). Set runAsNonRoot to
        true at the pod level or on every container.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-require-drop-net-raw
  annotations:
    policies.kyverno.io/title: Drop NET_RAW Capability
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.2.7
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy: foreach spec.containers, deny when NET_RAW is not in
    # securityContext.capabilities.drop[] || []. NET_RAW must be named: a drop
    # of ALL alone did not satisfy the legacy rule either.
    - expression: >-
        object.spec.containers.all(c,
          'NET_RAW' in c.?securityContext.?capabilities.?drop.orValue([]))
      message: >-
        Containers must drop the NET_RAW capability (CIS 5.2.7). Add
        NET_RAW to securityContext.capabilities.drop.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-require-seccomp-profile
  annotations:
    policies.kyverno.io/title: Require Seccomp Profile
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.7.2
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy anyPattern: the pod-level seccompProfile.type is
    # "RuntimeDefault | Localhost", OR every container (spec.containers only)
    # sets one of the two itself.
    - expression: >-
        object.spec.?securityContext.?seccompProfile.?type.orValue('') in ['RuntimeDefault', 'Localhost'] ||
        object.spec.containers.all(c,
          c.?securityContext.?seccompProfile.?type.orValue('') in ['RuntimeDefault', 'Localhost'])
      message: >-
        A RuntimeDefault or Localhost seccomp profile is required
        (CIS 5.7.2). Set it at the pod level or on every container.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-require-ro-rootfs
  annotations:
    policies.kyverno.io/title: Require Read-Only Root Filesystem
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.7.3
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    # Legacy pattern: securityContext.readOnlyRootFilesystem: true on every
    # container (spec.containers only).
    - expression: >-
        object.spec.containers.all(c,
          c.?securityContext.?readOnlyRootFilesystem.orValue(false) == true)
      message: >-
        Containers must apply a SecurityContext with a read-only root
        filesystem (CIS 5.7.3). Set readOnlyRootFilesystem to true and
        mount writable paths as emptyDir volumes.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: cis-baseline-disallow-default-namespace
  annotations:
    policies.kyverno.io/title: Disallow Default Namespace
    policies.kyverno.io/category: CIS Kubernetes Benchmark
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod, Workload
    adhar.io/pack: cis-k8s-baseline
    adhar.io/control: CIS-5.7.4
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  # Pods AND their controllers are matched directly, each read at its own
  # metadata.namespace, as the one legacy rule naming all six kinds did. Two
  # resource rules also mean Kyverno generates no pod-controller variants (it
  # only does so for a policy matching Pods alone): a variant would read a
  # namespace off the pod template, which never has one. The controller kinds
  # were named with no API group, so \`apiGroups: ["*"]\`.
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
      - apiGroups: ["*"]
        apiVersions: ["*"]
        operations: ["CREATE", "UPDATE"]
        resources:
          - deployments
          - statefulsets
          - daemonsets
          - jobs
          - cronjobs
  validations:
    # Legacy pattern: metadata.namespace: "!default". An object with no
    # namespace is in \`default\`.
    - expression: >-
        object.metadata.?namespace.orValue('default') != 'default'
      message: >-
        The default namespace must not be used (CIS 5.7.4). Create the
        workload in a purpose-specific namespace.
`
