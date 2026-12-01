'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Role, AuditLog, sequelize } = require('../src/models');
const employeeRepository = require('../src/repositories/employeeRepository');
const employeeRoleRepository = require('../src/repositories/employeeRoleRepository');
const employeeBusinessUnitRepository = require('../src/repositories/employeeBusinessUnitRepository');
const exclusionRepository = require('../src/repositories/employeeBusinessUnitRoleExclusionRepository');
const managerEmployeeMappingRepository = require('../src/repositories/managerEmployeeMappingRepository');
const employeeServicePOMappingService = require('../src/services/employeeServicePOMappingService');
const employeeService = require('../src/services/employeeService');

/**
 * Role change audit: every update() that actually changes the set of roles an Employee holds (for example
 * HR -> Project Manager / Team Lead) writes ONE dedicated ROLE_CHANGE audit entry. DB-free: every repository
 * and AuditLog.create is stubbed.
 */

const ROLES = {
  15: { id: 15, role_name: 'HR', status: 'active', hierarchy_rank: null },
  12: { id: 12, role_name: 'Project Manager', status: 'active', hierarchy_rank: 6 },
  5: { id: 5, role_name: 'Team Lead', status: 'active', hierarchy_rank: 7 },
};

const ORIGINAL = {
  roleFindOne: Role.findOne,
  auditCreate: AuditLog.create,
  transaction: sequelize.transaction,
  findByIdWithEmail: employeeRepository.findByIdWithEmail,
  update: employeeRepository.update,
  employeeScope: employeeRepository.employeeScope,
  findByIds: employeeRepository.findByIds,
  findRolesByEmployeeId: employeeRoleRepository.findRolesByEmployeeId,
  findRolesByEmployeeIds: employeeRoleRepository.findRolesByEmployeeIds,
  replaceRoles: employeeRoleRepository.replaceForEmployee,
  findBusByIds: employeeBusinessUnitRepository.findBusinessUnitsByEmployeeIds,
  exclusionsFind: exclusionRepository.findByEmployeeIds,
  mappingsFind: managerEmployeeMappingRepository.findByEmployeeIds,
  clearPm: employeeServicePOMappingService.clearProjectManagerAssignmentsForEmployee,
};

function restore() {
  Role.findOne = ORIGINAL.roleFindOne;
  AuditLog.create = ORIGINAL.auditCreate;
  sequelize.transaction = ORIGINAL.transaction;
  employeeRepository.findByIdWithEmail = ORIGINAL.findByIdWithEmail;
  employeeRepository.update = ORIGINAL.update;
  employeeRepository.employeeScope = ORIGINAL.employeeScope;
  employeeRepository.findByIds = ORIGINAL.findByIds;
  employeeRoleRepository.findRolesByEmployeeId = ORIGINAL.findRolesByEmployeeId;
  employeeRoleRepository.findRolesByEmployeeIds = ORIGINAL.findRolesByEmployeeIds;
  employeeRoleRepository.replaceForEmployee = ORIGINAL.replaceRoles;
  employeeBusinessUnitRepository.findBusinessUnitsByEmployeeIds = ORIGINAL.findBusByIds;
  exclusionRepository.findByEmployeeIds = ORIGINAL.exclusionsFind;
  managerEmployeeMappingRepository.findByEmployeeIds = ORIGINAL.mappingsFind;
  employeeServicePOMappingService.clearProjectManagerAssignmentsForEmployee = ORIGINAL.clearPm;
}

async function runUpdate({ rolesBefore, submittedRoleIds, actorId = 99, targetId = 61, actor = { hierarchyRank: 4, roleNames: ['BU Admin'] } }) {
  const audits = [];
  Role.findOne = async ({ where }) => ROLES[where.id] || null;
  AuditLog.create = async (row) => { audits.push(row); return row; };
  sequelize.transaction = async (fn) => fn({ __fakeTransaction: true });
  employeeRepository.employeeScope = async () => ({});
  employeeRepository.findByIdWithEmail = async (id) => ({
    id, employee_code: 'EMP61', full_name: 'Test Person', company_id: null, is_deleted: false, toJSON() { return this; },
  });
  employeeRepository.update = async (id, payload) => ({ id, ...payload, toJSON() { return this; } });
  employeeRepository.findByIds = async () => [];
  employeeRoleRepository.findRolesByEmployeeId = async () => rolesBefore;
  employeeRoleRepository.findRolesByEmployeeIds = async () => [];
  employeeRoleRepository.replaceForEmployee = async () => {};
  employeeBusinessUnitRepository.findBusinessUnitsByEmployeeIds = async () => [];
  exclusionRepository.findByEmployeeIds = async () => [];
  managerEmployeeMappingRepository.findByEmployeeIds = async () => [];
  employeeServicePOMappingService.clearProjectManagerAssignmentsForEmployee = async () => {};
  try {
    await employeeService.update(
      targetId, { role_ids: submittedRoleIds }, actorId, '127.0.0.1',
      { userId: actorId, employeeId: actorId, companyId: 10, ...actor, employeeBusinessUnits: [10] }
    );
  } finally {
    restore();
  }
  return audits;
}

test('HR -> Project Manager writes one ROLE_CHANGE audit entry with before/after roles and what was added/removed', async () => {
  const audits = await runUpdate({ rolesBefore: [{ id: 15, role_name: 'HR' }], submittedRoleIds: [12] });
  const roleAudits = audits.filter((row) => row.action === 'ROLE_CHANGE');
  assert.equal(roleAudits.length, 1);
  const [entry] = roleAudits;
  assert.equal(entry.entity_type, 'employees');
  assert.equal(entry.entity_id, 61);
  assert.equal(entry.user_id, 99);
  assert.deepEqual(entry.old_values.roles, ['HR']);
  assert.deepEqual(entry.new_values.roles, ['Project Manager']);
  assert.deepEqual(entry.new_values.roles_added, ['Project Manager']);
  assert.deepEqual(entry.new_values.roles_removed, ['HR']);
  assert.equal(entry.new_values.full_name, 'Test Person');
  assert.equal(entry.new_values.changed_by_self, false);
});

test('adding a second role (HR -> HR + Team Lead) is logged as added only', async () => {
  const audits = await runUpdate({ rolesBefore: [{ id: 15, role_name: 'HR' }], submittedRoleIds: [15, 5] });
  const entry = audits.find((row) => row.action === 'ROLE_CHANGE');
  assert.ok(entry);
  assert.deepEqual(entry.new_values.roles_added, ['Team Lead']);
  assert.deepEqual(entry.new_values.roles_removed, []);
});

test('a role change made on the actor\'s own record is flagged changed_by_self', async () => {
  const audits = await runUpdate({
    rolesBefore: [{ id: 15, role_name: 'HR' }], submittedRoleIds: [12], actorId: 61, targetId: 61,
    actor: { hierarchyRank: null, roleNames: ['HR'] },
  });
  const entry = audits.find((row) => row.action === 'ROLE_CHANGE');
  assert.equal(entry.new_values.changed_by_self, true);
});

test('re-saving the SAME roles writes no ROLE_CHANGE entry', async () => {
  const audits = await runUpdate({ rolesBefore: [{ id: 15, role_name: 'HR' }], submittedRoleIds: [15] });
  assert.equal(audits.filter((row) => row.action === 'ROLE_CHANGE').length, 0);
});
