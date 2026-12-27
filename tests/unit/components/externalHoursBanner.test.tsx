/**
 * #1662: the draft run's banner of FibreFlow workers whose hours were held. It names each worker, their payroll code
 * (or that they have none), the week and the server's reason; with nothing held it renders nothing; a failed load says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExternalHoursBanner } from '@/components/payroll/ExternalHoursBanner';

const fetchMock = vi.fn();
const json = (data: unknown, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, error: data }), { status });
const worker = (ref: string, name: string, payrollCode: string | null, reason: string) => ({
  workerRef: ref, workerName: name, payrollCode, employeeId: null, reason, lockId: 'ff-week:2026-11-02', version: 2,
  periodStart: '2026-11-02', periodEnd: '2026-11-08', lines: [],
});
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ExternalHoursBanner', () => {
  it('lists each held worker with code, week and reason', async () => {
    fetchMock.mockResolvedValue(json({ held: [
      worker('ff-1', 'Thandi M', 'E017', 'No IsaFlow employee has the number E017.'),
      worker('ff-2', 'Sipho K', null, 'FibreFlow has no payroll code for this worker.'),
    ] }));
    render(<ExternalHoursBanner runId="r1" />);
    expect(await screen.findByText('FibreFlow hours held back for 2 workers')).toBeTruthy();
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/payroll/runs/r1/external-hours');
    expect(screen.getByText(/^Thandi M \(E017\)/)).toBeTruthy();
    expect(screen.getByText(/^Sipho K \(no payroll code\)/)).toBeTruthy();
    expect(screen.getAllByText(/week 02 Nov 2026 to 08 Nov 2026, version 2/)).toHaveLength(2);
    expect(screen.getByText('No IsaFlow employee has the number E017.')).toBeTruthy();
  });

  it('lists the held lines of a worker whose other hours were sent', async () => {
    fetchMock.mockResolvedValue(json({ held: [{ ...worker('ff-3', 'Lerato N', 'E020', ''), reason: null, lines: [
      { workDate: '2026-11-03', hourType: 'leave', hours: 8, reason: 'Leave is not sent from FibreFlow: capture it in IsaFlow leave.' },
      { workDate: '2026-11-04', hourType: 'sick', hours: 4.5, reason: 'Sick leave is not sent from FibreFlow: capture it in IsaFlow leave.' },
    ] }] }));
    render(<ExternalHoursBanner runId="r1" />);
    expect(await screen.findByText('FibreFlow hours held back for 1 worker')).toBeTruthy();
    expect(screen.getByText(/03 Nov 2026: 8\.00 hours of leave\. Leave is not sent/)).toBeTruthy();
    expect(screen.getByText(/04 Nov 2026: 4\.50 hours of sick leave\. Sick leave is not sent/)).toBeTruthy();
    expect(screen.queryByText(/None of their hours/)).toBeNull();
  });

  it('says how many lines rest on the company schedule for shift or flexible staff, with or without anything held', async () => {
    fetchMock.mockResolvedValue(json({ held: [], onCompanySchedule: { workers: 2, lines: 3 } }));
    const view = render(<ExternalHoursBanner runId="r1" />);
    expect(await screen.findByText(/3 lines for 2 shift or flexible workers on the run rest on the company schedule/)).toBeTruthy();
    expect(screen.queryByText(/hours held back/)).toBeNull();
    view.unmount();
    fetchMock.mockResolvedValue(json({ held: [worker('ff-1', 'Thandi M', 'E017', 'No such employee.')], onCompanySchedule: { workers: 1, lines: 1 } }));
    render(<ExternalHoursBanner runId="r2" />);
    expect(await screen.findByText(/1 line for 1 shift or flexible worker on the run rests on the company schedule/)).toBeTruthy();
    expect(screen.getByText('FibreFlow hours held back for 1 worker')).toBeTruthy();
  });

  const gone = { ...worker('ff-1', 'Thandi M', 'E017', 'Link is gone.'), link: 'missing' };
  const posted = (n: number) => { const [url, init] = fetchMock.mock.calls[n]!; return [url, init.method, JSON.parse(String(init.body))]; };
  const answer = (linked: boolean, idNumberChecked: boolean) => ({ linked, idNumberChecked, employeeName: 'Thandi Mokoena', employeeNumber: 'E099' });
  const linkAs = async (number: string) => {
    fireEvent.change(await screen.findByLabelText('Employee number for Thandi M'), { target: { value: number } });
    fireEvent.click(screen.getByRole('button', { name: 'Link again' }));
  };

  it('offers "Link again" only where the link is missing, sends the number typed, and then says to lock the week again', async () => {
    const other = { ...worker('ff-2', 'Sipho K', 'E018', 'Two workers reach one employee.'), link: null };
    fetchMock.mockResolvedValueOnce(json({ held: [gone, other] }))
      .mockResolvedValueOnce(json(answer(true, true)))
      .mockResolvedValue(json({ held: [{ ...gone, link: 'relinked' }, other] }));
    render(<ExternalHoursBanner runId="r1" />);
    await screen.findByLabelText('Employee number for Thandi M');
    expect(screen.queryByLabelText('Employee number for Sipho K')).toBeNull();
    await linkAs(' E099 ');
    expect((await screen.findByRole('status')).textContent).toBe('Thandi M is linked to Thandi Mokoena (E099). Lock the week in FibreFlow again to send the hours.');
    expect(posted(1)).toEqual(['/api/payroll/runs/r1/external-hours', 'POST', { workerRef: 'ff-1', employeeNumber: 'E099' }]);
    expect(await screen.findByText(/^Linked again\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Link again' })).toBeNull();
  });

  it('asks for the confirmation and a reason when nothing can be compared, and sends both', async () => {
    fetchMock.mockResolvedValueOnce(json({ held: [gone] }))
      .mockResolvedValueOnce(json(answer(false, false)))
      .mockResolvedValueOnce(json(answer(true, false)))
      .mockResolvedValue(json({ held: [] }));
    render(<ExternalHoursBanner runId="r1" />);
    await linkAs('E099');
    await screen.findByText(/No ID or passport number can be compared for Thandi Mokoena \(E099\)/);
    const button = screen.getByRole('button', { name: 'Link again' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I have checked that this is the same person' }));
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason (no ID or passport numbers)'), { target: { value: ' Seen on site ' } });
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(posted(2)[2]).toEqual({ workerRef: 'ff-1', employeeNumber: 'E099', confirmed: true, reason: 'Seen on site' });
  });

  it('names whoever was linked without an ID check, with nothing held, and marks their rows', async () => {
    const onMarks = vi.fn();
    fetchMock.mockResolvedValue(json({ held: [], idNotChecked: [{ workerRef: 'ff-1', workerName: 'Thandi M', employeeId: 'e-9', employeeNumber: 'E099' }] }));
    render(<ExternalHoursBanner runId="r1" onMarks={onMarks} />);
    expect((await screen.findByText(/Linked without an ID check/)).textContent).toContain('Thandi M (employee E099)');
    expect([...onMarks.mock.calls[0]![0].idNotChecked]).toEqual(['e-9']);
  });

  it('shows why a link was refused and keeps the form', async () => {
    fetchMock.mockResolvedValueOnce(json({ held: [{ ...worker('ff-1', 'Thandi M', 'E017', 'Link is gone.'), link: 'missing' }] }))
      .mockResolvedValue(json({ code: 'CONFLICT', message: 'The ID number FibreFlow sent for this worker is not the one on employee E099.' }, 409));
    render(<ExternalHoursBanner runId="r1" />);
    fireEvent.change(await screen.findByLabelText('Employee number for Thandi M'), { target: { value: 'E099' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link again' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/ID number/);
    expect(screen.getByRole('button', { name: 'Link again' })).toBeTruthy();
  });

  it('names the permanent staff without weekly hours that are treated as full-time, with nothing else to show', async () => {
    fetchMock.mockResolvedValue(json({ held: [], assumedFullTime: [
      { workerRef: 'ff-1', workerName: 'Thandi M', payrollCode: 'E017', lines: 2 },
      { workerRef: 'ff-2', workerName: 'Sipho K', payrollCode: null, lines: 1 },
    ] }));
    render(<ExternalHoursBanner runId="r1" />);
    const note = await screen.findByText(/2 permanent staff without weekly hours are treated as full-time/);
    expect(note.textContent).toContain('Thandi M (E017), 2 lines; Sipho K, 1 line.');
    expect(screen.queryByText(/hours held back/)).toBeNull();
  });

  it('shows the proposed amount of a held holiday line, saying it is not on the run', async () => {
    fetchMock.mockResolvedValue(json({ held: [{ ...worker('ff-4', 'Lerato N', 'E020', ''), reason: null, lines: [
      { workDate: '2026-12-16', hourType: 'public_holiday', hours: 8, reason: 'Held.', proposal: { amount: 923.04, basis: 'Salary already holds one day (8.00 h); 8.00 h added' } },
    ] }] }));
    render(<ExternalHoursBanner runId="r1" />);
    const proposal = await screen.findByText(/Proposed:/);
    expect(proposal.textContent).toMatch(/923[.,]04 on top of salary\. Salary already holds one day.*Not on the run until you record it/);
  });

  it('renders nothing when no worker was held', async () => {
    fetchMock.mockResolvedValue(json({ held: [] }));
    const { container } = render(<ExternalHoursBanner runId="r1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('says so when the list cannot be loaded', async () => {
    fetchMock.mockResolvedValue(json({ code: 'FORBIDDEN', message: 'No payroll access' }, 403));
    render(<ExternalHoursBanner runId="r1" />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/No payroll access|Could not load/);
  });
});

/** A day held at a month end stays until payroll adds it to a run or dismisses it (B4). */
describe('a day held at a month end', () => {
  const day = { workDate: '2027-01-02', hourType: 'overtime', hours: 2, reason: 'No monthly pay run for January 2027 is open yet.', monthEnd: true };
  const held = { ...worker('ff-3', 'Lerato N', 'E020', ''), employeeId: 'e-9', reason: null, lines: [day] };
  const who = 'Lerato N, 02 Jan 2027';
  const ref = { lockId: held.lockId, version: 2, employeeId: 'e-9', workDate: '2027-01-02', hourType: 'overtime', hours: 2 };
  const sent = () => { const [url, init] = fetchMock.mock.calls[1]!; return [url, init.method, JSON.parse(init.body as string)]; };
  const once = (first: unknown) => fetchMock.mockResolvedValueOnce(json(first)).mockResolvedValueOnce(json({ done: true })).mockResolvedValue(json({ held: [] }));

  it('"Add to this run" writes that day, reads the banner again and says the run changed', async () => {
    once({ held: [held] });
    const onAdded = vi.fn();
    render(<ExternalHoursBanner runId="r1" onAdded={onAdded} />);
    fireEvent.click(await screen.findByRole('button', { name: `Add to this run: ${who}` }));
    await waitFor(() => expect(screen.queryByText(/Lerato N/)).toBeNull());
    expect(sent()).toEqual(['/api/payroll/runs/r1/external-hours', 'POST', { day: { ...ref, action: 'add' } }]);
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it('"Dismiss" asks why before anything is sent', async () => {
    once({ held: [held] });
    render(<ExternalHoursBanner runId="r1" />);
    fireEvent.click(await screen.findByRole('button', { name: `Dismiss: ${who}` }));
    const confirm = screen.getByRole('button', { name: 'Confirm dismissal' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('textbox', { name: `Reason for dismissing: ${who}` }), { target: { value: ' paid in cash ' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByText(/Lerato N/)).toBeNull());
    expect(sent()[2]).toEqual({ day: { ...ref, action: 'dismiss', reason: 'paid in cash' } });
  });

  it('lists a dismissed day with its reason and undoes it', async () => {
    once({ held: [], dismissed: [{ ...ref, workerName: 'Lerato N', reason: 'paid in cash' }] });
    render(<ExternalHoursBanner runId="r1" />);
    expect(await screen.findByText(/Dismissed: Lerato N, 02 Jan 2027, 2\.00 hours of overtime\. paid in cash/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Undo dismissal: ${who}` }));
    await waitFor(() => expect(screen.queryByText(/Lerato N/)).toBeNull());
    expect(sent()[2]).toEqual({ day: { ...ref, action: 'restore' } });
  });

  it('keeps the day and shows why when adding it is refused', async () => {
    fetchMock.mockResolvedValueOnce(json({ held: [held] })).mockResolvedValue(json('Not added: changed by hand.', 409));
    const onAdded = vi.fn();
    render(<ExternalHoursBanner runId="r1" onAdded={onAdded} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Add to this run/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/Lerato N/)).toBeTruthy();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('offers no second add for a day already added at other hours', async () => {
    fetchMock.mockResolvedValue(json({ held: [{ ...held, lines: [{ ...day, addedHours: 1 }] }] }));
    render(<ExternalHoursBanner runId="r1" />);
    expect(await screen.findByText(/1\.00 hours of this day were already added/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Add to this run/ })).toBeNull();
    expect(screen.getByRole('button', { name: `Dismiss: ${who}` })).toBeTruthy();
  });

  it('names the current rate on the button for an hourly or daily worker', async () => {
    fetchMock.mockResolvedValue(json({ held: [{ ...held, lines: [{ ...day, currentRate: { amount: 100, unit: 'hour' } }] }] }));
    render(<ExternalHoursBanner runId="r1" />);
    const add = await screen.findByRole('button', { name: /^Add to this run: Lerato N, 02 Jan 2027 at the current rate of R.*100.* an hour$/ });
    expect(add.textContent).toMatch(/^Add to this run: 02 Jan 2027 at the current rate of R.*100.* an hour$/);
  });

  it('gives no buttons to a line held for any other reason', async () => {
    fetchMock.mockResolvedValue(json({ held: [{ ...held, lines: [{ ...day, monthEnd: undefined }] }] }));
    render(<ExternalHoursBanner runId="r1" />);
    await screen.findByText(/Lerato N/);
    expect(screen.queryByRole('button', { name: /Dismiss|Add to/ })).toBeNull();
  });
});
