# Classroom

Classroom is a separate application sharing components with tlda, with its own
frontend, viewer and backend. Testing is the writing environment; preview mirrors
course content. Pic provides the classroom submission and synchronization backend.
It stores submitted files and their identifying metadata; it does not build or
edit course documents or serve public course content.

## Course content and posting

Homework, decks and the rest of the public course content are posted to the course
website by the course publisher. The course repository's root `HOW-I-POST.md`
documents that operation. Editing and preview builds do not publish the website.

The published site records issued material. Current source belongs to each item's
existing bound project checkout. A future schedule entry may refer to unfinished
material; it does not establish that a page has been issued.

### Course agents write course source only in the course checkout

An agent belongs to the course when its project is the server's configured
`primaryBook` or a project under it in the Agents filter's book hierarchy. Such
an agent's file-writing tools (Edit, Write, MultiEdit, NotebookEdit and the
other harnesses' equivalents) are refused on any `.qmd` path outside the course
checkout, the primary book's linked checkout on that machine, which holds the
items' `_projects/<item>` worktrees. A new item starts with
`tlda classroom new <deck|chapter|homework> <name>`. Agents outside the course
are unaffected.

The server decides membership and sends each daemon its agents' rows
(`sync-course-lock`) when the daemon connects and when an agent is minted, logs
in or is re-routed, a binding is registered, or a project changes. The daemon
writes one file per agent identity under `~/.config/tlda/course-lock/`, and the
interaction-mode hook (`bin/agent-mode-hook.mjs`) reads it on every tool call
without a network request (`shared/course-lock.mjs`). Only an agent whose file
says it belongs to the course is refused; a missing or unreadable file refuses
nothing, so a sync that has not arrived cannot stop every agent working. Shell
commands are not checked: what a shell string writes cannot be decided from the
string.

## Submissions and marking

The student's plugin builds the markable page before submission. Pic receives the
submitted files and metadata; server-side rendering is not part of that contract.
That contract does not require assignment registration to store a submitted file.

The current archive receiver in `server/routes/classroom.mjs` still looks up an
assignment row, stores an accepted snapshot in a project-shaped record and
materializes files for export. Those legacy implementation details do not
establish the registration-free contract or make pic a build host.

## Access and verification

Shared bearer admission is separate from classroom identity and membership.
Configured shared bearers resolve to the same operator identity; per-person
classroom credentials determine classroom membership.

Source inspection and route tests establish implementation details. A working
submission, marking and handback workflow must be checked through the classroom
frontend with real course material; this document does not certify that workflow.
