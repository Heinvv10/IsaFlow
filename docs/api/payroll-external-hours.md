# FibreFlow hours API (`POST /api/payroll/external-hours`)

FibreFlow sends each locked week's hours here. IsaFlow puts them on the matching pay run while that run is not yet approved (#1662 Phase 1).

## Token

1. In IsaFlow, open **Settings → Personal Access Tokens** (`/developer/personal-tokens`) in the company that pays the workers. Create a token with only the scope **`write:payroll-inputs`**. The token's user must have Payroll write access and an admin or owner role.
2. Put it in FibreFlow's server environment, never in source:
   - `ISAFLOW_PAYROLL_HOURS_URL`: `https://app.isaflow.co.za/api/payroll/external-hours`
   - `ISAFLOW_PAYROLL_HOURS_TOKEN`: the `pat_…` token
   - `ISAFLOW_COMPANY_ID`: the IsaFlow company id the token was made in

The token reaches only its own company. A body naming another company is refused, and so is a browser session.

## Request

```json
{
  "company_id": "<IsaFlow company uuid>",
  "ff_week_lock_id": "ff-week:2026-11-02",
  "version": 1,
  "period_start": "2026-11-02",
  "period_end": "2026-11-08",
  "lines": [
    { "worker_ref": "ff-staff-17", "worker_name": "Thandi M", "payroll_code": "E017", "id_number": "8001015009087", "id_kind": "id",
      "work_date": "2026-11-03", "hour_type": "overtime", "hours": 2.5 }
  ]
}
```

- `version` goes up each time the week is locked again. The same version sent again is answered from the record (`replayed: true`). The same version with different hours is refused (`VERSION_CONFLICT`). An older version than the newest IsaFlow has received is refused (`STALE_VERSION`), even where the newer one was itself refused as a whole or the older one was applied before; the message says which version counts and which was last applied.
- One line per worker, date and hour type. Hours are above 0, at most 24 a day per worker, and have at most two decimals. The period is at most 31 days, and every `work_date` falls inside it.
- Four line fields may be left out. They are read when the week is locked, never inferred from attendance:
  - `ordinary_day`: whether the date is one of the worker's ordinary working days, by the company schedule (weekdays only, per the owner's ruling of 23 Dec). `yes`, `saturday`, `sunday`, `part_time`, `hours_unknown` (no weekly hours recorded and the contract is not permanent), `short_hours` (weekly hours under the full company week), `contract_unknown` (no contract type that shows full-time work), `not_employed` (not employed on that date) or `unknown`. Left out: `unknown`.
  - `day_fraction`: 0 to 1. 1 is a full day: the APPROVED hours reach that day's scheduled paid hours. An approval of fewer hours is part of a day. Left out: unsaid.
  - `day_hours`: the company schedule's ordinary paid hours in a weekday, on a `public_holiday` line. Left out: the line is held.
  - `assumed_schedule`: `true` for a shift or flexible worker, whose own working days are not recorded. The run banner counts these lines.
  - `assumed_full_time`: `true` for a permanent worker with no weekly hours recorded, taken as full-time. The run banner names them.
- The first time a worker matches, `payroll_code` must equal the IsaFlow employee number, and the link between `worker_ref` and that employee is stored. Later pushes follow the link: a changed `payroll_code` does not move or hold the worker. A link that was stored and is gone is not matched again by code: a person links the worker again from the run banner (below).
- `id_number` is an ID number or a passport number (5 to 30 letters and digits), or `null`. `id_kind` is `"id"` or `"passport"` and is required with a number. Spaces, hyphens, other separators and case do not count. IsaFlow's ID number and passport number columns say which kind each of its numbers is. At every push the worker is held when the employee has a number of the sent kind and it is another one, or when only another employee has the sent number. A run of 11 or more digits is always read as an ID number, and one that is not 13 digits holds the worker unless this employee has exactly it. No copy of the number is stored.
- Lines dated after the employee's last working day (end date) are held; lines up to and including it are sent.

### Hour types

| `hour_type` | On the pay run |
|---|---|
| `ordinary` | Hourly staff: Basic Salary hours. Day-paid staff: one day, only when `ordinary_day` is `yes` and `day_fraction` is 1; anything else is held, never pro rata. A monthly salary is unchanged |
| `public_holiday_off` | A public holiday not worked; `hours` is the scheduled hours. Hourly: those hours at 1x. Day-paid: one day. Monthly: nothing more, the salary pays it. Hourly and day-paid lines are held unless `ordinary_day` is `yes`, the date is on or after the IsaFlow start date, and no hours worked are sent for the same date |
| `overtime` | Overtime at 1.5x |
| `public_holiday` | Hours worked on a public holiday: overtime at 2x, only where 2x the hours meets the BCEA s18 minimum (below); otherwise held |
| `sunday` | Overtime at 1.5x if the employee is marked "Ordinarily works on Sundays", otherwise 2x |
| `unpaid` | Hourly staff: recorded only (FibreFlow already sends 0 ordinary hours for the day). Monthly staff: the line is held |
| `leave`, `sick` | The line is held: enter the leave in IsaFlow. The worker's other hours are sent |

Any other type, `night` included, refuses the whole push with `UNKNOWN_HOUR_TYPE`.

### A public holiday worked (BCEA s18)

The minimum is at least double the day's wage, or the day's wage plus the time worked if that is more, on a day the worker would ordinarily work (s18(2)(b)); and the day's wage plus the time worked on any other day (s18(3)). IsaFlow never tops a line up. It holds it, and the reason names the minimum, when:

- 2x the hours worked is under the minimum (in practice, less than a full ordinary day worked). For a day-paid worker the day is the longer of `day_hours` and their own hours a day;
- the worker is monthly-paid: the salary already holds the ordinary day, so 2x on top would pay it again;
- `ordinary_day` is not `yes`, `saturday` or `sunday`, or `day_hours` is missing.

## Answers

`200` returns `{ pushId, lockId, version, replayed, sent, held, workers: [{ workerRef, workerName, payrollCode, employeeId, employeeNumber, status: "sent" | "held", reason, heldLines: [{ workDate, hourType, hours, reason, monthEnd? }] }] }`.

- `held`: nothing of this worker's is on the run from this push; `reason` says why. When every line was held on its own, `heldLines` lists them; otherwise it is empty. A worker is held whole when they cannot be matched, two workers reach one employee, the pay run no longer includes them or their final pay is out, or the run refused the change (a hand edit).
- When a held worker had hours on the draft run from an earlier version, they come off and `reason` ends with the number (hours, days or both): `8.00 hours from the previous push were removed; enter them by hand or fix the link.` A run past draft refuses the whole push instead.
- `sent`: the worker's hours were written, except the lines in `heldLines`, which are entered by hand. `sent` and `held` count workers, not lines.
- A caller treats a week with any held worker or held line as partly taken over, not done.

### A week over two months (monthly-paid staff)

Where one of the two months has an open monthly run and the other has none (not opened yet, or approved), the open month's days are written and the other month's are held with `monthEnd: true`. With neither open the whole push is refused as usual. A date held this way is never written by a later version of the same lock, whatever runs are open by then. It stays on the banner of that month's and every later monthly run (worker, date, hours) until added to a run or dismissed. Both buttons need payroll write access and an open (draft or calculated) monthly run, and each leaves an audit row (`POST /api/payroll/runs/{id}/external-hours` with `{ day: { lockId, version, employeeId, workDate, hourType, hours, action: "add" | "dismiss" | "restore", reason? } }`). `version` and `hours` are what the banner showed: if FibreFlow has sent the week again since, the button answers 409 "reload the run" and nothing is written.

- `add` writes exactly that day on the run through the same writer a push uses, so the cell keeps its FibreFlow origin and later weeks add on top. A day can be added once, enforced by a unique index. It is refused where the cell was changed by hand (the message gives both figures), where the day's own month still has an open run (add it there), and where that month's approved run pays more of that kind than FibreFlow wrote (someone may have entered it there).
- `dismiss` needs a reason. `restore` undoes it, on the same run while it is open. A later version that sends other hours for a dismissed date brings it back; for an added date it shows again for correction by hand only.
- A day is priced on the salary in force on that day, also on a later run: a salaried worker's earlier day is a part of its own on the overtime row (`overtime_split`), shown in the grid. An hourly or daily rate has no dated history, so the employee record's rate applies, and the "Add to this run" button names it. Tax and contributions fall in the month of the run that pays it.
- Neither button asks for a recalculation: `add` recalculates the run as it writes, and `dismiss` changes no pay.
- Approving a run with days still held is allowed; the approval preview names them (`fibreflow_days_held`).

The draft run shows held workers and held lines in a banner, and how many written lines rest on the company schedule for shift or flexible staff, and names the permanent staff taken as full-time for want of weekly hours.

### Link again

For a worker whose stored link is gone, the banner asks for the employee number (`POST /api/payroll/runs/{id}/external-hours` with `{ workerRef, employeeNumber, confirmed?, reason? }`: a signed-in person with payroll write access, not a token).

- The number of the latest push that sent one is compared with the employee's ID and passport numbers. If they differ, or the sent number is another employee's, the link is refused. A later push without a number does not change this.
- If either side has no number to compare, or the employee's ID or passport number changed after that push compared them, nothing is linked (`linked: false`) until `confirmed: true` and a `reason` are sent. The reason must not hold an ID or passport number. The audit log records who, when, "no ID check" and the reason, and the run's banner and row name the worker on every push until a number agrees.
- One link per employee and one per FibreFlow worker. The hours are sent when FibreFlow locks the week again.

A whole-push refusal writes nothing. It returns `error.details = { code, retryable }`:

| Status | `code` | Retry? |
|---|---|---|
| 400 | `INVALID_PAYLOAD`, `UNKNOWN_HOUR_TYPE` | no: fix the payload |
| 403 | `COMPANY_MISMATCH`, `TOKEN_REQUIRED`; a missing scope or payroll right | no |
| 409 | `VERSION_CONFLICT`, `STALE_VERSION`, `LOCK_OVERLAP` (the dates overlap another lock id already received), `RUN_AMBIGUOUS` | no |
| 409 | `RUN_NOT_DRAFT` (the run is approved: put the correction on the next run as an adjustment) | no |
| 409 | `RUN_NOT_OPEN` (no open run covers the week yet) | yes |
| 503 | `BUSY` (payroll is busy with another change) | yes |
| 401 | (the token is wrong, expired or revoked) | no: replace the token |
| 429, 5xx | | yes, with backoff |
