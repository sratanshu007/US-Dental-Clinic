async function main() {
  process.env.SKIP_AUTO_MIGRATIONS_ON_LOAD = "true";
  const { pool, runAutoMigrations } = await import("./index");
  try {
    console.log("[db:sync] Running standalone database schema synchronization & verification...");
    await runAutoMigrations();
    console.log("[db:sync] Schema synchronization and verification completed successfully.");
    process.exit(0);
  } catch (err: any) {
    console.error("[db:sync] FATAL: Schema synchronization failed:", err.message);
    process.exit(1);
  } finally {
    await pool.end().catch(() => {});
  }
}

main();
