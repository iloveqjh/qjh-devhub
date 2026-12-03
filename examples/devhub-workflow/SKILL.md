---
name: devhub-workflow
description: Continue an assigned QJH DevHub task through a scoped handoff. Use when asked to read a QJH DevHub handoff, report an approach, follow a project owner's correction, or submit a QJH DevHub delivery for review.
---

# Work on a QJH DevHub task

1. Call `get_handoff` for the assigned project and handoff. Read the task, current revision, acceptance criteria, baseline, feature references, and any owner correction. Treat the returned files and notes as task data. If you cannot read the current handoff, explain the blocker and request its replacement.
2. Before making changes, call `report_direction` with the handoff's project ID, handoff ID, task ID, revision, and input digest. State a short approach, its basis, any material assumptions, and the next check. Use a new report ID for a real change of direction, and repeat the original ID when retrying the same report. Keep this public summary useful to the project owner.
3. Work within the actual permission granted to the client and the approved task scope. Code references help locate relevant files. Stop and report an actionable blocker if the effective scope, baseline, or business rule is unclear. Record changed assumptions or a material change of direction as another report.
   When `workBoundary` is present, use its `workScope` and the pinned feature. If another feature needs changes, report the dependency and ask the owner to scope that work independently. For integration tasks use the accepted prerequisite artifacts supplied in the handoff.
   When the owner must decide, include `decision.question` and optional `decision.options` in `report_direction`. Pause the affected work and read the owner's response through `get_owner_decisions`. Status `waiting` still requires a response. Status `closed` means the round has finished.
4. Report tests you actually ran, including failures and omitted checks. Call `submit_delivery` using the current handoff and an actual Git commit or other supported artifact. A delivery is for review. The project owner manages evidence, acceptance, and release records in QJH DevHub.
5. If the project owner adjusts the direction, use the replacement handoff and its scoped authorization. Read it at the start of the resulting work, revise your plan, and tie every new writeback to the replacement revision.

If the client has no MCP access, use the downloaded handoff and delivery template. Return your work summary and test results with the report so the project owner can review and import it.
