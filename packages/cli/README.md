# @shyftlabs/continuum-cli

The `continuum` command: one command to bring up the bundled docker-compose infrastructure stack,
and offline review of MCP tool catalogues.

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

`assets/` holds the bundled infrastructure files (docker-compose stacks and config). `up` starts them
as the docker-compose project `continuum` and writes a managed block into your `.env`.
`mcp inspect` needs the optional peer `@modelcontextprotocol/sdk`.

Docs: [installation.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/installation.md) · [tools.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/tools.md). Licensed under the Apache License, Version 2.0.
