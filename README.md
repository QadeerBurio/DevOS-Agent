# DevOS-Agent: AI agent runtime, local agent and sandbox

| Package / folder | Purpose |
|---|---|
| `packages/engine` | The task pipeline: planning, then coding, then tests (with a debugging loop), then an independent review, then a commit and push. It also contains the Claude Code provider (Agent SDK), the tool guard (path containment, command deny-list, approval for risky commands), git worktree management, check detection, and the sandbox runner |
| `packages/shared` | Types, the task state machine, command and merge policies, socket events. Every DevOS repository carries this same package |
| `local-agent` | The agent service that runs on a developer's machine. It connects to the DevOS API with a machine token, works only inside `DEVOS_ALLOWED_ROOTS`, and keeps a durable result outbox |
| `deploy/Dockerfile.runner` | The image for cloud task containers, `devos-runner` |
| `deploy/egress-proxy` | tinyproxy with a domain allowlist. It is the only way out of the internal sandbox network |
| `scripts/tests/sandbox-security-test.mjs` | Live isolation test against real containers |

## Run

```
npm ci
npm run build
npm test
cp local-agent/.env.example local-agent/.env   # server URL, machine token, allowed roots
npm run dev
```

Claude authentication: an existing `claude` login on the machine (local agent), or, in the Docker sandbox, a task-scoped token for the server's `llm-broker` (`ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY` set by the backend). The reusable API key never enters a task container.

## Sandbox (one container per cloud task)

Each container:
- runs as a non-root user (uid 1001), with all capabilities dropped, `no-new-privileges` and a read-only root filesystem;
- can write only to RAM-backed `/tmp` and home, and to `/work`, an anonymous volume deleted with the container;
- has **no bind mounts and no Docker socket**;
- is limited in memory, CPU and processes;
- is attached to an internal network whose only exit is the egress proxy.

Environment values are passed by name only. They never appear on the command line or in image layers.

Verify with:
```
docker build -f deploy/Dockerfile.runner -t devos-runner:latest .
node scripts/tests/sandbox-security-test.mjs
```
The test needs the compose stack from Automate_server to be running.

See `REPOSITORIES.md` for how this repository relates to the others.
