import { parse, splitStream, toJS } from './doc.ts'
import type { CatalogueStep } from './kinds.ts'
import { catalogueSteps } from './kinds.ts'

/** Test support (never imported by the app): corpus files and the catalogue the platform ships. */

const here = new URL('./corpus/', import.meta.url)

export function corpusText(rel: string): string {
  return Deno.readTextFileSync(new URL(rel, here))
}

/** The step libraries in `corpus/platform/`, as the cluster would list them. */
export function platformCatalogue(): CatalogueStep[] {
  const cwts: unknown[] = []
  for (const f of ['platform/adhar-steps.yaml', 'platform/adhar-batch-steps.yaml', 'platform/adhar-gameday-steps.yaml']) {
    for (const part of splitStream(corpusText(f))) {
      const js = toJS(parse(part)) as { kind?: string } | null
      if (js?.kind === 'ClusterWorkflowTemplate') cwts.push(js)
    }
  }
  return catalogueSteps(cwts)
}

/** 20 layers × 10 tasks; each task after the first layer depends on two in the layer before. */
export function syntheticDag(layers = 20, width = 10): string {
  const tasks: string[] = []
  for (let l = 0; l < layers; l++) {
    for (let i = 0; i < width; i++) {
      const name = `t${l}-${i}`.replace(/^t/, 'task-')
      const deps = l === 0 ? '' : `\n            depends: "task-${l - 1}-${i} && task-${l - 1}-${(i + 1) % width}"`
      tasks.push(`          - name: ${name}${deps}\n            template: step`)
    }
  }
  return `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: big
spec:
  entrypoint: main
  activeDeadlineSeconds: 3600
  templates:
    - name: main
      dag:
        tasks:
${tasks.join('\n')}
    - name: step
      container:
        image: docker.io/library/busybox:1.37
        command: [sh, -c]
        args: ["true"]
        resources:
          requests: {cpu: 10m, memory: 16Mi}
          limits: {cpu: 50m, memory: 32Mi}
`
}
