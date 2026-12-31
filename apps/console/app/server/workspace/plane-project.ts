import { type PlaneApi, PlaneError } from '../support/plane.ts'

/**
 * A platform project is also a project in its organisation's Plane workspace.
 *
 * The platform makes it: `plane-project-access` (the plane package) goes through
 * every Project object every five minutes, whoever created it. This is the same
 * step taken at once for a project created HERE, so it is in Plane when the person
 * who made it opens Define. The two meet on `external_id` (the Project object's
 * name), so whichever comes second finds the project and makes no other.
 *
 * Best effort by design. A workspace that does not exist yet, a name Plane already
 * has, Plane being down: each is left to that run, which knows how to take over a
 * project made by hand or pick another name.
 */
export interface PlaneProjectInput {
  /** The Project object's name, `<org>-<project>`. */
  xrName: string
  name: string
  description?: string
}

/** Plane refuses a project name holding any of these, a hyphen included. */
export const planeName = (name: string): string =>
  name.replace(/[&+,:;$^}{*=?@#|'<>.()%!-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 255)

const stem = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5)

export async function createPlaneProject(api: PlaneApi | null, p: PlaneProjectInput): Promise<'created' | 'left to the platform'> {
  if (!api) return 'left to the platform'
  const name = planeName(p.name) || planeName(p.xrName)
  try {
    await api.createProject({
      name,
      identifier: stem(name) || stem(p.xrName),
      description: p.description ?? '',
      external_source: 'adhar',
      external_id: p.xrName,
      cycle_view: true,
      module_view: true,
      issue_views_view: true,
      page_view: true,
      // The one feature Plane creates off: without it Define's Intake page says "off".
      intake_view: true,
    })
    return 'created'
  } catch (e) {
    // 403 and 404: the organisation's workspace is minutes away. 409: the name or the key is taken.
    if (!(e instanceof PlaneError && [403, 404, 409].includes(e.status))) {
      console.warn(`[plane] project ${p.xrName}: ${e instanceof Error ? e.message : e}`)
    }
    return 'left to the platform'
  }
}
