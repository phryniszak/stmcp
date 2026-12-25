#!/usr/bin/env node
// Stands in for STM32_Programmer_CLI in tests: logs its arguments and prints a typical result.
import { appendFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GDBSERVER_LOG, "CLI " + JSON.stringify(args) + "\n");
console.log("Opening and parsing file: " + basename(args[args.indexOf("--download") + 1] ?? ""));
// The real CLI sometimes reports errors with exit code 0.
console.log(process.env.FAKE_GDBSERVER_CLI_ERROR ? "\x1b[31mError: No STM32 target found!\x1b[0m" : "Download verified successfully");
