# Windows classroom acceptance driver

These drivers originate in `app-recovery/windows-classroom` at
`9963463b688a141a5fc0d146735d6cc29d8acc3e`, whose independent baseline is
`788b0c2fe29ae97e03c624d49be6ec513f467832`. Their app integration is the manual
`windows-classroom-check.yml` workflow. It has not been run on Windows as part of
this draft. Linux syntax/input checks cannot prove Windows or Positron behavior.

The workflow requires a reviewed `REHEARSAL_JSON` object:

| Field | Required evidence |
| --- | --- |
| `inactiveTesting` | `true`, after reviewing an inactive test course |
| `classroomOrigin` | HTTPS origin reachable from the actual Windows runner |
| `registrationUrl`, `homeworkUrl` | Normal app surfaces at that origin, both carrying `course`; registration uses `workspace=classroom-register`; no identity-bearing URL |
| `courseId`, `assignmentId` | The isolated course and normally issued assignment |
| `issuedTuple` | Exact `templateDocKey`, `templateVersion`, `templateBuildTree`, `templateFile`, `templateSourceFile`, `templateSourceEnvironment`, `templateArchiveFile`, `templateSha256` |
| `memberPath`, `memberSha256`, `zipSha256` | The normally issued immutable ZIP and member, with `memberPath === issuedTuple.templateFile` |
| `renderedText` | Real homework heading observed in its normal rendering |
| `extensionUrl`, `extensionVersion`, `extensionSha256` | Reviewed actual classroom VSIX artifact |
| `answerId`, `answerText` | One real prose answer field and a bounded test-persona answer; no code-chunk substitution |

Do not reuse a production assignment or place credentials in this input. A new
test student registers through the app. Its token is masked and acquired through
the normal Connect link; no operator token replaces the student identity.

Install dependencies within this directory. `node classroom-drive.mjs
--check-input` checks structure only and expressly reports that no download,
browser, IDE or submission was exercised. Actual execution refuses non-Windows
hosts. The workflow installs Positron, checks the installed extension/version,
opens Edge and Positron with a desktop, then uses the actual Connect, answer,
save, Preview, ZIP and Submit controls. It checks the original archive, every
extracted member, the exact answer edit, rendered content and accepted submission.

Evidence lands in `classroom-evidence/` and is uploaded even after a bounded
failure. Review the step record and screenshots. The record deliberately leaves
`accepted: false`: an automated exit cannot perform the human visual review.
No fallback tunnel, synthetic page, live-site publication or server deployment
is part of this workflow.
