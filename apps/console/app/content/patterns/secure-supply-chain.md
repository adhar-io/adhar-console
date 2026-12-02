---
title: Secure software supply chain
category: Delivery
summary: Only signed, scanned images built by your pipeline can run in production.
tools: [Tekton, Harbor, Trivy, Cosign, Kyverno]
order: 40
---

## Why
An attacker who can push an image — or swap a base layer — owns your cluster. The defence is a chain of custody: who built this, from which commit, with which known vulnerabilities, and is it the same bytes now?

## How Adhar does it
- **Build** in Tekton from a Git commit; push to **Harbor**.
- **Scan** with Trivy (Harbor scans on push); results under [Deliver → Scans](/deliver?section=scans).
- **Sign** with Cosign, keyed by the pipeline.
- **Enforce** with a Kyverno `ImageValidatingPolicy`: unsigned images, or images from other registries, are rejected at admission. (Kyverno 1.20 runs only the CEL policy types; a `kyverno.io` ClusterPolicy with `verifyImages` enforces nothing there.)

## Use it
```yaml
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata: { name: require-signed-images }
spec:
  validationActions: [Deny]
  matchConstraints:
    resourceRules:
      - { apiGroups: [""], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [pods] }
  matchConditions:
    - name: prod-namespaces
      expression: request.namespace.endsWith('-prod')
  matchImageReferences: [{ glob: "harbor.example.com/*" }]
  attestors:
    - name: pipeline
      cosign: { key: { data: "<cosign.pub>" } }
  validations:
    - expression: >-
        images.all(c, images[c].all(i, verifyImageSignatures(i, [attestors.pipeline]) > 0))
      message: image is not signed by the pipeline's cosign key
```

## Watch out
- Pin base images by digest and rebuild on a schedule to pick up patches.
- Start policies in `Audit`, fix the reports, then switch to `Enforce`.
- A critical CVE gate that nobody can bypass will be bypassed by disabling it — define an exception process.
