ALTER TABLE ruang_kerja.payroll_schedules
  DROP CONSTRAINT payroll_schedules_weekday_check,
  ADD CONSTRAINT payroll_schedules_weekday_check CHECK (weekday BETWEEN 1 AND 7);
