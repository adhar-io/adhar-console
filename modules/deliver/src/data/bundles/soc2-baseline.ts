/**
 * GENERATED MIRROR of ./soc2-baseline.yaml — the kubectl-apply artifact is the
 * .yaml file; this constant exists because the Vite MF remote (and
 * `deno check`) cannot import raw .yaml modules. Keep both in sync
 * (bundles_test.ts fails when they differ).
 */
export const SOC2_BASELINE_YAML = `# ──────────────────────────────────────────────────────────────────────────
# Adhar policy pack: soc2-baseline
# SOC 2 Trust Services Criteria (2017, rev. 2022) — platform baseline
#
# Maps common Kyverno guardrails onto the Common Criteria (CC-series) and
# Availability criteria so PolicyReport findings can be rolled up as
# audit evidence per criterion.
#
# Kyverno 1.20 CEL policies (policies.kyverno.io/v1 ValidatingPolicy and
# ImageValidatingPolicy). Kyverno 1.20 deleted the legacy kyverno.io engine:
# a kyverno.io ClusterPolicy is inert there, so this pack ships only the CEL
# types Kyverno enforces.
#
# Audit-first: every policy ships with validationActions: [Audit] and
# failurePolicy: Ignore, so adopting the pack never blocks admission. Review
# the findings in the Deliver → Policy dashboard, then promote individual
# policies to Enforce (validationActions: [Deny]) from there.
#
# Apply:   kubectl apply -f soc2-baseline.yaml
# Remove:  kubectl delete -f soc2-baseline.yaml
#
# Every policy name carries the \`soc2-baseline-\` prefix: the platform ships CEL
# policies of its own called restrict-image-registries, verify-image-signatures
# and disallow-latest-tag, and a policy of the same name and kind would
# overwrite them. The CIS pack's runAsNonRoot policy is a separate object.
#
# Upgrading from the legacy pack: the old kyverno.io ClusterPolicies enforce
# and report nothing on Kyverno 1.20. Remove them with
#   kubectl delete clusterpolicy require-run-as-nonroot require-tenant-label \\
#     restrict-nodeport restrict-image-registries verify-image-signatures \\
#     require-pod-probes disallow-latest-tag require-pod-resources \\
#     --ignore-not-found
#
# How the legacy rules carry over:
#   * a policy that matches only Pods is still applied to their controllers:
#     Kyverno generates the Deployment, StatefulSet, DaemonSet, ReplicaSet, Job
#     and CronJob variants itself (\`object.spec\` becomes the pod template's
#     spec), as the legacy autogen did;
#   * a kind the legacy rule named with no API group (Deployment, ...) matched
#     every group's: \`apiGroups: ["*"]\` keeps that reach;
#   * in a pattern, \`=(key)\` meant "if present", a bare key "must be present",
#     a list pattern "every element", and a \`*\` wildcard any run of characters
#     (\`/\` included); each expression below names the pattern it replaces;
#   * a CEL policy reports one result per policy and resource, not per rule.
#
# NOTE: mirrored as a string constant in ./soc2-baseline.ts for the console
# UI (Vite MF remote cannot import .yaml). Keep both files in sync
# (bundles_test.ts fails when they differ).
# ──────────────────────────────────────────────────────────────────────────
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-require-run-as-nonroot
  annotations:
    policies.kyverno.io/title: Require runAsNonRoot
    policies.kyverno.io/category: SOC 2 — Logical Access
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC6.1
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
        Workloads must not execute as root (SOC 2 CC6.1 — least-privilege
        logical access). Set runAsNonRoot to true at the pod level or on
        every container.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-require-tenant-label
  annotations:
    policies.kyverno.io/title: Require Tenant Ownership Label
    policies.kyverno.io/category: SOC 2 — Ownership & Accountability
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Workload
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC6.3
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: true
  matchConstraints:
    resourceRules:
      - apiGroups: ["*"]
        apiVersions: ["*"]
        operations: ["CREATE", "UPDATE"]
        resources:
          - deployments
          - statefulsets
          - daemonsets
  validations:
    # Legacy pattern: metadata.labels: { adhar.io/tenant: "?*" } (present and
    # at least one character).
    - expression: >-
        object.metadata.?labels[?'adhar.io/tenant'].orValue('') != ''
      message: >-
        Every workload must declare its owning tenant via the
        adhar.io/tenant label (SOC 2 CC6.3 — roles and responsibilities
        for access are assigned and reviewable).
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-restrict-nodeport
  annotations:
    policies.kyverno.io/title: Restrict NodePort Services
    policies.kyverno.io/category: SOC 2 — Network Boundary
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Service
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC6.6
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
        resources: ["services"]
  validations:
    # Legacy pattern: spec: { =(type): "!NodePort" }.
    - expression: >-
        object.spec.?type.orValue('') != 'NodePort'
      message: >-
        NodePort services bypass the managed ingress boundary
        (SOC 2 CC6.6 — protection against external access outside system
        boundaries). Use a ClusterIP service behind the ingress instead.
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-restrict-image-registries
  annotations:
    policies.kyverno.io/title: Restrict Image Registries
    policies.kyverno.io/category: SOC 2 — Supply Chain
    policies.kyverno.io/severity: high
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC6.7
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
    # Legacy pattern: image: "harbor.adhar.local/* | registry.k8s.io/*" on every
    # container, initContainer and ephemeralContainer. A trailing \`*\` is a
    # prefix match. Replace the two registries with your own before relying on
    # the findings.
    - expression: >-
        variables.allContainers.all(c,
          c.image.startsWith('harbor.adhar.local/') ||
          c.image.startsWith('registry.k8s.io/'))
      message: >-
        Images may only be pulled from the trusted registries
        harbor.adhar.local or registry.k8s.io (SOC 2 CC6.7 — restrict
        the movement of software into the system).
---
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata:
  name: soc2-baseline-verify-image-signatures
  annotations:
    policies.kyverno.io/title: Verify Image Signatures
    policies.kyverno.io/category: SOC 2 — Supply Chain
    policies.kyverno.io/severity: critical
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC6.8
spec:
  validationActions: [Audit]
  failurePolicy: Ignore
  evaluation:
    background:
      enabled: false
  webhookConfiguration:
    timeoutSeconds: 30
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        # \`kubectl debug\` adds an ephemeral container through the subresource.
        resources: ["pods", "pods/ephemeralcontainers"]
  # An UPDATE that leaves every image as it was is not verified again, as the
  # legacy verifyImages rule skipped an image it had already verified.
  matchConditions:
    - name: images-changed-or-created
      expression: >-
        request.operation != "UPDATE" ||
        object.spec.containers.map(c, c.image) != oldObject.spec.containers.map(c, c.image) ||
        object.spec.?initContainers.orValue([]).map(c, c.image) !=
          oldObject.spec.?initContainers.orValue([]).map(c, c.image) ||
        object.spec.?ephemeralContainers.orValue([]).map(c, c.image) !=
          oldObject.spec.?ephemeralContainers.orValue([]).map(c, c.image)
  # Only these images are verified; every other image in the Pod is left alone,
  # as with the legacy imageReferences.
  matchImageReferences:
    - glob: "harbor.adhar.local/*"
  attestors:
    # Cosign public key distributed as a Secret (key \`cosign.pub\`); replace
    # with your organisation's signing root before applying. The k8s:// key
    # reference is the one the legacy \`keys.secret\` attestor resolved to:
    # Kyverno reads the Secret with its own ServiceAccount, so its admission
    # controller needs \`get\` on that Secret (on Adhar, Kyverno runs in
    # adhar-system and the platform signing key is adhar-system/cosign-key).
    - name: signingKey
      cosign:
        key:
          kms: "k8s://kyverno/adhar-cosign-public-key"
  validationConfigurations:
    required: true
    # Kyverno refuses mutateDigest at Audit, and refused the legacy policy for
    # exactly that (it defaulted to true). verifyDigest keeps the legacy
    # default: an image referenced by tag is reported.
    mutateDigest: false
    verifyDigest: true
  validations:
    # Legacy attestors: count 1 over the one key entry.
    - expression: >-
        images.all(category, images[category].all(image,
          verifyImageSignatures(image, [attestors.signingKey]) > 0))
      message: >-
        Image signature verification failed: images from harbor.adhar.local
        must carry a cosign signature from the platform signing root
        (SOC 2 CC6.8 — prevent and detect unauthorized software).
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-require-pod-probes
  annotations:
    policies.kyverno.io/title: Require Liveness and Readiness Probes
    policies.kyverno.io/category: SOC 2 — Monitoring
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC7.1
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
    # Legacy pattern: livenessProbe.periodSeconds: ">0" and
    # readinessProbe.periodSeconds: ">0" on every container (spec.containers
    # only). The API server defaults periodSeconds to 10 on a probe.
    - expression: >-
        object.spec.containers.all(c,
          c.?livenessProbe.?periodSeconds.orValue(0) > 0 &&
          c.?readinessProbe.?periodSeconds.orValue(0) > 0)
      message: >-
        Liveness and readiness probes are required (SOC 2 CC7.1 —
        monitoring to detect anomalies and component failures).
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-disallow-latest-tag
  annotations:
    policies.kyverno.io/title: Disallow Latest Tag
    policies.kyverno.io/category: SOC 2 — Change Management
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-CC8.1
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
    # Legacy rule require-image-tag: image: "*:*" on every container.
    - expression: >-
        object.spec.containers.all(c, c.image.contains(':'))
      message: >-
        An explicit image tag is required (SOC 2 CC8.1 — changes are
        authorized and traceable to a specific version).
    # Legacy rule validate-image-tag: image: "!*:latest" on every container.
    - expression: >-
        object.spec.containers.all(c, !c.image.endsWith(':latest'))
      message: >-
        The mutable tag "latest" is not allowed (SOC 2 CC8.1 — changes
        are authorized and traceable to a specific version).
---
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: soc2-baseline-require-pod-resources
  annotations:
    policies.kyverno.io/title: Require Pod Requests and Limits
    policies.kyverno.io/category: SOC 2 — Availability
    policies.kyverno.io/severity: medium
    policies.kyverno.io/subject: Pod
    adhar.io/pack: soc2-baseline
    adhar.io/control: SOC2-A1.1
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
    # Legacy pattern: resources.{requests,limits}.{memory,cpu}: "?*" on every
    # container (spec.containers only). A quantity may be written as a number,
    # hence string().
    - expression: >-
        object.spec.containers.all(c,
          string(c.?resources.?requests[?'memory'].orValue('')) != '' &&
          string(c.?resources.?requests[?'cpu'].orValue('')) != '' &&
          string(c.?resources.?limits[?'memory'].orValue('')) != '' &&
          string(c.?resources.?limits[?'cpu'].orValue('')) != '')
      message: >-
        CPU and memory requests and limits are required (SOC 2 A1.1 —
        capacity is managed to meet availability commitments).
`
