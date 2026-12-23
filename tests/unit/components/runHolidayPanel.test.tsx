/**
 * The pay-run grid's public holiday work (BCEA s18(2)(b), s18(3)): what will be added, and what it is made of, is on screen
 * before anything is sent; "ordinary working day" starts from the weekday and can be changed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RunHolidayPanel } from '@/components/payroll/RunHolidayPanel';

const holiday = (rows: Array<Record<string, unknown>> = [], more: Record<string, unknown> = {}) => ({
  componentId: 'c-ot', dates: ['2026-12-25', '2026-12-26'], rows,
  employees: [{ employeeId: 'e-1', hourlyRate: 115.38, dayHours: 8, startDate: '2020-01-01', endDate: null, aboveThreshold: false, ...more }],
}) as never;
const names = new Map([['e-1', 'Riaan Smit']]);
const onCommit = vi.fn();
const show = (value = holiday()) => render(<RunHolidayPanel holiday={value} names={names} saves={{}} resets={{}} onCommit={onCommit} />);
const choose = (name: string, option: string) => {
  fireEvent.click(screen.getByRole('combobox', { name }));
  fireEvent.click(screen.getByRole('option', { name: option }));
};
const enter = (date: string, hours: string) => {
  choose('Employee who worked', 'Riaan Smit');
  choose('Public holiday', date);
  fireEvent.change(screen.getByLabelText('Hours worked'), { target: { value: hours } });
};
const add = () => screen.getByRole('button', { name: 'Add holiday work' }) as HTMLButtonElement;

afterEach(() => { cleanup(); onCommit.mockReset(); });

describe('RunHolidayPanel', () => {
  it('shows the amount and its make-up before saving, and sends only hours, date and the day answer', () => {
    show();
    expect(add().disabled).toBe(true);
    enter('25 Dec 2026', '8');
    expect(screen.getByText(/Salary already holds one day \(8\.00 h\); 8\.00 h added/)).toBeTruthy();
    expect(screen.getByText(/923[.,]04/)).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.click(add());
    expect(onCommit).toHaveBeenCalledWith('e-1', '2026-12-25', 8, true);
  });

  it('a Saturday starts as not an ordinary day, and the answer can be changed', () => {
    show();
    enter('26 Dec 2026', '6');
    expect(screen.getByText(/Not a day they ordinarily work: one day \(8\.00 h\) and the 6\.00 h worked, 14\.00 h added/)).toBeTruthy();
    choose('A day they ordinarily work?', 'Yes');
    expect(screen.getByText(/Salary already holds one day/)).toBeTruthy();
    fireEvent.click(add());
    expect(onCommit).toHaveBeenCalledWith('e-1', '2026-12-26', 6, true);
  });

  it('says what is missing and sends nothing when no day length is recorded', () => {
    show(holiday([], { dayHours: null }));
    enter('25 Dec 2026', '8');
    expect(screen.getByText(/Set their hours a day/)).toBeTruthy();
    expect(add().disabled).toBe(true);
  });

  it('warns above the earnings threshold on a day not ordinarily worked', () => {
    show(holiday([], { aboveThreshold: true }));
    enter('26 Dec 2026', '6');
    expect(screen.getByText(/s18\(3\) does not apply/)).toBeTruthy();
  });

  it('lists what is captured and removes it', () => {
    show(holiday([{ employeeId: 'e-1', date: '2026-12-25', hoursWorked: 8, dayHours: 8, ordinaryDay: true, hoursOnTop: 8, amount: 923.04 }]));
    fireEvent.click(screen.getByRole('button', { name: 'Remove public holiday work, Riaan Smit, 25 Dec 2026' }));
    expect(onCommit).toHaveBeenCalledWith('e-1', '2026-12-25', null, true);
  });
});
