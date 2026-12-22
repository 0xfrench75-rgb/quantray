#!/usr/bin/env node
import { main } from "./main.js";

main(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s), isTTY: process.stdout.isTTY && !process.env.NO_COLOR }).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
