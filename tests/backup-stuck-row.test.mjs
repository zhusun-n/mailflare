import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("backup-stuck-row", `
	export { createScheduledBackupIfDue, deleteBackup, ensureDailyBackupSchedule, failStuckBackups, listBackups, updateBackupSettings } from "./src/lib/backups/service.ts";
	export { runScheduledDatabaseBackup } from "./src/lib/backups/runner.ts";
`);

const NOW = new Date();
const seconds = (date) => Math.floor(date.getTime() / 1000);
const MINUTE = 60_000;

async function setup(t) {
	const fixture = await newDatabase(t, `
		INSERT INTO backups (id, status, trigger, created_at, started_at) VALUES
			('stuck-run', 'running', 'scheduled', ${seconds(new Date(NOW.getTime() - 120 * MINUTE))}, ${seconds(new Date(NOW.getTime() - 120 * MINUTE))}),
			('stuck-queued', 'queued', 'manual', ${seconds(new Date(NOW.getTime() - 90 * MINUTE))}, NULL),
			('fresh-run', 'running', 'manual', ${seconds(new Date(NOW.getTime() - 5 * MINUTE))}, ${seconds(new Date(NOW.getTime() - 5 * MINUTE))});`);
	return fixture;
}

const statuses = (sqlite) => Object.fromEntries(sqlite.prepare("SELECT id, status FROM backups").all().map((row) => [row.id, row.status]));

test("a backup killed mid-run is failed once it is old, and a live one is left alone", async (t) => {
	const { env, sqlite } = await setup(t);
	await app.failStuckBackups(env, NOW);
	assert.deepEqual(statuses(sqlite), { "stuck-run": "failed", "stuck-queued": "failed", "fresh-run": "running" });
	assert.match(sqlite.prepare("SELECT error FROM backups WHERE id = 'stuck-run'").get().error, /did not finish/);
});

test("the admin can delete a stuck backup but not one still in progress", async (t) => {
	const { env, sqlite } = await setup(t);
	assert.equal(await app.deleteBackup(env, "stuck-run"), true);
	await assert.rejects(app.deleteBackup(env, "fresh-run"), /in progress/);
	assert.ok(!(sqlite.prepare("SELECT 1 FROM backups WHERE id = 'stuck-run'").get()));
});


test("Vercel enables the seeded daily backup and preserves retention and exclusions", async (t) => {
	const { env, sqlite } = await newDatabase(t);
	sqlite.prepare("UPDATE backup_settings SET enabled = 0, schedule_type = 'weekly', schedule_value = 2, retention_enabled = 1, retention_days = 14, excluded_table_groups = ? WHERE id = 'default'").run('["assistant"]');
	await app.ensureDailyBackupSchedule(env, NOW);
	const settings = sqlite.prepare("SELECT * FROM backup_settings WHERE id = 'default'").get();
	assert.equal(settings.enabled, 1);
	assert.equal(settings.schedule_type, "daily");
	assert.equal(settings.schedule_value, null);
	assert.equal(settings.retention_enabled, 1);
	assert.equal(settings.retention_days, 14);
	assert.equal(settings.excluded_table_groups, '["assistant"]');
	const scheduled = await app.createScheduledBackupIfDue(env, NOW);
	assert.ok(scheduled);
	assert.equal(await app.createScheduledBackupIfDue(env, NOW), null, "do not schedule a second backup on the same day");
	await assert.rejects(app.runScheduledDatabaseBackup(env, NOW, { forceDaily: true, pruneExpired: false }), /Daily backup has not completed/);
	sqlite.prepare("UPDATE backups SET status = 'completed' WHERE id = ?").run(scheduled);
	await app.runScheduledDatabaseBackup(env, NOW, { forceDaily: true, pruneExpired: false });
	await app.updateBackupSettings({ ...env, MAILFLARE_RUNTIME: "vercel" }, {
		enabled: false, scheduleType: "monthly", scheduleValue: 1, retentionEnabled: true, retentionDays: 7, excludedTableGroups: [],
	});
	const saved = sqlite.prepare("SELECT enabled, schedule_type, schedule_value, retention_days FROM backup_settings WHERE id = 'default'").get();
	assert.equal(saved.enabled, 1);
	assert.equal(saved.schedule_type, "daily");
	assert.equal(saved.schedule_value, null);
	assert.equal(saved.retention_days, 7);
});
