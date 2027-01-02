import * as fs from "node:fs";
import * as path from "path";

/**
 * Task-spec loader for spinel (ported from code-racer/task_loader.py).
 *
 * A task dir:
 *     <task>/
 *         task.md        # problem statement (human/agent readable)
 *         tests/         # real pytest acceptance tests; `import solution` must work
 *         limits.yaml    # solve_timeout_s, test_timeout_s, workers (all optional)
 *
 * returns a Task: name, dir, statement, testsDir, solveTimeoutS, testTimeoutS, workers.
 */
const DEFAULTS = { solve_timeout_s: 120.0, test_timeout_s: 60.0, workers: 8 };

function parseSimpleYaml(text: string): Record<string, unknown> {
	/* Top-level `key: value` only — no PyYAML dependency. */
	const out: Record<string, unknown> = {};
	for (const line of text.split("\n")) {
		const stripped = line.split("#", 1)[0]!.trimEnd();
		if (!stripped.trim() || !stripped.includes(":")) continue;
		const idx = stripped.indexOf(":");
		const k = stripped.slice(0, idx).trim();
		const v = stripped.slice(idx + 1).trim();
		let val: unknown = v;
		if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
			val = val.slice(1, -1);
		} else {
			const num = Number(v);
			if (!Number.isNaN(num)) val = num;
		}
		out[k] = val;
	}
	return out;
}

export interface Task {
	name: string;
	dir: string;
	statement: string;
	testsDir: string;
	solveTimeoutS: number;
	testTimeoutS: number;
	workers: number;
}

export function loadTask(taskDir: string): Task {
	const d = path.resolve(taskDir);
	if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
		throw new Error(`task dir not found: ${d}`);
	}
	const testsDir = path.join(d, "tests");
	if (!fs.existsSync(testsDir)) {
		throw new Error(`task ${d} has no tests/ dir`);
	}
	const testFiles = fs.readdirSync(testsDir).filter(f => f.startsWith("test_") || f.endsWith("_test.py"));
	if (testFiles.length === 0) {
		throw new Error(`task ${d}: tests/ has no test files`);
	}
	const lim = { ...DEFAULTS };
	const lf = path.join(d, "limits.yaml");
	if (fs.existsSync(lf)) {
		Object.assign(lim, parseSimpleYaml(fs.readFileSync(lf, "utf8")));
	}
	const taskMd = path.join(d, "task.md");
	const statement = fs.existsSync(taskMd) ? fs.readFileSync(taskMd, "utf8") : "";
	return {
		name: path.basename(d),
		dir: d,
		statement,
		testsDir,
		solveTimeoutS: Number(lim.solve_timeout_s ?? DEFAULTS.solve_timeout_s),
		testTimeoutS: Number(lim.test_timeout_s ?? DEFAULTS.test_timeout_s),
		workers: Number(lim.workers ?? DEFAULTS.workers),
	};
}
