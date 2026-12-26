-- Hosted runtime logins inherit this role. Local installs can use the table owner.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ruang_kerja_app') THEN
    GRANT SELECT, INSERT, UPDATE ON ruang_kerja.payroll_schedules TO ruang_kerja_app;

    CREATE POLICY payroll_backend_read ON ruang_kerja.payroll_schedules
      FOR SELECT TO ruang_kerja_app USING (true);
    CREATE POLICY payroll_backend_insert ON ruang_kerja.payroll_schedules
      FOR INSERT TO ruang_kerja_app WITH CHECK (true);
    CREATE POLICY payroll_backend_update ON ruang_kerja.payroll_schedules
      FOR UPDATE TO ruang_kerja_app USING (true) WITH CHECK (true);
  END IF;
END $$;
