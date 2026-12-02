/**
 * Kyverno policy-pack bundles.
 *
 * Each pack ships as a multi-document YAML of Kyverno 1.20 CEL policies
 * (policies.kyverno.io/v1 ValidatingPolicy / ImageValidatingPolicy) — the
 * artifact an admin downloads and `kubectl apply`s. Never a kyverno.io
 * ClusterPolicy: Kyverno 1.20 deleted that engine, so one would enforce and
 * report nothing (bundles_test.ts refuses it). The `.yaml` files in this
 * directory are authoritative; the `.ts` files mirror them as string constants
 * so the console (a Vite MF remote type-checked with `deno check`) can render
 * and offer them for download without a raw-asset loader. `policy-tests/`
 * holds the Kyverno CLI suite that proves each policy's verdicts.
 */
export { CIS_BASELINE_YAML } from './cis-baseline.ts'
export { SOC2_BASELINE_YAML } from './soc2-baseline.ts'
