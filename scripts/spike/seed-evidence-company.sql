-- THROWAWAY spike fixture — never merge.
-- M7/M8 need RFC-4122-valid identifiers (zod 4's uuid() enforces version and
-- variant nibbles), so evidence lives in its own company rather than rewriting
-- the 100k-journal fixture's identifiers.
\set ON_ERROR_STOP on

INSERT INTO companies (id, name, default_currency)
VALUES ('cccccccc-1111-4111-8111-111111111111', 'Spike Evidence Co', 'ZAR')
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, email, first_name, last_name, role, is_active, status)
VALUES ('22222222-0000-4000-8000-000000000001', 'spike-ev@example.invalid', 'Spike', 'Evidence',
        'admin', true, 'active')
ON CONFLICT (id) DO NOTHING;

INSERT INTO company_users (company_id, user_id, role)
VALUES ('cccccccc-1111-4111-8111-111111111111', '22222222-0000-4000-8000-000000000001', 'admin')
ON CONFLICT DO NOTHING;

DELETE FROM captured_documents WHERE company_id='cccccccc-1111-4111-8111-111111111111';

INSERT INTO captured_documents (id, company_id, file_name, file_type, file_size, status,
                                storage_bucket, storage_path, raw_bytes_size, uploaded_by)
SELECT ('bbbbbbbb-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'cccccccc-1111-4111-8111-111111111111',
       'spike-' || n || '.pdf', 'pdf', (2048 + (n % 32) * 1024), 'processed',
       'captured-documents',
       'cccccccc-1111-4111-8111-111111111111/' || ('bbbbbbbb-0000-4000-8000-' || lpad(n::text, 12, '0')),
       (2048 + (n % 32) * 1024), '22222222-0000-4000-8000-000000000001'
FROM generate_series(1, 20000) n;

ANALYZE captured_documents;
