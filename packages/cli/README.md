# @shyftlabs/continuum-cli

The `continuum` command (port of `continuum.cli`): one command to bring up the bundled
docker-compose infra stack, and offline review of MCP tool catalogues.

```bash
npm install -D @shyftlabs/continuum-cli     # or run it with npx @shyftlabs/continuum-cli
npx @shyftlabs/continuum-cli up [minimal|standard|full]   # default: minimal
continuum down [-v]
continuum status
continuum logs [SERVICE] [-f]
continuum config-path
continuum mcp inspect URL [--name NAME] [--write-pins PATH]
continuum mcp diff SERVER [--pins PATH] [--record PATH]
continuum mcp approve SERVER (--tool NAME ... | --all) [--pins PATH] [--record PATH]
continuum mcp rename OLD NEW [--pins PATH]
```

`assets/` holds byte copies of the Python SDK's `continuum/infra` files (`node scripts/sync-infra.ts`
keeps them in sync), so the Python and TS CLIs start the same stack (project `continuum`) and write
the same managed `.env` block. `mcp inspect` needs the optional peer `@modelcontextprotocol/sdk`.


Docs: [installation.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/installation.md) · [tools.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/tools.md). Licensed under the Apache License, Version 2.0.
