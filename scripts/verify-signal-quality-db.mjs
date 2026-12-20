// Explicit opt-in integration gate. Only the isolated, networkless review container is allowed.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const container = "tradepulse-sq-20261018-pg";
const info = JSON.parse(execFileSync("docker", ["inspect", container], { encoding: "utf8" }))[0];
assert.equal(info.Config.Image, "postgres:17-alpine");
assert.equal(info.HostConfig.NetworkMode, "none");
assert.ok(info.Mounts.every(m => m.Type === "volume" && m.Destination === "/var/lib/postgresql/data"));
assert.equal(Object.keys(info.HostConfig.PortBindings ?? {}).length, 0);
const database = `sq_verify_${Date.now()}`;
function sql(statement, db = database) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "-U", "postgres", "-d", db], {
    input: statement, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}
sql(`create database ${database};`, "tradepulse_sq");
sql(`do $$ begin
  if not exists(select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema auth; create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as 'select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
grant usage on schema public,auth to anon,authenticated,service_role;
grant execute on function auth.uid() to anon,authenticated,service_role;`);
const migrations = readdirSync("supabase/migrations").filter(f => f.endsWith(".sql")).sort();
for (const file of migrations) {
  if (file === "20261018014814_signal_quality_delivery_evidence.sql") {
    sql(readFileSync("tests/sql/signal-quality-legacy.sql", "utf8"));
  }
  sql(readFileSync(`supabase/migrations/${file}`, "utf8"));
  console.log(`APPLIED ${file}`);
}
sql(readFileSync("tests/sql/signal-quality-delivery.sql", "utf8"));
sql(readFileSync("tests/sql/advisory-feedback.sql", "utf8"));
sql(readFileSync("tests/sql/review-coverage.sql", "utf8"));
sql(readFileSync("tests/sql/window-coverage.sql", "utf8"));
console.log("PASS SQL evidence, permissions, recovery and ownership assertions");

function concurrentSql(statement) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "-U", "postgres", "-d", database]);
    let out = "", err = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { err += data; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(out) : reject(new Error(err)));
    child.stdin.end(statement);
  });
}
const reviewClaims = await Promise.all([1, 2, 3, 4].map(() => concurrentSql(`
  begin; set local role service_role;
  select public.tp_claim_review_attempt('concurrent-review',now(),now(),now()+interval '10 minutes')->>'action';
  select pg_sleep(0.2); commit;`)));
assert.equal(reviewClaims.filter(s => s.includes("\nRUN\n")).length, 1);
assert.equal(reviewClaims.filter(s => s.includes("SKIP_IN_PROGRESS")).length, 3);
console.log("PASS 4 concurrent review claims: one owner, three skips");
const claims = await Promise.all([1, 2, 3, 4].map(n => concurrentSql(`
  begin; set local role service_role;
  select public.tp_begin_advisory_scan('concurrency-scan','2026-10-18Z','2026-10-18Z','00000000-0000-4000-8000-00000000000${n}')->>'action';
  select pg_sleep(0.2); commit;`)));
assert.equal(claims.filter(s => s.includes("\nRUN\n")).length, 1);
assert.equal(claims.filter(s => s.includes("SKIP_IN_PROGRESS")).length, 3);
console.log("PASS 4 concurrent scan claims: one owner, three skips");
const signalClaims = await Promise.all([1, 2, 3, 4].map(() => concurrentSql(`
  begin; set local role service_role;
  select public.tp_claim_advisory((select (payload::jsonb->'testAdvisory') || jsonb_build_object('strategy_snapshot_id',id) from public.tp_advisory_snapshots limit 1),
    (select id from public.tp_scan_runs where run_key='concurrency-scan'),
    (select execution_token from public.tp_scan_runs where run_key='concurrency-scan'),'2026-10-18Z');
  select pg_sleep(0.2); commit;`)));
assert.equal(signalClaims.filter(s => s.includes("\nCLAIMED\n")).length, 1);
assert.equal(signalClaims.filter(s => s.includes("SKIPPED_DUPLICATE")).length, 3);
console.log("PASS 4 concurrent advisory claims: one claim, three skips");
const starts = await Promise.all([1, 2, 3, 4].map(() => concurrentSql(`
  set role service_role;
  select public.tp_start_advisory_delivery('concurrent-signal',
    (select id from public.tp_scan_runs where run_key='concurrency-scan'),
    (select execution_token from public.tp_scan_runs where run_key='concurrency-scan'),'2026-10-18Z');`)));
assert.equal(starts.filter(s => s.trim().endsWith("\nt")).length, 1);
assert.equal(starts.filter(s => s.trim().endsWith("\nf")).length, 3);
console.log("PASS 4 concurrent delivery starts: one start, three rejections");
console.log(`Verified ${migrations.length} migrations; retained isolated database ${database}`);
