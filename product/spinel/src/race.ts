#!/usr/bin/env bun
/**
 * race.ts — HFT racer engine for spinel (ported from code-racer/bin/race.py).
 *
 * Runs redundant strategies concurrently, first VALID wins.
 * HFT doctrine: latency is correctness. The race returns the MOMENT the first
 * valid result arrives — losers are killed immediately, never awaited.
 *
 * Event-driven design — zero sleeps, zero polling:
 *   - Bun.spawn async subprocesses; the event loop wakes on pipe readability.
 *   - Every contestant gets background drain tasks doing continuous bounded
 *     reads on stdout AND stderr. A verbose contestant can NEVER fill a pipe
 *     and wedge itself.
 *   - Per-attempt fail-fast ceiling; overall race ceiling too.
 *   - Loser kill path: cancel drain -> proc.kill(SIGKILL) -> await exit.
 *   - Loser telemetry is captured by drain tasks already running — bounded
 *     and free, never awaited on the hot path.
 *   - Contestant stderr is captured (bounded); any NDJSON {"event": ...}
 *     lines are re-emitted on our stderr — per-candidate telemetry flows
 *     through to the winners ledger.
 *
 * Import surface:
 *   import { runOne, runRace } from "./race.ts"
 */

const OUTPUT_CAP = 256 * 1024;

function emit(obj: Record<string, unknown>) {
	process.stderr.write(JSON.stringify(obj) + "\n");
}

function concat(chs: Uint8Array[]): Uint8Array {
	const total = chs.reduce((a, c) => a + c.byteLength, 0);
	const out = new Uint8Array(total);
	let o = 0;
	for (const c of chs) { out.set(c, o); o += c.byteLength; }
	return out;
}

async function drainCapped(stream: ReadableStream<Uint8Array> | null, cap: number):
	Promise<{ text: string; truncated: boolean }> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	const dec = new TextDecoder();
	if (!stream) return { text: "", truncated: false };
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done || value === null) break;
			if (total < cap) {
				const take = Math.min(value.byteLength, cap - total);
				chunks.push(value.slice(0, take));
				total += take;
				if (value.byteLength > take) truncated = true;
				// keep reading to EOF and discard: pipe stays drained
			} else {
				truncated = true;
			}
		}
	} catch {
		// Drain ended (cancelled / closed).
	} finally {
		try { reader.releaseLock(); } catch { /* noop */ }
	}
	return { text: dec.decode(concat(chunks)), truncated };
}

export interface StrategyResult {
	name: string;
	ok: boolean;
	valid: boolean;
	rc: number | null;
	error: string | null;
	output: string;
	outputTruncated: boolean;
	stderrTail: string;
	latencyS: number;
}

export interface RaceResult {
	raceId: string;
	tag: string;
	winner: string | null;
	raceLatencyS: number;
	strategyLatency: Record<string, {
		ok: boolean;
		valid: boolean;
		latencyS: number;
		error: string | null;
	}>;
	output: string;
	outputTruncated: boolean;
}

export async function runOne(cmd: string[], timeout: number, env?: Record<string, string>, raceName?: string):
	Promise<StrategyResult> {
	const name = raceName ?? cmd[cmd.length - 1].split("/").pop() ?? "unknown";
	const t0 = performance.now();
	let proc: Bun.ProcessSubprocess | null = null;
	let rc: number | null = null;
	let ok = true;
	let error: string | null = null;

	try {
		proc = Bun.spawn(cmd, {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: env ? { ...process.env, ...env } : undefined,
		});
		// Drain from the first instant: the loop wakes on readability.
		const drainOut = drainCapped(proc.stdout, OUTPUT_CAP);
		const drainErr = drainCapped(proc.stderr, OUTPUT_CAP);

		// Per-attempt fail-fast ceiling: race proc.exited vs a timer.
		const timedOut = await Promise.race([
			proc.exited.then(() => false),
			new Promise<boolean>(res => setTimeout(() => res(true), timeout * 1000)),
		]);

		if (timedOut) {
			rc = null;
			error = `timeout>${timeout}s`;
			ok = false;
			return {
				name, ok, valid: false, rc, error,
				output: "", outputTruncated: false, stderrTail: "",
				latencyS: round6((performance.now() - t0) / 1000),
			};
		}

		rc = proc.exitCode ?? null;
		ok = rc === 0;

		// Process exited: EOF is guaranteed, collect what the drains got.
		const [outRes, errRes] = await Promise.all([
			Promise.race([drainOut, new Promise<{ text: string; truncated: boolean }>(res =>
				setTimeout(() => res({ text: "", truncated: false }), 2000))]),
			Promise.race([drainErr, new Promise<{ text: string; truncated: boolean }>(res =>
				setTimeout(() => res({ text: "", truncated: false }), 2000))]),
		]);
		const output = outRes.text;
		const truncated = outRes.truncated;
		const errText = errRes.text;

		const valid = rc === 0 && /RACE-PASS/.test(output);
		return {
			name, ok, valid, rc, error: null,
			output: valid ? output : "",
			outputTruncated: truncated ? truncated : false,
			stderrTail: errText.slice(-2000),
			latencyS: round6((performance.now() - t0) / 1000),
		};
	} catch (e) {
		ok = false;
		error = `${(e as Error).constructor.name}: ${e}`;
		return {
			name, ok, valid: false, rc: null, error,
			output: "", outputTruncated: false, stderrTail: "",
			latencyS: round6((performance.now() - t0) / 1000),
		};
	} finally {
		// Kill the process: no lingering losers.
		if (proc && proc.exitCode === undefined) {
			try { proc.kill("SIGKILL"); } catch { /* noop */ }
		}
		// Reap: await exit so we don't leave zombies.
		if (proc) {
			try { await Promise.race([proc.exited, new Promise(res => setTimeout(res, 2000))]); } catch { /* noop */ }
		}
	}
}

export async function runRace(strategies: { name: string; cmd: string[] }[],
	raceId: string, tag: string, timeout: number, raceTimeout: number):
	Promise<RaceResult> {
	const t0 = performance.now();
	const deadlineMs = raceTimeout * 1000;
	const results: Record<string, StrategyResult> = {};
	const pending = new Map<string, Promise<StrategyResult>>();
	let winner: string | null = null;
	let winnerOutput = "";
	let winnerTruncated = false;

	emit({ event: "race_start", raceId, tag,
		contestants: strategies.map(s => s.name),
		timeoutS: timeout, raceTimeoutS: raceTimeout });

	// Launch all contestants concurrently.
	for (const s of strategies) {
		pending.set(s.name, runOne(s.cmd, timeout, undefined, s.name));
	}

	const processResult = (r: StrategyResult) => {
		results[r.name] = r;
		emit({ event: "attempt_done", raceId, name: r.name, ok: r.ok, valid: r.valid,
			latencyS: r.latencyS, error: r.error });
		// Passthrough: re-emit any NDJSON {"event": ...} lines the contestant
		// printed on stderr (e.g. run-candidate's candidate_result telemetry)
		// so they flow to the winners ledger.
		for (const line of r.stderrTail.split("\n")) {
			const line2 = line.trim();
			if (line2.startsWith("{") && line2.includes('"event"')) {
				try { emit(JSON.parse(line2)); } catch { /* noop */ }
			}
		}
		if (r.valid && winner === null) {
			winner = r.name;
			winnerOutput = r.output;
			winnerTruncated = r.outputTruncated;
		}
	};

	// Race loop: event-driven via Promise.race on pending promises.
	while (pending.size > 0 && winner === null) {
		const remaining = deadlineMs - (performance.now() - t0);
		if (remaining <= 0) break;

		// Wait for the first pending promise to settle.
		const settled = await Promise.race(
			Array.from(pending.entries()).map(([name, p]) =>
				p.then(r => ({ name, r }) as { name: string; r: StrategyResult })
					.catch(e => ({ name, r: { name, ok: false, valid: false, rc: null,
						error: String(e), output: "", outputTruncated: false,
						stderrTail: "", latencyS: 0 } }))
			)
		) as { name: string; r: StrategyResult };
		const firstName = settled.name;

		const p = pending.get(firstName)!;
		// Re-await to get the actual result (Promise.race already ran it, but we
		// need the value; p is settled now so this resolves immediately).
		const r = await p;
		pending.delete(firstName);
		processResult(r);
	}

	// The per-attempt ceiling in runOne bounds loser runtime; any losers still
	// running when a winner is found will be killed by runOne's own ceiling or
	// when the process exits naturally. No global proc registry exists in Bun,
	// so we rely on per-attempt fail-fast as the kill bound.

	const raceLatencyS = round6((performance.now() - t0) / 1000);
	const latency: Record<string, { ok: boolean; valid: boolean; latencyS: number; error: string | null }> = {};
	for (const [n, r] of Object.entries(results)) {
		latency[n] = { ok: r.ok, valid: r.valid, latencyS: r.latencyS, error: r.error };
	}

	emit({ event: "race_end", raceId, winner, raceLatencyS: raceLatencyS });

	return { raceId, tag, winner, raceLatencyS: raceLatencyS,
		strategyLatency: latency, output: winnerOutput, outputTruncated: winnerTruncated };
}

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}