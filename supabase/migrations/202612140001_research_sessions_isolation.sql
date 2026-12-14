BEGIN;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '5s';

-- Scope session primary keys strictly per user so different accounts never collide
-- or interfere on session IDs.
DO $pk$
DECLARE
  pk_name text;
  pk_cols text[];
BEGIN
  SELECT c.conname, array_agg(a.attname ORDER BY u.ord)
    INTO pk_name, pk_cols
  FROM pg_constraint c
  JOIN unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord) ON true
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
  WHERE c.conrelid = 'openpapers.research_sessions'::regclass
    AND c.contype = 'p'
  GROUP BY c.conname;

  IF pk_name IS NOT NULL AND pk_cols IS DISTINCT FROM ARRAY['user_id', 'session_id']::text[] THEN
    EXECUTE format('ALTER TABLE openpapers.research_sessions DROP CONSTRAINT %I', pk_name);
    ALTER TABLE openpapers.research_sessions ADD PRIMARY KEY (user_id, session_id);
  END IF;
END
$pk$;

-- Defense-in-depth: revoke direct access from Supabase client roles in addition to PUBLIC.
DO $permissions$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE openpapers.research_sessions FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE openpapers.user_daily_usage FROM %I', role_name);
    END IF;
  END LOOP;
END
$permissions$;

COMMIT;
