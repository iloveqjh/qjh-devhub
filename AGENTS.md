# QJH DevHub implementation scope

Choose the entry that matches the user’s request. [AI 项目评估报告](docs/AI项目评估报告.md) maps product claims to source, tests and verification limits for reading or reviewing the repository. [AI 接手指南](docs/AI接手指南.md) covers maintaining DevHub itself and continuing a task tracked by it.

- Work in this standalone repository and dedicated QJH DevHub test instances. Use synthetic data in all tests and previews.
- Maintain one shared task, revision, delivery, evidence and release path. Commercial facts and discovery observations use separate records and permissions.
- Preserve file and scoped MCP handoff. Automated work may only produce a draft, and the local model may only process the fixed synthetic configuration workflow.
- The explicit real-delivery pilot may run authenticated Codex sessions only against its own disposable synthetic fixture. The writer and read-only reviewer keep separate verified targets. Only the owner can accept a candidate or record a release.
- Keep the application on loopback. Respect the owner's current revision and authorization at entry and writeback. Source attribution comes from the actual service route, never a submitted status flag.
- Keep secrets, DB files and personal records out of Git. Run `npm run verify` after changes and distinguish simulated results from actual provider or client results.
- Use `$devhub-plan-review-deliver` for multi-stage planning, independent review, or evidence-based delivery when the task warrants it. Use `$devhub-workflow` for an assigned QJH DevHub handoff, including corrections and delivery-only follow-up. Both skills live under `.agents/skills/`.
- Use `$devhub-project-automation-standard` to define or audit verifiable acceptance criteria for multi-stage or high-impact tasks. QJH DevHub's native evidence gate governs owner review and authorized follow-through.
- Follow the product and Phase 1 briefs for scope. For a Windows delivery, verify the archive and its companion manifest and acceptance report. Each report applies to the identified build.
