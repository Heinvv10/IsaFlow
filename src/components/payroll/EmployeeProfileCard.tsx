/**
 * Payroll Employee Profile card — editable profile fields + Save button.
 * Used by /payroll/employees/[id].
 */
import { useEffect, useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import { DateField } from '@/components/ui/DateField';
import { todayInSast } from '@/lib/saDateParser';
import { PreValidationLine } from './preValidation/PreValidationLine';

export interface Employee {
  id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
  employmentType: 'permanent' | 'contract' | 'casual' | 'director';
  startDate: string;
  endDate?: string;
  taxNumber?: string;
  idNumber?: string;
  dateOfBirth?: string;
  uifExcluded: boolean;
  medicalAidMainMember: boolean;
  medicalAidDependantsCount: number;
  s18aReceiptHeld: boolean;
  costCentreId?: string | null;
  payScaleId?: string | null;
  occupationalLevelId?: string | null;
  paymentMethod?: 'eft' | 'cash';
  taxStatus?: 'employee' | 'director' | 'independent_contractor' | 'personal_service_provider';
  /** Wave 6 PSP (migration 1013): set exactly for a personal service provider. */
  pspEntityType?: 'company' | 'trust' | null;
  /** Wave 6 PSP-H (migration 1015): the entity particulars of a PSP's H certificate. */
  pspEntityName?: string | null;
  pspRegistrationNumber?: string | null;
  pspTaxReference?: string | null;
  payBasis?: 'monthly' | 'hourly' | 'daily';
  hoursPerWeek?: number | null;
  ordinarilyWorksSundays?: boolean;
  hoursPerDay?: number | null;
  hourlyRate?: number | null;
  dailyRate?: number | null;
  occupation?: string | null;
  /** ETI Act s6(b), migration 976: null or sa_id = the ID number decides. */
  etiIdDocument?: 'sa_id' | 'asylum_seeker_permit' | 'refugee_id' | null;
}

interface Props {
  employee: Employee;
  onChange: (e: Employee) => void;
  onSave: () => void;
  saving: boolean;
}

const field = 'w-full px-3 py-2 rounded-lg bg-[var(--ff-bg-tertiary)] border border-[var(--ff-border-primary)] text-[var(--ff-text-primary)] text-sm focus:outline-none focus:ring-1 focus:ring-teal-500';
const label = 'mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300'; // as FieldFrame's, beside the DateFields

export function EmployeeProfileCard({ employee, onChange, onSave, saving }: Props) {
  // A refused date reaches onChange as null, which would save as "cleared": Save waits until it is fixed.
  const [refused, setRefused] = useState({ dateOfBirth: false, endDate: false });
  // The flags belong to the typed text of one record: a different employee starts clean.
  useEffect(() => setRefused({ dateOfBirth: false, endDate: false }), [employee.id]);
  const track = (k: 'dateOfBirth' | 'endDate') => (valid: boolean) => setRefused(r => ({ ...r, [k]: !valid }));
  return (
    <section className="rounded-lg border border-[var(--ff-border-primary)] bg-[var(--ff-surface-primary)] p-4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-[var(--ff-text-primary)]">Profile</h2>
        <button
          onClick={onSave}
          disabled={saving || refused.dateOfBirth || refused.endDate}
          className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 disabled:opacity-50 text-white text-xs font-medium"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
          Save
        </button>
      </div>
      <PreValidationLine employeeId={employee.id} />
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label htmlFor="employee-first-name" className={label}>First name</label>
          <input id="employee-first-name" className={field} value={employee.firstName}
            onChange={e => onChange({ ...employee, firstName: e.target.value })} />
        </div>
        <div>
          <label htmlFor="employee-last-name" className={label}>Last name</label>
          <input id="employee-last-name" className={field} value={employee.lastName}
            onChange={e => onChange({ ...employee, lastName: e.target.value })} />
        </div>
        <div>
          <label htmlFor="employee-tax-number" className={label}>Tax number</label>
          <input id="employee-tax-number" className={field} value={employee.taxNumber ?? ''}
            onChange={e => onChange({ ...employee, taxNumber: e.target.value })} />
        </div>
        <div>
          <label htmlFor="employee-id-number" className={label}>ID number</label>
          <input id="employee-id-number" className={field} value={employee.idNumber ?? ''}
            onChange={e => onChange({ ...employee, idNumber: e.target.value })} />
        </div>
        <DateField label="Date of birth" value={employee.dateOfBirth?.slice(0, 10) || null} maxDate={todayInSast()}
          maxMessage="Date of birth cannot be in the future." resetKey={employee.id}
          onChange={(iso, v) => { track('dateOfBirth')(v.valid); if (v.valid) onChange({ ...employee, dateOfBirth: iso ?? '' }); }} />
        <DateField label="End date" resetKey={employee.id} value={employee.endDate?.slice(0, 10) || null}
          onChange={(iso, v) => { track('endDate')(v.valid); if (v.valid) onChange({ ...employee, endDate: iso ?? undefined }); }} />
        <label className="flex items-center gap-2 text-sm text-[var(--ff-text-primary)]">
          <input type="checkbox" checked={employee.uifExcluded}
            onChange={e => onChange({ ...employee, uifExcluded: e.target.checked })} />
          UIF excluded
        </label>
        <label className="flex items-center gap-2 text-sm text-[var(--ff-text-primary)]">
          <input type="checkbox" checked={employee.medicalAidMainMember}
            onChange={e => onChange({ ...employee, medicalAidMainMember: e.target.checked })} />
          Medical aid main member
        </label>
        <label className="flex items-center gap-2 text-sm text-[var(--ff-text-primary)]">
          <input type="checkbox" checked={employee.s18aReceiptHeld}
            onChange={e => onChange({ ...employee, s18aReceiptHeld: e.target.checked })} />
          s18A donation receipt held
        </label>
        <div>
          <label htmlFor="employee-dependants" className={label}>Medical aid dependants</label>
          <input id="employee-dependants" type="number" min="0" className={field} value={employee.medicalAidDependantsCount}
            onChange={e => onChange({ ...employee, medicalAidDependantsCount: Number(e.target.value) || 0 })} />
        </div>
      </div>
    </section>
  );
}
