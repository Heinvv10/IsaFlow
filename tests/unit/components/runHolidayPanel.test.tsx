/**
 * The pay-run grid's public holiday work (BCEA s18(2)(b), s18(3)): what will be added, and what it is made of, is on screen
 * before anything is sent; "ordinary working day" starts from the weekday and can be changed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RunHolidayPanel } from '@/components/payroll/RunHolidayPanel';

const RATE = 115.38461538461539; // R20 000 over 40 hours a week, unrounded
const holiday = (rows: Array<Record<string, unknown>> = [], more: Record<string, unknown> = {}) => ({
  offered: true, componentId: 'c-ot', dates: ['2026-12-25', '2026-12-26'], rows,
  employees: [{ employeeId: 'e-1', hourlyRates: { '2026-12-25': RATE, '2026-12-26': 2 * RATE }, dayHours: 8, startDate: '2020-01-01', endDate: null, aboveThreshold: false, ...more }],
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
    expect(screen.getByText(/Adds R.?923[.,]08\./)).toBeTruthy();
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

  it('prices a date at the rate of that date', () => {
    show();
    enter('26 Dec 2026', '6');
    expect(screen.getByText(/at R.?230[.,]77 an hour/)).toBeTruthy();
  });

  it('lists a row of someone no longer offered it, by name, with no form, and removes it', () => {
    const row = { employeeId: 'gone', employeeName: 'Thandi Nkosi', date: '2026-12-25', hoursWorked: 8, dayHours: 8, ordinaryDay: true, hoursOnTop: 8, amount: 923.08 };
    show({ offered: false, componentId: 'c-ot', dates: [], employees: [], rows: [row] } as never);
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove public holiday work, Thandi Nkosi, 25 Dec 2026' }));
    expect(onCommit).toHaveBeenCalledWith('gone', '2026-12-25', null, true);
  });

  it('says why a removal was refused, on the list, without the row being chosen', () => {
    const row = { employeeId: 'e-1', employeeName: 'Riaan Smit', date: '2026-12-25', hoursWorked: 8, dayHours: 8, ordinaryDay: true, hoursOnTop: 8, amount: 923.08 };
    render(<RunHolidayPanel holiday={holiday([row])} names={names} saves={{ 'e-1:holiday:2026-12-25': { state: 'error', message: '2026-12 is already paid' } }}
      resets={{}} onCommit={onCommit} />);
    expect(screen.getByText(/2026-12 is already paid/)).toBeTruthy();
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

  it('warns on a holiday that is a Sunday not ordinarily worked, before anything is sent', () => {
    show({ offered: true, componentId: 'c-ot', dates: ['2026-08-09'], rows: [],
      employees: [{ employeeId: 'e-1', hourlyRates: { '2026-08-09': RATE }, dayHours: 8, startDate: '2020-01-01', endDate: null, aboveThreshold: false }] } as never);
    enter('09 Aug 2026', '10');
    expect(screen.getByText(/Sunday pay \(BCEA s16\) may be higher/)).toBeTruthy();
    choose('A day they ordinarily work?', 'Yes');
    expect(screen.queryByText(/Sunday pay \(BCEA s16\) may be higher/)).toBeNull();
  });

  it('lists what is captured and removes it', () => {
    show(holiday([{ employeeId: 'e-1', date: '2026-12-25', hoursWorked: 8, dayHours: 8, ordinaryDay: true, hoursOnTop: 8, amount: 923.04 }]));
    fireEvent.click(screen.getByRole('button', { name: 'Remove public holiday work, Riaan Smit, 25 Dec 2026' }));
    expect(onCommit).toHaveBeenCalledWith('e-1', '2026-12-25', null, true);
  });
});
