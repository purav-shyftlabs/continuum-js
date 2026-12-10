#!/usr/bin/env node
// The `continuum` executable (Python console script `continuum = continuum.cli:main`).
import { main } from "./main.js";

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
