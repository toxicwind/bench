import * as fs from "node:fs";
import * as path from "path";

/**
 * Winners ledger: JSONL, fsync'd (ported from code-racer/winners.py).
 */
export function appendLedger(ledgerPath: string, entry: Record<string, unknown>): string {
	const p = path.resolve(ledgerPath);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	const fd = fs.openSync(p, "a");
	try {
		fs.writeSync(fd, JSON.stringify(entry) + "\n");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return p;
}
