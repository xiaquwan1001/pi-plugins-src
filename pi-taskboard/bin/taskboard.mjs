#!/usr/bin/env node
// taskboard —— 纯 Node CLI 入口（无 TS loader）。
import { main } from "../src/cli.mjs";

try {
	const result = await main(process.argv.slice(2));
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	process.exitCode = result.code;
} catch (error) {
	process.stderr.write(`taskboard internal error: ${String(error?.message ?? error)}\n`);
	process.exitCode = 4;
}
