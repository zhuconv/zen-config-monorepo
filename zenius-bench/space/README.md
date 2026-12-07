---
title: zenius Browser Use Leaderboard
emoji: 🧭
colorFrom: blue
colorTo: gray
sdk: static
app_file: index.html
pinned: false
short_description: How well small models use a browser, on three benchmarks
---

# zenius Browser Use Leaderboard

One row a model: how well a small open-weight model runs [zenius](https://github.com/zhuconv/zenius)'s browser agent, across three benchmarks. Dense models up to 30B qualify, and so do MoE models up to 35B-A3B; bigger models are listed as reference points, not candidates.

- **zenius Tasks**: our own 26 tasks on live public sites, driven through zenius's MCP tools and graded item by item, in an easy and a hard split ([tasks and rubrics](https://github.com/zhuconv/zenius/blob/main/docs/eval/live-tasks.md)).
- **AutomationBench-AA**: scores from [Artificial Analysis](https://artificialanalysis.ai/evaluations/automationbench-aa).
- **LiveBench 2.0 Browser**: scores from [LiveBench](https://livebench.ai/).

Overall is the mean of the benchmarks a model has a score on. Click a row to see what each of its scores is made of, run by run.

The page is `index.html`. It reads its numbers from `data.json`, which is rebuilt at every update; the third-party scores are read from their boards then.
