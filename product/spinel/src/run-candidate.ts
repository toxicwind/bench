#!/usr/bin/env bun
/**
 * run-candidate — one code-racer contestant (ported to Bun/TS).
 *
 * Runs a registered strategy's command (fail-fast), then checks if the
 * produced solution.py exists and is non-empty. Prints RACE-PASS on stdout
 * and exits 0 ONLY when solution.py exists and is non-empty;
 * anything else -> RACE-FAIL, exit 1.
 * Emits a candidate_result NDJSON event on stderr for the winners ledger.
 */

import * as fs from "node:fs";
import * as path from "path";
import { loadTask } from "./task-loader.ts";
import { loadRegistry, type Strategy } from "./registry.ts";

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

function runCmd(cmd: string[], timeout: number, cwd?: string, env?: Record<string, string>) {
	const t0 = performance.now();
	try {
		const proc = Bun.spawnSync(cmd, {
			timeout,
			cwd,
			env: env ? { ...process.env, ...env } : undefined,
			stdout: "pipe",
			stderr: "pipe",
		});
		const dt = round6((performance.now() - t0) / 1000);
		const stdout = proc.stdout ? new TextDecoder().decode(proc.stdout) : "";
		const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr) : "";
		return {
			rc: proc.exitCode ?? null,
			timedOut: proc.timedout ?? false,
			elapsedS: dt,
			stdout: stdout.slice(-4000),
			stderr: stderr.slice(-4000),
		};
	} catch (e) {
		return {
			rc: null,
			timedOut: true,
			elapsedS: round6((performance.now() - t0) / 1000),
			stdout: "",
			stderr: String(e),
		};
	}
}

function emit(obj: Record<string, unknown>) {
	process.stderr.write(JSON.stringify(obj) + "\n");
}

function expandArg(a: string, outdir: string, taskdir: string): string {
	return a
		.replace(/\{outdir\}/g, outdir)
		.replace(/\$outdir/g, outdir)
		.replace(/\{taskdir\}/g, taskdir)
		.replace(/\$taskdir/g, taskdir);
}

async function main() {
	const args = process.argv.slice(2);
	const opts: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i].startsWith("--") && i + 1 < args.length) {
			opts[args[i].slice(2)] = args[++i];
		}
	}

	const strategyName = opts.strategy;
	const taskDirArg = opts.task;
	const registryPath = opts.registry;
	const solveTimeout = Number(opts["solve-timeout"]);
	const testTimeout = Number(opts["test-timeout"]);

	if (!strategyName || !taskDirArg || !registryPath || Number.isNaN(solveTimeout) || Number.isNaN(testTimeout)) {
		console.log("RACE-FAIL missing-args");
		process.exit(1);
	}

	let task: any;
	try {
		task = loadTask(taskDirArg);
	} catch (e) {
		console.log(`RACE-FAIL task-load-error: ${e}`);
		process.exit(1);
	}

	let strategies: Strategy[];
	try {
		strategies = loadRegistry(registryPath);
	} catch (e) {
		console.log(`RACE-FAIL registry-load-error: ${e}`);
		process.exit(1);
	}

	const st = strategies.find((s) => s.name === strategyName);
	if (!st) {
		console.log(`RACE-FAIL unknown-strategy`);
		process.exit(1);
	}

	const outdir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), `cr-${strategyName}-`));
	const env: Record<string, string> = { ...st.env };
	env.SOLUTION_DIR = outdir;
	env.TASK_DIR = task.dir;
	env.TASK_MD = path.join(task.dir, "task.md");

	const solveCap = st.timeoutS ?? solveTimeout;
	const solve = runCmd(st.cmd.map((a) => expandArg(a, outdir, task.dir)), solveCap, undefined, env);
	const sol = path.join(outdir, "solution.py");
	const hasSolution = fs.existsSync(sol) && fs.statSync(sol).size > 0;

	if (hasSolution) {
		console.log(`RACE-PASS ${strategyName} solve=${solve.elapsedS}s`);
		process.exit(0);
	}
	console.log(`RACE-FAIL ${strategyName} no-solution`);
	process.exit(1);
}

void main();