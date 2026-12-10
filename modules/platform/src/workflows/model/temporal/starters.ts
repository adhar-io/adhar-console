import type { Starter } from '../starters.ts'

/**
 * Durable starters (design 0029 §8.4): whole DurableWorkflows a new draft can
 * begin from, written as a person would write them. `starters_test.ts` holds
 * each to the same bar as Argo's: it parses, it is drawn editable, and the
 * durable validator finds nothing wrong with it.
 */

const RESOURCES = `resources:
          requests: {cpu: 100m, memory: 128Mi}
          limits: {cpu: 500m, memory: 256Mi}`

export const DURABLE_STARTERS: readonly Starter[] = [
  {
    id: 'durable-blank',
    title: 'Blank durable workflow',
    description: 'One step, run by the durable engine: retried, resumable, and kept for months.',
    kind: 'DurableWorkflow',
    yaml: `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata:
  name: new-durable-workflow
spec:
  contract: 1
  entrypoint: main
  defaults:
    timeout: 24h
  templates:
    - name: main
      dag:
        tasks:
          - name: hello
            template: hello
    - name: hello
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["echo hello"]
        ${RESOURCES}
`,
  },
  {
    id: 'durable-approved-change',
    title: 'Approved change with rollback',
    description: 'Ask for approval, make the change, verify it; undo the change if verification fails.',
    kind: 'DurableWorkflow',
    yaml: `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata:
  name: approved-change
spec:
  contract: 1
  entrypoint: main
  arguments:
    parameters:
      - name: target
        value: staging
  defaults:
    timeout: 72h
    retryStrategy:
      limit: 2
  templates:
    - name: main
      dag:
        tasks:
          - name: approve
            templateRef: {name: adhar-steps, template: approval, clusterScope: true}
            arguments:
              parameters:
                - name: question
                  value: Apply the change to {{workflow.parameters.target}}?
                - name: approvers
                  value: platform-admin
                - name: timeout
                  value: 24h
          - name: apply
            depends: approve
            when: "tasks['approve'].outputs.parameters.decision == 'approve'"
            template: apply
            compensate: {template: revert}
          - name: verify
            depends: apply
            template: verify
    - name: apply
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["echo applying"]
        ${RESOURCES}
    - name: verify
      http:
        url: https://example.com/healthz
        method: GET
        timeoutSeconds: 30
        successCondition: response.statusCode == 200
    - name: revert
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["echo reverting"]
        ${RESOURCES}
`,
  },
  {
    id: 'durable-wait-for-signal',
    title: 'Wait for an outside event',
    description: 'Start, wait (up to a week) for a signal from another system, then finish.',
    kind: 'DurableWorkflow',
    yaml: `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata:
  name: wait-for-event
spec:
  contract: 1
  entrypoint: main
  signals:
    - name: ready
  templates:
    - name: main
      dag:
        tasks:
          - name: start
            template: start
          - name: wait-for-ready
            depends: start
            template: wait-for-ready
          - name: finish
            depends: wait-for-ready
            template: finish
    - name: start
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["echo started"]
        ${RESOURCES}
    - name: wait-for-ready
      signal:
        name: ready
        timeout: 168h
    - name: finish
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["echo finished"]
        ${RESOURCES}
`,
  },
]

export function durableStarters(): Starter[] {
  return [...DURABLE_STARTERS]
}
