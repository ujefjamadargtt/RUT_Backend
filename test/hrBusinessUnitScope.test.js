'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Company } = require('../src/models');
const companyRepository = require('../src/repositories/companyRepository');
const hrScope = require('../src/services/hrBusinessUnitScopeService');
const employeeService = require('../src/services/employeeService');

/**
 * HR Business Unit / Sub-BU rule for Employee create (and import, which shares the same helper):
 * exactly one assignable BU / Sub-BU -> applied automatically; more than one -> HR must choose.
 * DB-free: Company / companyRepository are stubbed.
 */

const ORIGINAL = { findAll: Company.findAll, findOne: Company.findOne, findChildIds: companyRepository.findChildIds };

function restore() {
  Company.findAll = ORIGINAL.findAll;
  Company.findOne = ORIGINAL.findOne;
  companyRepository.findChildIds = ORIGINAL.findChildIds;
}

// tree: Parent 10 -> Sub 11, Sub 12;  standalone BU 20;  Parent 30 -> Sub 31
const COMPANIES = [
  { id: 10, parent_business_unit_id: null },
  { id: 11, parent_business_unit_id: 10 },
  { id: 12, parent_business_unit_id: 10 },
  { id: 20, parent_business_unit_id: null },
  { id: 30, parent_business_unit_id: null },
  { id: 31, parent_business_unit_id: 30 },
];

function stubTree() {
  companyRepository.findChildIds = async (ids) => COMPANIES.filter((c) => ids.includes(c.parent_business_unit_id)).map((c) => c.id);
  Company.findAll = async ({ where }) => {
    const wanted = where.id[Object.getOwnPropertySymbols(where.id)[0]];
    return COMPANIES.filter((c) => wanted.includes(c.id));
  };
  Company.findOne = async ({ where }) => COMPANIES.find((c) => c.id === where.id) || null;
}

test('isHrActor is true only for the NULL-rank HR role', () => {
  assert.equal(hrScope.isHrActor({ hierarchyRank: null, roleNames: ['HR'] }), true);
  assert.equal(hrScope.isHrActor({ hierarchyRank: null, roleNames: [' hr '] }), true);
  assert.equal(hrScope.isHrActor({ hierarchyRank: 4, roleNames: ['BU Admin'] }), false);
  assert.equal(hrScope.isHrActor({ hierarchyRank: 4, roleNames: ['HR'] }), false);
  assert.equal(hrScope.isHrActor({ hierarchyRank: null, roleNames: ['Project Manager'] }), false);
  assert.equal(hrScope.isHrActor({}), false);
});

test('a single mapped BU without Sub-BUs is the one default', async () => {
  stubTree();
  try {
    assert.deepEqual(await hrScope.resolveHrAssignableBusinessUnits([20]), { leafIds: [20], defaultIds: [20] });
  } finally { restore(); }
});

test('a single mapped Sub-BU is the one default and its Parent is kept alongside', async () => {
  stubTree();
  try {
    assert.deepEqual(await hrScope.resolveHrAssignableBusinessUnits([11]), { leafIds: [11], defaultIds: [11, 10] });
  } finally { restore(); }
});

test('a mapped Parent with a single Sub-BU resolves to that Sub-BU (the Parent is never assignable alone)', async () => {
  stubTree();
  try {
    assert.deepEqual(await hrScope.resolveHrAssignableBusinessUnits([30]), { leafIds: [31], defaultIds: [31, 30] });
  } finally { restore(); }
});

test('several BUs / Sub-BUs -> no default, HR must choose', async () => {
  stubTree();
  try {
    assert.deepEqual((await hrScope.resolveHrAssignableBusinessUnits([10])).defaultIds, []);
    assert.deepEqual((await hrScope.resolveHrAssignableBusinessUnits([10])).leafIds.sort(), [11, 12]);
    assert.deepEqual((await hrScope.resolveHrAssignableBusinessUnits([20, 11])).leafIds.sort(), [11, 20]);
    // mapping rows may arrive as objects (req.employeeBusinessUnits)
    assert.deepEqual((await hrScope.resolveHrAssignableBusinessUnits([{ id: 20 }, { business_unit_id: 11 }])).leafIds.sort(), [11, 20]);
  } finally { restore(); }
});

test('no mapped BU -> nothing assignable, nothing defaulted', async () => {
  stubTree();
  try {
    assert.deepEqual(await hrScope.resolveHrAssignableBusinessUnits([]), { leafIds: [], defaultIds: [] });
  } finally { restore(); }
});

test('create(): HR mapped to several BUs / Sub-BUs must choose one (400, code HR_BUSINESS_UNIT_REQUIRED)', async () => {
  stubTree();
  try {
    const authContext = { userId: 5, employeeId: 5, companyId: 20, hierarchyRank: null, roleNames: ['HR'], employeeBusinessUnits: [20, 10] };
    await assert.rejects(
      () => employeeService.create({ email: 'a@b.c', employee_code: 'X1', full_name: 'X' }, 5, null, authContext),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, 'HR_BUSINESS_UNIT_REQUIRED');
        return true;
      }
    );
  } finally { restore(); }
});
