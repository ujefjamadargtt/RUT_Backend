'use strict';

const { Op } = require('sequelize');
const companyAccessControlService = require('./companyAccessControlService');
const managerEmployeeMappingRepository = require('../repositories/managerEmployeeMappingRepository');
const teamMappingRepository = require('../repositories/teamMappingRepository');
const employeeRepository = require('../repositories/employeeRepository');
const employeeServicePOMappingRepository = require('../repositories/employeeServicePOMappingRepository');

/**
 * True for any "BU Admin peer" role — hierarchy_rank NULL, capability/form
 * access driven entirely by role_capabilities/role_form_mapping rather than
 * a numeric rank (HR, BU Head, and any future custom role created the same
 * way via the dynamic Role CRUD — e.g. "Delivery Ops").
 * These roles are meant to see the SAME Company-wide Employee Master view
 * BU Admin does, not an individually-mapped "own team" subset.
 *
 * Project Manager is the ONE NULL-rank role that is NOT a BU Admin peer —
 * it keeps its own data-driven "own team" scope (team_mappings), resolved
 * by the generic branch further down — so it's explicitly excluded here.
 * (Team Lead/Employee are also individually-mapped, but both carry an
 * explicit integer hierarchy_rank, so they never reach this check at all.)
 *
 * @param {number|null} hierarchyRank
 * @param {string[]} roleNames
 * @returns {boolean}
 */
function isBuAdminPeerRole(hierarchyRank, roleNames = []) {
  if (hierarchyRank != null) return false;
  return !roleNames.some((r) => (r || '').toLowerCase() === 'project manager');
}

/**
 * True when a BU Admin peer role (see isBuAdminPeerRole above) should be
 * denied WRITE access to Employee Master — i.e. its own `roles.permission`
 * is 'Read', not 'Read & Write' (the Role Master's own read/write toggle,
 * historically seeded but never enforced anywhere server-side — see
 * employee.routes.js's PUT/DELETE handlers).
 *
 * HR is excluded even though HR's own `permission` also happens to be
 * 'Read' — HR's write access to Employee Master comes from its
 * hr.create_employee/hr.manage_employee capabilities, seeded independently
 * of this field, so `permission` was never meant to gate HR.
 *
 * @param {{ hierarchyRank: number|null, roleNames: string[], rolePermission: string|null }} authContext
 * @returns {boolean}
 */
function isReadOnlyBuAdminPeer({ hierarchyRank, roleNames = [], rolePermission }) {
  if (!isBuAdminPeerRole(hierarchyRank, roleNames)) return false;
  if (roleNames.some((r) => (r || '').toLowerCase() === 'hr')) return false;
  return rolePermission === 'Read';
}

/**
 * Centralized Employee object-level authorization (fixes the GET
 * /employees/:id IDOR/BOLA finding — an authenticated caller of ANY role
 * could previously read any Employee record in scope purely by guessing/
 * incrementing the ID, because employeeRepository's company_id filter is a
 * no-op for Admin/Entity Admin, who never get req.companyId populated —
 * see resolveCompany.js — and every other role had no per-object check at
 * all beyond "same company").
 *
 * Returns a Sequelize `where` fragment expressing exactly the set of
 * Employees the caller may read, to be merged into the SAME query that
 * already 404s when a row doesn't exist — an out-of-scope Employee and a
 * genuinely nonexistent one produce the identical "not found" response, so
 * this never discloses whether a given ID exists (see employeeService.js's
 * getByIdWithEmail/getAll).
 *
 * Existing role hierarchy only (roles.hierarchy_rank — see
 * src/config/roleHierarchy.js and roleHierarchyService.js); no new RBAC
 * concept is introduced here:
 *   1 Platform Admin  - never reaches business routes (auth.js blocks it).
 *   2 Admin           - scoped to their own sub-hierarchy: their OWN
 *                       Employee Master record (an Admin is also an
 *                       Employee and must appear in Employee Master like
 *                       anyone else), plus Employees they directly created,
 *                       plus every Employee in a Company
 *                       under an Entity they own (transitively, via Entity
 *                       Admins they created) — the same scope
 *                       requireAdmin.js/entityRepository.findIdsOwnedByAdmin()
 *                       already give Admin for Company/Entity Master, so a
 *                       second, unrelated Admin account never sees the
 *                       first Admin's Employees.
 *   3 Entity Admin    - scoped to Companies under Entities they own.
 *   4 BU Admin        - scoped to their own Company.
 *   5 Project Admin   - scoped to their own Company (no Project Admin ->
 *                       Project Manager/Employee mapping table exists yet
 *                       to narrow this further — see the doc comment below).
 *   6 Project Manager- their own Employee record, plus every Employee
 *                       mapped to a Team Lead on their team (team_mappings).
 *   7 Team Lead       - their own Employee record, plus every Employee
 *                       mapped to them (manager_employee_mappings; renamed
 *                       from "Manager" — 20260897_rename_manager_role_to_
 *                       team_lead.sql — same role_id/tables/columns).
 *   8 Employee        - their own Employee record only.
 *   HR (no rank)      - scoped to their own Company.
 *
 * Team Lead/Project Manager scope is resolved the same DATA-DRIVEN way
 * resolveEmployeeScope() (timesheetApprovalReportService.js) and
 * assertOwnEmployee() (managerSelfServiceService.js) already do: whoever
 * the mapping tables say is a Team Lead/Project Manager for an Employee gets
 * that access, regardless of their role name/rank — a User's PRIMARY role
 * can be anything and they can still hold a Secondary Team Lead mapping (a
 * real, already-seen case). This is computed unconditionally for every
 * caller below their own tier, not gated behind a role-name check, so it
 * also naturally covers a caller who holds Team Lead/Project Manager as an
 * ADDITIONAL operational role (see database/migrations/
 * 20260850_add_user_additional_roles.sql) on top of a different primary
 * role — the union-of-roles behavior required for multi-role accounts.
 *
 * KNOWN GAP (documented, not invented around): Project Admin and BU Admin
 * both have a `*.view_mapped_employees` capability seeded in
 * role_capabilities, implying an intended narrower-than-company-wide scope,
 * but no mapping table backing either capability exists in the schema
 * today (only Team Lead -> Employee and Project Manager -> Team Lead do).
 * Falling back to company-wide for these two tiers is the tightest bound
 * the EXISTING schema supports without inventing a new mapping table; it
 * still closes the reported cross-company/ID-guessing vulnerability. A
 * true fix for the finer-grained restriction needs a real Project
 * Admin/BU Admin employee-mapping table first.
 *
 * @param {object} authContext
 * @param {number} authContext.userId - req.userId
 * @param {number|null} authContext.employeeId - req.employeeId (caller's own linked Employee, if any)
 * @param {number|null} authContext.companyId - req.companyId (undefined/null for Admin/Entity Admin,
 *   and for a multi-BU BU-tier caller who omitted X-Company-Id on an endpoint
 *   that doesn't require it — see employeeBusinessUnits below for that case)
 * @param {number|null} authContext.hierarchyRank - req.hierarchyRank (primary role only)
 * @param {string[]} authContext.roleNames - req.userRoles (primary + active additional roles)
 * @param {boolean} [authContext.widenToMappedBus] - BU tier only: scope to ALL mapped BUs, not just the active one (single-Employee read/update/mappings)
 * @param {number[]} [authContext.employeeBusinessUnits] - the caller's own mapped Business Unit
 *   ids, plain numbers (req.employeeBusinessUnits mapped to ids by the controller) — fallback
 *   scope for the BU Admin/Project Admin/BU-Admin-peer branch below when companyId is unset
 *   (see resolveEmployeeListCompanyScope.js's doc comment for why that happens)
 * @returns {Promise<object>} a Sequelize `where` fragment; `{}` means unrestricted
 */
const resolveEmployeeAccessWhere = async ({ userId, employeeId, companyId, hierarchyRank, roleNames = [], employeeBusinessUnits = [], widenToMappedBus = false }) => {
  // Admin (rank 2) — scoped to their OWN sub-hierarchy, not the whole
  // platform: reuses entityRepository.findIdsOwnedByAdmin() (the same
  // "Entities this Admin owns, transitively via Entity Admins they
  // created" resolution requireAdmin.js/requireEntityAdminOrAdmin.js
  // already use for Company/Entity Master), so a second, unrelated Admin
  // account never sees the first Admin's Employees. Three components,
  // unioned:
  //   - the Admin's own Employee Master record (an Admin is also an
  //     Employee and must be listed/fetchable like any other, not hidden
  //     because of their Admin role);
  //   - every Employee this Admin directly created (Entity Admins/BU
  //     Admins/BU Heads minted via employeeService.create — these often
  //     have company_id NULL, so they'd be invisible to the company_id-IN
  //     clause below on their own);
  //   - every Employee belonging to a Company under an Entity this Admin
  //     owns (transitively) — the regular business Employees within that
  //     sub-hierarchy.
  if (hierarchyRank === 2) {
    // admin_id = the tenant an Employee belongs to (set at create from the creator's BU / the Admin
    // itself). It is what keeps an Employee created by this Admin's HR / BU Admin visible after that
    // Employee was unmapped from every BU (no company_id, no BU membership, created_by = the HR).
    const ownWhere = { [Op.or]: [{ id: employeeId }, { created_by: employeeId }, { admin_id: employeeId }] };
    const companyIds = await companyAccessControlService.resolveOwnedCompanyIds(hierarchyRank, employeeId);
    if (companyIds.length === 0) {
      return ownWhere;
    }
    return { [Op.or]: [ownWhere, await employeeRepository.employeeScope(companyIds)] };
  }

  // Entity Admin (rank 3) — every Company under an Entity they own.
  if (hierarchyRank === 3) {
    const companyIds = await companyAccessControlService.resolveOwnedCompanyIds(hierarchyRank, employeeId);
    if (companyIds.length === 0) return { id: -1 };
    return employeeRepository.employeeScope(companyIds);
  }

  // BU Admin / Project Admin / any BU Admin peer role (HR, BU Head, and any
  // future custom role — see isBuAdminPeerRole above) — own Company only.
  // See the KNOWN GAP note above for why Project Admin/BU Admin stop at
  // company-wide. employeeScope() (not a bare company_id filter) because a
  // target Employee created after the Employee-Business-Unit redesign never
  // gets its own company_id populated — see employeeRepository.js's doc
  // comment on employeeScope() — a bare company_id match would 404/hide them.
  if (hierarchyRank === 4 || hierarchyRank === 5 || isBuAdminPeerRole(hierarchyRank, roleNames)) {
    // companyId is unset for a multi-BU caller in this tier who omitted
    // X-Company-Id on a route that doesn't require it (Employee Master's GET
    // / — see resolveEmployeeListCompanyScope.js) — fall back to every
    // Business Unit they're mapped to rather than denying them everything.
    // widenToMappedBus — single-Employee read/update/mappings: a multi-BU BU Admin may act on an
    // Employee in ANY of their mapped BUs, not only the one currently active in X-Company-Id
    // (otherwise an Employee in another of their own BUs 404s as "not found").
    const useAllMapped = widenToMappedBus && employeeBusinessUnits.length > 0;
    let scopeIds = companyId != null && !useAllMapped ? companyId : employeeBusinessUnits;
    if (!scopeIds || (Array.isArray(scopeIds) && scopeIds.length === 0)) return { id: -1 };
    // BU Hierarchy / Sub-BU support — a caller mapped only to a Parent BU
    // (no individual Sub-BU mapping) still reaches its Sub-BUs' employees,
    // same "mapped to parent -> reaches the whole subtree" rule as every
    // other BU reach resolution (companyAccessControlService.resolveReportCompanyScope).
    // No-op when companyId is a single scalar (a BU-scoped actor's own
    // active BU is never widened) or when no hierarchy is configured.
    if (Array.isArray(scopeIds)) {
      scopeIds = await companyAccessControlService.expandBusinessUnitIdsWithDescendants(scopeIds);
    }
    return employeeRepository.employeeScope(scopeIds);
  }

  // Everyone else (Project Manager, Team Lead, Employee, and anyone holding
  // either as an additional role) — individual, data-driven scope: their
  // own Employee record, plus whoever manager_employee_mappings/
  // team_mappings actually say they manage.
  if (!companyId) {
    return { id: -1 };
  }

  const employeeIds = new Set();
  if (employeeId) employeeIds.add(employeeId);

  const [managedDirectly, spaTeam] = await Promise.all([
    managerEmployeeMappingRepository.findByManager(employeeId, companyId),
    teamMappingRepository.findByServicePOAdmin(employeeId, companyId),
  ]);
  managedDirectly.forEach((m) => employeeIds.add(m.employee_id));

  // Project Manager of a Service PO: everyone mapped to the POs they are flagged PM on is on
  // their team too, even without a Primary/Secondary Manager mapping to them.
  const poTeamIds = await employeeServicePOMappingRepository.findEmployeeIdsOnProjectManagerPOs(employeeId, companyId);
  poTeamIds.forEach((id) => employeeIds.add(id));

  if (spaTeam.length > 0) {
    const managerEmployeeIds = spaTeam.map((t) => t.manager_employee_id);
    const teamMappings = await managerEmployeeMappingRepository.findByManagerEmployeeIds(managerEmployeeIds, companyId);
    teamMappings.forEach((m) => employeeIds.add(m.employee_id));
  }

  if (employeeIds.size === 0) {
    return { id: -1 };
  }

  const buScoped = { id: { [Op.in]: [...employeeIds] }, ...(await employeeRepository.employeeScope(companyId)) };
  if (poTeamIds.length === 0) return buScoped;

  // A PO belongs to one BU but an employee mapped to it may be a member of a different BU only
  // (live: PO in BU 37, employees in BU 40). Intersecting those employees with employeeScope()
  // silently dropped them from the PM's dropdown/reports, so the PO roster - already limited to
  // POs of the selected BU above - is exempt from the BU-membership test.
  return { [Op.or]: [buScoped, { id: { [Op.in]: poTeamIds } }] };
};

const SELF_MAPPING_NOT_ALLOWED_MESSAGE =
  "You can't change your own roles, Business Units or Service POs. Ask another admin to update your mapping.";

/**
 * A caller whose ACTIVE role is "BU Admin" may map every other Employee in their reach but never
 * their OWN record: roles, Business Units / Sub-BUs and Service PO mappings (incl. the Project
 * Manager flag). Call it from every such write BEFORE any write/transaction starts.
 *
 * Only the BU Admin role is affected — Admin, Entity Admin, Platform Admin, HR, BU Head and every
 * other role are unchanged. `authContext.roleNames` is the session's ACTIVE role names (req.userRoles).
 *
 * @param {{ employeeId: number|string|null, roleNames?: string[] }} authContext
 * @param {number|string|null|undefined} targetEmployeeId - the Employee whose mapping is being written
 * @throws {Error} 403 code SELF_MAPPING_NOT_ALLOWED
 */
function assertNotSelfMappingForBuAdmin(authContext, targetEmployeeId) {
  if (!authContext || targetEmployeeId == null || authContext.employeeId == null) return;
  const isBuAdmin = (authContext.roleNames || []).some((r) => String(r || '').trim().toLowerCase() === 'bu admin');
  if (!isBuAdmin || String(authContext.employeeId) !== String(targetEmployeeId)) return;
  const err = new Error(SELF_MAPPING_NOT_ALLOWED_MESSAGE);
  err.statusCode = 403;
  err.code = 'SELF_MAPPING_NOT_ALLOWED';
  throw err;
}

module.exports = {
  resolveEmployeeAccessWhere, isBuAdminPeerRole, isReadOnlyBuAdminPeer,
  assertNotSelfMappingForBuAdmin, SELF_MAPPING_NOT_ALLOWED_MESSAGE,
};
