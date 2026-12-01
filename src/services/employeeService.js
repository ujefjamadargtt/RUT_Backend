'use strict';

const { Op } = require('sequelize');
const { sequelize, Role, Company } = require('../models');
const employeeRepository = require('../repositories/employeeRepository');
const employeeRoleRepository = require('../repositories/employeeRoleRepository');
const employeeBusinessUnitRepository = require('../repositories/employeeBusinessUnitRepository');
const employeeBusinessUnitRoleExclusionRepository = require('../repositories/employeeBusinessUnitRoleExclusionRepository');
const companyRepository = require('../repositories/companyRepository');
const managerEmployeeMappingRepository = require('../repositories/managerEmployeeMappingRepository');
const employeeServicePOMappingService = require('./employeeServicePOMappingService');
const servicePORepository = require('../repositories/servicePORepository');
const roleHierarchyService = require('./roleHierarchyService');
const employeeAccessControlService = require('./employeeAccessControlService');
const companyAccessControlService = require('./companyAccessControlService');
const hrBusinessUnitScopeService = require('./hrBusinessUnitScopeService');
const { createAuditLog } = require('../middlewares/auditLog');
const { getPaginationParams, getPaginationMeta } = require('../utils/pagination');
const { generateTemporaryPassword } = require('../utils/password');
const { parseIdList } = require('../utils/idListParser');
const logger = require('../utils/logger');

/**
 * Employee Service
 *
 * Employee is the sole login identity now (Employee-as-Identity redesign,
 * database/migrations/20260864-20260880) — email/password live natively
 * on `employees`, roles are many-to-many (employee_roles, no primary/
 * additional split), and Business Unit membership is many-to-many
 * (employee_business_units) rather than a single company_id. HR may also
 * assign a Primary Manager (and optional Secondary) in the same
 * transaction — both optional, so an Employee can be left unmapped and
 * assigned a manager later via update().
 */

// Primary/Secondary Manager must hold this role DIRECTLY. Deliberately not
// capability-based: Project Manager inherits Team Lead (see
// config/roleHierarchy.js), so a manager.view_mapped_employees check would
// also admit PM / Project Admin / BU Admin — who route approvals via
// Service PO (delivery_head_employee_id), not this mapping.
const TEAM_LEAD_ROLE_NAME = 'Team Lead';

async function resolveTeamLeadRoleId() {
  const role = await Role.findOne({
    where: { role_name: TEAM_LEAD_ROLE_NAME, is_deleted: false },
    attributes: ['id'],
  });
  if (!role) {
    const err = new Error(`The "${TEAM_LEAD_ROLE_NAME}" role is not seeded.`);
    err.statusCode = 500;
    throw err;
  }
  return role.id;
}

function notFoundError(message) {
  const err = new Error(message);
  err.statusCode = 404;
  return err;
}

function conflictError(message) {
  const err = new Error(message);
  err.statusCode = 409;
  return err;
}

function badRequestError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function forbiddenError(message) {
  const err = new Error(message);
  err.statusCode = 403;
  return err;
}

/**
 * Confirm a candidate manager: exists, active, same company as the
 * Employee, and holds the Team Lead role directly (see TEAM_LEAD_ROLE_NAME
 * — Project Manager and above are NOT eligible even though they inherit
 * Team Lead's capabilities). Reused by both create() and update() rather
 * than duplicating the check.
 *
 * @param {number} managerEmployeeId
 * @param {number} companyId
 * @param {string} label - 'Primary Manager' | 'Secondary Manager', for error messages
 * @returns {Promise<Employee>}
 */
async function assertValidManager(managerEmployeeId, companyId, label) {
  const manager = await employeeRepository.findById(managerEmployeeId, companyId);
  if (!manager) {
    throw notFoundError(`${label} not found in this company.`);
  }
  if (manager.status !== 'active') {
    throw badRequestError(`${label} is not an active account.`);
  }

  const [roleIds, teamLeadRoleId] = await Promise.all([
    employeeRoleRepository.findIdsByEmployeeId(managerEmployeeId),
    resolveTeamLeadRoleId(),
  ]);
  if (roleIds.length === 0) {
    throw badRequestError(`${label} has no role assigned.`);
  }
  if (!roleIds.includes(teamLeadRoleId)) {
    throw badRequestError(`${label} must hold the ${TEAM_LEAD_ROLE_NAME} role.`);
  }

  return manager;
}

/**
 * Upsert the PRIMARY (and optional SECONDARY) manager_employee_mappings row
 * for an Employee, inside the given transaction. Used by both create() and
 * update()'s manager-reassignment path.
 */
async function upsertManagerMapping(employeeId, mappingType, managerEmployeeId, companyId, actorId, transaction) {
  const existing = await managerEmployeeMappingRepository.findByEmployeeAndType(employeeId, mappingType);

  if (existing && existing.manager_employee_id === managerEmployeeId) {
    return existing; // already correct, no-op
  }
  if (existing) {
    await existing.destroy({ transaction });
  }

  return managerEmployeeMappingRepository.create({
    company_id: companyId,
    manager_employee_id: managerEmployeeId,
    employee_id: employeeId,
    mapping_type: mappingType,
    status: 'active',
    created_by: actorId,
    updated_by: actorId,
  }, { transaction });
}

/**
 * Attach each employee's Primary/Secondary Manager id AND display name —
 * batched: one query for every mapping row across all given employees, one
 * query for every distinct manager Employee, rather than N+1 lookups per
 * employee.
 *
 * @param {object[]} employees - plain objects, each with an `id`
 * @returns {Promise<object[]>}
 */
async function attachManagers(employees) {
  if (employees.length === 0) return employees;

  const employeeIds = employees.map((employee) => employee.id);
  const mappings = await managerEmployeeMappingRepository.findByEmployeeIds(employeeIds);

  const managerEmployeeIds = [...new Set(mappings.map((mapping) => mapping.manager_employee_id))];
  const managers = await employeeRepository.findByIds(managerEmployeeIds);
  const managerById = new Map(managers.map((manager) => [manager.id, { id: manager.id, name: manager.full_name }]));

  const mappingsByEmployee = new Map();
  mappings.forEach((mapping) => {
    if (!mappingsByEmployee.has(mapping.employee_id)) {
      mappingsByEmployee.set(mapping.employee_id, {});
    }
    mappingsByEmployee.get(mapping.employee_id)[mapping.mapping_type] = mapping.manager_employee_id;
  });

  return employees.map((employee) => {
    const slots = mappingsByEmployee.get(employee.id) || {};
    const primary = slots.PRIMARY ? managerById.get(slots.PRIMARY) : null;
    const secondary = slots.SECONDARY ? managerById.get(slots.SECONDARY) : null;
    return {
      ...employee,
      primary_manager_employee_id: primary ? primary.id : null,
      primary_manager_name: primary ? primary.name : null,
      secondary_manager_employee_id: secondary ? secondary.id : null,
      secondary_manager_name: secondary ? secondary.name : null,
    };
  });
}

/**
 * @param {object} employee - Sequelize Employee instance or plain object
 * @returns {object} plain object
 */
function toPlain(employee) {
  return employee.toJSON ? employee.toJSON() : { ...employee };
}

/**
 * Attach each employee's currently-held roles and Business Units — both
 * as plain id arrays (`role_ids`/`business_unit_ids`, for the Role & BU
 * Mapping form's multi-select value binding) and as `{id, name}` objects
 * (`roles`/`business_units`, for display) — batched: one query for roles
 * and one for BUs across every employee given (both `employee_id IN (...)`),
 * not N+1 per employee. Used by both the single-employee detail response
 * (getByIdWithEmail/update) and the list endpoint (getAll) — the list is
 * capped at 200 rows/page (listEmployeesQuerySchema), so this stays two
 * bounded queries per page, never one per row.
 *
 * @param {object[]} employees - plain objects, each with an `id`
 * @returns {Promise<object[]>}
 */
async function attachRoleAndBusinessUnitInfo(employees) {
  if (employees.length === 0) return employees;

  const employeeIds = employees.map((employee) => employee.id);
  const [roleGrants, allBuGrants, exclusions] = await Promise.all([
    employeeRoleRepository.findRolesByEmployeeIds(employeeIds),
    employeeBusinessUnitRepository.findBusinessUnitsByEmployeeIds(employeeIds),
    employeeBusinessUnitRoleExclusionRepository.findByEmployeeIds(employeeIds),
  ]);
  // Role-wise BU unmapping: a BU unmapped for a non-BU-Admin role shows as UNMAPPED here (the
  // mapping screen's view); the underlying row stays so the BU Admin role keeps the BU.
  const excludedKeys = new Set(exclusions.map((row) => `${row.employee_id}:${row.business_unit_id}`));
  const buGrants = allBuGrants.filter((grant) => !excludedKeys.has(`${grant.employee_id}:${grant.id}`));

  const rolesByEmployee = new Map();
  roleGrants.forEach((grant) => {
    if (!rolesByEmployee.has(grant.employee_id)) rolesByEmployee.set(grant.employee_id, []);
    rolesByEmployee.get(grant.employee_id).push({ id: grant.id, name: grant.name });
  });

  const businessUnitsByEmployee = new Map();
  buGrants.forEach((grant) => {
    if (!businessUnitsByEmployee.has(grant.employee_id)) businessUnitsByEmployee.set(grant.employee_id, []);
    // BU Hierarchy — parent_business_unit_id/parent_business_unit_name (null
    // for a Parent BU) let the Employee Master screens render "Technology ->
    // Development" without a second round trip.
    businessUnitsByEmployee.get(grant.employee_id).push({
      id: grant.id,
      name: grant.name,
      parent_business_unit_id: grant.parent_business_unit_id,
      parent_business_unit_name: grant.parent_business_unit_name,
      entity_id: grant.entity_id ?? null,
      entity_name: grant.entity_name ?? null,
    });
  });

  return employees.map((employee) => {
    const roles = rolesByEmployee.get(employee.id) || [];
    const businessUnits = businessUnitsByEmployee.get(employee.id) || [];
    return {
      ...employee,
      role_ids: roles.map((role) => role.id),
      roles,
      business_unit_ids: businessUnits.map((bu) => bu.id),
      business_units: businessUnits,
    };
  });
}

/**
 * Attach active Business Unit mappings to lightweight employee list results.
 * Uses the same employee_business_units read path as the Role & BU mapping
 * screen, keeping list data aligned with saved mapping records.
 *
 * @param {object[]} employees - plain objects, each with an `id`
 * @returns {Promise<object[]>}
 */
async function attachBusinessUnitInfo(employees) {
  if (employees.length === 0) return employees;

  const employeeIdsForList = employees.map((employee) => employee.id);
  const [allGrants, exclusions] = await Promise.all([
    employeeBusinessUnitRepository.findBusinessUnitsByEmployeeIds(employeeIdsForList),
    employeeBusinessUnitRoleExclusionRepository.findByEmployeeIds(employeeIdsForList),
  ]);
  const excludedKeys = new Set(exclusions.map((row) => `${row.employee_id}:${row.business_unit_id}`));
  const grants = allGrants.filter((grant) => !excludedKeys.has(`${grant.employee_id}:${grant.id}`));
  const businessUnitsByEmployee = new Map();
  grants.forEach((grant) => {
    if (!businessUnitsByEmployee.has(grant.employee_id)) businessUnitsByEmployee.set(grant.employee_id, []);
    businessUnitsByEmployee.get(grant.employee_id).push({
      id: grant.id,
      name: grant.name,
      parent_business_unit_id: grant.parent_business_unit_id,
      parent_business_unit_name: grant.parent_business_unit_name,
      entity_id: grant.entity_id ?? null,
      entity_name: grant.entity_name ?? null,
    });
  });

  return employees.map((employee) => {
    const businessUnits = businessUnitsByEmployee.get(employee.id) || [];
    return {
      ...employee,
      business_unit_ids: businessUnits.map((businessUnit) => businessUnit.id),
      business_units: businessUnits,
    };
  });
}

/**
 * Return a paginated, filtered, sorted employee list — scoped to whatever
 * Employees `authContext`'s caller is authorized to see (see
 * employeeAccessControlService.resolveEmployeeAccessWhere): an Employee
 * gets only their own record, a Manager/Project Manager gets their own
 * record plus whoever is actually mapped to them, everyone else is bounded
 * by Company/Entity. Fixes the same object-level authorization gap as
 * getByIdWithEmail() below — this list endpoint previously returned every
 * Employee in the company to any authenticated caller regardless of role.
 *
 * `service_po_id`, when given, is the SAME "Service PO -> Map Employees"
 * escape hatch as employeeService.getActiveEmployees()'s servicePOId param
 * (see its doc comment for the full rationale) — bypasses
 * resolveEmployeeAccessWhere()'s per-role "own team" scope entirely in
 * favor of the caller's FULL Admin/company/tenant scope, reusing
 * employeeServicePOMappingService.resolveEmployeeMappingScope() rather than
 * duplicating it. `business_unit_id`/`role_id`/`search`/`status`/pagination
 * all keep working exactly as before, applied ON TOP of this broadened
 * scope. An unknown/out-of-tenant-scope `service_po_id` 404s, matching
 * getActiveEmployees()'s same choice not to silently fall back.
 *
 * `role_id`, when given, narrows to employees CURRENTLY holding that one
 * Role (an active employee_roles row) — applied server-side in
 * employeeRepository.findAll, alongside `business_unit_id`, `status` and
 * `search`, all inside the same paginated query (never a post-fetch scan).
 *
 * @param {object} query - Express req.query (page, limit, search, status, designation, business_unit_id, role_id, service_po_id, sort_by, sort_order)
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames, employeeBusinessUnits } — see controller
 * @returns {Promise<{ data: Employee[], meta: object }>}
 * @throws {{ statusCode: 404 }} service_po_id given but not found in the caller's tenant scope
 */
const getAll = async (query = {}, authContext) => {
  const { page, limit, offset } = getPaginationParams(query);

  const parsedServicePOId = Number(query.service_po_id);
  const servicePOId = Number.isInteger(parsedServicePOId) && parsedServicePOId > 0 ? parsedServicePOId : null;

  let accessWhere;
  let companyId = authContext.companyId;

  if (servicePOId) {
    // resolveEmployeeMappingScope() (not resolveActorCompanyScope()) — a
    // multi-BU BU Admin/Project Manager/Delivery Head must be able to
    // reach a Service PO in ANY of their managed BUs, not just whichever
    // one is currently selected.
    const tenantScope = await employeeServicePOMappingService.resolveEmployeeMappingScope(authContext);
    const po = await servicePORepository.findById(servicePOId, tenantScope, authContext.employeeId);
    if (!po) {
      const err = new Error(`Service PO #${servicePOId} was not found.`);
      err.statusCode = 404;
      throw err;
    }
    // resolveEmployeeMappingAccessScope() (not resolveEmployeeMappingScope()
    // directly) — for an Admin/Entity Admin this preserves
    // resolveEmployeeAccessWhere()'s "employee I directly created but
    // haven't assigned a Business Unit to yet" fallback, which a plain
    // companyId/resolveOwnedCompanyIds scope would silently drop. See
    // employeeServicePOMappingService.resolveEmployeeMappingAccessScope()'s
    // doc comment.
    ({ companyId, accessWhere } = await employeeServicePOMappingService.resolveEmployeeMappingAccessScope(authContext));
  } else {
    accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
  }

  // Business Unit list-filter (the "Business Unit" dropdown on the Employee
  // Master filter bar) — narrows the caller's own accessWhere scope down to
  // ONE specific Business Unit. Parsed here rather than via Joi (this
  // endpoint's query validation, listEmployeesQuerySchema, is currently not
  // wired to the route at all) — an invalid/non-numeric value is simply
  // ignored (no filter applied) rather than erroring, matching this
  // endpoint's existing permissive handling of `designation` etc. See
  // employeeRepository.findAll()'s doc comment for why this can only NARROW
  // results, never widen them beyond accessWhere.
  const parsedBusinessUnitId = Number(query.business_unit_id);
  let businessUnitId = Number.isInteger(parsedBusinessUnitId) && parsedBusinessUnitId > 0
    ? parsedBusinessUnitId
    : null;

  // entityIds/businessUnitIds (plural) — the new multi-select narrowing,
  // additive to the legacy single-value business_unit_id above (wins over
  // it when given, same "plural supersedes singular" convention used on
  // every other converted endpoint). Composes exactly like businessUnitId
  // already does: it becomes just another Op.and condition ANDed together
  // with accessWhere in employeeRepository.findAll() below, so a requested
  // id outside the caller's authorized accessWhere scope naturally yields
  // zero matching employees rather than needing a separate pre-intersection
  // step against a companyIds array — accessWhere already IS that
  // authorization boundary, unlike every other converted endpoint (this one
  // has no req.companyIds/resolveReportCompanyScope at all, see
  // employeeController.buildEmployeeAuthContext's own doc comment — X-Company-Id
  // is not a narrowing mechanism here, only this explicit query param is).
  // entityIds resolves to the Companies under those Entities first
  // (intersected with businessUnitIds when both are given), since Employee
  // Business Unit membership is recorded by Company (business_unit_id), not
  // Entity directly.
  const requestedEntityIds = parseIdList(query.entityIds);
  const requestedBusinessUnitIds = parseIdList(query.businessUnitIds);
  if (requestedEntityIds || requestedBusinessUnitIds) {
    // BU Hierarchy / Sub-BU support — a requested Parent BU also pulls in
    // its Sub-BUs (same "select parent -> parent + children" rule every
    // other BU filter follows); a Sub-BU or childless BU id expands to
    // itself unchanged. Expanded BEFORE the entityIds intersection below so
    // a Sub-BU under a requested Entity is never dropped by it.
    let multiBusinessUnitIds = requestedBusinessUnitIds
      ? await companyAccessControlService.expandBusinessUnitIdsWithDescendants(requestedBusinessUnitIds)
      : null;
    if (requestedEntityIds) {
      const companiesUnderEntities = await Company.findAll({
        where: { entity_id: { [Op.in]: requestedEntityIds }, is_deleted: false },
        attributes: ['id'],
      });
      const entityCompanyIds = companiesUnderEntities.map((c) => c.id);
      multiBusinessUnitIds = multiBusinessUnitIds
        ? multiBusinessUnitIds.filter((id) => entityCompanyIds.includes(id))
        : entityCompanyIds;
    }
    businessUnitId = multiBusinessUnitIds;
  } else if (businessUnitId != null) {
    // Legacy single-value business_unit_id — also hierarchy-aware, so
    // filtering by a Parent BU still surfaces its Sub-BUs' employees. Stays
    // a plain scalar (unchanged type) when it has no Sub-BUs — the common
    // case, and what every existing caller of this filter still expects.
    const expanded = await companyAccessControlService.expandBusinessUnitIdsWithDescendants([businessUnitId]);
    businessUnitId = expanded.length > 1 ? expanded : businessUnitId;
  }

  // Role list-filter (the "Role" dropdown on the Employee Master filter
  // bar) — same parsing/permissive-on-invalid treatment as businessUnitId
  // above (this endpoint's query validation isn't wired to the route — see
  // that filter's comment).
  const parsedRoleId = Number(query.role_id);
  const roleId = Number.isInteger(parsedRoleId) && parsedRoleId > 0 ? parsedRoleId : null;

  // Employee list-filter (the "Employee" multi-select on the Employee Master
  // filter bar) — comma-separated ids. Only NARROWS: it's ANDed with
  // accessWhere in employeeRepository.findAll(), so an id outside the
  // caller's scope simply matches nothing. Invalid values are ignored.
  const employeeIds = parseIdList(query.employeeIds);

  const filters = {
    search: query.search || '',
    status: query.status || 'active',
    designation: query.designation || '',
    companyId,
    accessWhere,
    businessUnitId,
    roleId,
    employeeIds,
  };

  const sort = {
    sortBy: query.sort_by || 'created_at',
    sortOrder: query.sort_order || 'DESC',
  };

  const { rows, count } = await employeeRepository.findAll(filters, { limit, offset }, sort);
  const meta = getPaginationMeta(count, page, limit);

  // attachRoleAndBusinessUnitInfo (not the lighter attachBusinessUnitInfo)
  // so each row also carries `role_ids`/`roles: [{id, name}]` — the Role
  // filter/column the Employee Master list screen needs; still one batched
  // query for the whole page (IN employee_id), never per-row.
  const data = await attachRoleAndBusinessUnitInfo(await attachManagers(rows.map(toPlain)));

  return { data, meta };
};

/**
 * Return a single employee by ID.
 * Throws a 404-carrying error if not found.
 *
 * @param {number} id
 * @returns {Promise<Employee>}
 */
const getById = async (id, companyId) => {
  const employee = await employeeRepository.findById(id, companyId);
  if (!employee) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }
  return employee;
};

/**
 * Same lookup as getById(), but with `email` flattened onto the response
 * (see attachEmail() above) — the public GET /employees/:id API's data
 * source. Kept separate from getById() itself, which internally returns a
 * raw Sequelize instance that update()/deleteEmployee() below still call
 * .toJSON()/read Sequelize-instance properties on.
 *
 * Object-level authorization (the GET /employees/:id IDOR/BOLA fix): the
 * caller's authorized-scope filter is merged into the SAME lookup query via
 * `accessWhere`, so an Employee outside `authContext`'s scope 404s exactly
 * like a nonexistent one — see employeeAccessControlService.js and
 * employeeRepository.findByIdWithEmail's doc comment.
 *
 * @param {number} id
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames } — see controller
 * @returns {Promise<object>}
 */
const getByIdWithEmail = async (id, authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere({ ...authContext, widenToMappedBus: true });
  const employee = await employeeRepository.findByIdWithEmail(id, authContext.companyId, accessWhere);
  if (!employee) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }
  const [withManagers] = await attachManagers([toPlain(employee)]);
  const [withRolesAndBUs] = await attachRoleAndBusinessUnitInfo([withManagers]);
  return withRolesAndBUs;
};

/**
 * Return one employee's current Role & Business Unit mappings only — the
 * data source for the Action → Role & BU Mapping screen (moved out of the
 * Employee Drawer; the Employee List's GET /employees intentionally does
 * NOT carry this, see attachRoleAndBusinessUnitInfo()'s doc comment).
 * Reuses the exact same access check (an out-of-scope employee 404s here
 * too, never disclosing existence) and the exact same
 * employee_roles/employee_business_units read path GET /employees/:id
 * already uses — no separate/duplicate mapping-fetch logic.
 *
 * @param {number} id
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames }
 * @returns {Promise<{ employee_id: number, role_ids: number[], roles: object[], business_unit_ids: number[], business_units: object[] }>}
 */
const getMappings = async (id, authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere({ ...authContext, widenToMappedBus: true });
  const employee = await employeeRepository.findByIdWithEmail(id, authContext.companyId, accessWhere);
  if (!employee) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }

  const [withRolesAndBUs] = await attachRoleAndBusinessUnitInfo([{ id: employee.id }]);

  return {
    employee_id: employee.id,
    role_ids: withRolesAndBUs.role_ids,
    roles: withRolesAndBUs.roles,
    business_unit_ids: withRolesAndBUs.business_unit_ids,
    business_units: withRolesAndBUs.business_units,
  };
};

/**
 * Return one employee's Business Units — the dedicated, lightweight data
 * source for the frontend to load "Mapped BUs" by empId (e.g. right after
 * login, using the `employee.id` from the login/select-role response)
 * instead of the login response itself carrying this. Deliberately
 * separate from getMappings() above: that endpoint is the Role & BU
 * Mapping admin screen's heavier payload (roles + BUs, lean `{id, name}`
 * shape); this one is just BUs, in the fuller `{id, name,
 * is_original_data_visible}` shape authService.js's login used to embed
 * directly in its response.
 *
 * Two DIFFERENT sources, unioned, because "which BUs does this employee
 * have" means something different depending on tier:
 *   - explicit `employee_business_units` grants — every ordinary Employee/
 *     Manager/BU Admin/etc's actual mapped BUs.
 *   - for an Admin/Entity Admin TARGET (rank 2/3) — these are platform-
 *     wide/Entity-scoped by design and are almost never given an explicit
 *     employee_business_units row (see adminService.createAdmin —
 *     company_id is always NULL, no BU mapping step). Their real "BUs" are
 *     whatever Companies fall under an Entity they own, transitively (the
 *     SAME companyAccessControlService.resolveOwnedCompanyIds resolution
 *     Company/Entity Master and employeeAccessControlService already use)
 *     — i.e. the Companies under Entities/Entity Admins THEY created.
 *     Without this, an Admin would get `businessUnits: []` here even
 *     though they meaningfully "own" a whole sub-hierarchy of Companies.
 * Each returned entry carries `source: 'mapped' | 'owned'` so the frontend
 * can distinguish an explicit grant from an Admin's owned-hierarchy
 * Company if it needs to (e.g. different label/badge) — a Company present
 * in BOTH sets is returned once, tagged `mapped` (explicit grant wins).
 *
 * Reuses the same object-level access check as every other Employee read
 * (an out-of-scope employee 404s here too, never disclosing existence) —
 * an employee's own record is always within their own access scope, so
 * this always succeeds for "my own mapped BUs".
 *
 * Each entry also carries `saturday_off_rule` ('ALL'|'ALT_1_3'|'ALT_2_4'|
 * 'ALT_1_3_5'|'NONE', straight off the underlying `companies` row) — the Off-Day
 * Approval Gate's only Employee-reachable source for a BU's Week Off
 * Policy (GET /companies/:id has it too, but that route is Admin/BU-Admin
 * scoped and not reliably callable from a plain Employee login).
 *
 * @param {number} id
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames }
 * @returns {Promise<{ employee_id: number, businessUnits: {id: number, name: string, is_original_data_visible: boolean, saturday_off_rule: string, source: string, parent_business_unit_id: number|null, parent_business_unit_name: string|null}[] }>}
 */
const getBusinessUnits = async (id, authContext) => {
  // Self-lookup ("my own mapped BUs") is unconditionally allowed — no
  // company/BU context is required to see your own record, which matters
  // because a multi-BU actor calls this specifically to discover their own
  // BU list BEFORE they have anything to put in X-Company-Id (see
  // employee.routes.js's route, which skips resolveCompany for exactly this
  // case, leaving authContext.companyId unresolved here on purpose).
  const accessWhere = id === authContext.employeeId
    ? {}
    : await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
  const employee = await employeeRepository.findByIdWithEmail(id, authContext.companyId, accessWhere);
  if (!employee) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }

  const [allExplicitBUs, targetRoles] = await Promise.all([
    employeeBusinessUnitRepository.findBusinessUnitsByEmployeeId(employee.id),
    employeeRoleRepository.findRolesByEmployeeId(employee.id),
  ]);
  // Role-wise BU unmapping — for a self lookup (the BU switcher) hide BUs unmapped for the
  // session's active role; a BU Admin session has no exclusions and so keeps every BU.
  const hiddenBuIds = id === authContext.employeeId
    // any exclusion row hides the BU, whichever role the session uses (BU Admin included)
    ? new Set(await employeeBusinessUnitRoleExclusionRepository.findExcludedBuIdsForEmployee(employee.id))
    : new Set();
  const explicitBUs = allExplicitBUs.filter((bu) => !hiddenBuIds.has(bu.id));

  const businessUnitsById = new Map(
    explicitBUs.map((bu) => [bu.id, {
      id: bu.id,
      name: bu.company_name,
      is_original_data_visible: !!bu.is_original_data_visible,
      saturday_off_rule: bu.saturday_off_rule,
      source: 'mapped',
      // BU Hierarchy — null for a Parent BU (or a legacy BU with no
      // hierarchy configured), so the BU switcher can render "Technology ->
      // Development" for a Sub-BU without a second round trip.
      parent_business_unit_id: bu.parent_business_unit_id ?? null,
      parent_business_unit_name: bu.parent ? bu.parent.company_name : null,
    }])
  );

  // Effective hierarchy rank of the TARGET employee (not the caller) —
  // same MIN-across-active-roles rule as authService.getEffectiveHierarchyRank.
  const ranks = targetRoles.map((role) => role.hierarchy_rank).filter((rank) => Number.isInteger(rank));
  const targetHierarchyRank = ranks.length > 0 ? Math.min(...ranks) : null;

  if (targetHierarchyRank === 2 || targetHierarchyRank === 3) {
    // Use the creator-side ownership resolution (not the read-scope resolver)
    // so the display shows Companies this Admin/Entity Admin actually set up,
    // not every Company on the platform. resolveCompanyIdsOwnedByCreator uses
    // findIdsOwnedByAdmin for rank-2-like creators, which is the right
    // attribution here — "what did this employee help create" rather than
    // "what may they read."
    const ownedCompanyIds = await companyAccessControlService.resolveCompanyIdsOwnedByCreator(employee.id);
    if (ownedCompanyIds.length > 0) {
      const ownedCompanies = await Company.findAll({
        where: { id: { [Op.in]: ownedCompanyIds }, is_deleted: false },
        attributes: ['id', 'company_name', 'is_original_data_visible', 'saturday_off_rule'],
      });
      ownedCompanies.forEach((company) => {
        if (!businessUnitsById.has(company.id)) {
          businessUnitsById.set(company.id, {
            id: company.id,
            name: company.company_name,
            is_original_data_visible: !!company.is_original_data_visible,
            saturday_off_rule: company.saturday_off_rule,
            source: 'owned',
          });
        }
      });
    }
  }

  return {
    employee_id: employee.id,
    businessUnits: [...businessUnitsById.values()],
  };
};

/**
 * Validate every requested role: must exist and be active. At most one may
 * be senior-tier (hierarchy_rank <= 4) — preserves the pre-redesign
 * single-primary-senior-role invariant even though roles are otherwise
 * flat multi-value (see the Employee-as-Identity plan's decision #3).
 *
 * @param {number[]} roleIds
 * @returns {Promise<Role[]>} the resolved Role rows, same order as roleIds
 */
async function assertValidRoles(roleIds) {
  const roles = await Promise.all(
    roleIds.map(async (roleId) => {
      const role = await Role.findOne({ where: { id: roleId, is_deleted: false } });
      if (!role) {
        throw notFoundError(`Role with ID ${roleId} not found.`);
      }
      if (role.status !== 'active') {
        throw conflictError(`Role "${role.role_name}" is inactive and cannot be assigned.`);
      }
      return role;
    })
  );

  const seniorRoles = roles.filter((role) => roleHierarchyService.isSeniorTier(role.hierarchy_rank));
  if (seniorRoles.length > 1) {
    throw badRequestError(
      `An Employee may hold at most one senior-tier role; got: ${seniorRoles.map((r) => r.role_name).join(', ')}.`
    );
  }

  return roles;
}

/**
 * Validate every requested Business Unit: must exist, be an active,
 * non-deleted Company. `companyId` (the actor's own home BU) is
 * auto-injected if the caller supplied one and it isn't already in the
 * list — UNLESS it currently has Sub-BUs (see the BU Hierarchy rule below),
 * in which case it's silently skipped rather than injecting an id that
 * would fail that same rule; the caller never explicitly chose it, so this
 * degrades to "no default BU" instead of erroring on a convenience default.
 * Business Unit assignment is OPTIONAL at Employee create/update time — BU
 * mapping is done separately (a dedicated mapping flow, not the Employee
 * form) — so an empty/omitted `businessUnitIds` with no `companyId` to fall
 * back to simply resolves to no BUs at all, rather than failing the request.
 *
 * BU Hierarchy / Sub-BU support: a Business Unit that currently has Sub-BUs
 * can't be mapped ALONE — mapping "must map BU + Sub-BU," i.e. the caller
 * must also pick at least one of its Sub-BUs. Parent and Sub-BU are then
 * BOTH kept: a Sub-BU is part of its Parent (like a department), not a
 * separate BU, so picking a Sub-BU never unmaps the Parent. This only guards
 * NEW writes (every id explicitly passed here); an Employee already mapped
 * to a Business Unit that has Sub-BUs TODAY is left untouched unless that
 * id is resubmitted without any of its Sub-BUs.
 *
 * Ownership check: every id, after the exists-and-active check, must also
 * fall within the caller's own permitted scope (`ownedScope` — either a
 * single companyId, or an array: the resolved owned-Company ids for a
 * company-less Admin/Entity Admin, OR — for a multi-BU BU-scoped actor —
 * every one of THEIR OWN actively mapped BUs, not just whichever one is
 * currently active via X-Company-Id; see create()/update()'s callers for
 * which one gets built) — otherwise any caller could attach an Employee to
 * a completely unrelated tenant's (or unmapped) Business Unit just by
 * knowing/guessing its id.
 *
 * @param {number[]} businessUnitIds
 * @param {number} companyId
 * @param {number|number[]} ownedScope
 * @returns {Promise<number[]>}
 */
/**
 * The scope to check business_unit_ids against — widened for a multi-BU
 * BU-scoped actor to their FULL set of actively mapped BUs, not just the
 * single one currently active via X-Company-Id. `ownedScope` (from
 * companyAccessControlService.resolveActorCompanyScope) already correctly
 * returns an array for a company-less Admin/Entity Admin, so this only
 * changes the BU-scoped-actor case: a BU Admin mapped to BU 1 + BU 2 must
 * be able to assign either (or both) to an Employee regardless of which one
 * is momentarily active, but still never an unmapped BU 3.
 *
 * @param {{ companyId: number|null, employeeBusinessUnits?: number[] }} authContext
 * @param {number|number[]} ownedScope
 * @returns {number|number[]}
 */
async function resolveBUAssignmentScope(authContext, ownedScope) {
  if (authContext.companyId != null) {
    const mappedIds = authContext.employeeBusinessUnits || [];
    if (mappedIds.length > 0) {
      // BU Hierarchy — a Sub-BU is part of its Parent BU (like a
      // department), so an actor mapped to the Parent may also assign any of
      // its Sub-BUs, same reach resolveReportCompanyScope already gives them.
      return companyAccessControlService.expandBusinessUnitIdsWithDescendants(mappedIds);
    }
  }
  return ownedScope;
}

// alreadyMappedIds — BUs the Employee ALREADY holds (update only). A Parent they already hold is
// not re-rejected as "bare" on an unrelated edit (e.g. one of its Sub-BUs was later deactivated);
// only a Parent being newly added without any Sub-BU is an error.
async function resolveBusinessUnitIds(businessUnitIds, companyId, ownedScope, alreadyMappedIds = []) {
  const ids = [...new Set(businessUnitIds && businessUnitIds.length > 0 ? businessUnitIds : [])];
  if (companyId && !ids.includes(companyId)) {
    const homeHasChildren = await companyRepository.hasChildren(companyId, { activeOnly: true });
    if (!homeHasChildren) {
      ids.push(companyId);
    }
  }
  if (ids.length === 0) {
    return ids;
  }

  const companies = await Company.findAll({ where: { id: { [Op.in]: ids }, is_deleted: false } });
  if (companies.length !== ids.length) {
    const found = new Set(companies.map((c) => c.id));
    const missing = ids.filter((id) => !found.has(id));
    throw notFoundError(`Business Unit(s) not found: ${missing.join(', ')}.`);
  }

  // BU Hierarchy / Sub-BU support — "map BU + Sub-BU, compulsory": a
  // Business Unit that currently has Sub-BUs is never a valid standalone
  // Employee assignment; the caller must also pick at least one of its
  // Sub-BUs. When a Sub-BU IS picked, the Parent is KEPT alongside it — a
  // Sub-BU is part of its Parent (like a department), not a separate BU, so
  // mapping the Sub-BU must never unmap the Parent. Only a GENUINELY bare
  // parent (no child of it present at all) is an error.
  const parentIdsWithChildren = await companyRepository.findIdsWithChildren(ids, { activeOnly: true });
  const effectiveIds = ids;
  if (parentIdsWithChildren.length > 0) {
    const childRows = await Company.findAll({
      where: { parent_business_unit_id: { [Op.in]: parentIdsWithChildren }, is_deleted: false, status: 'active' },
      attributes: ['id', 'parent_business_unit_id'],
    });
    const childIdsByParent = new Map();
    childRows.forEach((c) => {
      if (!childIdsByParent.has(c.parent_business_unit_id)) childIdsByParent.set(c.parent_business_unit_id, []);
      childIdsByParent.get(c.parent_business_unit_id).push(c.id);
    });

    // A Parent the Employee already holds is only exempt if they ALSO hold one of its Sub-BUs that STAYS
    // after this save: a Sub-BU that is no longer active (e.g. deactivated later), or one outside the
    // caller's reach (kept untouched). An active Sub-BU inside the caller's reach that this request drops
    // does NOT count - removing every Sub-BU and keeping only the Parent must fail like a fresh mapping.
    // A legacy bare Parent mapping made before its Sub-BUs existed is NOT exempt either.
    const mappedParentIds = parentIdsWithChildren.filter((parentId) => alreadyMappedIds.includes(parentId));
    const heldChildParentIds = new Set();
    if (mappedParentIds.length > 0 && alreadyMappedIds.length > 0) {
      const heldChildren = await Company.findAll({
        where: { id: { [Op.in]: alreadyMappedIds }, parent_business_unit_id: { [Op.in]: mappedParentIds }, is_deleted: false },
        attributes: ['id', 'parent_business_unit_id', 'status'],
      });
      const reachIds = new Set((Array.isArray(ownedScope) ? ownedScope : [ownedScope]).map(Number));
      heldChildren
        .filter((c) => c.status !== 'active' || !reachIds.has(Number(c.id)))
        .forEach((c) => heldChildParentIds.add(c.parent_business_unit_id));
    }

    const requestedSet = new Set(ids);
    const bareParentIds = parentIdsWithChildren.filter((parentId) => {
      if (heldChildParentIds.has(parentId)) return false;
      const children = childIdsByParent.get(parentId) || [];
      return !children.some((childId) => requestedSet.has(childId));
    });

    if (bareParentIds.length > 0) {
      const names = companies
        .filter((c) => bareParentIds.includes(c.id))
        .map((c) => c.company_name);
      throw badRequestError(
        `Business Unit(s) ${names.join(', ')} have Sub-BUs — map the Employee to the specific Sub-BU(s) instead.`
      );
    }
  }

  // Ownership: every id written (Parent included) must be within the
  // caller's own assignable scope.
  const allowedIds = Array.isArray(ownedScope) ? new Set(ownedScope) : null;
  const disallowed = effectiveIds.filter((id) => (allowedIds ? !allowedIds.has(id) : id !== ownedScope));
  if (disallowed.length > 0) {
    throw forbiddenError(`Business Unit(s) not one of your own: ${disallowed.join(', ')}.`);
  }

  // Mapping an Employee to a Sub-BU also maps them to its Parent BU — a Sub-BU is part of its
  // Parent. The Parent is derived from a Sub-BU the caller IS allowed to assign, so it is added
  // AFTER the ownership check above (a BU Admin mapped only to a Sub-BU can't assign the Parent
  // on its own, but must still be able to map the Sub-BU).
  const parentIdsToAdd = [
    ...new Set(
      companies
        .map((c) => c.parent_business_unit_id)
        .filter((pid) => pid != null && !effectiveIds.includes(pid))
    ),
  ];
  if (parentIdsToAdd.length === 0) {
    return effectiveIds;
  }
  const parents = await Company.findAll({
    where: { id: { [Op.in]: parentIdsToAdd }, is_deleted: false },
    attributes: ['id'],
  });
  return [...effectiveIds, ...parents.map((parent) => parent.id)];
}

/**
 * Resolve the roles an Employee will hold: whatever the caller supplied,
 * or — if none — the single "Employee" role, so an Employee can always be
 * created without the caller having to explicitly pick a role every time.
 *
 * @param {number[]} roleIds
 * @returns {Promise<number[]>}
 * @throws {Error} 404 if role_ids is empty AND the "Employee" role master
 *   row itself can't be found (a genuine data-setup problem, not a caller error)
 */
async function resolveDefaultRoleIds(roleIds) {
  if (roleIds && roleIds.length > 0) {
    return roleIds;
  }

  const employeeRole = await Role.findOne({ where: { role_name: 'Employee', is_deleted: false } });
  if (!employeeRole) {
    throw notFoundError('Default "Employee" role not found — contact an administrator.');
  }

  return [employeeRole.id];
}

/**
 * Create a new Employee — email/password are now native fields, and role/
 * Business Unit assignment is inside the same transaction via
 * employee_roles/employee_business_units (Employee-as-Identity redesign).
 *
 * @param {object} data - Validated fields: employee business fields + email,
 *   password?, role_ids[], business_unit_ids[]?, primary_manager_employee_id?,
 *   secondary_manager_employee_id?
 * @param {number} userId - ID of the creating (HR) actor, for audit
 * @param {string} ipAddress
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames } — see controller
 * @returns {Promise<{ employee: object, temporaryPassword?: string }>}
 */
const create = async (data, userId, ipAddress = null, authContext) => {
  let companyId = authContext.companyId;
  const ownedScope = await companyAccessControlService.resolveActorCompanyScope(authContext);
  const {
    email,
    password,
    role_ids: roleIds = [],
    business_unit_ids: requestedBusinessUnitIds = [],
    primary_manager_employee_id: primaryManagerEmployeeId,
    secondary_manager_employee_id: secondaryManagerEmployeeId,
    ...employeeFields
  } = data;
  let businessUnitIds = requestedBusinessUnitIds;

  // HR only: exactly one assignable BU / Sub-BU -> applied automatically; several -> HR must pick (400 below
  // otherwise). The employee is then placed in the BU(s) HR chose, never in whichever BU happens to be active
  // in the X-Company-Id header (see hrBusinessUnitScopeService).
  if (hrBusinessUnitScopeService.isHrActor(authContext)) {
    const { leafIds } = await hrBusinessUnitScopeService.resolveHrAssignableBusinessUnits(authContext.employeeBusinessUnits);
    if (businessUnitIds.length === 0) {
      if (leafIds.length === 1) {
        businessUnitIds = [leafIds[0]];
      } else if (leafIds.length > 1) {
        const err = badRequestError(hrBusinessUnitScopeService.HR_BUSINESS_UNIT_REQUIRED_MESSAGE);
        err.code = 'HR_BUSINESS_UNIT_REQUIRED';
        throw err;
      }
    }
    if (businessUnitIds.length > 0) {
      companyId = businessUnitIds.find((id) => leafIds.includes(id)) || businessUnitIds[0];
    }
  }

  if (secondaryManagerEmployeeId && secondaryManagerEmployeeId === primaryManagerEmployeeId) {
    throw badRequestError('Secondary Manager must be different from the Primary Manager.');
  }

  // Employee code is unique per Admin tenant (not global, not per company).
  const tenantAdminId = await companyAccessControlService.resolveTenantAdminId(
    authContext, [companyId, ...businessUnitIds]
  );
  if (employeeFields.employee_code) {
    const existingCode = await employeeRepository.findByCodeInTenant(employeeFields.employee_code, tenantAdminId);
    if (existingCode) {
      throw conflictError(`Employee code "${employeeFields.employee_code}" is already in use.`);
    }
  }

  const existingEmployee = await employeeRepository.findByEmail(email);
  if (existingEmployee) {
    throw conflictError(`Email "${email}" is already registered.`);
  }

  // role_ids defaults to the "Employee" role when omitted — the caller no
  // longer has to explicitly pick a role every time. business_unit_ids is
  // fully optional: BU mapping is done separately (a dedicated mapping
  // flow, not this form), so an Employee can be created with zero BUs.
  const resolvedRoleIds = await resolveDefaultRoleIds(roleIds);
  const resolvedRoles = await assertValidRoles(resolvedRoleIds);
  const resolvedBusinessUnitIds = await resolveBusinessUnitIds(
    businessUnitIds, companyId, await resolveBUAssignmentScope(authContext, ownedScope)
  );

  // Admin holds no timesheet of its own to approve — never held-back
  // awaiting approval like a regular Employee, regardless of what the
  // caller passed for this field.
  const isAdminRole = resolvedRoles.some((role) => role.role_name === 'Admin');
  if (isAdminRole) {
    employeeFields.is_timesheet_approval_required = false;
  }

  // Both managers are optional; when supplied, must belong to the caller's
  // own permitted scope — assertValidManager's findById() is passed
  // `ownedScope` (not the raw, possibly-undefined `companyId`) so a
  // company-less Admin/Entity Admin can't reference a manager belonging to
  // an unrelated tenant's Company.
  if (primaryManagerEmployeeId) {
    await assertValidManager(primaryManagerEmployeeId, ownedScope, 'Primary Manager');
  }
  if (secondaryManagerEmployeeId) {
    await assertValidManager(secondaryManagerEmployeeId, ownedScope, 'Secondary Manager');
  }

  const temporaryPassword = password || generateTemporaryPassword();

  let employee;

  await sequelize.transaction(async (transaction) => {
    employee = await employeeRepository.create({
      ...employeeFields,
      email,
      password: temporaryPassword,
      company_id: companyId,
      // An Admin account itself lives at platform level (admin_id NULL).
      admin_id: isAdminRole ? null : tenantAdminId,
      created_by: userId,
      updated_by: userId,
    }, { transaction });

    await employeeRoleRepository.replaceForEmployee(employee.id, resolvedRoleIds, userId, transaction);
    await employeeBusinessUnitRepository.replaceForEmployee(employee.id, resolvedBusinessUnitIds, userId, transaction);

    if (primaryManagerEmployeeId) {
      await upsertManagerMapping(employee.id, 'PRIMARY', primaryManagerEmployeeId, companyId, userId, transaction);
    }
    if (secondaryManagerEmployeeId) {
      await upsertManagerMapping(employee.id, 'SECONDARY', secondaryManagerEmployeeId, companyId, userId, transaction);
    }

    // Auto-map against every Business Unit this NEW employee is actually
    // being assigned to (resolvedBusinessUnitIds — already includes the
    // BU-scoped actor's own companyId when no explicit business_unit_ids
    // were supplied, see resolveBusinessUnitIds() above), NOT the raw
    // `companyId` (the CREATING actor's own BU, which is undefined for a
    // company-less Admin/Entity Admin even when they explicitly assign the
    // new employee one or more Business Units via business_unit_ids — using
    // it here meant auto-mapping silently never ran for exactly that,
    // increasingly common, creation path). Calling this once per BU is safe
    // even when a BU-less global Centralised PO shows up for more than one
    // BU — bulkCreate's ignoreDuplicates + the unique (employee_id,
    // service_po_id) constraint make the repeat a no-op.
    //
    // An employee with NO Business Unit at all (resolvedBusinessUnitIds
    // empty) still gets one call with companyId: null — a Centralised PO
    // is deliberately not tied to any BU, so it must reach every employee
    // regardless of whether THEY have a BU (see
    // autoMapCentralisedServicePOs()'s doc comment).
    if (resolvedBusinessUnitIds.length > 0) {
      for (const businessUnitId of resolvedBusinessUnitIds) {
        await employeeServicePOMappingService.autoMapCentralisedServicePOs(employee.id, businessUnitId, userId, transaction);
      }
    } else {
      await employeeServicePOMappingService.autoMapCentralisedServicePOs(employee.id, null, userId, transaction);
    }
  });

  await createAuditLog(
    userId,
    'CREATE',
    'employees',
    employee.id,
    null,
    { id: employee.id, employee_code: employee.employee_code, email, role_ids: resolvedRoleIds },
    ipAddress
  );

  logger.info('Employee created', {
    employeeId: employee.id,
    roleIds: resolvedRoleIds,
    primaryManagerEmployeeId,
    secondaryManagerEmployeeId: secondaryManagerEmployeeId || null,
    createdBy: userId,
  });

  const responseEmployee = employee.toJSON();
  delete responseEmployee.password;

  const response = { employee: responseEmployee };
  // Only surface the plaintext password when we generated it — if HR
  // supplied their own, they already know it.
  if (!password) {
    response.temporaryPassword = temporaryPassword;
  }

  return response;
};

/**
 * Update an existing employee.
 * Guards against duplicate employee_code changes; optionally reassigns
 * Primary/Secondary Manager (same validation as create()).
 *
 * Object-level authorization (the PUT /employees/:id IDOR fix — mirrors
 * getByIdWithEmail()): `authContext`'s resolved `accessWhere` is merged
 * into the SAME lookup query that 404s when the row doesn't exist, so an
 * Employee outside the caller's scope 404s exactly like a nonexistent one,
 * and can never be updated by a company-less Admin/Entity Admin guessing an
 * id. `existing.company_id` (now verified-owned) is then used for every
 * single-company operation below instead of the raw, possibly-undefined
 * `authContext.companyId` — this also closes the same "manager/BU from an
 * unrelated tenant" gap create() has, for the update path.
 *
 * @param {number} id
 * @param {object} data
 * @param {number} userId
 * @param {string} ipAddress
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames } — see controller
 * @returns {Promise<Employee>}
 */
const update = async (id, data, userId, ipAddress = null, authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere({ ...authContext, widenToMappedBus: true });
  const existing = await employeeRepository.findByIdWithEmail(id, authContext.companyId, accessWhere);
  if (!existing) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }
  const companyId = existing.company_id;
  const ownedScope = await companyAccessControlService.resolveActorCompanyScope(authContext);

  const {
    primary_manager_employee_id: primaryManagerEmployeeId,
    secondary_manager_employee_id: secondaryManagerEmployeeId,
    role_ids: roleIds,
    business_unit_ids: businessUnitIds,
    email,
    ...employeeFields
  } = data;

  // A BU Admin never changes their OWN roles / Business Units (profile fields stay editable).
  // Before any lookup or write below.
  if (roleIds !== undefined || businessUnitIds !== undefined) {
    employeeAccessControlService.assertNotSelfMappingForBuAdmin(authContext, id);
  }

  if (employeeFields.employee_code && employeeFields.employee_code !== existing.employee_code) {
    const taken = await employeeRepository.findByCodeInTenant(employeeFields.employee_code, existing.admin_id);
    if (taken && taken.id !== id) {
      throw conflictError(`Employee code "${employeeFields.employee_code}" is already in use.`);
    }
  }

  if (email && email !== existing.email) {
    const taken = await employeeRepository.findByEmail(email);
    if (taken && taken.id !== id) {
      throw conflictError(`Email "${email}" is already registered to another employee.`);
    }
  }

  // Same default-to-"Employee" behavior as create() — an explicitly empty
  // role_ids array falls back to the Employee role rather than erroring.
  const resolvedRoleIds = roleIds !== undefined
    ? await resolveDefaultRoleIds(roleIds)
    : undefined;
  // resolvedRoles (role_name, not just the id) is needed below to detect
  // whether the Project Manager role is being removed by this update — see
  // the transaction's PM-flag cascade.
  const resolvedRoles = resolvedRoleIds !== undefined
    ? await assertValidRoles(resolvedRoleIds)
    : undefined;

  // ownedScope (not the single companyId) — an Admin/Entity Admin may
  // legitimately attach any of their OWN Business Units, not just the one
  // this Employee already belongs to. Widened further for a multi-BU
  // BU-scoped actor via resolveBUAssignmentScope() — see its doc comment.
  // BUs this Employee already holds that are OUTSIDE the caller's own reach (e.g. a BU Admin
  // editing an Employee who also sits in BUs the Admin isn't mapped to) can't be seen or removed by
  // the caller, and must not make the save fail with "not one of your own" — they are set aside
  // here, only the in-reach ids are validated/replaced, and the set-aside ids are written back
  // unchanged. A NEW id outside the caller's reach is still rejected.
  let resolvedBusinessUnitIds = null;
  let buExclusionsToAdd = null; // { buIds, roleIds } — role-wise unmapping, see below
  let buExclusionsToClear = [];
  if (businessUnitIds !== undefined) {
    const assignmentScope = await resolveBUAssignmentScope(authContext, ownedScope);
    const inReach = (buId) => (Array.isArray(assignmentScope) ? assignmentScope.includes(buId) : buId === assignmentScope);
    const existingBuIds = await employeeBusinessUnitRepository.findIdsByEmployeeId(id);
    const outOfReachExisting = existingBuIds.filter((buId) => !inReach(buId));
    const submittedInReachOrNew = businessUnitIds.filter((buId) => !outOfReachExisting.includes(buId));
    // companyId is deliberately NOT passed: on update the submitted list is the complete desired set. Passing
    // the employee's legacy home company_id made resolveBusinessUnitIds() re-inject it (and its Parent) on
    // every save, so that BU could never be unmapped.
    const resolvedInReach = await resolveBusinessUnitIds(submittedInReachOrNew, null, assignmentScope, existingBuIds);
    resolvedBusinessUnitIds = [...new Set([...resolvedInReach, ...outOfReachExisting])];

    // Role-wise unmapping. Business Units belong to the Employee, not to a role. For an Employee
    // who is a BU Admin AND holds other role(s) (e.g. Project Manager), unmapping a BU removes it
    // from those OTHER roles only: the employee_business_units row stays (so the BU Admin role
    // keeps the BU) and an exclusion row hides it from each other role's session. Re-mapping the
    // BU clears its exclusions.
    const rolesAfter = resolvedRoles ?? (await employeeRoleRepository.findRolesByEmployeeId(id));
    const BU_ADMIN_ROLE = 'BU Admin';
    const otherRoleIds = rolesAfter.filter((role) => role.role_name !== BU_ADMIN_ROLE).map((role) => role.id);
    const holdsBuAdmin = rolesAfter.some((role) => role.role_name === BU_ADMIN_ROLE);
    const resolvedSet = new Set(resolvedBusinessUnitIds);
    const removing = existingBuIds.filter((buId) => !resolvedSet.has(buId));

    // Unmapping EVERY Business Unit is a full unmap, not a role-wise one: the employee then belongs to
    // no BU at all and must stay out of every BU-scoped list/report (only a company-less Admin sees
    // them). Keeping the rows for the BU Admin role - as the partial-unmap branch below does - left
    // such an employee still counted as a member of the BU by every employee_business_units scope.
    const isFullUnmap = resolvedBusinessUnitIds.length === 0 && existingBuIds.length > 0;

    // (A BU Admin changing their OWN mapping never reaches here — blocked up front by
    // assertNotSelfMappingForBuAdmin, which supersedes the old "cannot unmap own BUs" rule.)
    if (isFullUnmap) {
      buExclusionsToClear = existingBuIds; // the rows go, so their per-role exclusions go too
    } else if (holdsBuAdmin && otherRoleIds.length > 0) {
      buExclusionsToAdd = { buIds: removing, roleIds: otherRoleIds };
      buExclusionsToClear = resolvedBusinessUnitIds;
      // Nothing is actually deleted from employee_business_units — only hidden per role.
      resolvedBusinessUnitIds = [...new Set([...existingBuIds, ...resolvedBusinessUnitIds])];
    } else {
      // No role-wise hiding applies here (the Employee no longer holds BU Admin next to other roles, or only
      // holds BU Admin): drop any STALE exclusion rows for the BUs being kept, added or removed. Left behind
      // by an earlier role-wise unmap, they made a freshly mapped BU read back as "not mapped" (the mapping
      // GET and the BU switcher both hide every excluded BU), even though the save itself succeeded.
      buExclusionsToClear = [...new Set([...existingBuIds, ...resolvedBusinessUnitIds])];
    }
  }

  // Only validate a manager that is actually CHANGING — the Edit form
  // resends the current value on every save, and a mapping created before
  // the Team-Lead-only rule (e.g. a Project Manager) must not block
  // unrelated edits. A new/changed assignment is always checked.
  const managerUnchanged = async (mappingType, managerEmployeeId) => {
    const current = await managerEmployeeMappingRepository.findByEmployeeAndType(id, mappingType);
    return Boolean(current && current.manager_employee_id === managerEmployeeId);
  };
  if (primaryManagerEmployeeId && !(await managerUnchanged('PRIMARY', primaryManagerEmployeeId))) {
    await assertValidManager(primaryManagerEmployeeId, companyId, 'Primary Manager');
  }
  if (secondaryManagerEmployeeId && !(await managerUnchanged('SECONDARY', secondaryManagerEmployeeId))) {
    await assertValidManager(secondaryManagerEmployeeId, companyId, 'Secondary Manager');
  }

  // employees.company_id is the legacy "home BU" column and still widens employeeScope() visibility, so it
  // must not keep pointing at a BU the employee was just unmapped from: move it to one of the employee's
  // remaining BUs (a Sub-BU / childless BU preferred), or clear it when no BU is left.
  let syncedHomeCompanyId;
  if (resolvedBusinessUnitIds !== null && existing.company_id != null && !resolvedBusinessUnitIds.includes(existing.company_id)) {
    if (resolvedBusinessUnitIds.length === 0) {
      syncedHomeCompanyId = null;
    } else {
      const remaining = await Company.findAll({
        where: { id: { [Op.in]: resolvedBusinessUnitIds }, is_deleted: false },
        attributes: ['id', 'parent_business_unit_id'],
        raw: true,
      });
      const parentIds = new Set(remaining.map((company) => company.parent_business_unit_id).filter((pid) => pid != null));
      const leaf = remaining.find((company) => !parentIds.has(company.id));
      syncedHomeCompanyId = leaf ? leaf.id : resolvedBusinessUnitIds[0];
    }
  }

  // Roles held right now - only needed to write the role-change audit entry after the save.
  const rolesBefore = resolvedRoleIds !== undefined ? await employeeRoleRepository.findRolesByEmployeeId(id) : null;

  const oldValues = existing.toJSON();
  let updated;

  await sequelize.transaction(async (transaction) => {
    const updatePayload = { ...employeeFields, updated_by: userId };
    if (email) updatePayload.email = email;
    if (syncedHomeCompanyId !== undefined) updatePayload.company_id = syncedHomeCompanyId;

    updated = await employeeRepository.update(id, updatePayload, companyId, { transaction });

    if (resolvedRoleIds !== undefined) {
      await employeeRoleRepository.replaceForEmployee(id, resolvedRoleIds, userId, transaction);

      // Section 6 of the PM redesign spec: if this update no longer grants
      // the Project Manager role, every Service PO mapping row where this
      // Employee was explicitly marked as PM must revert to a plain
      // employee mapping (is_project_manager -> false) — the mapping row
      // itself is never deleted, so the Employee keeps ordinary access to
      // every one of those Service POs. A no-op when the role is still held
      // (or was never held to begin with).
      const stillHoldsProjectManagerRole = employeeServicePOMappingService.hasUnrestrictedServicePOVisibility(
        resolvedRoles.map((role) => role.role_name)
      );
      if (!stillHoldsProjectManagerRole) {
        await employeeServicePOMappingService.clearProjectManagerAssignmentsForEmployee(id, userId, transaction);
      }
    }
    if (resolvedBusinessUnitIds !== null) {
      await employeeBusinessUnitRepository.replaceForEmployee(id, resolvedBusinessUnitIds, userId, transaction);
      await employeeBusinessUnitRoleExclusionRepository.clearForBusinessUnits(id, buExclusionsToClear, transaction);
      if (buExclusionsToAdd && buExclusionsToAdd.buIds.length > 0) {
        await employeeBusinessUnitRoleExclusionRepository.addExclusions(
          id, buExclusionsToAdd.buIds, buExclusionsToAdd.roleIds, userId, transaction
        );
      }
    }

    if (primaryManagerEmployeeId) {
      await upsertManagerMapping(id, 'PRIMARY', primaryManagerEmployeeId, companyId, userId, transaction);
    }
    if (secondaryManagerEmployeeId !== undefined) {
      if (secondaryManagerEmployeeId === null) {
        const existingSecondary = await managerEmployeeMappingRepository.findByEmployeeAndType(id, 'SECONDARY');
        if (existingSecondary) await existingSecondary.destroy({ transaction });
      } else {
        await upsertManagerMapping(id, 'SECONDARY', secondaryManagerEmployeeId, companyId, userId, transaction);
      }
    }
  });

  const updatedPlain = updated.toJSON();
  delete updatedPlain.password;

  await createAuditLog(
    userId,
    'UPDATE',
    'employees',
    id,
    oldValues,
    updatedPlain,
    ipAddress
  );

  // Role change audit - one dedicated entry (ROLE_CHANGE) whenever the set of roles actually changed, e.g.
  // HR -> Project Manager / Team Lead. Who did it and the role they acted in are stamped by createAuditLog.
  if (rolesBefore) {
    const beforeIds = new Set(rolesBefore.map((role) => role.id));
    const afterIds = new Set(resolvedRoleIds);
    const added = resolvedRoles.filter((role) => !beforeIds.has(role.id));
    const removed = rolesBefore.filter((role) => !afterIds.has(role.id));
    if (added.length > 0 || removed.length > 0) {
      const names = (roles) => roles.map((role) => role.role_name);
      const target = { employee_code: existing.employee_code, full_name: existing.full_name };
      await createAuditLog(
        userId,
        'ROLE_CHANGE',
        'employees',
        id,
        { ...target, role_ids: rolesBefore.map((role) => role.id), roles: names(rolesBefore) },
        {
          ...target,
          role_ids: resolvedRoleIds,
          roles: names(resolvedRoles),
          roles_added: names(added),
          roles_removed: names(removed),
          changed_by_self: String(userId) === String(id),
        },
        ipAddress
      );
    }
  }

  logger.info('Employee updated', { employeeId: id, userId });

  // Looked up by id only: access to this Employee was already authorized above, and after a Business Unit
  // unmap the old company_id scope no longer matches (the row would come back null and the save would 500).
  const refreshed = await employeeRepository.findByIdWithEmail(id, null);
  const [withManagers] = await attachManagers([toPlain(refreshed)]);
  const [withRolesAndBUs] = await attachRoleAndBusinessUnitInfo([withManagers]);
  return withRolesAndBUs;
};

/**
 * Soft-delete an employee.
 * Blocks deletion if the employee is allocated to any active Service PO.
 *
 * Object-level authorization — same fix and rationale as update() above:
 * an out-of-scope Employee 404s exactly like a nonexistent one, closing the
 * DELETE /employees/:id IDOR.
 *
 * @param {number} id
 * @param {number} userId
 * @param {string} ipAddress
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames } — see controller
 * @returns {Promise<Employee>}
 */
const deleteEmployee = async (id, userId, ipAddress = null, authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
  const employee = await employeeRepository.findByIdWithEmail(id, authContext.companyId, accessWhere);
  if (!employee) {
    throw notFoundError(`Employee with ID ${id} not found.`);
  }
  const companyId = employee.company_id;

  // Guard: do not deactivate an employee tied to an active PO
  const activeAllocations = await employeeRepository.findActiveAllocations(id, companyId);
  if (activeAllocations.length > 0) {
    const poNames = activeAllocations
      .map((r) => r.servicePO?.service_po_code || `PO#${r.service_po_id}`)
      .join(', ');
    throw conflictError(
      `Cannot deactivate employee. They are currently allocated to active Service PO(s): ${poNames}.`
    );
  }

  const oldValues = employee.toJSON();
  const deleted = await employeeRepository.softDelete(id, userId, companyId);

  await createAuditLog(
    userId,
    'DELETE',
    'employees',
    id,
    oldValues,
    deleted.toJSON(),
    ipAddress
  );

  logger.info('Employee soft-deleted', { employeeId: id, userId });

  return deleted;
};

/**
 * Return all active employees (lightweight list for dropdowns, allocation
 * pickers) — scoped via the same resolveEmployeeAccessWhere() every other
 * Employee read uses, so a company-less Admin/Entity Admin gets their own
 * owned-Company employees instead of every employee on the platform (the
 * GET /employees/active/list leak fix).
 *
 * `servicePOId`, when given, switches this into the Service PO -> Map
 * Employees screen's data source: instead of resolveEmployeeAccessWhere()'s
 * per-role scope (which, for a Project Manager/Manager/etc, is a narrow
 * "my own team" data-driven scope — appropriate for Employee Master, wrong
 * for a mapping picker), this returns every active Employee across the
 * caller's ENTIRE authorized Admin/company/tenant scope — the same
 * "ignore Business Unit, respect Admin scope" rule
 * employeeServicePOMappingService.getEmployeeOptionsForServicePO() already
 * implements and is tested against (reused here via
 * resolveEmployeeMappingScope(), not duplicated). Deliberately does NOT
 * narrow to the Service PO's own single company_id, and deliberately
 * ignores the caller's currently SELECTED Global Business Unit
 * (authContext.companyId) in favor of their full employeeBusinessUnits set
 * — a BU Admin whose selector is on BU 3 mapping a BU 7 PO still gets BU
 * 7 (and every other BU they manage)'s employees. Applies identically
 * whether the PO is Centralised (no company_id) or not — the caller's own
 * resolved scope is what matters, not the PO's.
 *
 * The Service PO itself is independently re-verified against the caller's
 * own tenant scope (employeeServicePOMappingService.resolveEmployeeMappingScope
 * + servicePORepository.findById — the FULL Business-Unit-membership scope,
 * not just the currently selected one) — an id outside that scope, or a
 * nonexistent one, 404s rather than silently falling back to the
 * unscoped/no-servicePOId behavior (a silent fallback would be
 * indistinguishable from "no scoping happened" to a caller testing this).
 *
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames, employeeBusinessUnits }
 * @param {number} [servicePOId] - when given, switches to the Admin/tenant-wide scope described above
 * @returns {Promise<Employee[]>}
 * @throws {{ statusCode: 404 }} servicePOId given but not found in the caller's tenant scope
 */
const getActiveEmployees = async (authContext, servicePOId, businessUnitId = null, query = {}) => {
  // Optional entityIds/businessUnitIds (comma-separated) — employees mapped to any of those
  // BUs (a Parent BU also covers its Sub-BUs); when both are sent the BU must belong to one of
  // the Entities. Supersedes the single X-Company-Id BU, same as GET /employees. Only narrows:
  // the caller's own accessWhere/scope below is still applied. Absent/empty = unchanged.
  const multiBusinessUnitIds = await resolveMultiBusinessUnitFilter(query);
  if (multiBusinessUnitIds) businessUnitId = multiBusinessUnitIds;

  if (!servicePOId) {
    const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
    const employees = await employeeRepository.getActiveEmployees(authContext.companyId, accessWhere, businessUnitId);
    return attachBusinessUnitInfo(employees.map(toPlain));
  }

  // resolveEmployeeMappingScope() (not resolveActorCompanyScope()) — a
  // multi-BU BU Admin/Project Manager/Delivery Head must be able to reach
  // a Service PO in ANY of their managed BUs, not just whichever one is
  // currently selected.
  const tenantScope = await employeeServicePOMappingService.resolveEmployeeMappingScope(authContext);
  const po = await servicePORepository.findById(servicePOId, tenantScope, authContext.employeeId);
  if (!po) {
    const err = new Error(`Service PO #${servicePOId} was not found.`);
    err.statusCode = 404;
    throw err;
  }

  // resolveEmployeeMappingAccessScope() (not resolveEmployeeMappingScope()
  // directly) — for an Admin/Entity Admin this preserves
  // resolveEmployeeAccessWhere()'s "employee I directly created but haven't
  // assigned a Business Unit to yet" fallback; see that function's doc
  // comment in employeeServicePOMappingService.js.
  const { companyId: employeeScopeId, accessWhere: employeeAccessWhere } =
    await employeeServicePOMappingService.resolveEmployeeMappingAccessScope(authContext);
  const employees = await employeeRepository.getActiveEmployees(employeeScopeId, employeeAccessWhere, businessUnitId);
  return attachBusinessUnitInfo(employees.map(toPlain));
};

/**
 * Resolve the optional `entityIds` / `businessUnitIds` (comma-separated) query filters of an
 * Employee option list into the Business Unit ids employees must be mapped to.
 * - businessUnitIds: a Parent BU also pulls in its Sub-BUs; a Sub-BU / childless BU stays as is.
 * - entityIds: the Companies under those Entities; with businessUnitIds too, the BU must belong
 *   to one of them (AND).
 * Same rule GET /employees applies inline (see getAll()).
 *
 * @param {object} query - req.query
 * @returns {Promise<number[]|null>} null when neither filter is sent (caller keeps its current behaviour)
 */
async function resolveMultiBusinessUnitFilter(query = {}) {
  const requestedEntityIds = parseIdList(query.entityIds);
  const requestedBusinessUnitIds = parseIdList(query.businessUnitIds);
  if (!requestedEntityIds && !requestedBusinessUnitIds) return null;

  let businessUnitIds = requestedBusinessUnitIds
    ? await companyAccessControlService.expandBusinessUnitIdsWithDescendants(requestedBusinessUnitIds)
    : null;
  if (requestedEntityIds) {
    const companiesUnderEntities = await Company.findAll({
      where: { entity_id: { [Op.in]: requestedEntityIds }, is_deleted: false },
      attributes: ['id'],
    });
    const entityCompanyIds = companiesUnderEntities.map((c) => c.id);
    businessUnitIds = businessUnitIds
      ? businessUnitIds.filter((id) => entityCompanyIds.includes(id))
      : entityCompanyIds;
  }
  return businessUnitIds;
}

/**
 * Return eligible candidates for Primary/Secondary Manager selection — the
 * Employee Create/Edit form's manager dropdowns. Same eligibility rule
 * assertValidManager() enforces at create()/update() time (holds the Team
 * Lead role directly), resolved once here via a single Employee<->Role join
 * rather than per-candidate — so a value offered in the dropdown is always
 * one create()/update() will actually accept, and the frontend never needs
 * to N+1 a per-row mappings fetch to figure out who's eligible.
 *
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames }
 * @returns {Promise<{ id: number, employee_code: string, full_name: string, designation: string|null, status: string }[]>}
 */
const getEligibleManagers = async (authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
  const teamLeadRoleId = await resolveTeamLeadRoleId();
  const employees = await employeeRepository.findEligibleManagers(authContext.companyId, [teamLeadRoleId], accessWhere);
  return employees.map((employee) => ({
    id: employee.id,
    employee_code: employee.employee_code,
    full_name: employee.full_name,
    designation: employee.designation,
    status: employee.status,
  }));
};

/**
 * Return eligible candidates for Service PO Delivery Head selection —
 * every active, non-deleted Employee in the caller's own Company. Shapes
 * each row to the field set the Delivery Head picker needs: `email` is
 * sourced from the Employee's linked User account (Employee itself
 * carries no email — see database/migrations/
 * 20260842_employees_drop_login_columns.sql), `null` if that Employee has
 * no linked User yet.
 *
 * Scoped via resolveEmployeeAccessWhere() — same leak fix as
 * getActiveEmployees() above (GET /employees/eligible-delivery-heads).
 *
 * @param {object} authContext - { userId, employeeId, companyId, hierarchyRank, roleNames }
 * @returns {Promise<{ id: number, employee_code: string, employee_name: string, email: string|null, status: string, company_id: number }[]>}
 */
const getEligibleDeliveryHeads = async (authContext) => {
  const accessWhere = await employeeAccessControlService.resolveEmployeeAccessWhere(authContext);
  const employees = await employeeRepository.getEligibleDeliveryHeads(authContext.companyId, accessWhere);

  return employees.map((employee) => ({
    id: employee.id,
    employee_code: employee.employee_code,
    employee_name: employee.full_name,
    email: employee.email || null,
    status: employee.status,
    company_id: employee.company_id,
  }));
};

module.exports = {
  getAll,
  getById,
  getByIdWithEmail,
  getMappings,
  getBusinessUnits,
  create,
  update,
  delete: deleteEmployee,
  getActiveEmployees,
  getEligibleDeliveryHeads,
  getEligibleManagers,
};
