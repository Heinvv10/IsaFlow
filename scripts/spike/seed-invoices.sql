-- THROWAWAY spike fixture (b) — never merge. For M3 (allocations per payment)
-- and M7/M8 (evidence verification).
--   100k supplier_invoices with 0-150 payment_allocations / release attempts
--   20k captured_documents pointing at real stored objects
-- The 20k object bytes are written to disk by scripts/spike/storage-server.ts,
-- which serves them on the Supabase storage route the real reader fetches.

\set ON_ERROR_STOP on
\timing on

BEGIN;

ALTER TABLE payment_allocations DISABLE TRIGGER control_allocation_history;

INSERT INTO suppliers (id, company_id, name)
SELECT ('88888888-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111', 'Spike supplier ' || n
FROM generate_series(1, 200) n
ON CONFLICT DO NOTHING;

-- ── 100k supplier invoices ───────────────────────────────────────────────────
DROP TABLE IF EXISTS spike_invoices;
CREATE TABLE spike_invoices AS
SELECT n,
       ('99999999-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid AS id,
       ('88888888-0000-0000-0000-' || lpad((((n % 200) + 1))::text, 12, '0'))::uuid AS supplier_id,
       (DATE '2025-01-01' + ((n * 37) % 700) * INTERVAL '1 day')::date AS invoice_date,
       (1000 + (n % 90000))::numeric AS total_amount,
       -- 0-150 allocations, heavily skewed: most invoices have 0-3, a tail has 150
       CASE WHEN n % 997 = 0 THEN 150 WHEN n % 97 = 0 THEN 40 ELSE (n % 4) END AS alloc_count
FROM generate_series(1, 100000) n;
CREATE UNIQUE INDEX ON spike_invoices (n);
CREATE UNIQUE INDEX ON spike_invoices (id);

INSERT INTO supplier_invoices (id, company_id, supplier_id, invoice_number, invoice_date,
                               subtotal, total_amount, status, created_by)
SELECT i.id, '11111111-1111-1111-1111-111111111111', i.supplier_id, 'SINV-' || i.n, i.invoice_date,
       i.total_amount, i.total_amount, 'approved', '22222222-0000-0000-0000-000000000001'
FROM spike_invoices i;

-- `control_payment_allocations_legacy` is UNIQUE(payment_id, invoice_id) WHERE
-- application_intent_id IS NULL, so an invoice's N allocations must come from N
-- distinct payments — which is also the shape of N release attempts.
-- payment_number is supplied explicitly: its BEFORE INSERT generator does a
-- MAX() scan per row and dominates seeding otherwise.
INSERT INTO supplier_payments (id, company_id, supplier_id, payment_number, payment_date, total_amount, created_by)
SELECT ('aaaaaaaa-' || lpad(k::text, 4, '0') || '-0000-0000-' || lpad(i.n::text, 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111', i.supplier_id, 'SPAY-' || i.n || '-' || k, i.invoice_date,
       i.total_amount, '22222222-0000-0000-0000-000000000001'
FROM spike_invoices i, LATERAL generate_series(1, i.alloc_count) k
WHERE i.alloc_count > 0;

INSERT INTO payment_allocations (id, payment_id, invoice_id, amount_allocated, created_at)
SELECT gen_random_uuid(),
       ('aaaaaaaa-' || lpad(k::text, 4, '0') || '-0000-0000-' || lpad(i.n::text, 12, '0'))::uuid,
       i.id, (i.total_amount / i.alloc_count)::numeric(15,2),
       (i.invoice_date + k * INTERVAL '1 hour') AT TIME ZONE 'UTC'
FROM spike_invoices i, LATERAL generate_series(1, i.alloc_count) k
WHERE i.alloc_count > 0;

-- ── 20k captured documents with real stored objects ─────────────────────────
-- storage_path MUST be `<companyId>/<documentId>`: capturedEvidenceStorage.ts
-- rejects anything else before it fetches.
DROP TABLE IF EXISTS spike_documents;
CREATE TABLE spike_documents AS
SELECT n, ('bbbbbbbb-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid AS id,
       -- deterministic size, 2 KiB - 34 KiB, so bytes and hashes are real
       (2048 + (n % 32) * 1024) AS size
FROM generate_series(1, 20000) n;
CREATE UNIQUE INDEX ON spike_documents (n);

INSERT INTO captured_documents (id, company_id, file_name, file_type, file_size, status,
                                storage_bucket, storage_path, raw_bytes_size, uploaded_by)
SELECT d.id, '11111111-1111-1111-1111-111111111111', 'spike-' || d.n || '.pdf', 'pdf', d.size,
       'processed', 'captured-documents',
       '11111111-1111-1111-1111-111111111111/' || d.id::text, d.size,
       '22222222-0000-0000-0000-000000000001'
FROM spike_documents d
ON CONFLICT (id) DO NOTHING;

ALTER TABLE payment_allocations ENABLE TRIGGER control_allocation_history;

COMMIT;

ANALYZE supplier_invoices;
ANALYZE supplier_payments;
ANALYZE payment_allocations;
ANALYZE captured_documents;
