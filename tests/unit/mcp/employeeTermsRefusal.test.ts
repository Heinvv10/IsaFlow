/** create_employee / update_employee name the work terms they do not take, instead of dropping them silently. */
import { describe, expect, it } from 'vitest';
import { refuseEmployeeTermArgs } from '@/lib/mcp/tools/employeeTermsRefusal';

describe('refuseEmployeeTermArgs', () => {
  it('passes arguments that carry no work term', () => {
    expect(refuseEmployeeTermArgs({ first_name: 'A', employment_type: 'permanent' })).toBeNull();
  });

  it('refuses employment_type director, in either spelling: the tax status is what makes a director', () => {
    for (const args of [{ employment_type: 'director' }, { employmentType: 'director' }, { employment_type: 'Director' }, { employment_type: ' DIRECTOR ' }, { employmentType: 'dIrEcToR' }]) {
      const out = refuseEmployeeTermArgs(args);
      expect(out?.isError).toBe(true);
      expect(JSON.stringify(out)).toContain('tax status to Director');
    }
  });

  it('refuses the camelCase spelling too', () => {
    const out = refuseEmployeeTermArgs({ taxStatus: 'director', hourlyRate: 10 });
    expect(JSON.stringify(out)).toContain('taxStatus, hourlyRate');
  });

  it('refuses each term by name', () => {
    const out = refuseEmployeeTermArgs({ tax_status: 'director', occupation: 'Welder', hourly_rate: 0 });
    expect(out?.isError).toBe(true);
    expect(JSON.stringify(out)).toContain('tax_status, occupation, hourly_rate');
  });

  it('refuses a PSP entity type in either spelling, alone (wave 6 PSP): never a silent success that moved nothing', () => {
    for (const args of [{ employee_id: 'e1', psp_entity_type: 'trust' }, { employee_id: 'e1', pspEntityType: 'trust' }]) {
      const out = refuseEmployeeTermArgs(args);
      expect(out?.isError).toBe(true);
      expect(JSON.stringify(out)).toContain(Object.keys(args)[1]!);
    }
  });

  it('refuses the Sunday-work flag in either spelling (#1662): it prices FibreFlow Sunday hours', () => {
    for (const k of ['ordinarily_works_sundays', 'ordinarilyWorksSundays']) {
      const out = refuseEmployeeTermArgs({ employee_id: 'e1', [k]: true });
      expect(out?.isError, k).toBe(true);
      expect(JSON.stringify(out)).toContain(k);
    }
  });

  it('refuses the PSP entity particulars in either spelling (wave 6 PSP-H)', () => {
    for (const k of ['psp_entity_name', 'pspEntityName', 'psp_registration_number', 'pspRegistrationNumber', 'psp_tax_reference', 'pspTaxReference']) {
      const out = refuseEmployeeTermArgs({ employee_id: 'e1', [k]: 'x' });
      expect(out?.isError, k).toBe(true);
      expect(JSON.stringify(out)).toContain(k);
    }
  });
});
