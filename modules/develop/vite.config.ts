import { defineRemoteConfig } from '@adhar/build-config/remote'

export default defineRemoteConfig({
  name: 'develop',
  port: 5103,
  moduleDir: import.meta.dirname!,
  exposes: {
    './Home': './src/home.tsx',
    './RepoList': './src/views/repo-list.tsx',
    './PullRequestList': './src/views/pr-list.tsx',
    // Rendered under Deliver (/deliver?section=performance); see src/performance-entry.tsx.
    './Performance': './src/performance-entry.tsx',
    // Rendered as the batch tabs of Platform → Batch & Workflows; see src/batch-entry.tsx.
    './Batch': './src/batch-entry.tsx',
    // Rendered as Platform → Batch & Workflows → Workflows → Workers; see src/durable-workers-entry.tsx.
    './DurableWorkers': './src/durable-workers-entry.tsx',
  },
})
