// Refuses to run any suite against a deployed Worker.
//
// Why: Durable Objects bill rows read against the WHOLE ACCOUNT. On 2026-12-16 our own proof runs against the deployed
// staging Worker read 5,007,055 rows in a day, spent the free tier's 5 million row allowance, and took production down
// with it - players could not connect for hours. Local workerd bills nothing and is where every suite belongs.
//
// Import this module at the top of a suite; it checks BASE on import and exits before the suite can make a request.
const raw = process.env.BASE ?? "http://localhost:8799";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]", "host.docker.internal"]);

let host = "";
try {
  host = new URL(raw).hostname.toLowerCase();
} catch {
  console.error(`test guard: BASE is not a URL: ${raw}`);
  process.exit(3);
}

if (!LOCAL_HOSTS.has(host) && !host.endsWith(".local") && !host.endsWith(".localhost")) {
  console.error(
    [
      "",
      "test guard: refusing to run against " + host,
      "",
      "Durable Objects bill rows read against the whole account (5,000,000 a day on the free plan), and running",
      "suites against a deployed Worker has already spent that meter and taken production down once, on 2026-12-16.",
      "Staging shares the same account-wide meter as production, so a staging run can take players offline.",
      "",
      "Run the suite against a local Worker instead:",
      "  npx wrangler dev --config wrangler.staging.toml --local --port 8799",
      "  ADMIN_TOKEN=... BASE=http://localhost:8799 node test/<suite>.mjs",
      "",
      "The only sanctioned exception is a single deliberate request to check a state, never a suite.",
      "",
    ].join("\n"),
  );
  process.exit(3);
}
