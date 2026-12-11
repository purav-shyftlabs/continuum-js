// Child process of headroom-one-instance.test.ts, CommonJS side: loads the built packages with
// require, as a CommonJS app does, and prints what the run's compressor saw.
const { runCheck } = require("./run-check.cjs");

runCheck(process.argv[2], () => ({
  headroom: require("@shyftlabs/continuum-headroom"),
  llm: require("@shyftlabs/continuum-llm"),
}));
