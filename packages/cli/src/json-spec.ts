// The hidden `continuum --json-spec` dump (spec 08 §8.2): option names, choices and defaults of the
// command tree, in the shape conformance builds from Python's argparse `build_parser()`.
import type { Command } from "commander";

/** One command's arguments, options and subcommands. */
export interface CommandSpec {
  arguments: { name: string; required: boolean; choices: string[] | null; default: unknown }[];
  options: {
    flags: string[];
    takes_value: boolean;
    repeatable: boolean;
    choices: string[] | null;
    default: unknown;
  }[];
  commands: Record<string, CommandSpec>;
}

/** The parser definition of `cmd` and its subcommands (help text is not part of it). */
export function jsonSpec(cmd: Command): CommandSpec {
  return {
    arguments: cmd.registeredArguments.map((a) => ({
      name: a.name(),
      required: a.required,
      choices: a.argChoices ?? null,
      default: a.defaultValue ?? null,
    })),
    options: cmd.options.map((o) => ({
      flags: [o.short, o.long].filter((f): f is string => Boolean(f)),
      takes_value: o.required || o.optional,
      // argparse action="append": the options declared with an accumulating list default.
      repeatable: Array.isArray(o.defaultValue),
      choices: o.argChoices ?? null,
      default: o.defaultValue ?? null,
    })),
    commands: Object.fromEntries(cmd.commands.map((c) => [c.name(), jsonSpec(c)])),
  };
}
