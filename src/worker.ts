import { migrate, closeInfra } from "./infra.js";
import { startWorkers } from "./dispatch.js";
await migrate();
const stop = startWorkers(console.error);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    await stop();
    await closeInfra();
  });
console.log("Tomato dispatch worker is running");
