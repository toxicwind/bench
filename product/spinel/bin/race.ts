#!/usr/bin/env bun
/**
 * spinel race — race code strategies; first passing solution wins.
 *
 * usage: spinel race <task-dir> [--strategies all|name,...] [--timeout N]
 *                                [--workers N] [--registry path] [--tag name]
 *
 * Ported from code-racer/race-task to Bun/TS. Loads the task, loads the
 * strategy registry, spawns each strategy via run-candidate.ts, runs the HFT
 * race (first valid wins), appends to the winners ledger, prints results.
 */

import * as fs from "node:fs";
import * as path from "path";
import { loadTask } from "../src/task-loader.ts";
import { loadRegistry, type Strategy, selectStrategies } from "../src/registry.ts";
import { appendLedger } from "../src/winners.ts";
import { runRace } from "../src/race.ts";

function expandArg(a: string, outdir: string, taskdir: string): string {
	return a
		.replace(/\{outdir\}/g, outdir)
		.replace(/\$outdir/g, outdir)
		.replace(/\{taskdir\}/g, taskdir)
		.replace(/\$taskdir/g, taskdir);
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const opts: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i].startsWith("--") && i + 1 < args.length) {
			opts[args[i].slice(2)] = args[++i];
		}
	}
	const positional = args.filter(a => !a.startsWith("--"));

	const taskDirArg = positional[0] ?? opts.task;
	const strategiesSpec = opts.strategies ?? "all";
	const timeoutOverride = opts.timeout ? Number(opts.timeout) : NaN;
	const workersOverride = opts.workers ? Number(opts.workers) : NaN;
	const registryPath = opts.registry ?? path.join(import.meta.dir, "..", "strategies", "registry.json");
	const tag = opts.tag ?? null;

	if (!taskDirArg) {
		console.error("usage: spinel race <task-dir> [--strategies all|name,...] [--timeout N] [--workers N] [--registry path] [--tag name]");
		return 2;
	}

	let task: any;
	try {
		task = loadTask(taskDirArg);
	} catch (e) {
		console.error(`task-load-error: ${e}`);
		return 2;
	}

	let allStrats: Strategy[];
	try {
		allStrats = loadRegistry(registryPath);
	} catch (e) {
		console.error(`registry-load-error: ${e}`);
		return 2;
	}

	let strats: Strategy[];
	try {
		strats = selectStrategies(allStrats, strategiesSpec);
	} catch (e) {
		console.error(`strategy-selection-error: ${e}`);
		return 2;
	}
	if (strats.length === 0) {
		console.error("no strategies selected");
		return 2;
	}

	const solveTo = Number.isFinite(timeoutOverride) ? timeoutOverride : task.solveTimeoutS;
	const testTo = task.testTimeoutS;
	const workers = Number.isFinite(workersOverride) ? workersOverride : task.workers;
	const raceTag = tag ?? `spinel-${task.name}`;
	const raceId = `${raceTag}-${Date.now()}`;

	// Build the per-strategy command: each runs run-candidate.ts as a
	// Bun subprocess that solves + tests and emits RACE-PASS on stdout.
	const runsDir = path.join(import.meta.dir, "..", "runs");
	fs.mkdirSync(runsDir, { recursive: true });
	const stratFile = path.join(runsDir, `${raceId}.strategies.json`);
	const entries = strats.map((s) => {
		const cmd: string[] = [
			"bun", path.join(import.meta.dir, "..", "src", "run-candidate.ts"),
			"--strategy", s.name,
			"--task", task.dir,
			"--registry", registryPath,
			"--solve-timeout", String(s.timeoutS ?? solveTo),
			"--test-timeout", String(testTo),
		];
		return { name: s.name, cmd };
	});
	fs.writeFileSync(stratFile, JSON.stringify({ strategies: entries }, null, 1));

	const raceTimeout = solveTo + testTo + 10;
	const t0 = performance.now();

	const result = await runRace(entries, raceId, raceTag, solveTo, raceTimeout);
	const wallS = round6((performance.now() - t0) / 1000);

	// Collect per-candidate telemetry from the race's stderr NDJSON events.
	// runRace re-emits candidate_result events on stderr; we capture them
	// by re-running the race's event stream. Instead, read them from the
	// race's stderr — but runRace already emitted to process.stderr.
	// We reconstruct candidates from strategyLatency + a second pass:
	const cand: Record<string, any> = {};
	// The race emitted candidate_result events to process.stderr. We can't
	// easily re-read them here, so we build minimal candidate info from
	// what runRace returned (strategyLatency has ok/valid/latencyS/error).
	// For full telemetry, the NDJSON events are on stderr for the user to see.
	for (const s of strats) {
		const lat = result.strategyLatency[s.name];
		cand[s.name] = lat ? {
			solve: { elapsedS: lat.latencyS, timedOut: !lat.ok, rc: null },
			tests: { passed: lat.valid ? 1 : 0, failed: lat.valid ? 0 : -1 },
			valid: lat.valid,
			totalS: lat.latencyS,
		} : { solve: {}, tests: {}, valid: false, totalS: 0 };
	}

	const entry = {
		ts: Date.now() / 1000, task: task.name, raceId, tag: raceTag,
		winner: result.winner,
		strategyLatency: result.strategyLatency,
		candidates: cand,
		solve_timeout_s: solveTo, test_timeout_s: testTo,
		wallS: wallS, workers,
	};
	const ledgerPath = path.join(import.meta.dir, "..", "winners", `spinel-${task.name}.jsonl`);
	const ledger = appendLedger(ledgerPath, entry);

	const w = result.winner;
	const nValid = Object.values(cand).filter((c: any) => c.valid).length;
	console.log(`task=${task.name} race=${raceId} winner=${w} ` +
		`wall=${wallS}s (${nValid}/${strats.length} valid) ledger=${ledger}`);
	for (const [n, c] of Object.entries(cand).sort((a, b) => (b[1] as any).totalS - (a[1] as any).totalS)) {
		const t = (c as any).tests;
		console.log(`  ${n}: valid=${(c as any).valid} solve=${(c as any).solve.elapsedS ?? 0}s ` +
			`tests=${t?.elapsedS ?? 0}s passed=${t?.passed ?? 0} failed=${t?.failed ?? -1}`);
	}
	return w ? 0 : 1;
}

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

const code = await main();
process.exit(code);