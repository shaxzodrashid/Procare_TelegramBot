DO $check$
BEGIN
  IF current_user <> 'procare_telegram' OR current_schema() <> 'telegram' THEN
    RAISE EXCEPTION 'Expected procare_telegram in the telegram schema';
  END IF;
  IF EXISTS (
    SELECT FROM pg_roles r WHERE r.rolname = current_user AND (
      r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
      OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)
    )
  ) OR has_database_privilege(current_database(), 'CREATE')
    OR has_schema_privilege('public', 'CREATE') OR has_schema_privilege('telegram', 'CREATE') THEN
    RAISE EXCEPTION 'Telegram login has administrative, membership, or schema creation privileges';
  END IF;
  IF EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND (
      has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER')
    )
  ) THEN
    RAISE EXCEPTION 'Telegram login has direct privileges on CRM relations in public';
  END IF;
  IF EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'telegram' AND (
      (c.relkind = 'S' AND NOT has_sequence_privilege(c.oid, 'USAGE')) OR
      (c.relkind IN ('r','v') AND (
        NOT has_table_privilege(c.oid, 'SELECT')
        OR CASE WHEN c.relkind = 'v' OR c.relname = 'storage_state'
          THEN has_any_column_privilege(c.oid, 'INSERT,UPDATE')
            OR has_table_privilege(c.oid, 'DELETE,TRUNCATE')
          ELSE NOT (has_table_privilege(c.oid, 'INSERT') AND has_table_privilege(c.oid, 'UPDATE')
                    AND has_table_privilege(c.oid, 'DELETE')) END
      ))
    )
  ) THEN
    RAISE EXCEPTION 'Telegram storage privileges differ from the CRM migration';
  END IF;
END
$check$;
SELECT current_database(), current_user, current_schema(), activated_at IS NOT NULL AS active
FROM telegram.storage_state WHERE version = 1;
SELECT 1 FROM telegram.registration_profiles LIMIT 0;
