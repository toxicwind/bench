import * as fs from "node:fs";
import * as path from "path";

/**
 * Candidate registry for spinel (ported from code-racer/registry.py).
 *
 * strategies/registry.json:
 *     {"strategies": [
 *         {"name": "alpha",
 *          "cmd": ["python3", "/abs/path/solver.py", "{outdir}"],
 *          "env": {"KEY": "val"},     # optional extra env
 *          "timeout_s": 60}           # optional per-strategy solve cap
 *     ]}
 *
 * Contract:
 *  - cmd is an argv list. "{outdir}" (or "$outdir") in any element is replaced
 *    with a fresh, unique per-run directory; "{taskdir}" (or "$taskdir") is
 *    replaced with the task dir (contains task.md + tests/ + limits.yaml).
 *    SOLUTION_DIR and TASK_DIR env vars are set to the same dirs.
 *  - The strategy MUST write its solution to <outdir>/solution.py — a python
 *    module the acceptance tests import as `solution`. It may read the problem
 *    statement from <taskdir>/task.md.
 *  - Exit codes are advisory. VALIDITY = solution.py exists AND the task's
 *    acceptance tests pass against it. A broken solution never wins no matter
 *    how fast it finishes.
 */
export interface Strategy {
	name: string;
	cmd: string[];
	env: Record<string, string>;
	timeoutS: number | null;
}

export function loadRegistry(registryPath: string): Strategy[] {
	const p = path.resolve(registryPath);
	const data = JSON.parse(fs.readFileSync(p, "utf8"));
	const items = data.strategies ?? data;
	const out: Strategy[] = [];
	for (const s of items) {
		if (!s.name || !Array.isArray(s.cmd)) {
			throw new Error(`strategy entry needs name+cmd: ${JSON.stringify(s)}`);
		}
		out.push({
			name: s.name,
			cmd: [...s.cmd],
			env: s.env ?? {},
			timeoutS: s.timeout_s ?? null,
		});
	}
	const names = out.map(s => s.name);
	if (new Set(names).size !== names.length) {
		throw new Error(`duplicate strategy names: ${JSON.stringify(names)}`);
	}
	return out;
}

export function selectStrategies(all: Strategy[], spec: string): Strategy[] {
	if (spec.trim().toLowerCase() === "all") return [...all];
	const want = spec.split(",").map(w => w.trim()).filter(w => w);
	const byName = new Map(all.map(s => [s.name, s]));
	const missing = want.filter(w => !byName.has(w));
	if (missing.length) {
		throw new Error(`unknown strategies: ${JSON.stringify(missing)} (have: ${JSON.stringify([...byName.keys()])})`);
	}
	return want.map(w => byName.get(w)!);
}
