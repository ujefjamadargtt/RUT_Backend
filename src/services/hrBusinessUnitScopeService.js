'use strict';

const { Op } = require('sequelize');
const { Company } = require('../models');
const { expandBusinessUnitIdsWithDescendants } = require('./companyAccessControlService');

/**
 * HR Business Unit / Sub-BU assignment rule for Employee create and Employee import.
 *
 * HR (a NULL-rank role) may only create employees inside the Business Units / Sub-BUs HR itself is mapped to:
 *  - exactly ONE assignable BU / Sub-BU  -> it is applied to the new employee automatically (not mandatory
 *    to choose, there is nothing to choose between);
 *  - MORE THAN ONE                       -> HR must say which one(s), otherwise the employee would silently
 *    land in no BU (or in whichever BU happened to be active in the header) and then be invisible to HR.
 *
 * "Assignable" = a leaf of HR's mapped reach: a mapped Parent BU is expanded to its Sub-BUs, and a Parent that
 * has active Sub-BUs is never assignable on its own (the Sub-BU is compulsory - see employeeService.
 * resolveBusinessUnitIds). The Parent is kept alongside a chosen Sub-BU by the callers.
 *
 * Only HR is affected - every other role keeps its existing behaviour.
 */

const HR_ROLE_NAME = 'hr';

/**
 * @param {{ hierarchyRank?: number|null, roleNames?: string[] }} actor
 * @returns {boolean} true when the ACTIVE session role is HR (NULL-rank), not a rank-based admin tier
 */
function isHrActor({ hierarchyRank, roleNames = [] } = {}) {
  if (hierarchyRank != null) return false;
  return roleNames.some((name) => String(name || '').trim().toLowerCase() === HR_ROLE_NAME);
}

/**
 * @param {Array<number|{ id?: number, business_unit_id?: number }>} mappedBusinessUnits - HR's own mapped BUs
 * @returns {Promise<{ leafIds: number[], defaultIds: number[] }>}
 *   leafIds    - every BU / Sub-BU HR may assign on its own
 *   defaultIds - when exactly one leaf exists: that leaf plus its Parent (if any); otherwise []
 */
async function resolveHrAssignableBusinessUnits(mappedBusinessUnits = []) {
  const mappedIds = [...new Set(
    mappedBusinessUnits
      .map((bu) => (bu && typeof bu === 'object' ? bu.business_unit_id || bu.id : bu))
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)
  )];
  if (mappedIds.length === 0) return { leafIds: [], defaultIds: [] };

  const reachIds = await expandBusinessUnitIdsWithDescendants(mappedIds);
  const companies = await Company.findAll({
    where: { id: { [Op.in]: reachIds }, is_deleted: false, status: 'active' },
    attributes: ['id', 'parent_business_unit_id'],
    raw: true,
  });
  const activeIds = new Set(companies.map((company) => company.id));
  const parentsWithActiveChild = new Set(
    companies.filter((company) => company.parent_business_unit_id != null).map((company) => company.parent_business_unit_id)
  );
  const leaves = companies.filter((company) => !parentsWithActiveChild.has(company.id));
  const leafIds = leaves.map((company) => company.id);

  if (leaves.length !== 1) return { leafIds, defaultIds: [] };

  const [leaf] = leaves;
  const defaultIds = [leaf.id];
  if (leaf.parent_business_unit_id != null && !activeIds.has(leaf.parent_business_unit_id)) {
    const parent = await Company.findOne({
      where: { id: leaf.parent_business_unit_id, is_deleted: false },
      attributes: ['id'],
      raw: true,
    });
    if (parent) defaultIds.push(parent.id);
  } else if (leaf.parent_business_unit_id != null) {
    defaultIds.push(leaf.parent_business_unit_id);
  }
  return { leafIds, defaultIds };
}

const HR_BUSINESS_UNIT_REQUIRED_MESSAGE =
  'Business Unit is required. You are mapped to more than one Business Unit / Sub-BU - select the one this employee belongs to.';

module.exports = {
  isHrActor,
  resolveHrAssignableBusinessUnits,
  HR_BUSINESS_UNIT_REQUIRED_MESSAGE,
};
