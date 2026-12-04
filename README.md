# aran

TypeScript agent for the [Zindi AI Agents for RAN Challenge](https://zindi.world/competitions/ai-agents-for-ran-challenge) built on Bun, Vercel AI SDK, Giulia MCP, OpenRouter (`qwen/qwen3.6-35b-a3b`), `oxlint`, and `oxfmt`.

## Setup

1. Install dependencies with Bun.

```bash
bun install
```

2. Create `.env` from `.env.example` and add your keys.

```bash
cp .env.example .env
```

Set `GIULIA_API_KEY`, `MODEL_API_KEY` (OpenRouter), and `HF_TOKEN` (Hugging Face, after accepting the gate on `netop/AI-Agents-for-RAN-Challenge`).

3. Sync the upstream competition files into `data/upstream/`.

```bash
bun run sync
```

## Commands

- Check GiuliaAPI daily step quota and open workspaces.

```bash
bun run quota
```

- Run the official demo problem (`ran_challenge_demo`) and score it against the reference answer.

```bash
bun run demo
```

- Run one or more challenge problems, or all 20 when `--problems` is omitted.

```bash
bun run solve -- --problems C01 C03 --output runs/trial.csv
bun run solve -- --output runs/submission.csv
```

- Resume an interrupted or partially failed run.

```bash
bun run solve -- --resume --output runs/submission.csv
```

- Validate submission traces against the competition trace contract.

```bash
bun run validate runs/submission.csv
bun run validate runs/demo_submission.csv --demo
```

- Inspect a saved problem's answer fields and tool calls.

```bash
bun run inspect trace runs/submission.csv C01
```

- Run typecheck, lint, format check, and all tests.

```bash
bun run check
```

## Project layout

- `src/app/agents/` holds swappable agent implementations and the `--agent` registry.
- `src/app/tools/` holds the Giulia MCP client and the simulation budget state machine.
- `src/app/evals/` holds the trace contract validator and demo reference scorer.
- `src/app/prompts/` holds the RAN engineering system prompt.
- `src/competition/` holds problem loading, CSV serialization, resume state, and Giulia workspace lifecycle.
- `src/config/env.ts` parses environment variables with Zod.
- `src/run.ts`, `src/inspect.ts`, and `src/sync.ts` are the CLI entrypoints.
- `tests/` contains unit tests, local HTTP MCP and OpenRouter integration tests, and executable architecture contract checks.
