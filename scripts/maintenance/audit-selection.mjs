import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { audit, compareAudits } from '../../.github/scripts/audit-delta.mjs';

// Audit only public, committed manifests/locks. No package install or lifecycle scripts.
export function regresses(before, { next, files }) {
    const root = mkdtempSync(join(tmpdir(), 'msal-audit-'));
    try {
        for (const [side, docs] of [['before', before], ['after', next]]) {
            for (const [file, value] of Object.entries(docs)) {
                const target = join(root, side, file);
                mkdirSync(dirname(target), { recursive: true });
                writeFileSync(target, JSON.stringify(value));
            }
        }
        let regression = false;
        for (const file of files.filter(f => f.endsWith('/package-lock.json'))) {
            const dir = dirname(file);
            const delta = compareAudits(audit(join(root, 'before', dir)), audit(join(root, 'after', dir)));
            if (delta.regressions.length) {
                console.error(`Audit regression in ${dir}: ${JSON.stringify(delta.regressions)}`);
                regression = true;
            }
        }
        return regression;
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}
