-- #1662: "link again" for a FibreFlow worker whose stored link is gone. No copy of an ID or passport number is kept: each
-- push's worker row holds only what comparing the sent number gave (its kind, and which of the company's employees have it),
-- and a link made with nothing to compare is flagged until a later push's number agrees. Append-only, as the rest (1080).
ALTER TABLE public.payroll_external_hours_workers
  ADD COLUMN IF NOT EXISTS id_kind TEXT CHECK (id_kind IS NULL OR id_kind IN ('id', 'passport')),
  ADD COLUMN IF NOT EXISTS id_matches UUID[] NOT NULL DEFAULT '{}';
ALTER TABLE public.payroll_external_employee_links
  ADD COLUMN IF NOT EXISTS id_unchecked BOOLEAN NOT NULL DEFAULT false;

GRANT INSERT (id_kind, id_matches) ON public.payroll_external_hours_workers TO app_user;
GRANT INSERT (id_unchecked) ON public.payroll_external_employee_links TO app_user;
