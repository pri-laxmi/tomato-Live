// Load a private .env.deploy.local with Node's --env-file-if-exists option.
// Check configuration only: no network calls, credentials or hosts in output.
let failed = false;
function check(name, valid) {
  console.log(`${valid ? "PASS" : "FAIL"} ${name}`);
  if (!valid) failed = true;
}
const env = process.env;
const secret = (value) =>
  Boolean(
    value &&
    value.length >= 32 &&
    !/replace|placeholder|YOUR_|example/i.test(value),
  );
let pg, redis;
try {
  pg = new URL(env.DATABASE_URL);
} catch {}
try {
  redis = new URL(env.REDIS_URL);
} catch {}
check(
  "PostgreSQL credentials and verified TLS",
  Boolean(
    pg &&
    ["postgres:", "postgresql:"].includes(pg.protocol) &&
    pg.username &&
    pg.password &&
    pg.searchParams.get("sslmode") === "verify-full",
  ),
);
const privateRedis =
  redis &&
  (/^red-[a-z0-9-]+$/.test(redis.hostname) ||
    redis.hostname.endsWith(".render.internal"));
check(
  "Redis uses private Render networking or authenticated TLS",
  Boolean(
    redis &&
    ((privateRedis && ["redis:", "rediss:"].includes(redis.protocol)) ||
      (redis.protocol === "rediss:" && redis.password)),
  ),
);
check("JWT secret length and placeholder checks", secret(env.JWT_SECRET));
const evaluation = env.ENABLE_EVAL_ENDPOINTS === "true";
check(
  "Webhook secret configured for the selected mode",
  evaluation
    ? env.PAYMENT_WEBHOOK_SECRET === "whsec_aiopen_r2_test"
    : secret(env.PAYMENT_WEBHOOK_SECRET),
);
check("Async worker stays enabled", env.RUN_WORKER === "true");
check(
  "Database pool fits demo plan",
  Number(env.DB_POOL_MAX) >= 1 && Number(env.DB_POOL_MAX) <= 10,
);
check("Production environment selected", env.NODE_ENV === "production");
if (evaluation)
  console.log(
    "NOTE Evaluation mode exposes actor creation and mock-payment helpers; use only synthetic demo data.",
  );
console.log(
  env.GEMINI_API_KEY
    ? "INFO Gemini key supplied (not displayed or verified)."
    : "INFO Gemini key absent: support will use its labelled grounded fallback.",
);
if (failed) {
  console.error(
    "Fix failing settings in your private environment. No values were printed.",
  );
  process.exitCode = 1;
}
