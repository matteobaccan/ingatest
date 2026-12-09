# Inga in the browser — beta

This repository only hosts the built web page of Inga's browser beta (branch `gh-pages`, served at https://matteobaccan.github.io/ingatest/). Inga's source is in a private repository.

Report problems with the **Report** button in the page, or open an issue here.

## Bench: Inga's measurements on GitHub's hosted runners

The workflow **Bench** (`.github/workflows/bench.yml`, by hand; a push to the branch `bench` that changes it runs a smoke bench on every runner) builds Inga from the private source at a ref
and runs a list of `inga` commands on one hosted runner: `ubuntu-24.04` (Linux x64), `ubuntu-24.04-arm`
(Linux arm64), `macos-15` (Apple arm64), `macos-15-intel` (macOS x64) or `windows-2025` (Windows x64). The
runners of a public repository cost nothing. The log shows Inga's version, the CPU (model, cores, ISA flags:
AVX2, AVX-512, VNNI, AMX or NEON dot product, i8mm, SVE, SME), then each command with its standard error and
output and its exit code; the artifact `bench-RUNNER-RUNID` holds the commands' output alone.

| Input | |
|---|---|
| `inga_ref` | the ref of Inga: a branch, a tag, a full commit SHA or `pull/N/head` (default `main`) |
| `runner` | one of the runners above |
| `commands` | `inga` commands separated by `;` or new lines, quotes as in a shell; `{model}` is `model`, `{work}` the work folder where they run; `write FILE TEXT` (`\n` a new line), `curl ARGS`, `sleep S`, `start ARGS` (inga in the background), `wait-http URL [S]`; `#` starts a comment; a leading `!` means the command must fail |
| `model` | optional: an `hf://ORG/REPO/FILE.gguf` (downloaded by Inga; `network.huggingface` is set to `allow`) or an `https://` URL of a GGUF |
| `label` | optional free text for the run's name (`Bench · REF · RUNNER · LABEL`) |
| `memory_max` | optional, Linux runners: every command runs in one cgroup with this memory limit (`8G`), as in a container (Docker, Kaggle); the page cache of a download counts in it |

Every command runs even after one fails; the job fails at the end if one did (or a `!` one did not). For example:

```sh
gh api -X POST repos/matteobaccan/ingatest/actions/workflows/bench.yml/dispatches -f ref=main \
  -f 'inputs[inga_ref]=main' -f 'inputs[runner]=ubuntu-24.04' -f 'inputs[label]=smoke' \
  -f 'inputs[model]=hf://bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf' \
  -f 'inputs[commands]=bench {model} -p 128 -n 16 -r 1 --device cpu'
```

Nothing of Inga's source is public: the token reaches git only through the environment of the fetch step, the
build's output is never printed nor uploaded, a panic's source location is replaced with `<source location>`,
there is no cache, and the source and the build are deleted at the end of the job.
