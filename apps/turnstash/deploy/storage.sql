-- Run in a new connection to the Turnstash database.
-- psql -X -v ON_ERROR_STOP=1 -f storage.sql
-- Only catalogs and size functions. No transcript or record scans.
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Database files include system catalogs, but exclude WAL, backups and other databases.
SELECT pg_database_size(current_database()) AS database_bytes,
       sum(pg_total_relation_size(relid)) AS public_tables_with_indexes_bytes
FROM pg_stat_user_tables WHERE schemaname = 'public';

-- Data includes TOAST and its own index. Each row's total includes its other indexes.
-- The two row estimates can lag behind ingest, sealing or maintenance.
SELECT relname AS table_name, n_live_tup AS est_live_rows, n_dead_tup AS est_dead_rows,
       pg_table_size(relid) AS data_bytes, pg_indexes_size(relid) AS index_bytes,
       pg_total_relation_size(relid) AS total_bytes
FROM pg_stat_user_tables WHERE schemaname = 'public'
ORDER BY total_bytes DESC, table_name;

-- These indexes are already included above. On current Turnstash, the partial indexes
-- source_records_unsealed and source_records_segment estimate inline and sealed counts.
-- NULL means an estimate is unavailable. These counts do not measure eligibility.
SELECT t.relname AS table_name, i.relname AS index_name,
       NULLIF(i.reltuples, -1)::bigint AS est_entries,
       pg_total_relation_size(i.oid) AS index_bytes
FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_class t ON t.oid = x.indrelid
WHERE t.relnamespace = 'public'::regnamespace
  AND (t.relname = 'source_records' OR pg_total_relation_size(i.oid) >= 1048576)
ORDER BY index_bytes DESC, index_name;
COMMIT;
