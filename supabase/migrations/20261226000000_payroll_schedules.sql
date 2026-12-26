CREATE TABLE ruang_kerja.payroll_schedules (
  user_id integer NOT NULL REFERENCES ruang_kerja.users(id),
  week_start date NOT NULL CHECK (EXTRACT(ISODOW FROM week_start) = 1),
  weekday integer NOT NULL CHECK (weekday BETWEEN 1 AND 5),
  PRIMARY KEY (user_id, week_start)
);

ALTER TABLE ruang_kerja.payroll_schedules ENABLE ROW LEVEL SECURITY;
