-- THROWAWAY spike tool: wipe fixture (a) so seed.sql can be re-run.
\set ON_ERROR_STOP on
ALTER TABLE gl_journal_lines DISABLE TRIGGER trg_gl_jl_balance_update;
DELETE FROM control_change_events WHERE company_id='11111111-1111-1111-1111-111111111111';
DELETE FROM control_entity_versions WHERE company_id='11111111-1111-1111-1111-111111111111';
DELETE FROM gl_journal_lines WHERE company_id='11111111-1111-1111-1111-111111111111';
UPDATE gl_journal_entries SET reversal_of_id=NULL WHERE company_id='11111111-1111-1111-1111-111111111111';
DELETE FROM gl_journal_entries WHERE company_id='11111111-1111-1111-1111-111111111111';
DELETE FROM fiscal_periods WHERE company_id='11111111-1111-1111-1111-111111111111';
ALTER TABLE gl_journal_lines ENABLE TRIGGER trg_gl_jl_balance_update;
