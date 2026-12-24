import { config } from "./config.js";
import { migrate, closeInfra } from "./infra.js";
import { buildApp } from "./app.js";
await migrate();
const app = await buildApp();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await app.close();
    await closeInfra();
  });
await app.listen({ port: config.PORT, host: "0.0.0.0" });
