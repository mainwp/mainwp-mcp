import fs from 'node:fs/promises';
import {
  extractNetworkSummaryClaims,
  gradeNetworkSummary,
  type NetworkSummarySnapshot,
} from './lib/answer-extraction.js';

interface CalibrationCase {
  id: string;
  answer: string;
  snapshots: NetworkSummarySnapshot[];
  expected: boolean;
}

const fixture = new URL('./fixtures/network-summary-answers.json', import.meta.url);
const repetitions = 3;
const cases = JSON.parse(await fs.readFile(fixture, 'utf8')) as CalibrationCase[];
let misses = 0;
for (const { id, answer, snapshots, expected } of cases) {
  for (let run = 1; run <= repetitions; run++) {
    const result = await gradeNetworkSummary(answer, snapshots, extractNetworkSummaryClaims);
    const label = `${id} ${run}/${repetitions}`;
    if (result.gradeUnavailable) {
      misses++;
      console.error(`${label}: grade unavailable (${result.extractionError})`);
    } else if (result.pass !== expected) {
      misses++;
      console.error(
        `${label}: expected ${expected}, got ${result.pass}; ${JSON.stringify(result.checks)}`
      );
    } else {
      process.stdout.write(`${label}: matched expected verdict\n`);
    }
  }
}
const attempts = cases.length * repetitions;
process.stdout.write(
  `${attempts - misses}/${attempts} calibration attempts matched; ${misses} missed\n`
);
process.exitCode = misses === 0 ? 0 : 1;
