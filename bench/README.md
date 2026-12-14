# docs-sentinel bench

Measures **$ per audit** and **audit quality** for (model × harness) pairs by replaying real code
changes through the production auditor path (`engine/run-auditor.sh`).

This directory holds only generic code and **synthetic** test fixtures. Every corpus, run and result
lives in a private `BENCH_HOME` outside this repo; the tooling refuses to write private data in here.

```bash
cd bench && bun install && bun test
```
