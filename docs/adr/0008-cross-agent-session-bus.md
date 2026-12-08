# ADR-008: The session bus keeps the state of a branch and the hooks fill it in by themselves; a handoff is a hint at the tail of the first prompt; a capsule never carries source

- **Status:** accepted (new, 2026-12-08)

## Context

An agent that joins a branch starts from nothing. The goal of the work, the decisions
already made and the commands that already failed are in the head of the agent that
left, or in a transcript nobody reads. Hosts that run several agents on one repository,
or several worktrees on one branch, have no place where one agent sees what the others
are touching. The state must not become another thing to maintain: a checkpoint an
agent has to remember to write is a checkpoint that is not written. And whatever is
handed over ends up in a prompt, so it has to be short, it has to leave the cached
prefix alone, and it must not carry code or secrets out of the repository.

## Decision

- The state lives in `.graphflow/session-bus.json` and `session-events.jsonl`, one per
  branch; `src/branch-scope.ts` lists both as branch-scoped entries, and `.graphflow/`
  is ignored by git. It has two layers: live facts that are recomputed from the
  repository (modified files, the changed symbols with their proven call sites,
  invariant violations, an edit that waits for `graphflow recover`), and what only
  agents know (goal, acceptance criteria, decisions, next action, dead-ends).
- The hooks fill it in. `PostToolUse` records native edits and commands; `gf_edit` and
  `gf_exec` record their own. A failing command becomes a dead-end keyed by a
  fingerprint of the command and the normalized error, so the same failure is
  recognized on another machine and at other line numbers.
- The handoff is a hint at the tail of the first prompt of a session, once per state
  version. Turn two and later stay silent, so the prefix of the prompt stays
  byte-stable (ADR-002). A session is never handed off what it wrote itself: when it
  is the last writer, its first turn stays silent as well. A host that sends no
  session id gets the hint only after another agent has written to the branch, so a
  clean repository does not wake on turn one. The capsule is capped at 380 tokens by
  default.
- `PreToolUse` warns and lets the tool run. Before a native edit: when another active
  lease holds the same file, the same symbol, or a proven caller or callee of it. The
  leases last fifteen minutes and sit in the git common directory, so sibling
  worktrees see each other. Before a command: when it is an open dead-end that another
  agent hit, or one that failed twice, and no file was edited since.
- Intent is captured without a checkpoint when the host provides a session id: the
  first prompt of ten characters or more becomes the goal of the branch, and a sentence
  that states a constraint becomes a decision. Code blocks are dropped and secrets
  replaced before anything is stored. The `session-end` and `pre-compact` hooks take
  the same from the transcript. `graphflow handoff checkpoint` and
  `graphflow handoff dead-end` record it by hand.
- A capsule (`graphflow handoff export`) carries names, summaries and dead-ends, and
  no function body. `graphflow handoff import` merges one into another branch or
  clone. `verify-pr` puts the goal, the last decisions and the open dead-ends on the
  PR card.
- `GRAPHFLOW_SESSION_HANDOFF=0` switches off the first-turn hint and the automatic
  intent capture. Recording and the two warnings stay on.

## Consequences

The goal of a branch is the first long prompt someone typed, which can be a poor
summary of the work; a checkpoint replaces it. A dead-end is recognized by its command
and error text, so a command that fails for a new reason with the same message counts
as the same dead-end until a file is edited. An agent idle for more than fifteen minutes
is invisible to the conflict warning, and one that crashed is still seen for that long.
The intent capture reads the prompt, which is why secrets are scrubbed before storage
and why the prompt-time part has a switch of its own. The session id is whatever the
host sends (`session_id`, `conversation_id`, `thread_id`, `chat_id`, or an environment
variable such as `CLAUDE_SESSION_ID`); a test that drives the prompt hook inherits that
variable, so a test that needs a known session passes one.
