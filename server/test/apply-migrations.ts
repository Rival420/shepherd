import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Keep tests off the network: no KEV download unless a test asks for it.
await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('kev.next_refresh_at', '9999999999')").run();
