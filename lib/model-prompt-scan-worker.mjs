// The thread lib/model-prompt-scan.mjs starts. It says first what it could leave behind, then the operator's line, or "".
import { parentPort, workerData } from "node:worker_threads";
import { ModelSelectionReporter } from "./model-selection-reporter.mjs";

const reporter = new ModelSelectionReporter();
parentPort.postMessage(reporter.leftovers);
const line = await reporter.prompt(workerData);
parentPort.postMessage(line && `[claude-aify] ${line}`);
