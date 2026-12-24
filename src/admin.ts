import { register } from "./auth.js";
import { db, migrate, closeInfra } from "./infra.js";
try {
  const email = process.argv[2];
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password)
    throw new Error(
      "Usage: set ADMIN_PASSWORD and run npm run admin -- email@example.com",
    );
  await migrate();
  const a = await register({ email, password, role: "customer" });
  await db.query("UPDATE actors SET role='admin' WHERE id=$1", [a.id]);
  console.log(`Admin created for ${email}. Log in through /api/auth/login.`);
} finally {
  await closeInfra();
}
