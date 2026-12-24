import { db, closeInfra } from "./infra.js";
try {
  const counters = (
    await db.query(`SELECT a.id FROM actors a WHERE a.role='rider' AND (
    a.active<0 OR a.reserved<0 OR a.active+a.reserved>a.capacity OR
    a.active<>(SELECT count(*) FROM orders o WHERE o.rider_id=a.id AND o.status IN ('READY','PICKED_UP')) OR
    a.reserved<>(SELECT count(*) FROM offers f WHERE f.rider_id=a.id AND f.status='PENDING'))`)
  ).rows;
  const duplicates = (
    await db.query(
      "SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*)>1",
    )
  ).rows;
  const report = {
    orders: (
      await db.query(
        "SELECT status,count(*)::int AS count FROM orders GROUP BY status",
      )
    ).rows,
    counter_violations: counters.length,
    double_assignments: duplicates.length,
    assignment_latency_seconds: (
      await db.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY extract(epoch FROM assigned_at-ready_at)) AS p50,percentile_cont(0.95) WITHIN GROUP(ORDER BY extract(epoch FROM assigned_at-ready_at)) AS p95 FROM orders WHERE assigned_at IS NOT NULL`,
      )
    ).rows[0],
  };
  console.log(JSON.stringify(report, null, 2));
  if (counters.length || duplicates.length) process.exitCode = 1;
} finally {
  await closeInfra();
}
