# Inga -- Local LLM inference engine in Rust.
# Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
# SPDX-License-Identifier: MIT
#
# Runs a list of commands against an `inga` binary, in turn, for .github/workflows/bench.yml.
#
#   python bench/run_commands.py --inga PATH --out DIR [--model MODEL]   (the commands in the env COMMANDS)
#
# The commands are separated by `;` or new lines; their words are split as a shell does for quotes ('...' or
# "...", no escapes inside). A command starting with `#` is a comment up to the end of its line; one starting
# with `!` must fail. `{model}` is MODEL, `{work}` the work folder (DIR/../work), where every command runs.
# The first word says what a command is:
#   write FILE TEXT      writes TEXT (`\n` is a new line) to FILE in the work folder
#   sleep S              waits S seconds
#   curl ARGS            curl -sS --fail-with-body ARGS
#   start ARGS           inga ARGS in the background, stopped at the end, its output printed then
#   wait-http URL [S]    waits until URL answers with any HTTP status (at most S seconds, 120 by default)
#   inga ARGS | ARGS     inga with these words (`inga` itself may be left out)
# Each command's standard error and output are printed and saved as DIR/NN-stderr.txt and NN-stdout.txt.
# Every command runs even after one fails; at the end the list with the exit codes (also in the job's summary),
# and the exit code is 1 when a command failed (or a `!` one did not).
#
# Only Inga's own output is printed and saved (this repository's logs and artifacts are public): a source
# location of a panic (`file.rs:LINE:COL`) is replaced with `<source location>`, and the child processes get
# no secret (the environment is filtered) and RUST_BACKTRACE=0.

import argparse
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

SOURCE_LOCATION = re.compile(r"[\w./\\:-]*\.rs:\d+(?::\d+)?")


def redact(text):
    return SOURCE_LOCATION.sub("<source location>", text)


def split_commands(text):
    """The commands of `text`, each a list of words (see the header)."""
    cmds, cur, word = [], [], []
    in_word, quote, comment = False, "", False
    for c in text.replace("\r\n", "\n"):
        if comment:
            if c == "\n":
                comment = False
            continue
        if quote:
            if c == quote:
                quote = ""
            else:
                word.append(c)
            continue
        if c == "#" and not in_word and not cur:
            comment = True
            continue
        if c in "\"'":
            quote, in_word = c, True
            continue
        if c in ";\n" or c.isspace():
            if in_word:
                cur.append("".join(word))
                word, in_word = [], False
            if c in ";\n" and cur:
                cmds.append(cur)
                cur = []
            continue
        word.append(c)
        in_word = True
    if quote:
        raise SystemExit(f"commands: a quote ({quote}) is not closed")
    if in_word:
        cur.append("".join(word))
    if cur:
        cmds.append(cur)
    return cmds


def shown(words):
    s = " ".join(f"'{w}'" if (w == "" or re.search(r"[\s\"]", w)) else w for w in words)
    return s if len(s) <= 300 else s[:300] + " ..."


def child_env():
    env = {k: v for k, v in os.environ.items()
           if not re.search(r"TOKEN|SECRET|PASSWORD|CREDENTIAL|^ACTIONS_|^GITHUB_TOKEN", k, re.I)}
    env["RUST_BACKTRACE"] = "0"
    env.setdefault("NO_COLOR", "1")
    return env


def read(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def save_redacted(path):
    text = redact(read(path))
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--inga", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default="")
    a = ap.parse_args()
    inga = os.path.abspath(a.inga)
    out = os.path.abspath(a.out)
    work = os.path.join(os.path.dirname(out), "work")
    os.makedirs(out, exist_ok=True)
    os.makedirs(work, exist_ok=True)
    cmds = split_commands(os.environ.get("COMMANDS", ""))
    if not cmds:
        raise SystemExit("commands: no command given")
    env = child_env()
    curl = "curl.exe" if os.name == "nt" else "curl"
    results, background = [], []
    total = len(cmds)
    for i, raw in enumerate(cmds):
        words = [w.replace("{model}", a.model).replace("{work}", work) for w in raw]
        must_fail = False
        if words[0].startswith("!"):
            must_fail = True
            words[0] = words[0][1:]
            if not words[0]:
                words = words[1:]
        if not words:
            continue
        verb, rest = words[0], words[1:]
        n = f"{i + 1:02d}"
        line = shown(words)
        print(f"\n== [{n}/{total:02d}] {'(must fail) ' if must_fail else ''}{line}", flush=True)
        so = os.path.join(out, f"{n}-stdout.txt")
        se = os.path.join(out, f"{n}-stderr.txt")
        code = 0
        t0 = time.time()
        if verb == "write":
            if not rest:
                raise SystemExit(f"commands: write FILE TEXT ({line})")
            path = os.path.abspath(os.path.join(work, rest[0]))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            text = " ".join(rest[1:]).replace("\\n", "\n")
            with open(path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            print(f"wrote {rest[0]} ({len(text.encode('utf-8'))} bytes)")
        elif verb == "sleep":
            time.sleep(float(rest[0]) if rest else 1)
        elif verb == "wait-http":
            limit = float(rest[1]) if len(rest) > 1 else 120
            code = 1
            until = time.time() + limit
            while time.time() < until:
                try:
                    with urllib.request.urlopen(rest[0], timeout=5) as r:
                        status = r.status
                except urllib.error.HTTPError as e:
                    status = e.code
                except Exception:
                    time.sleep(1)
                    continue
                print(f"{rest[0]} answered {status}")
                code = 0
                break
            if code:
                print(f"{rest[0]} did not answer in {limit:g} s")
        elif verb == "start":
            args = rest[1:] if rest and rest[0] == "inga" else rest
            fo, fe = open(so, "wb"), open(se, "wb")
            p = subprocess.Popen([inga] + args, cwd=work, env=env, stdin=subprocess.DEVNULL, stdout=fo, stderr=fe)
            background.append((n, p, fo, fe, line))
            print("started in the background: its output is printed at the end")
        else:
            if verb == "curl":
                argv = [curl, "-sS", "--fail-with-body"] + rest
            elif verb == "inga":
                argv = [inga] + rest
            else:
                argv = [inga] + words
            with open(so, "wb") as fo, open(se, "wb") as fe:
                try:
                    code = subprocess.run(argv, cwd=work, env=env, stdin=subprocess.DEVNULL, stdout=fo, stderr=fe).returncode
                except OSError as e:
                    fe.write(f"cannot start {verb}: {e.strerror}\n".encode())
                    code = 127
            err, txt = save_redacted(se), save_redacted(so)
            if err:
                print("-- standard error:")
                print(err.rstrip("\n"))
            if txt:
                print("-- standard output:")
                print(txt.rstrip("\n"))
        ok = (code != 0) if must_fail else (code == 0)
        secs = time.time() - t0
        print(f"-- [{n}] exit code {code}{' (must fail)' if must_fail else ''}, {secs:.1f} s: {'ok' if ok else 'FAILED'}",
              flush=True)
        results.append((n, line, code, ok))
    for n, p, fo, fe, line in background:
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
        fo.close()
        fe.close()
        print(f"\n== [{n}] background, stopped: {line}")
        print("-- standard error:")
        print(save_redacted(os.path.join(out, f"{n}-stderr.txt")).rstrip("\n"))
        print("-- standard output:")
        print(save_redacted(os.path.join(out, f"{n}-stdout.txt")).rstrip("\n"))
    failed = [r for r in results if not r[3]]
    head = f"commands: {len(results) - len(failed)} of {len(results)} ok"
    print(f"\n{head}")
    lines = []
    for n, line, code, ok in results:
        print(f"  [{n}] {'ok    ' if ok else 'FAILED'} exit {code}: {line}")
        lines.append(f"| {n} | {'ok' if ok else 'FAILED'} | {code} | `{line.replace('|', chr(92) + '|')}` |")
    with open(os.path.join(out, "summary.txt"), "w", encoding="utf-8") as f:
        f.write(head + "\n" + "\n".join(f"[{n}] exit {code} {'ok' if ok else 'FAILED'}: {line}"
                                         for n, line, code, ok in results) + "\n")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(f"**{head}**\n\n| # | | exit | command |\n|---|---|---|---|\n" + "\n".join(lines) + "\n\n")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
