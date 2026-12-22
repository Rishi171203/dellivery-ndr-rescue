import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateDataset,
  formatEvaluationMarkdown
} from "./evaluator.js";

async function main(): Promise<void> {
  const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const datasetPath = resolve(repositoryRoot, "sample_conversations.jsonl");
  const jsonPath = resolve(repositoryRoot, "docs/evaluation-report.json");
  const markdownPath = resolve(repositoryRoot, "docs/evaluation-report.md");
  const source = await readFile(datasetPath, "utf8");
  const report = await evaluateDataset(source);
  await mkdir(dirname(jsonPath), { recursive: true });
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(markdownPath, formatEvaluationMarkdown(report), "utf8")
  ]);
  process.stdout.write(
    `Evaluated ${report.dataset.evaluated}/${report.dataset.discovered} records; ` +
      `${report.dataset.excluded} excluded, ${report.dataset.failed} failed. ` +
      `Outcome accuracy ${report.scoring.outcomeAccuracy.accuracyPercent ?? "n/a"}%; ` +
      `${report.scoring.rescue.correctlyRescuedShipments} confirmed rescues. ` +
      `Reports: docs/evaluation-report.json, docs/evaluation-report.md\n`
  );
}

main().catch(() => {
  process.stderr.write("Evaluation failed; inspect the dataset file and report permissions.\n");
  process.exitCode = 1;
});
