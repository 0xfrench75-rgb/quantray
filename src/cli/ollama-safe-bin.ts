#!/usr/bin/env node
import { run } from "./ollama-safe.js";

run(process.argv.slice(2)).then((c) => process.exit(c));
