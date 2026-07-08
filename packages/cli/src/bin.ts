#!/usr/bin/env node
// snag CLI entry point. Thin wrapper: parse argv, dispatch, set exit code.
import { runCli } from "./index.js";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
