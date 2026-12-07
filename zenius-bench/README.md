# zenius Browser Use Leaderboard

How well a small model uses a browser, measured by driving zenius itself, next to
the two public agent boards that also list these models. The page is published as a
static site: `site/index.html` reads `site/data.json` and nothing else.

## What is measured

| Benchmark | By | Where the number comes from |
| --- | --- | --- |
| zenius Tasks | this bench | 26 tasks on live public sites, run here through zenius's MCP tools, in an easy and a hard split. A run counts only when every rubric item passes. |
| AutomationBench-AA | Artificial Analysis | read from each model's page at build time |
| LiveBench 2.0 Browser | LiveBench | read from the newest release's table at build time |

Candidates are open-weight models that fit the size class (dense to 30B, MoE to
35B-A3B). The two baselines are the small models of frontier families, run on the
same tasks through the same tools, prompts and limits.

## Layout

    data/board.json     the models, the benchmarks and their sources
    harness/run-mcp.mjs the agent loop: MCP tools, the judge, one JSON a run
    harness/build-site.mjs  reads the runs and the third-party boards -> site/data.json
    harness/deploy-space.sh uploads site/ to the Hugging Face Space
    tasks/hard.mjs      the hard split's tasks and rubrics
    tasks/keys-hard.json  its answer keys, untracked: they stay off the repo
    site/               the page and its data
    space/README.md     the Space's front matter
    runs/               every run, untracked: <dir>/<model>/<task>.json and results.jsonl
    zenius/             a zenius checkout the easy split's tasks and judge come from, untracked

## Running it

A dev Zen has to be up first (`scripts/zen-dev.sh <name> start` in the zenius
checkout), and the model needs a key:

    # open-weight candidates, through Pollinations (~/.config/pollinations/key)
    node harness/run-mcp.mjs --models qwen/qwen4-35b-a3b --round 1 --out runs/r1 --judge \
      --instance <dev zen> --zhome "$ZENIUS_HOME"

    # the hard split, and a model served by an OpenAI-compatible endpoint named in ~/.env
    node harness/run-mcp.mjs --models openai/gpt-6-luna --env-keys OPENAI \
      --task-file tasks/hard.mjs --round 1 --out runs/h1 --judge --max-turns 80 --max-minutes 30 \
      --instance <dev zen> --zhome "$ZENIUS_HOME"

    # Claude through the Messages API instead (ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY in ~/.env)
    node harness/run-mcp.mjs --models claude-opus-5-5 --provider anthropic --max-usd 10 ...

    node harness/run-mcp.mjs --rejudge --out runs/h1 --tasks H4   # judge saved runs again
    node harness/build-site.mjs && ./harness/deploy-space.sh      # rebuild, then publish

A key or base URL read from an env file goes into the request only: never into
`process.env`, a log, the MCP server, the judge, or a run record.

The judge is Claude Code (Opus 5.5), given the run's own page reads with the
instance name blinded, so it grades what the page showed rather than who ran it.
