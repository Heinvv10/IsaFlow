-- #1662: "link again" for a FibreFlow worker whose stored link is gone checks the ID number FibreFlow sent. Only its sha256 is
-- kept on the push's worker row, so no second plain copy of an ID number exists. Append-only like the rest of the row (1080).
ALTER TABLE public.payroll_external_hours_workers
  ADD COLUMN IF NOT EXISTS id_number_sha256 TEXT CHECK (id_number_sha256 IS NULL OR id_number_sha256 ~ '^[0-9a-f]{64}$');

GRANT INSERT (id_number_sha256) ON public.payroll_external_hours_workers TO app_user;
