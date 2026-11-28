import * as fs from 'fs';
import * as path from 'path';

// ── Workday-style CSV Import ──────────────────────────────────────────
//
// Expects a CSV exported from an HR tool (Workday, BambooHR, Gusto, ADP)
// with columns matching real Workday custom report exports:
//
//   employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
//
// No Ethereum addresses — those are provisioned after import.
//
// Required columns: employee_id, name, title, salary
// Optional columns: manager_id, department, email, management_level, is_manager, worker_type
//
// management_level values (Workday standard):
//   CEO, C-Type Executive, Executive Vice President, Vice President,
//   Senior Director, Director, Manager, Supervisor, Individual Contributor
//
// is_manager: true/false (Workday "Is Manager" field)
// worker_type: Employee, Contingent Worker (Workday "Worker Type" / Category)
//
// Example CSV:
//   employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
//   EMP001,Alice Chen,Chief Executive Officer,450000,,Executive,alice@acme.com,CEO,true,Employee
//   EMP002,Bob Silva,Chief Financial Officer,380000,EMP001,Finance,bob@acme.com,C-Type Executive,true,Employee
//   EMP003,Carlos Rivera,VP Engineering,280000,EMP001,Engineering,carlos@acme.com,Vice President,true,Employee
//   EMP004,Dana Park,Senior Engineer,130000,EMP003,Engineering,dana@acme.com,Individual Contributor,false,Employee
//   EMP005,Evan Costa,Engineer,110000,EMP003,Engineering,evan@acme.com,Individual Contributor,false,Employee

export type ManagementLevel =
  | 'CEO'
  | 'C-Type Executive'
  | 'Executive Vice President'
  | 'Vice President'
  | 'Senior Director'
  | 'Director'
  | 'Manager'
  | 'Supervisor'
  | 'Individual Contributor';

export const MANAGEMENT_LEVELS: ManagementLevel[] = [
  'CEO',
  'C-Type Executive',
  'Executive Vice President',
  'Vice President',
  'Senior Director',
  'Director',
  'Manager',
  'Supervisor',
  'Individual Contributor',
];

export const APPROVAL_LEVELS: ManagementLevel[] = [
  'CEO',
  'C-Type Executive',
  'Executive Vice President',
  'Vice President',
  'Senior Director',
  'Director',
];

export interface CsvEmployee {
  employeeId: string;
  name: string;
  title: string;              // job title from HR system
  salary: number;             // annual salary in USD
  managerId?: string;         // references another employee_id
  department?: string;
  email?: string;
  managementLevel?: ManagementLevel;
  isManager?: boolean;
  workerType?: string;        // Employee, Contingent Worker
}

export function parseCsv(filePath: string): CsvEmployee[] {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`CSV file not found: ${absPath}`);
  }

  const raw = fs.readFileSync(absPath, 'utf-8');
  const lines = raw.trim().split('\n');

  if (lines.length < 2) {
    throw new Error('CSV must have a header row and at least one data row');
  }

  const header = parseCsvRow(lines[0]).map(h => h.trim().toLowerCase());

  const idIdx = header.indexOf('employee_id');
  const nameIdx = header.indexOf('name');
  const titleIdx = header.indexOf('title');
  const salaryIdx = header.indexOf('salary');
  const managerIdx = header.indexOf('manager_id');
  const deptIdx = header.indexOf('department');
  const emailIdx = header.indexOf('email');
  const mgmtLevelIdx = header.indexOf('management_level');
  const isManagerIdx = header.indexOf('is_manager');
  const workerTypeIdx = header.indexOf('worker_type');

  // Accept common aliases
  const titleIdxAlt = titleIdx >= 0 ? titleIdx : header.indexOf('role');
  const salaryIdxAlt = salaryIdx >= 0 ? salaryIdx : header.indexOf('annual_salary');
  const idIdxAlt = idIdx >= 0 ? idIdx : header.indexOf('id');
  const mgmtLevelIdxAlt = mgmtLevelIdx >= 0 ? mgmtLevelIdx : header.indexOf('level');

  if (idIdxAlt === -1 || nameIdx === -1 || titleIdxAlt === -1 || salaryIdxAlt === -1) {
    throw new Error(
      'CSV must have columns: employee_id, name, title (or role), salary (or annual_salary).\n' +
      'Optional: manager_id, department, email, management_level, is_manager, worker_type'
    );
  }

  const employees: CsvEmployee[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]).map(c => c.trim());
    if (cols.length < 4 || cols.every(c => !c)) continue;

    const employeeId = cols[idIdxAlt];
    const name = cols[nameIdx];
    const title = cols[titleIdxAlt];
    const salaryStr = cols[salaryIdxAlt].replace(/[$,]/g, '');
    const salary = parseFloat(salaryStr);

    if (!employeeId || !name || !title) {
      throw new Error(`Missing required field at line ${i + 1}`);
    }
    if (isNaN(salary) || salary < 0) {
      throw new Error(`Invalid salary at line ${i + 1}: ${cols[salaryIdxAlt]}`);
    }

    const managementLevel = mgmtLevelIdxAlt >= 0 && cols[mgmtLevelIdxAlt]
      ? cols[mgmtLevelIdxAlt] as ManagementLevel
      : undefined;
    const isManager = isManagerIdx >= 0 && cols[isManagerIdx]
      ? cols[isManagerIdx].toLowerCase() === 'true' || cols[isManagerIdx] === '1'
      : undefined;
    const workerType = workerTypeIdx >= 0 && cols[workerTypeIdx]
      ? cols[workerTypeIdx]
      : undefined;

    employees.push({
      employeeId,
      name,
      title,
      salary,
      managerId: managerIdx >= 0 && cols[managerIdx] ? cols[managerIdx] : undefined,
      department: deptIdx >= 0 ? cols[deptIdx] || undefined : undefined,
      email: emailIdx >= 0 ? cols[emailIdx] || undefined : undefined,
      managementLevel,
      isManager,
      workerType,
    });
  }

  return employees;
}

// Minimal CSV row parser (handles quoted fields with commas)
function parseCsvRow(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export function generateSampleCsv(filePath: string): void {
  const sample = `employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
EMP001,James Whitfield,Chief Executive Officer,450000,,Executive,james@acme.com,CEO,true,Employee
EMP002,Sofia Mendez,Chief Financial Officer,380000,EMP001,Finance,sofia@acme.com,C-Type Executive,true,Employee
EMP003,Raj Patel,Chief Operating Officer,370000,EMP001,Operations,raj@acme.com,C-Type Executive,true,Employee
EMP004,Linda Chen,VP Engineering,280000,EMP001,Engineering,linda@acme.com,Vice President,true,Employee
EMP005,Marcus Oliveira,VP Operations,260000,EMP003,Operations,marcus@acme.com,Vice President,true,Employee
EMP006,Ana Rivera,Finance Director,220000,EMP002,Finance,ana@acme.com,Director,true,Employee
EMP007,David Kim,Engineering Manager,175000,EMP004,Engineering,david@acme.com,Manager,true,Employee
EMP008,Priya Sharma,Senior Engineer,140000,EMP007,Engineering,priya@acme.com,Individual Contributor,false,Employee
EMP009,Carlos Santos,Senior Engineer,135000,EMP007,Engineering,carlos@acme.com,Individual Contributor,false,Employee
EMP010,Emma Johnson,Engineer,115000,EMP007,Engineering,emma@acme.com,Individual Contributor,false,Employee
EMP011,Tomas Silva,Operations Manager,130000,EMP005,Operations,tomas@acme.com,Manager,true,Employee
EMP012,Lucia Ferreira,Operations Supervisor,95000,EMP011,Operations,lucia@acme.com,Supervisor,true,Employee
EMP013,John Davis,Senior Technician,82000,EMP012,Operations,john@acme.com,Individual Contributor,false,Employee
EMP014,Maria Costa,Technician,75000,EMP012,Operations,maria@acme.com,Individual Contributor,false,Employee
EMP015,Ahmed Hassan,HR Partner,98000,EMP006,Human Resources,ahmed@acme.com,Individual Contributor,false,Employee
EMP016,Yuki Tanaka,Payroll Specialist,85000,EMP006,Finance,yuki@acme.com,Individual Contributor,false,Employee
EMP017,Pedro Alvarez,Field Service Technician,72000,EMP012,Operations,pedro@acme.com,Individual Contributor,false,Contingent Worker
EMP018,Sarah O'Brien,IT Administrator,105000,EMP004,IT,sarah@acme.com,Individual Contributor,false,Employee`;

  fs.writeFileSync(filePath, sample);
  console.log(`  ✓ Sample Workday-style CSV written to ${filePath}`);
  console.log('  Columns: employee_id, name, title, salary, manager_id, department, email, management_level, is_manager, worker_type');
  console.log('  Hierarchy: CEO → CFO/COO → VPs → Directors → Managers → Supervisors → ICs');
  console.log('  No Ethereum addresses — accounts are provisioned after import.');
}
