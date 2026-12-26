import { k8s } from '@adhar/api-clients'
import { CONTROL_PLANE_NAMESPACE } from './catalog-custom-apps.ts'

/**
 * The control plane's Repository requests (`adhar repo create`, or composed by
 * an Application): one per repository, in `adhar-system`, each naming the
 * organisation, team and project it was asked for.
 *
 * The catalog reads them so a repository requested for a project is that
 * project's from the start — before its first push brings a catalog-info.yaml
 * and before an Application is built from it. Without them every freshly
 * requested repository was reported as belonging to no team (2026-12-26).
 */
export const REPOSITORY_GVR = {
  group: 'platform.adhar.io',
  version: 'v1alpha1',
  resource: 'repositories',
} as const

const kube = k8s.K8sClient.auto()

export const repositoryRequestsQuery = {
  queryKey: ['catalog', 'live', 'repository-requests'] as const,
  queryFn: () => kube.listGeneric(undefined, { ...REPOSITORY_GVR, namespaced: true }, CONTROL_PLANE_NAMESPACE),
}
