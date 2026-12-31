import { assertEquals } from 'jsr:@std/assert@1'
import { sortRolesByPrivilege } from './roles.ts'

Deno.test('sortRolesByPrivilege puts the highest role first', () => {
  assertEquals(sortRolesByPrivilege(['viewer', 'platform-admin']), ['platform-admin', 'viewer'])
  assertEquals(sortRolesByPrivilege(['Viewer', 'developer', '/groups/Platform-Admin']), ['/groups/Platform-Admin', 'developer', 'Viewer'])
})

Deno.test('sortRolesByPrivilege keeps unknown roles in order, after the known ones', () => {
  assertEquals(sortRolesByPrivilege(['offline_access', 'viewer', 'uma_authorization', 'admin']), ['admin', 'viewer', 'offline_access', 'uma_authorization'])
  assertEquals(sortRolesByPrivilege([]), [])
})
