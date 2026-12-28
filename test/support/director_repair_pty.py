"""Exec the installed push on a fixture-only PTY; a child observes and answers it."""

import errno
import os
import pty
import select
import subprocess
import sys
import time

result, deno, repo, task, *args = sys.argv[1:]
root = os.path.realpath(os.path.dirname(result))


def option(name):
    if args.count(name) != 1 or args.index(name) + 1 >= len(args):
        raise ValueError("Invalid fixture argument")
    return args[args.index(name) + 1]


worktree = os.path.realpath(option("--repo-dir"))
home = os.path.realpath(os.environ["HOME"])
if not (
    os.path.basename(root).startswith("director-")
    and os.path.commonpath([root, worktree]) == root
    and os.path.commonpath([root, home]) == root
    and task == "push"
    and option("--target") == "WebJamApps/JaMmusic#1576"
    and option("--director-run") == "20261227T000000Z-15760001"
    and args.count("--force-with-lease") == 1
    and os.environ.get("GIT_ALLOW_PROTOCOL") == "file"
):
    raise ValueError("Not an isolated repair fixture")
for remote_args in (["get-url", "origin"], ["get-url", "--push", "--all", "origin"]):
    remote = subprocess.check_output(
        ["/usr/bin/git", "-C", worktree, "remote", *remote_args], text=True
    ).strip()
    if not (
        os.path.isabs(remote)
        and os.path.commonpath([root, os.path.realpath(remote)]) == root
        and os.path.isdir(remote)
    ):
        raise ValueError("Fixture remote must be a single local directory")
expected = (
    'Force push WebJamApps/JaMmusic PR 1576, "JaMmusic outreach tests", branch repair?'
).encode()
local = option("--expected-local").encode()
remote_commit = option("--expected-remote").encode()
base = option("--expected-base").encode()
master, slave = pty.openpty()
if os.fork() == 0:
    os.close(slave)
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    if null > 2:
        os.close(null)
    output = b""
    answered = False
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.1)
        if not ready:
            continue
        try:
            chunk = os.read(master, 4096)
        except OSError as exc:
            if exc.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        output += chunk
        if b"Authorize this force push?" in output and not answered:
            if all(item in output for item in (expected, local, remote_commit, base)):
                with open(os.path.join(root, "alerts"), "a", encoding="utf-8") as sink:
                    sink.write("terminal\n")
                os.write(master, b"y\n")
                answered = True
            else:
                break
    os.close(master)
    with open(result + ".terminal.tmp", "wb") as out:
        out.write(output)
    os.rename(result + ".terminal.tmp", result + ".terminal")
    os._exit(0)

os.close(master)
for fd in (0, 1, 2):
    os.dup2(slave, fd)
if slave > 2:
    os.close(slave)
os.execv(deno, [deno, "task", "--config", os.path.join(repo, "deno.json"), task, *args])
