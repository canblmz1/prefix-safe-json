# Documentation index

One-line map of every Markdown file directly in `docs/`.

## Using the package

- [GUIDE.md](GUIDE.md) — full reference: every integration path, decisions, validation, compatibility and release verification
- [TRY_IN_YOUR_PROJECT.md](TRY_IN_YOUR_PROJECT.md) — a safe first integration on a development branch
- [EXECUTION_GATE.md](EXECUTION_GATE.md) — fail-closed decision layer for streamed tool calls
- [COMPATIBILITY.md](COMPATIBILITY.md) — versions and surfaces evidenced by the repository
- [REPLAY.md](REPLAY.md) — replaying skipped tool-call events locally
- [RUNTIME_DEPENDENCIES.md](RUNTIME_DEPENDENCIES.md) — evidence snapshot of production dependencies
- [RELEASE_INTEGRITY.md](RELEASE_INTEGRITY.md) — independently rechecked release evidence
- [VALIDATION.md](VALIDATION.md) — validator-independent `ToolInputValidator` design (0.5.0)

## How it works / design

- [architecture.md](architecture.md) — streaming pipeline: UTF-8 decoder → scanner → grammar stack → semantic builder
- [invariants.md](invariants.md) — formally defined parser invariants, enforced by tests
- [repair-policy.md](repair-policy.md) — how malformed input is coerced into a usable structure
- [THREAT_MODEL.md](THREAT_MODEL.md) — evidence-gated prevention of irreversible tool execution
- [decision-log.md](decision-log.md) — key architectural decisions
- [decision-challenges.md](decision-challenges.md) — trade-offs between performance, strictness and memory
- [corpus-format.md](corpus-format.md) — the test corpus and its fixture schema
- [CONFORMANCE.md](CONFORMANCE.md) — portable fixture format for the failure classes this project prevents
- [EXECUTION_AUDIT_SURFACE.md](EXECUTION_AUDIT_SURFACE.md) — the library returns decisions; it does not execute tools
- [PRODUCT_POSITIONING.md](PRODUCT_POSITIONING.md) — canonical positioning source of truth
- [V1_CRITERIA.md](V1_CRITERIA.md) — what "ready for v1.0" means

## Audits and evidence

- [MAINTAINER_AUDIT.md](MAINTAINER_AUDIT.md) — assume the publisher is untrusted; recheck in a disposable clone
- [EXTERNAL_FIT_AUDIT.md](EXTERNAL_FIT_AUDIT.md) — what the execution-integrity evidence does and does not justify
- [USABILITY_AUDIT.md](USABILITY_AUDIT.md) — usability follow-up after PR #88
- [phase-2-audit.md](phase-2-audit.md) — complete Phase 1 parser audit before Phase 2
- [phase-2-recovery-audit.md](phase-2-recovery-audit.md) — Phase 2 recovery audit
- [CASE_STUDY_SANDBASE.md](CASE_STUDY_SANDBASE.md) — publicly verifiable integration at Sandbase Harness
- [SANDBASE_APPROVAL_EVALUATION.md](SANDBASE_APPROVAL_EVALUATION.md) — approval-evaluation comparison for Sandbase
- [COMPANION_EVALUATION.md](COMPANION_EVALUATION.md) — evaluation kit for AI SDK 7 integrations
- [BATCH_CONTRACT.md](BATCH_CONTRACT.md) — batch starting point: commit and published versions
- [IDENTITY_TRIAL.md](IDENTITY_TRIAL.md) — identity demonstration for owners of tool dispatch
- [REAL_WORLD_FAILURES.md](REAL_WORLD_FAILURES.md) — real-world failure catalogue
- [evidence/](evidence/) — collected evidence snapshots
