import { dayLength, elapsed, minute, timestamp, workday } from './domain.js';

export const monthlySalary = 800_000;
export const salaryMinutes = 480;
const salaryDayMs = salaryMinutes * minute;

export const weekday = day => new Date(day + 'T00:00:00Z').getUTCDay();
export const addDays = (day, count) => workday(timestamp(day) + count * dayLength);
export const mondayOf = day => addDays(day, -((weekday(day) + 6) % 7));
export const restDate = plan => addDays(plan.week_start, plan.weekday - 1);

export function daySchedules(db, day, userId) {
  return db.all(`
    SELECT p.user_id, p.weekday FROM payroll_schedules p
    WHERE p.week_start=(SELECT MAX(s.week_start) FROM payroll_schedules s
      WHERE s.user_id=p.user_id AND s.week_start<=?)
  ` + (userId == null ? '' : ' AND p.user_id=?'), day, ...(userId == null ? [] : [userId]));
}

export async function readPayroll(db, user, month, today) {
  const first = month + '-01';
  const next = addDays(first, 32).slice(0, 8) + '01';
  const monday = mondayOf(today);
  const weeks = [monday, addDays(monday, 7)];
  const owner = user.role === 'owner';
  const employeeFilter = owner ? '' : ' AND u.id=?';
  const employeeArgs = owner ? [] : [user.id];
  const employees = await db.all(`
    SELECT u.id, u.name, u.joined_day, u.archived_day FROM users u
    WHERE u.role='employee' AND (u.archived_day IS NULL OR u.archived_day>=?)
  ` + employeeFilter + ' ORDER BY u.name', first, ...employeeArgs);
  const plans = await db.all(`
    SELECT p.* FROM payroll_schedules p JOIN users u ON u.id=p.user_id
    WHERE (p.week_start<? OR p.week_start<=?) AND (u.archived_day IS NULL OR u.archived_day>=?)
  ` + employeeFilter + ' ORDER BY p.week_start', next, weeks[1], first, ...employeeArgs);
  const shifts = await db.all(`
    SELECT s.* FROM shifts s JOIN users u ON u.id=s.user_id
    WHERE s.day>=? AND s.day<?
  ` + employeeFilter + ' ORDER BY s.day', first, next, ...employeeArgs);

  const result = employees.map(employee => {
    const schedules = plans.filter(plan => plan.user_id === employee.id);
    const shiftByDay = new Map(shifts.filter(shift => shift.user_id === employee.id).map(shift => [shift.day, shift]));
    const firstSchedule = schedules[0];
    const daysOff = weeks.map(week => {
      const plan = schedules.findLast(schedule => schedule.week_start <= week);
      return plan ? addDays(week, plan.weekday - 1) : null;
    });
    const entry = { id: employee.id, name: employee.name, active: employee.archived_day == null, daysOff, estimate: null };
    if (!firstSchedule || firstSchedule.week_start >= next || employee.joined_day >= next) return entry;

    let plannedMs = 0;
    let creditedMs = 0;
    const days = [];
    for (let day = first; day < next; day = addDays(day, 1)) {
      const plan = schedules.findLast(schedule => schedule.week_start <= day);
      // Use a full payroll month to set the rate, including for a partial first month.
      const rest = weekday(day) === (plan ?? firstSchedule).weekday;
      if (!rest) plannedMs += salaryDayMs;
      if (!plan || day < employee.joined_day || (employee.archived_day && day > employee.archived_day)) continue;

      const shift = shiftByDay.get(day);
      const completed = shift && shift.end_at != null && !shift.provisional;
      const actualMs = completed ? elapsed(shift).effective : null;
      const earnedMs = rest || actualMs == null ? 0 : Math.min(actualMs, salaryDayMs);
      creditedMs += earnedMs;
      if (!owner) days.push({ day, rest, actualMs, earnedMs, open: Boolean(shift && !completed) });
    }
    entry.estimate = {
      plannedMs, creditedMs, days,
      hourlyRate: monthlySalary * 60 * minute / plannedMs,
      amount: Math.round(monthlySalary * creditedMs / plannedMs),
    };
    return entry;
  });
  return { month, weeks, employees: result, monthlySalary, salaryMinutes };
}
