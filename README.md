<img src="assets/icon.svg" width="64" height="64" alt="aran icon">

# aran

An LLM agent that solves radio access network (RAN) problems for the [Zindi AI Agents for RAN Challenge](https://zindi.world/competitions/ai-agents-for-ran-challenge).

The challenge has 20 problems in network analysis, diagnosis and optimization. Each one sets a scenario, the changes the agent may make, a simulation budget and the answer fields to return. The agent investigates in the [Giulia](https://www.giuliaapi.com) network simulator and answers from what the simulations show. All entries use Qwen3.6-35B-A3B as the base model.

aran is written in TypeScript and runs on Bun, with the Vercel AI SDK, Giulia's MCP server and OpenRouter.

## How it works

```mermaid
flowchart LR
  P[Problem] --> W[Create Giulia workspace]
  W --> A[Agent loop]
  A <-->|MCP tool calls| G[Giulia simulator]
  A --> J[JSON answer]
  J --> C[Submission CSV and trace]
  C --> D[Delete workspace]
```

For each problem, the runner:

1. Creates a Giulia workspace capped at the problem's simulation budget.
2. Discovers the simulator's tools over MCP and hands them to the model.
3. Lets the model load simulations, clone them, change parameters and read KPIs until it replies with a flat JSON object, or `{"status":"NOT_SOLVABLE"}`.
4. Checks the answer against the required fields, then saves it with the full conversation trace.
5. Deletes the workspace.

## Design decisions

### The simulation budget is enforced in code

The system prompt states the budget, and the code holds the model to it. A wrapper around each MCP tool counts `run_simulation` calls and rejects any call past the limit before it reaches Giulia. Once the budget is spent, `run_simulation` is removed from the active tools, leaving the model to answer from the results it has.

Ties in the challenge break on fewer simulations, tool calls and tokens, so the runner reports all three for every problem.

### Runs are safe to interrupt and repeat

- Results are saved after every problem. `Ctrl+C` saves the partial trace of the current one.
- A new run refuses to overwrite existing output.
- `--resume` verifies a SHA-256 fingerprint of the dataset, skips complete answers and reruns the rest.
- The Giulia and model API keys are redacted from saved answers, traces and errors.

### A TypeScript take on the reference kit

The competition ships a Python runner with a ReAct baseline that calls Giulia over REST. aran rebuilds the runner in TypeScript and connects over MCP, so tool definitions come from the server at run time. It produces the same `ID,Value` submission CSV and conversation trace format. With the upstream files synced, the tests compare row order against the sample submission and run the output through the kit's `trace_contract.py`.

### Conventions are lint rules

A custom `oxlint` plugin ([`lint/aran-plugin.ts`](lint/aran-plugin.ts)) enforces house rules, including a ban on most comments, naming conventions and readonly properties. The lint config also rejects `any`, non-null assertions and, outside tests, type assertions. CI runs typecheck, lint, format check and tests on pull requests and pushes to `main`.

## Quick start

You need:

- [Bun](https://bun.sh) (CI uses 1.3.10)
- A Giulia API key: email megan@zindi.africa with the subject "Giulia API key request"
- An [OpenRouter](https://openrouter.ai) API key
- A Hugging Face token with access to the gated [`netop/AI-Agents-for-RAN-Challenge`](https://huggingface.co/datasets/netop/AI-Agents-for-RAN-Challenge) dataset

```bash
bun install
cp .env.example .env   # add GIULIA_API_KEY, MODEL_API_KEY and HF_TOKEN
bun run sync           # download the competition files into data/upstream/
bun run demo           # solve the demo problem and score it
```

The demo compares three transmit power configurations using up to three simulations. It prints `PASS` when every field is within 0.002 Mbps of the reference answer.

## CLI reference

### Solving problems

```bash
bun run solve -- --problems C01 C03 --output runs/trial.csv   # selected problems
bun run solve -- --output runs/submission.csv                 # all 20
bun run solve -- --resume --output runs/submission.csv        # continue a run
```

| Option                 | Description                                                           | Default               |
| ---------------------- | --------------------------------------------------------------------- | --------------------- |
| `--demo`               | Run the demo problem. `bun run demo` is shorthand for this.           | off                   |
| `--problems <C01 ...>` | Run these problems in the order given.                                | all 20                |
| `--dataset <path>`     | Read problems from another JSON file.                                 | synced upstream files |
| `--output <path>`      | Output CSV. With `--demo`, the default is `runs/demo_submission.csv`. | `runs/submission.csv` |
| `--resume`             | Continue the run at `--output`.                                       | off                   |
| `--force`              | Delete open Giulia workspaces before starting.                        | off                   |
| `--timeout <seconds>`  | Time limit per problem.                                               | `3600`                |
| `--agent <name>`       | Agent implementation. `ran` is the only one so far.                   | `ran`                 |
| `--model <id>`         | Model ID.                                                             | `MODEL_ID`            |
| `--model-url <url>`    | OpenAI-compatible API base URL.                                       | `MODEL_BASE_URL`      |
| `-h`, `--help`         | Show usage.                                                           |                       |

### Inspecting results

| Command                                               | Description                                                |
| ----------------------------------------------------- | ---------------------------------------------------------- |
| `bun run quota`                                       | Show the daily Giulia step quota and open workspaces.      |
| `bun run validate runs/submission.csv`                | Check all 20 traces against the trace contract.            |
| `bun run validate runs/demo_submission.csv --demo`    | Check the demo trace.                                      |
| `bun run inspect score-demo runs/demo_submission.csv` | Score a saved demo run against the reference answer.       |
| `bun run inspect trace runs/submission.csv C01`       | Show one problem's answer fields, messages and tool calls. |

### Output files

`--output runs/submission.csv` writes:

```text
runs/submission.csv          the file to upload to Zindi
runs/submission_run/
  run.json                   settings and dataset fingerprint, used by --resume
  conversations.jsonl        one conversation per line
  problems/C01.json          status, metrics, error and final answer
```

## Configuration

Settings come from `.env`, `.env.local` or the shell. `.env.local` overrides `.env`, and the shell overrides both.

| Variable            | Description                                                        | Default                          |
| ------------------- | ------------------------------------------------------------------ | -------------------------------- |
| `GIULIA_API_KEY`    | Required to run problems and check quota.                          |                                  |
| `GIULIA_BASE_URL`   | Giulia service URL.                                                | `https://platform.giuliaapi.com` |
| `MODEL_API_KEY`     | Key for the model provider. Leave unset for a server without auth. |                                  |
| `MODEL_BASE_URL`    | OpenAI-compatible API base URL. `OPENAI_BASE_URL` is a fallback.   | `https://openrouter.ai/api/v1`   |
| `MODEL_ID`          | Model ID. Competition entries must use the default model.          | `qwen/qwen3.6-35b-a3b`           |
| `AGENT_SEED`        | Sampling seed.                                                     | `42`                             |
| `AGENT_TEMPERATURE` | Sampling temperature, from 0 to 2.                                 | `0`                              |
| `AGENT_MAX_STEPS`   | Maximum model steps per problem.                                   | `200`                            |
| `HF_TOKEN`          | Required by `bun run sync`.                                        |                                  |

## Gotchas

- **The Giulia quota is daily.** Demo and challenge runs both draw from it. Run `bun run quota` first.
- **`--force` is destructive.** It deletes every open workspace on your account, with its simulation results, including workspaces another run is using.
- **Existing output stops a new run.** Pass `--resume` or choose another `--output` path.
- **`--resume` only combines with `--output` and `--force`.** Other settings come from `run.json`, while API keys are read from your environment again. The dataset file must be unchanged.
- **Resume restarts unfinished problems.** They get a new workspace and a new conversation.
- **A failed simulation still counts.** The local budget is reserved before the call is sent.
- **Running out of steps fails the problem.** This happens when the model reaches `AGENT_MAX_STEPS` without a final answer.
- **Validating a partial run fails.** `bun run validate` expects all 20 traces and reports the problems you skipped as missing.

## Development

```bash
bun run check    # typecheck, lint, format check and tests
bun run format   # apply formatting
```

Tests that need the competition files are skipped until you run `bun run sync`. The trace contract test also needs `python3`.
