#!/usr/bin/env node
/**
 * tlda — tlda CLI.
 *
 * The user-facing command surface is noun-first: doc/server/daemon/agent/config.
 * Server URL resolution is centralized in shared/config.mjs; do not document
 * ad-hoc fallback chains here.
 */

import { resolve, relative, basename, dirname, extname, join, delimiter } from 'path'
import { copyFileSync, cpSync, existsSync, readFileSync, readSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, unlinkSync, statSync, appendFileSync, realpathSync, renameSync, openSync, closeSync, fchmodSync, fsyncSync, rmSync } from 'fs'
import { fileURLToPath } from 'url'
import { homedir, hostname, tmpdir } from 'os'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { execFileSync, spawn as cpSpawn, spawnSync } from 'child_process'
import { stringify as stringifyYaml } from 'yaml'
import { collectSourceFiles, collectProjectSourceHashes, readForUpload, splitServerSourcePathsByManifest, withReferencedRoots } from './lib/source-files.mjs'
import { diffSourceHashes, isIgnoredSourceDir, isQuartoRenderOutput, isSourceFilePath, normalizeSourceManifest } from '../shared/source-manifest.mjs'
import { collectHtmlArtifactFiles, htmlArtifactMainForSource } from './lib/html-artifact-files.mjs'
import { classroomSetupRecords, copyClassroomFiles, copyRenderedVariantProject, renderHomeworkVariants } from './lib/classroom-render.mjs'
import { CLASSROOM_NEW_KINDS, scaffoldCourseItem } from './lib/classroom-new.mjs'
import {
  loadCliConfig, saveCliConfig, loadServerConfig, initConfig, resolveConfig, listEnvironments, getServerUrl, getFleetServerUrl, getRwToken, getReadToken, saveTokens, getActiveEnvName, DEFAULT_PORT,
  CONFIG_DIR, hasTls, TLS_CA_PATH, getManagedBots, getManagedBotEnvironments, getMachineId,
  readAgentCap, saveAgentCap, machineBrokerFiles,
} from '../shared/config.mjs'
import { tldaFetch } from '../shared/http-client.mjs'
import { BOOK_OWNED_REASON, BOOK_OWNED_REMEDY, partitionDropped } from '../shared/dropped-documents.mjs'
import { MODES as INTERACTION_MODES, MODE_LABELS as INTERACTION_MODE_LABELS } from '../shared/agent-mode.mjs'
import { daemonLifecycleSocketPath, daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { DEV_COMMANDS } from './lib/dev-commands.mjs'
import { checkoutRemoteUrl, classSiteRefusal, configuredPublicationTarget, publicationWorkflowInputs, publishFilePreview, publishReviewedClassSite, pushTreeToPreviewBox, remoteIsConfiguredTarget, resolvePreviewMachine, stagePublishedTree } from './lib/publish-class-site.mjs'
import { surfaceServesPublishRawApp } from './lib/publish-capability.mjs'
import { getFunnelUrl, findTailscaleIPv4, findLanIPv4, selectDevShareBase, selectDocShareBase, viewerLoginUrl, detectAuthMode, shareLinkFor } from './lib/share-url.mjs'
import { scanMarkdownDependencyClosure } from '../shared/markdown-deps.mjs'
import { bookItemProjectName, bookItemTitle, bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../shared/quarto-project-config.mjs'
import { planLaunchdApply } from './lib/config-apply-plan.mjs'
import { assertOwnerCapableLaunchdManager, transitionLaunchdJob } from './lib/config-apply-transition.mjs'
import { appliedJobState, plistValue, restoredDaemonRuntimeText } from './lib/config-apply-verification.mjs'
import { beginConfigApplyLog } from './lib/config-apply-log.mjs'
import { applyMcpConfigPlan, planMcpConfigApply, reconcileJsonMcpText } from './lib/config-apply-mcp.mjs'
import { managedMcpCommand } from '../shared/managed-mcp.mjs'
import { declaredLaunchdEnvNames, formatMissingLaunchdEnvWarning, renderEnvironmentPlist, resolveLaunchdEnv } from './lib/config-apply-env.mjs'
import { botServicePaths as declaredBotServicePaths, parseBotMintId, resolveBotScript } from '../shared/bot-declaration.mjs'
import { formatSystemStatus } from './lib/system-status.mjs'
import { rotateBeforeOpen } from '../shared/rotating-log.mjs'
import {
  bootstrapLaunchdJob,
  launchdDomain,
  launchdTarget,
  launchctlCommand,
  waitForLaunchdRemoval,
} from './lib/launchd-supervision.mjs'
import {
  DEFAULT_SUPERVISED_START_TIMEOUT_MS,
  assertTargetEnvironmentDaemon,
  daemonReadyLogEvidence,
  isCompleteTargetDaemonReady,
  parseFleetDaemonPids,
  parseLaunchdJobState,
  parseLaunchdPid,
  pollTargetDaemonReadiness,
  terminatePidAndWait,
} from './lib/daemon-supervision-transition.mjs'
import { resolveAgentQuery } from './lib/agent-resolve.mjs'
import { parseAgentMoveTarget, describeAgentAddress } from '../shared/agent-move-target.mjs'
import { runtimeStatusName } from '../shared/fleet-runtime-status.mjs'
import { daemonSingletonLockPath, inspectSingletonLock } from '../agent-runtime/singleton-lock.mjs'
import {
  compilePermissionGrant,
  permissionClampLine,
  permissionGrantProfileName,
  permissionGrantTransparencyLine,
  resolveDirectSpawnGrant,
} from '../server/lib/permission-grants.mjs'
import { SPAWN_MACHINE_PREF_KEY } from '../server/lib/spawn-routing.mjs'
import {
  applyDaemonGrants,
  createPermissionLedger,
  defaultDaemonConfigPath,
  permissionLedgerPathFromDaemonConfig,
  readDaemonConfig,
  readDaemonConfigForCwd,
  withDaemonModelAliases,
} from '../agent-launch/permission-ledger.mjs'
import { createLocalAgentLedger } from '../agent-launch/local-agent-ledger.mjs'
import { bindLinkedProjectLane } from '../agent-launch/paper-lane.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { resolveWakeModelOverride } from '../daemon/wake-model.mjs'
import { restartMcpTarget, restartMcpErrorDisposition, RESTART_MCP_MAX_ATTEMPTS, RESTART_MCP_CALL_TIMEOUT_MS } from './lib/restart-mcp-target.mjs'
import { listRuntimeSessionNames, sessionRuntimeState, terminateTmuxSession } from '../agent-launch/tmux.mjs'
import { NO_CAP, agentCapCommandPlan, awakeLocalAgentBindings, countAwakeLocalAgents } from '../daemon/agent-cap.mjs'
import { wsMintShell, wsReserveShell } from '../agent-launch/register.mjs'
import { resolveRuntimeRootForEnv } from '../shared/runtime-root.mjs'
import { fleetDaemonEnvironmentNames } from '../shared/daemon-config-schema.mjs'
import { projectWorldsPath, readProjectWorlds, writeProjectWorld } from '../shared/project-worlds.mjs'
import { exactTmuxTarget, exactTmuxWindowTarget } from '../shared/tmux-target.mjs'
import { createGitRemotes } from '../shared/git-remotes.mjs'
import { documentRootsToDeclare, formatForDocumentPath, normalizeDocumentRoots } from '../shared/document-roots.mjs'
import { ownerFormatOfRoots } from '../shared/root-formats.mjs'
import { mergeAbort, mergeContinue, mergeReplay, mergeStatus } from '../server/lib/merge-replay.mjs'
import { resolveMainDaemonScript } from '../shared/daemon-identity.mjs'
import { callLocalDaemonRpc } from '../shared/local-daemon-rpc.mjs'
import { rebuildAcceptedRevisionAndWait } from '../shared/accepted-revision-rebuild.mjs'
import { namingEarlierChanges, requireServerQuietWindowClear, requireTeachingOperation } from '../shared/teaching-guard.mjs'
import { bookSourceBindings, resolveBookProject, bookMainDirectory } from './lib/book-path.mjs'

// --- Argument parsing ---

// Noun routing. The CLI is organized under nouns (server / project / agent / config).
// `tlda project <sub> …` and `tlda config <sub> …` forward transparently to the
// sub's handler by splicing the noun out of argv, so every existing handler runs
// unchanged. (server/agent self-dispatch and aren't spliced; `doctor` is its
// own top-level command.)
const PROJECT_SUBS = new Set([
  'open', 'push', 'promote', 'publish', 'list', 'ls', 'status', 'errors',
  'delete', 'rm', 'move', 'rename', 'share', 'scratch', 'link', 'unlink', 'add', 'merge', 'remote', 'reline',
  'repo-doctor', 'init-shadow', 'clear-cache', 'reconcile-lifecycle', 'merge-main',
])
const REMOVED_PROJECT_SUBS = new Set(['create', 'preview', 'init', 'book'])
const CONFIG_SUBS = new Set(['setup', 'mcp-setup', 'auth'])  // config subs that map to existing handlers
const TOP_LEVEL_COMMANDS = [
  ['project', 'work on a project'],
  ['book', 'link a Quarto book or locate an item source directory'],
  ['deck-outline', 'check out, apply or move within a materialized deck outline'],
  ['outline', 'open, preview or commit a TeX outline file'],
  ['classroom', 'set up classroom courses and assignments'],
  ['server', 'run/manage the tlda server'],
  ['daemon', 'fleet daemon (source watch + activity)'],
  ['bot', 'manage configured fleet bots'],
  ['agent', 'fleet agents on this machine'],
  ['env', 'show configured environments'],
  ['config', 'configure tlda'],
  ['mcp', 'run the deployed MCP over stdio'],
  ['system', 'show server, daemon, deploy stamp, and fleet runtime identity'],
  ['build', 'rebuild a project, or cancel its pending and running builds'],
  ['doctor', 'health check'],
  ['completions', 'output zsh completion script'],
]
const PROJECT_COMMANDS = [
  ['link', 'Link an existing project, push files, build'],
  ['add', 'Add a file to the project as a document root'],
  ['merge', 'Land the project\'s version history on a real branch'],
  ['reline', 'Move the project\'s branch onto a chosen commit'],
  ['merge-main', 'Merge a book item into course main, keeping its project open'],
  ['remote', 'Manage the linked Git repository remotes'],
  ['unlink', 'Detach a local checkout from a project'],
  ['open', 'Open the viewer'],
  ['push', 'Push source, rebuild'],
  ['promote', 'Publish a project from another environment to this one'],
  ['publish', 'Send what this environment is serving to the class site'],
  ['status', 'Build status'],
  ['errors', 'LaTeX errors/warnings'],
  ['list', 'List projects'],
  ['rename', 'Rename a project, its display title, or its linked directory'],
  ['share', 'Print a shareable read-only URL'],
  ['delete', 'Delete a project'],
  ['scratch', 'Publish a scratch .md'],
  ['repo-doctor', 'Diagnose/repair a project source repo'],
  ['init-shadow', 'Rebuild a project shadow history repo'],
  ['clear-cache', 'Delete a project\'s carried compiler caches'],
]
const CLASSROOM_COMMANDS = [
  ['setup', 'Create/update a course and assignment, then freeze the handout'],
  ['login', 'Print a fresh instructor login link for an existing course'],
  ['repair', 'Print a 7-day link that gets a locked-out student back in'],
  ['assignments', 'List a course\'s assignments and whether each can be marked'],
  ['attach', 'Point an assignment at an already-built solutions project, so it can be marked'],
  ['new', 'Start a deck, chapter or homework as its own project, bound to the schedule'],
]
const SERVER_COMMANDS = [
  ['start', 'Refuse to override launchd supervision'],
  ['restart', 'Restart the loaded server'],
  ['stop', 'Refuse to unload the supervised server'],
  ['status', 'Check if server is running'],
  ['log', 'Show recent server log'],
  ['install', 'Install launchd service'],
  ['uninstall', 'Remove launchd service'],
]
const DAEMON_COMMANDS = [
  ['start', 'Start the fleet daemon'],
  ['restart', 'Restart the loaded fleet daemon'],
  ['stop', 'Refuse to unload the supervised fleet daemon'],
  ['status', 'Check daemon status'],
  ['log', 'Show recent daemon log'],
  ['run', 'Run the daemon in the foreground'],
  ['install', 'Install launchd service'],
  ['uninstall', 'Remove launchd service'],
]
const BOT_COMMANDS = [
  ['list', 'List configured fleet bots'],
  ['install', 'Install bot launchd services'],
  ['uninstall', 'Remove bot launchd services'],
  ['start', 'Start bot services'],
  ['restart', 'Refresh and restart loaded bot services'],
  ['stop', 'Refuse to unload supervised bot services'],
  ['status', 'Check bot services'],
  ['log', 'Show recent bot logs'],
]
let _nounUsed = null
// Global `--env <name>`: select an alternate complete environment (= the
// database+store pair) for THIS run only, WITHOUT editing shared `environments.default`.
// This is THE supported way to test against another environment. Parse before
// noun routing so the flag works in any argument position, including before the
// command. Remove it from argv so command dispatch sees the real noun/subcommand.
{
  for (let i = process.argv.length - 1; i >= 2; i--) {
    if (process.argv[i] === '--config') {
      console.error('`--config` was removed — use `--env <name>`.')
      process.exit(1)
    }
    if (process.argv[i] !== '--env') continue
    const value = process.argv[i + 1]
    if (!value || value.startsWith('--')) {
      console.error('`--env` requires an environment name.')
      process.exit(1)
    }
    process.env.TLDA_ENV = value
    process.argv.splice(i, 2)
  }
}
{
  const noun = process.argv[2]
  const sub = process.argv[3]
  if (noun === 'doc') {
    console.error('Unknown tlda noun: doc')
    process.exit(1)
  }
  if (noun === 'project' && sub && REMOVED_PROJECT_SUBS.has(sub)) {
    console.error(`Unknown tlda project subcommand: ${sub}`)
    process.exit(1)
  }
  if (noun === 'project' && sub && PROJECT_SUBS.has(sub)) { process.argv.splice(2, 1); _nounUsed = 'project' }
  else if (noun === 'config' && sub && CONFIG_SUBS.has(sub)) { process.argv.splice(2, 1); _nounUsed = 'config' }
}

const args = process.argv.slice(2)
const command = args[0]

// Noun-only: a command lives under its noun, not flat. No back-compat aliases —
// reject the bare form and point at the noun. (Docs/callers use the noun forms.)
{
  const REDIRECT = { watch: 'daemon', 'watch-all': 'daemon', attach: 'agent attach' }
  // `book` is a top-level noun only: `tlda book link`. Skip, 2026-10-04, on
  // seeing `tlda project book link` in the help: a book is not a project — the
  // items are projects, the book is the manifest over them. The old `tlda
  // project book <name> --members` grouping operation is deleted with the
  // book project format.
  if (!_nounUsed && command === 'book') {
    const sub = args[1]
    if (sub === 'link' || sub === 'path' || sub === 'complete' || sub === 'edit') { _nounUsed = 'book' }
    else {
      console.error(sub ? `Unknown tlda book subcommand: ${sub}` : 'Usage: tlda book link [dir] | path <project> | complete <project> | edit <project>')
      process.exit(1)
    }
  }
  if (!_nounUsed && command) {
    if (PROJECT_SUBS.has(command)) { console.error(`\`tlda ${command}\` moved — use: tlda project ${command}`); process.exit(1) }
    if (CONFIG_SUBS.has(command)) { console.error(`\`tlda ${command}\` moved — use: tlda config ${command}`); process.exit(1) }
    if (REDIRECT[command]) { console.error(`\`tlda ${command}\` moved — use: tlda ${REDIRECT[command]}`); process.exit(1) }
  }
}

// Per-command help (shown with --help)
const COMMAND_HELP = {
  reline:  'tlda project reline <project> --onto <commit> [--apply]\n\n  Move the project\'s work branch, tlda/<project>, onto a commit in its linked\n  checkout -- a rebuild on the collaborator\'s history, say -- and settle the move\n  at once. Without --apply it only reports: the commits that leave the branch and\n  arrive, tracked edits no settle has taken, and files on disk the commit would\n  overwrite. --apply refuses, moving nothing, while either of those last two is\n  non-empty. Earlier revisions stay in the project\'s history, and the branch\n  line they carried stays reachable through them.',
  'merge-main': 'tlda project merge-main <project>\n\n  Merge the accepted book-item branch into course main. Keep the project active,\n  its source binding, worktree and branch. Conflicts refuse without closing it.',
  scratch: 'tlda project scratch <file.md> [--title "Title"]\n\n  Publish a scratch markdown file as a standalone page.\n  Creates a markdown project and pushes the file.\n  Subsequent edits are auto-pushed by watch-all.\n\n  --title    Display title (default: first heading or filename)',
  book:    'tlda book link [dir]\n\n  Reads the Quarto book manifest in [dir] and creates one project per manifest item,\n  each on its own Git worktree under [dir]/_projects, with that item as its live root.\n  Append-only: an item whose project exists is left alone, an item whose branch exists\n  attaches to it, and a project is never removed when its item leaves the manifest.\n\n  A book is not a project. The manifest names the items; the items are the projects.\n  Nothing here creates or needs a project standing for the book itself.\n\ntlda book path <project>\n\n  Print only the directory containing the project\'s main QMD, using its existing\n  source binding and any already-mounted NFS export. Exact names or unique prefixes\n  are accepted; ambiguous names or checkouts fail. --list lists bound QMD projects\n  for shell completion. To enable bookcd in zsh, source cli/bookcd.zsh from the\n  installed tlda checkout in ~/.zshrc.\n\ntlda book complete <project>\n\n  Close a finished item whose tlda/<project> branch is already in course main: run\n  tlda project merge-main <project> first; completion refuses unmerged work. Keeps its\n  compiled page readable (in the book for a chapter; as its own project page for an\n  item outside the chapter list, such as a homework), unbinds its watcher, and removes\n  its _projects/<project> worktree and branch.\n\ntlda book edit <project>\n\n  Recreate the _projects/<project> worktree and tlda/<project> branch for a completed\n  item and re-link its watcher for active editing.',
  link:    'tlda project link <name> <root> [root ...] [--restore] [--source-owner <project>] [--version <branch>@<commit>] [--github] [--title "Title"] [--format slides|html|markdown|qmd]\n\n  Create a project from the current existing Git repository. Positional paths are document roots (.tex, .qmd, .md, .html or .pdf); each root and its include graph seed project history. To read an existing PDF, commit it to a Git repository first (git init; git add paper.pdf; git commit), then run tlda project link <name> paper.pdf from that repository. --source-owner creates a declared-root projection of an existing project bound to this checkout; the owner remains the only branch and watcher. --version selects the branch and endpoint (default: the checked-out branch at HEAD). --github creates a private repository with the authenticated gh account and adds it through the ordinary Git remote path.\n  --restore registers this checkout and explicit roots for an EXISTING project only. It preserves the branch, files, index and history; it does not seed history or submit source. Ordinary later synchronization still requires tlda/<project>, with off-branch notices unchanged. Cannot combine with history, source-owner, title, format or main-file options.\n  An existing different binding is refused until it is explicitly unlinked.',
  unlink:  'tlda project unlink <name> <source>\n\n  Detach exactly the local checkout currently linked to the project. The source must match the existing binding.',
  add:     'tlda project add <file> [file ...] [--project <name>] [--from <branch>]\n\n  Put files into the project this checkout is linked to, by putting them on its\n  tlda branch. The existing branch and history are preserved: this never\n  unlinks or reseeds. Running it twice adds nothing the second time.\n\n  A file that is present but untracked is staged with `git add` first, so the\n  settle includes it in the project branch.\n  --from  Take a file that is not in this working tree from another branch\n          (`git checkout <branch> -- <file>`), which is how you pull a file\n          that only exists on main into the project.',
  merge:   'tlda project merge [project] [--into <branch>] [--repo <path>] [--ff-only] [--from <repo>]\ntlda project merge --continue | --abort | --status [--repo <path>]\n\n  Land the version history tlda accumulated for a project on a real branch —\n  your own repository, or a linked remote such as Overleaf.\n\n  The app\'s copy shares no commit identity with your repository, so this is a\n  replay rather than a merge: every change is re-applied as its own commit,\n  keeping its author, date and message. Commits already present are recognised\n  by content, so running it twice lands nothing the second time.\n\n  --ff-only  Play the whole sequence or move nothing. This is the mode the\n             server runs unattended; it never resolves a conflict.\n  (default)  Play patches until one needs a decision, then stop with that\n             conflict in a scratch working tree for you to resolve.\n\n  --into     Branch to land on (default: the checked-out branch).\n  --repo     Repository to land in (default: the current directory).\n  --from     Replay from a repository already on this box instead of fetching.',
  remote:  'tlda project remote add <remote> <url> [--project <name>]\ntlda project remote delete <remote> [--project <name>]\ntlda project remote pull|push|checkout <remote> [branch] [--project <name>]\n\n  Manage remotes on the existing Git repository linked to the project. The project is inferred from the current checkout unless --project is supplied.',
  push:    'tlda project push [name] [--dir /path]\n\n  Push source files to the server and trigger a rebuild.\n  Project name is inferred from the current directory if omitted.',
  promote: 'tlda project promote <name> --from <source-environment> [--revision <sha>]\n\n  Publish a project from another environment to THIS one. The destination is\n  the active environment — set it with TLDA_ENV or environments.default.\n\n  The server does the transfer: it resolves --from through the destination\'s\n  own config and fetches the built artifact itself, so nothing is uploaded and\n  the source\'s credentials are never needed here.\n\n  --revision  Exact 40-character sha. Promotion is deliberately exact, so that\n              what students get is what somebody walked through. Omitted, the\n              source\'s accepted revision is resolved and printed.\n\n  A project already on the destination is republished in place: the promoted\n  render replaces the old one and everything else the project holds is carried\n  forward. Promoting a revision the destination already has changes nothing.',
  watch:   'tlda daemon [start|restart|stop|status|log|run|install|uninstall]\n\n  Control the per-machine fleet-daemon (bin/fleet-daemon.mjs).\n  The daemon watches Claude Code session JSONLs and project source\n  dirs locally, pushing events to the tlda server over WebSocket.',
  'watch-all': 'tlda daemon [start|restart|stop|status|log|run|install|uninstall]\n\n  Alias for `tlda daemon start/restart/stop/status/log/run` — runs the\n  per-machine fleet-daemon (bin/fleet-daemon.mjs), which watches\n  every project source dir AND every Claude Code session JSONL\n  on this machine and pushes events to the tlda server over WebSocket.',
  open:    'tlda project open [name]\n\n  Open the viewer in the default browser (RW token = presenter permission).',
  share:   'tlda project share [name|.]\n\n  Print a reachable viewer URL with the read-only token.\n    (no arg)  share the index page (root /)\n    .         share the project inferred from the current directory\n    <name>    share that specific project\n  Uses the configured remote server when active, otherwise Funnel/Tailscale/LAN.\n  Does not print localhost as a share URL for users on another machine.\n  Recipients can annotate but cannot present.',
  status:  'tlda project status [name]\n\n  Show build status for a project.',
  errors:  'tlda project errors [name] [--wait] [--revision <sha>] [--timeout <seconds>]\n\n  Report the last build of the project (LaTeX, Quarto or Markdown): its revision,\n  status, errors and warnings.\n  With --wait (-w), blocks until the current build finishes.\n  With --revision <sha>, waits for a finished build of that source revision (or of a\n  later one that contains it, when the bound checkout can tell), so an edit you just\n  saved is not answered with the previous build. --timeout bounds the wait (default 900 s).',
  'clear-cache': 'tlda project clear-cache <name> [--dry-run]\n\n  Delete the compiler caches carried into the project\'s builds (knitr chunk\n  caches, _freeze, .quarto state, LaTeX build-cache and biber PAR cache).\n  The build executor\'s copy is discarded at the project\'s next build, so\n  that build starts cold. Output and source are never touched.\n  With --dry-run, lists what would be deleted without deleting.',
  build:   'tlda build [name]\n\n  Submit the bound checkout and trigger its build.\n\ntlda build cancel <project>\n\n  Cancel the project\'s pending and running builds. Reports each submission,\n  revision and queue state. Running builds settle when the worker exits.\n\ntlda build <name> --accepted-revision <full SHA>\n\n  Retry the exact server-held accepted revision only when its recorded build failed or was killed.\n  Waits for this replacement attempt and returns its terminal outcome without submitting local edits.',
  delete:  'tlda project delete <name>\n\n  Delete a project and all its data.',
  rename:  'tlda project rename [project] [--title "Title"] [--dir <name-or-path>]\n  tlda project rename <project> --name <new-name>\n\n  Update a project\'s display title, its linked checkout directory, or both.\n  Pass a single directory name to rename in place, or a path to move it.\n\n  --name renames the project itself: on the server, and in every linked\n  checkout (refs, branch, binding; a course item\'s directory and file). The\n  old name stays reserved and its links lead to the new one. A rename that\n  stops partway is finished by running the same command again.',
  server:  'tlda server [start|restart|stop|status|log|install|uninstall]\n\n  launchd supervises an installed server. Start and stop refuse rather than overriding that supervision; restart terminates the process and KeepAlive returns it. Config apply reconciles the service declaration.',
  bot:     'tlda bot [list|start|restart|stop|status|log|uninstall] [name]\n\n  One launchd bot manager keeps every declared bot running. Start and stop refuse; restart terminates the selected bot process and the manager returns it. Config apply reconciles the declaration.',
  env:     'tlda env\n\n  Show the configured environments and mark the active one.\n  Use --env <name> with any tlda command to select an environment for that run only.',
  system:  'tlda system status\n\n  Show server, daemon, deploy stamp, and fleet runtime identity.',
  classroom: 'tlda classroom setup --course <id> --course-title "Title" --assignment <id> --assignment-title "Title" --due <iso> --homework-root <dir> --homework <path> --handout-generator <path> [--solution-filter <path>] [--support-file <path>]… [--extension <name>]… [--project-prefix <prefix>] [--source <project>] [--handout <project>] [--solutions <project>] [--quarto-bin <path>] [--work-dir <dir>]\n\n  Instructor setup for the first classroom loop.\n  Generates handout and solution HTML artifacts from one authoritative homework QMD using the course\'s own handout generator, Quarto, and solution filter; materializes source/handout/solution as ordinary Git checkouts linked through the project-link daemon path; records the source and transform pair on the assignment; then freezes the generated handout through the existing classroom template route.\n\n  The course supplies its own tooling, all relative to --homework-root:\n    --handout-generator  Required. Run as `<generator> <master.qmd> <handout.qmd>` to rewrite the\n                         master into the student handout. Required rather than defaulted: without\n                         one there is no way to know which blocks hold solutions, and rendering the\n                         master unchanged would publish them.\n    --solution-filter    Quarto Lua filter applied to the solution render.\n    --support-file       Any further file the tooling reads. Repeatable.\n    --extension          Quarto extension under _extensions/ to copy and enable. Repeatable.\n\n  Progress for each step goes to stderr as it happens; a Quarto render of a real chapter takes minutes.\n\n  Prints the registration, gradebook, problem-marking, and student-work paths. No printed URL contains a name parameter.',
  daemon:  'tlda daemon [start|restart|stop|status|log|run|install|uninstall]\n\n  Control the per-machine fleet daemon.\n  It watches project source directories and agent session activity,\n  then pushes events to the tlda server over WebSocket. Restart operates only on an already-loaded launchd service. Stop refuses because unloading the job from an agent shell strands it; use restart or uninstall.',
  doctor:  'tlda doctor [--fix]\ntlda doctor yolo [--name yolo] [--model <provider-model>] [--kind codex] [--cwd /path] [--no-attach] [--dry-run]\n\n  Run a health check for local tools, server, SPA bundle, daemon, MCP setup,\n  project builds, and doc sync stores.\n\n  --fix  Apply the limited automatic repairs that doctor explicitly offers.\n\n  yolo   Break-glass: locally launch an unrestricted repair agent outside the\n         normal daemon/server/grant path. Deliberately shallow so it works when\n         the normal spawn path is broken.\n\n         With no model or kind, uses the configured default model. --model names\n         a provider model directly; --kind then defaults to codex. Run in a\n         terminal and it attaches you into the agent session when it comes up\n         (--no-attach to skip). Non-interactive calls report the local tmux\n         session and local mint id; they do not claim a fleet-recipient binding.',
  'repo-doctor': 'tlda project repo-doctor <project> [--rescue|--apply|--rollback|--cleanup]\n\n  Diagnose a project source repo for tlda-induced damage.\n  No flag: diagnose only (read-only).\n  --rescue   Compute a rescue plan (dry run).\n  --apply    Execute the rescue plan.\n  --rollback Roll back a previous rescue apply.\n  --cleanup  Clean rescue apply state.',
  config:  'tlda config [init | apply | mcp-setup | setup | auth | set <key> <value> | get [key]]\n\n  init       Create missing daemon.yaml and server.yaml for this machine.\n             Existing configuration is never overwritten.\n  apply      Reconcile MCP configuration and launchd jobs.\n             MCP commands use the selected environment runtimeRoot; installed\n             package runtimes also work without a declaration. Source checkouts are refused.\n             --dry-run       show the plan without changing configuration or processes.\n             --from <file>  preview a staged daemon runtime with --dry-run and --only <exact daemon label>.\n                             Pair --expect-daemon and --expect-plist to check installed SHA-256 values.\n             --only mcp      reconcile MCP files only; running sessions stay unchanged.\n             --only <label>  reconcile only matching launchd jobs, without changing MCP files.\n             Launchd changes take effect through unload/load; kickstart restarts\n             the loaded definition without reloading its file.\n  mcp-setup  Write a managed tlda entry in the current directory .mcp.json.\n             Remove the obsolete fleet script entry; retain other servers and settings.\n  setup      Run one-time local setup tasks, such as editor URL handlers.\n  auth       Manage access tokens.\n  set        Manage CLI preferences.\n  get        Show CLI preferences.',
  mcp: 'tlda mcp [--dry-run]\n\n  Run the selected environment deployed MCP over stdio, preserving signals\n  and exit status. Refuse source checkout runtimes. Used by portable project MCP configuration.\n  --dry-run  Print the resolved command and args as JSON without starting the MCP.',
}

COMMAND_HELP.classroom += '\n\n  Identity options:\n    --instructor-preferred-name  Required. Course-owned classroom display name.\n    --instructor-pronouns        Optional free-text pronouns; pass an empty value to clear.\n    --instructor-login           Required. University login the first instructor row is minted under.'
COMMAND_HELP.classroom += '\n\n  Add an assignment to an existing course:\n    tlda classroom setup --instructor-token-file <path> --course <id> --course-title "Title" <assignment and tooling options above>\n    Reads the existing instructor credential privately, checks membership before rendering, and skips course bootstrap.\n    No instructor is created and no token is rotated. Bootstrap identity options are not required in this mode.'
COMMAND_HELP.classroom += '\n\n  Return to marking:\n    tlda classroom login --course <id> [--assignment <id>] [--login <instructor university login>] [--instructor-token-out <new-private-path>]\n    Omit --assignment only when the course has one assignment with a solution book destination.\n    Explicit --instructor-token-out rotates the selected instructor credential into a new 0600 file for setup --instructor-token-file; an existing path is refused before recovery.'
COMMAND_HELP.config += '\n\n  On an installed iMac role, --only imac-role --from <reviewed-server.yaml>\n  applies a supported server configuration change. --role-root <absolute role root>\n  selects that installed role; omitted keeps ~/apps/tlda. The CLI must run from\n  the selected role checkout on main. --dry-run shows the plan. Applying restarts\n  only the loops owned by its existing IMAC_ROLE_LISTENERS declaration.'
COMMAND_HELP.config += '\n  Enabling an absent Classroom publication input requires\n  --publication-baseline <absolute existing local manifest>\n  --expect-publication-baseline <reviewed SHA-256>. Review the actual publication\n  against retained room history before choosing the baseline. The hash pins\n  reviewed bytes, not provenance or permission to reassign history. Withdrawal\n  remains supported; every subsequent enable needs the same explicit review.'
COMMAND_HELP.config += '\n\n  --only air-daemon-authority prepares (--dry-run) or installs the fixed Air teaching authority.\n  Air testing daemon activation with --from also requires both exact installed hashes.'

COMMAND_HELP.config += '\n\n  --only fly-readers --from <deployment-owned server.yaml>\n  --expect-server <installed SHA-256> --expect-daemon <installed SHA-256>\n  applies only classroomReaderUrls through the configured guarded Fly receiver.\n  Both installed hashes are required. --dry-run reads and validates without cutover.'
COMMAND_HELP.config += '\n  --authorize-cloud-account <new-machine> explicitly authorizes a new Claude\n  account directory through the provider browser login before role changes.\n  Existing native logins are reused; prior credentials or account profiles are not replaced.'

// Flags that take a value (--flag value). All others are boolean.
const VALUE_FLAGS = new Set([
  'server', 'dir', 'title', 'main', 'debounce', 'token', 'format', 'revision',
  'session', 'target', 'timeout', 'id', 'worktree', 'port', 'browser',
  'model', 'cwd', 'effort', 'mode', 'name', 'kind', 'course-dir',
  'agent-id', 'policy', 'permissions', 'machine', 'limit', 'poll', 'config',
  'label', 'plist', 'only', 'version', 'project', 'repo', 'into', 'from', 'source-owner', 'authorize-cloud-account', 'role-root',
  'expect-server', 'expect-daemon', 'expect-plist', 'publication-baseline', 'expect-publication-baseline',
  'course', 'course-title', 'instructor-preferred-name', 'instructor-pronouns', 'instructor-login', 'instructor-token-file', 'assignment', 'assignment-title', 'due',
  'login', 'student', 'page', 'instructor-token-out',
  'source', 'handout', 'solutions', 'solutions-version', 'handout-filter', 'solution-filter',
  'homework-root', 'homework', 'project-prefix', 'quarto-bin',
  'handout-generator', 'support-file', 'extension', 'work-dir',
  'to', 'subdir', 'url', 'accepted-revision', 'tree', 'onto',
  'evidence-dir',
  // The preview destination's. A flag that is not here returns `true` rather
  // than its value, silently -- `--to-preview tlda-pic` gave `previewApp ===
  // true` and the first thing to actually USE the value threw
  // `path … Received type boolean (true)` several minutes into a publish.
  'to-preview', 'to-preview-dir', 'to-preview-machine', 'to-preview-config', 'stage-to',
])

const SPAWN_BOOLEAN_FLAGS = new Set([
  'fresh', 'refresh', 'enroll', 'i-like-to-live-dangerously', 'list-models',
  'fail-if-not-fresh', 'force',
])

const SPAWN_NON_MODEL_OPTION_FLAGS = new Set([
  'agent-id', 'config', 'cwd', 'enroll', 'fresh', 'i-like-to-live-dangerously',
  'kind', 'list-models', 'machine', 'mode', 'model', 'name', 'permissions',
  'policy', 'refresh', 'server', 'session', 'bot-script', 'bot-name',
  'bot-pid-file', 'bot-heartbeat-file', 'bot-wait-channel', 'fail-if-not-fresh',
  'mint-id', 'bot-env', 'center', 'force',
])

function getFlag(name, defaultVal = null) {
  const idx = args.indexOf(`--${name}`)
  if (idx === -1) return defaultVal
  if (!VALUE_FLAGS.has(name)) return true  // boolean flag
  const next = args[idx + 1]
  if (!next || next.startsWith('--')) return defaultVal  // missing value
  return next
}

function hasFlag(name) {
  return args.includes(`--${name}`)
}

// getFlag returns the first occurrence; a repeatable flag needs every one.
function getFlagAll(name) {
  const values = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== `--${name}`) continue
    const next = args[i + 1]
    if (next && !next.startsWith('--')) values.push(next)
  }
  return values
}

function formatCommandRows(rows) {
  const width = rows.reduce((n, [name]) => Math.max(n, name.length), 0)
  return rows.map(([name, description]) => `  ${name.padEnd(width)}  ${description}`).join('\n')
}

function getPositional(index) {
  // Skip flags and their values
  let pos = 0
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      if (VALUE_FLAGS.has(args[i].slice(2))) i++  // skip value only for value flags
      continue
    }
    if (pos === index) return args[i]
    pos++
  }
  return null
}

function getPositionals() {
  const values = []
  for (let index = 0; ; index++) {
    const value = getPositional(index)
    if (value == null) return values
    values.push(value)
  }
}

// Per-command --help. A classroom verb dispatches help per verb inside
// cmdClassroom, and this lookup would otherwise print the setup help for
// every `tlda classroom <verb> --help`; without a verb this lookup still
// prints it, as before.
if (command && hasFlag('help') && COMMAND_HELP[command]
  && !(command === 'classroom' && CLASSROOM_COMMANDS.some(([verb]) => verb === getPositional(0)))) {
  console.log(COMMAND_HELP[command])
  process.exit(0)
}

function getServer() {
  return getFlag('server') || getServerUrl()
}

function getToken() {
  return getFlag('token') || getRwToken()
}

// --- Output helpers ---

const isTTY = process.stderr.isTTY
const dim   = (s) => isTTY ? `\x1b[2m${s}\x1b[0m` : s
const green  = (s) => isTTY ? `\x1b[32m${s}\x1b[0m` : s
const yellow = (s) => isTTY ? `\x1b[33m${s}\x1b[0m` : s
const red    = (s) => isTTY ? `\x1b[31m${s}\x1b[0m` : s
const bold  = (s) => isTTY ? `\x1b[1m${s}\x1b[0m` : s
const cyan  = (s) => isTTY ? `\x1b[36m${s}\x1b[0m` : s

// What syncs is the transitive closure of the project's document roots, so a
// tracked file no root reaches is not in the revision. The submission says which
// ones those were, and this is the only moment the person who ran the command is
// looking: without it they staged the file, were told the push succeeded, and
// find out when the document never appears.
export function printDocumentsNotInRevision(submission) {
  const { bookOwned, unreached } = partitionDropped(submission?.dropped)
  if (unreached.length) {
    console.log(yellow(`Not in the revision — tracked, but no document root reaches ${unreached.length === 1 ? 'it' : 'them'}:`))
    for (const file of unreached) console.log(yellow(`  ${file}`))
    console.log(dim('  Reference from a document root, or add to the project\'s document roots.'))
  }
  if (bookOwned.length) {
    console.log(yellow(`Not in the revision — ${BOOK_OWNED_REASON}:`))
    for (const file of bookOwned) console.log(yellow(`  ${file}`))
    console.log(dim(`  ${BOOK_OWNED_REMEDY}`))
  }
}

function printSubmittedRevision(submission) {
  console.log(green(`Submitted ${String(submission?.revision || '').slice(0, 7)} through the daemon Git remote.`))
  printDocumentsNotInRevision(submission)
}

function printPushBuildStatus(result, unchangedMessage = 'No changes detected.', serverRevision = null) {
  if (result.unchanged) {
    console.log(dim(unchangedMessage))
    return
  }
  // The submitted revision is the one the server already has, so nothing
  // follows from this push -- and the command knows both values, so it says so
  // rather than handing the reader a condition to evaluate.
  //
  // Seen 2026-09-19: a new symlink was created, pushed, and the push printed
  // "Source submitted. A build follows if this revision changed anything."
  // That sentence is true and it sent the reader away believing a build was
  // running. It was not: a NEW file is untracked, and a repo whose commits are
  // made for it does not pick untracked files up, so the revision never moved
  // and no build could follow. The book stayed broken for twenty minutes on
  // the strength of that message.
  //
  // `git status` is the instrument that answers it, and it is worth naming
  // here because in an auto-committing repo it is unreliable for MODIFIED
  // files and exactly right for NEW ones -- which is the opposite of what
  // anyone burned by the first case will expect.
  const submitted = String(result?.revision || '')
  const current = String(serverRevision || '')
  if (submitted && current && submitted === current) {
    console.log(green(`Source submitted, and it is the revision the server already had (${submitted.slice(0, 7)}).`))
    console.log(green('No build will follow, because nothing changed.'))
    console.log(dim('  A new file is untracked until it is added, and an untracked file is not in any revision.'))
    console.log(dim('  `git status` in the source directory names anything uncommitted.'))
    console.log(dim('  `tlda build` forces a rebuild of the revision that is already there.'))
    return
  }
  // THERE USED TO BE A "Build triggered." BRANCH HERE AND IT COULD NOT FIRE.
  // It read `result.postAcceptEffects`, which the accept route returned as
  // `postAcceptEffects: ran` until `ef85eceb7` "Delete parallel server source
  // authority" (2026-08-20) took that route out. Nothing has produced the field
  // since -- two consumers, no producer -- so the branch was dead and this
  // message was the only one a push could ever print.
  //
  // Its own comment predicted exactly that, and the prediction sat above the
  // dead branch for three weeks while three people spent an hour tonight
  // asking a question this output cannot answer.
  //
  // So it is deleted rather than left looking like a thing that reports. What
  // replaces it claims only what is known here: the source was submitted. A
  // build follows when the revision changed something, and `tlda build` forces
  // one when it did not -- which is the same advice the unchanged branch gives.
  console.log(green('Source submitted. A build follows if this revision changed anything;'))
  console.log(green('`tlda build` forces one otherwise.'))
}

export function retryableCliOperationError(error) {
  const status = Number(error?.status || error?.cause?.status || 0)
  if (status === 423 || error?.code === 'ERR_TEACHING_WINDOW') return false
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) return true
  // Load-bearing: the daemon errors below are matched by text, so changing one
  // of these messages without changing this pattern silently stops retrying.
  return /Server not reachable|Request timed out|local daemon .* (?:timed out|failed)|ended without a result|ECONNREFUSED|ENOENT|ECONNRESET|EPIPE|socket hang up/i
    .test(error?.message || String(error))
}

export async function finishCliOperation(label, operation, {
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  retryDelay = attempt => Math.min(30_000, 500 * (2 ** Math.min(attempt - 1, 6))),
  log = console,
} = {}) {
  let attempt = 0
  for (;;) {
    attempt++
    try {
      return await operation()
    } catch (error) {
      if (!retryableCliOperationError(error)) throw error
      const delayMs = retryDelay(attempt)
      log.error(`${label} attempt ${attempt} did not complete: ${error?.message || String(error)}; retrying in ${Math.ceil(delayMs / 1000)}s`)
      await sleep(delayMs)
    }
  }
}

// --- HTTP helpers ---

// The server writes this command has made so far. A quiet-window refusal that
// arrives after some of them names them (namingEarlierChanges), so a refused
// command never reads as having changed nothing when it had.
const cliWrites = []

async function api(method, path, body = null, { timeoutMs = 30000, token = getToken(), headers = {} } = {}) {
  let result
  try {
    result = await tldaFetch(path, {
      method, body, timeoutMs, headers: { ...cliTeachingHeaders(), ...headers },
      server: getServer(),
      environmentName: getActiveEnvName(),
      token,
    })
  } catch (error) {
    throw namingEarlierChanges(error, cliWrites)
  }
  if (method !== 'GET' && method !== 'HEAD') cliWrites.push(`${method} ${path}`)
  return result
}

async function apiAt(server, method, path, body = null, { timeoutMs = 30000, token = null } = {}) {
  return tldaFetch(path, { method, body, timeoutMs, server, token })
}

// A project created through `tlda-dev` is a developer's fixture, so it is
// archived on arrival. Agents make these constantly — proof sandboxes, format
// probes, a scratch that turned out to target the live server — and every one
// of them landed in Skip's index, which is a phone-sized list whose point is
// the history view. He archived 48 by hand on 7/30 and asked for the source to
// stop: "just make tlda-dev create archived projects."
//
// Archiving after create rather than passing a flag, deliberately: it needs no
// server change, so it takes effect against an already-deployed server. A
// failure here is not worth failing a create over — the project exists and the
// clutter is the lesser problem — so it warns and carries on.
// The roots a project is created or relinked with: `primary` first, with
// `format` its own format when one is given. A project has no main file or
// format of its own -- the first root is its landing document.
function declaredRoots(roots, primary, format = null) {
  const list = (Array.isArray(roots) ? roots : []).map(root => typeof root === 'string' ? { path: root } : { ...root })
  const clean = value => String(value || '').replace(/\\/g, '/').replace(/^\.?\//, '')
  const at = primary ? list.findIndex(root => clean(root.path) === clean(primary)) : -1
  const named = at >= 0 ? list.splice(at, 1)[0] : primary ? { path: primary } : null
  if (named && format) named.format = format
  return (named ? [named, ...list] : list).map(root => root.format ? root : root.path)
}

async function createProjectApi(body) {
  const project = await api('POST', '/api/projects', body)
  if (!process.env.TLDA_DEV_CLI) return project
  try {
    await api('PATCH', `/api/projects/${body.name}/archive`, { archived: true })
  } catch (e) {
    console.warn(yellow(`  Warning: could not archive dev project "${body.name}" — ${e.message}`))
  }
  return project
}

// What `tlda project link` prints when the project already existed and the server
// rewrote its document roots to the ones just linked.
function relinkedMessage(name, project) {
  const removed = project.removedRoots || []
  const roots = (project.documentRoots || []).map(root => typeof root === 'string' ? root : root?.path).filter(Boolean)
  return `Project "${name}" exists; its documents are now ${roots.join(', ') || 'none'}${removed.length ? `; removed roots: ${removed.join(', ')}` : ''}.`
}

const SOURCE_PUSH_MAX_RAW_BYTES = 20 * 1024 * 1024

export function sourceFileBatches(files, maxRawBytes = SOURCE_PUSH_MAX_RAW_BYTES) {
  const batches = []
  let batch = []
  let batchBytes = 0
  for (const file of files) {
    const bytes = file.size
    if (batch.length > 0 && batchBytes + bytes > maxRawBytes) {
      batches.push(batch)
      batch = []
      batchBytes = 0
    }
    batch.push(file)
    batchBytes += bytes
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/**
 * Say which file is too big to carry, before the push that cannot carry it.
 *
 * SOURCE_PUSH_MAX_RAW_BYTES is a *batching* bound, not a file-size limit. Its
 * job is to stop a 488-file project going out as one enormous request: fill a
 * request, start another. It says nothing about how big any one file may be.
 *
 * And it cannot. `sourceFileBatches` starts a new batch only when the current
 * one is non-empty — correct, because a file cannot be split across two
 * requests — so a file larger than the bound becomes a batch of one and the
 * bound does nothing at all. The body is base64 inside JSON, so raw bytes leave
 * as about four thirds of themselves.
 *
 * So the warning must not call this a push limit. Describing a batching
 * heuristic as a rule about files tells people something false about every file
 * they have.
 *
 * Measured 2026-08-12 on a 488-file course book: a 33 MB file produced roughly
 * a 44 MB body, under the server's `express.json({ limit: '50mb' })`, and the
 * box went down — `exit_code=137, oom_killed=true`, health included. So the
 * failure is not a rejection anybody can read; it is the server dying, and the
 * person who ran the push has no way to know which file did it.
 *
 * This warns rather than refuses, and the warning is a plaster on the real
 * defect: the transport dies instead of saying no. A file that cannot be
 * carried should be refused, or carried by something that is not JSON. Picking
 * the refusal threshold means measuring where the box actually runs out of
 * memory, and a bound guessed at the wrong value blocks a push that would have
 * worked. Naming the file costs nothing and cannot do that.
 */
export function warnAboutFilesTooBigToCarry(files) {
  const oversized = (files || []).filter(file => Number(file?.size) > SOURCE_PUSH_MAX_RAW_BYTES)
  if (oversized.length === 0) return
  const mb = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  console.warn(yellow(`  ! ${oversized.length} file(s) are bigger than one whole request:`))
  for (const file of oversized) console.warn(yellow(`      ${file.path} — ${mb(Number(file.size))}`))
  console.warn(yellow(`    Files are grouped into requests of ${mb(SOURCE_PUSH_MAX_RAW_BYTES)}, and a file cannot be split,`))
  console.warn(yellow('    so each of these goes out alone as a request about four thirds its size.'))
  console.warn(yellow('    A file this large has taken the server down rather than being rejected.'))
}

function findMainTex(dir) {
  // Prefer a .tex file matching the directory name
  const dirName = basename(dir)
  if (existsSync(join(dir, `${dirName}.tex`))) return `${dirName}.tex`

  // Find the file with \documentclass
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.tex')) continue
    const content = readFileSync(join(dir, f), 'utf8')
    if (content.includes('\\documentclass')) return f
  }
  return null
}

// --- Commands ---

/**
 * Publish a project from one environment to another.
 *
 * The DESTINATION is the active environment, like every other verb here, and
 * `--from` names the source. That is not a shortcut: the server does the same
 * thing — `POST /api/projects/:name/promote` resolves the source environment
 * through the DESTINATION's own config and fetches the artifact itself, so the
 * caller never carries the bytes and never needs the source's credentials.
 *
 * `--revision` is exact by design. What reaches students has to be the thing
 * somebody walked through, so the endpoint refuses a symbolic ref. Nobody
 * should have to paste a sha, though, so this resolves the source's accepted
 * revision when it can reach the source and prints what it resolved.
 */
async function cmdPromote() {
  const name = getPositional(0)
  const from = getFlag('from')
  if (!name || !from) {
    console.error('Usage: tlda project promote <name> --from <source-environment> [--revision <sha>]')
    console.error('')
    console.error('Publishes to the ACTIVE environment. Set the destination with TLDA_ENV or environments.default.')
    console.error(`Environments here: ${listEnvironments().map(e => e.active ? bold(e.name) : e.name).join(', ')}`)
    process.exit(1)
  }
  const to = getActiveEnvName()
  if (from === to) {
    console.error(red(`Source and destination are both "${from}".`))
    console.error('Promotion moves a project BETWEEN environments; set the destination with TLDA_ENV.')
    process.exit(1)
  }

  let revision = getFlag('revision')
  if (!revision) {
    // The source's URL comes from THIS machine's config, which may not declare
    // it even though the destination's does — the destination is the only box
    // that has to know its promotion source. So a missing entry is not an
    // error, it just means the sha has to be supplied.
    let sourceServer = null
    try {
      sourceServer = getServerUrl(from)
    } catch {
      console.error(red(`This machine's config does not declare an environment named "${from}".`))
      console.error(`Pass ${bold('--revision <sha>')} to promote without resolving it here, or add ${from} to daemon.yaml.`)
      process.exit(1)
    }
    let source
    try {
      source = await apiAt(sourceServer, 'GET', `/api/projects/${name}`, null, { token: getReadToken() })
    } catch (error) {
      if (retryableCliOperationError(error)) throw error
      console.error(red(`Could not read "${name}" from ${from} (${sourceServer}): ${error.message}`))
      console.error(`Pass ${bold('--revision <sha>')} to promote without resolving it here.`)
      process.exit(1)
    }
    revision = source.sourceRevision
    if (!revision) {
      console.error(red(`"${name}" on ${from} has no accepted revision to promote.`))
      process.exit(1)
    }
    // The endpoint refuses a non-terminal revision anyway. Saying so here
    // names the reason instead of letting it come back as a 409 from the
    // destination, which reads like the destination is at fault.
    if (source.buildStatus && source.buildStatus !== 'success') {
      console.error(red(`"${name}@${revision.slice(0, 7)}" on ${from} is ${source.buildStatus}, not success.`))
      console.error('Promotion carries a built artifact. Wait for the build, or name a revision that succeeded.')
      process.exit(1)
    }
    console.log(`Resolved ${bold(from)} accepted revision: ${revision.slice(0, 7)}`)
  }
  if (!/^[0-9a-f]{40}$/i.test(revision)) {
    console.error(red('A revision must be a full 40-character sha.'))
    console.error('Promotion is deliberately exact: what students get has to be what someone walked through.')
    process.exit(1)
  }

  console.log(`Promoting ${bold(name)}@${revision.slice(0, 7)} from ${bold(from)} to ${bold(to)}...`)
  const result = await api('POST', `/api/projects/${name}/promote`, { sourceEnvironment: from, revision })
  if (result.alreadyPromoted) {
    console.log(green(`${to} already has ${name}@${revision.slice(0, 7)}. Nothing changed.`))
    return
  }
  console.log(green(`Published ${name}@${revision.slice(0, 7)} to ${to}.`))
}

/**
 * Send what the app is serving to the class site.
 *
 * Skip, 2026-09-19: *"'publishing' means preview — which matches testing which,
 * daemon not being broken, matches disk — gets sent to the class site."* One
 * command, a project name, done. No contract path, no release id, no
 * stage-then-deploy, and no rebuild from a committed revision — the bytes that
 * move are the ones the server is serving right now, which is the only
 * definition under which what he looked at is what his class gets.
 *
 * It refuses loudly rather than publishing something else. A publish that did
 * not publish, reported as one that did, is the failure this replaces.
 */
async function cmdPublishFilePreview(name, site, remote = 'origin') {
  if (!site.checkout || !site.from || site.subdirectory === undefined) throw new Error(`cli.yaml classSites.${name} must explicitly name checkout, from and subdirectory; nothing published`)
  if (getPositional(1)) throw new Error('Usage from the linked index checkout: tlda project publish [git-remote]')
  const checkout = resolve(site.checkout)
  const remoteUrl = await checkoutRemoteUrl(checkout, remote)
  if (!remoteUrl) throw new Error(`The configured publication checkout has no Git remote named ${remote}; nothing published`)
  if (classSiteRefusal(remoteUrl) && !hasFlag('yes-the-class-site')) throw new Error('This remote is the student-facing site; use the configured test repository until publication is authorized. Nothing published.')
  const release = await api('GET', `/api/projects/${encodeURIComponent(name)}/source/course-release.json`)
    .then(value => typeof value === 'string' ? JSON.parse(value) : value).catch(() => null)
  const target = configuredPublicationTarget(release)
  if (target && !remoteIsConfiguredTarget(remoteUrl, target.repository)) throw new Error('The configured checkout remote does not match the course publication repository; nothing published')
  const repositoryInputs = resolve(checkout, site.subdirectory) === checkout
    ? await publicationWorkflowInputs({ checkout, workflow: target?.workflow }) : null
  const result = await publishFilePreview({ project: name, fileBaseUrl: site.from, checkout, subdirectory: site.subdirectory,
    remote, repositoryInputs, push: !hasFlag('no-push') })
  const action = result.pushed ? 'Pushed' : result.changed ? 'Committed locally' : 'Already present locally'
  console.log(`${action}: exact preview tree ${result.root} (${result.files} files).`)
}

async function cmdPublish() {
  const localConfig = loadCliConfig()
  const legacyOptions = ['from', 'to', 'subdir', 'tree', 'to-preview', 'full-copy'].some(flag => hasFlag(flag))
  if (!legacyOptions) {
    const positional = getPositional(0)
    if (positional && localConfig.classSites?.[positional]) return cmdPublishFilePreview(positional, localConfig.classSites[positional])
    const inferred = await inferProjectName()
    const fileSite = inferred ? localConfig.classSites?.[inferred] : null
    if (fileSite) return cmdPublishFilePreview(inferred, fileSite, positional || 'origin')
  }
  const name = getPositional(0) || await inferProjectName()
  if (!name) {
    console.error('Usage: tlda project publish [name] --from <preview> [--to <site-checkout>] [--subdir static] [--tree static|rendered] [--full-copy --to-preview-config <dir>] [--no-push] [--drop-missing]')
    console.error('       tlda project publish <name> --from <preview> --to-preview <fly-app> [--to-preview-dir <path>] [--to-preview-machine <id>]')
    console.error('       …--to-preview <fly-app> --stage-to <dir>   build the copy here and stop, so it can be looked at before any box sees it')
    console.error('')
    console.error('From a linked checkout, the project name can be omitted.')
    console.error('Sends what this environment is serving for <name> to the class site, or to the preview site.')
    process.exit(1)
  }

  // THE PREVIEW DESTINATION IS THE SAME BYTES, SOMEWHERE ELSE. Everything above
  // the write -- the surface this copies from, the staging, the hash check, the
  // race recheck -- is what makes a publish trustworthy, and a preview that
  // skipped any of it would be a second answer to what is published. So the two
  // destinations differ only in where the verified tree is put: a git checkout
  // that is committed and pushed, or a directory on the preview box that is
  // swapped into place.
  //
  // It is a separate flag rather than a --to that sometimes means a Fly app,
  // because the class-site guards below are about a git remote and none of them
  // can even be asked of a volume.
  const previewApp = getFlag('to-preview')
  const fullCopy = !!previewApp || hasFlag('full-copy')
  const tree = getFlag('tree') || 'static'
  if (!['static', 'rendered'].includes(tree) || (fullCopy && tree !== 'static')) {
    throw new Error('--tree accepts static or rendered; full-copy publication requires static.')
  }
  // WHERE THE FINISHED COPY GOES: a box, or a directory here.
  //
  // `--stage-to` runs every step and stops before the push, so the copy can be
  // served and looked at on this machine before any box sees it. That is not a
  // convenience: proving a copy by pushing it and loading the URL is how one
  // piece of work turns into eight deploys, and a staging path that lives in a
  // separate script is one that drifts from the command it imitates.
  const stageTo = getFlag('stage-to')
  if (fullCopy && !previewApp && (!getFlag('to-preview-config') || stageTo)) {
    throw new Error('Git --full-copy requires --to-preview-config <destination-config-dir> and cannot use --stage-to. Nothing was published.')
  }
  // Where the preview box's file server looks, which is a property of that box
  // rather than of this run -- `TLDA_STATIC_DIR` default in the pic-static server, and
  // the same default server/serve-static-dir.mjs falls back to.
  const previewDirectory = getFlag('to-preview-dir') || '/app/server/persist/static-site'
  const config = loadCliConfig()
  const remembered = config.classSites?.[name] || {}
  const checkout = getFlag('to') || remembered.checkout
  const subdirectory = getFlag('subdir') || remembered.subdirectory || 'static'
  // WHICH SURFACE THIS COPIES FROM, named rather than implied.
  //
  // Skip: *"i was imagining a gh.io preview but deploy is roo slow dor that to
  // feel live"* — the preview he watches is a surface that exists because
  // GitHub Pages is too slow to watch, and publishing means making the live
  // site show what THAT is showing. Defaulting to the caller's active
  // environment would copy from whichever server the operator happened to be
  // pointed at, which is how a publish ships a build nobody looked at. Those
  // two surfaces are not interchangeable: measured 2026-09-20, the app served
  // `qtm285-book` at one revision and the preview at another, forty-nine
  // minutes apart.
  const from = getFlag('from') || remembered.from || null
  if (!from) {
    console.error(red(`No preview surface is recorded for "${name}".`))
    console.error('Publishing copies what the preview is showing, so the preview has to be named rather than assumed.')
    console.error(`Name it once and it is remembered: ${bold(`tlda project publish ${name} --from <environment-or-url>`)}`)
    process.exit(1)
  }
  let sourceUrl
  try {
    sourceUrl = /^https?:\/\//i.test(from) ? from.replace(/\/$/, '') : getServerUrl(from)
  } catch {
    console.error(red(`"${from}" is not an environment this machine knows and is not a URL.`))
    console.error(`Environments here: ${listEnvironments().map(e => e.active ? bold(e.name) : e.name).join(', ')}`)
    process.exit(1)
  }
  if (!checkout && !previewApp) {
    console.error(red(`No class site is recorded for "${name}".`))
    console.error(`Name it once with ${bold(`--to <checkout>`)} and it is remembered: ${bold(`tlda project publish ${name} --to ~/path/to/class-site`)}`)
    console.error(`Or send it to the preview site instead: ${bold(`tlda project publish ${name} --to-preview <fly-app>`)}`)
    process.exit(1)
  }
  if (!previewApp && !existsSync(join(checkout, '.git'))) {
    console.error(red(`${checkout} is not a git checkout.`))
    console.error('Publishing commits the site and pushes it, so the destination has to be one.')
    process.exit(1)
  }
  // Before anything is fetched, staged or written. A publish is the one
  // irreversible thing this command does, and the check that it is going
  // somewhere he meant belongs ahead of the work, not beside the push.
  //
  // The TARGET is configured — `course-release.json`'s `publication.repository`,
  // the same field `build-site.py` refuses on — so `--to` only says where that
  // repository is checked out on this machine, which is machine-local
  // information rather than a destination. Naming a checkout of some OTHER
  // repository is the mistake this catches.
  if (fullCopy && !previewApp && execFileSync('git', ['-C', checkout, 'status', '--porcelain'], { encoding: 'utf8' }).trim()) {
    throw new Error(`${checkout} has uncommitted files; full-copy publication requires a clean destination checkout. Nothing was written.`)
  }
  const remoteUrl = previewApp ? null : await checkoutRemoteUrl(checkout)
  const courseRelease = await api('GET', `/api/projects/${encodeURIComponent(name)}/source/course-release.json`)
    .then(text => JSON.parse(typeof text === 'string' ? text : JSON.stringify(text)))
    .catch(() => null)
  const configured = configuredPublicationTarget(courseRelease)
  if (configured && remoteUrl && !remoteIsConfiguredTarget(remoteUrl, configured.repository)) {
    console.error(red(`"${name}" publishes to ${bold(configured.repository)}, and ${checkout} is a checkout of ${remoteUrl}.`))
    console.error('The destination is configured in the course, not chosen per run. Point --to at a checkout of the configured repository.')
    process.exit(1)
  }
  const refusal = classSiteRefusal(remoteUrl)
  if (refusal && !hasFlag('yes-the-class-site')) {
    console.error(red(refusal))
    console.error(`Send it to the test site instead: ${bold(`tlda project publish ${name} --to <test-site-checkout>`)}`)
    console.error(`If he has told you to publish to the class site, say so: ${bold('--yes-the-class-site')}`)
    process.exit(1)
  }

  const fromSurface = await apiAt(sourceUrl, 'GET', `/api/projects/${encodeURIComponent(name)}`, null, { token: getReadToken() })
    .catch(() => null)
  if (!fromSurface) {
    console.error(red(`${sourceUrl} does not serve "${name}".`))
    console.error('Publishing copies what the preview is showing, so the preview has to be showing it.')
    process.exit(1)
  }
  const project = fromSurface
  // Whatever happens from here is recorded against the revision this carried —
  // including the refusals below. A declined publish that leaves no record
  // reads exactly like one nobody attempted, and only this process knows which.
  // Declared before the first refusal that can write one, so every refusal
  // point below is a call rather than a shape to remember.
  const recordOutcome = async (ok, detail) => {
    if (!project.sourceRevision) return
    await apiAt(sourceUrl, 'POST', `/api/projects/${encodeURIComponent(name)}/publish-outcome`, {
      revision: project.sourceRevision,
      ok,
      refused: detail?.refused === true ? true : undefined,
      transient: detail?.transient === true ? true : undefined,
      target: previewApp ? `${previewApp}:${previewDirectory}` : checkout,
      files: Number.isInteger(detail?.files) ? detail.files : null,
      error: ok ? null : String(detail?.error || 'the publish did not complete'),
    }, { token: getRwToken() }).catch(recordError => {
      // Said out loud rather than swallowed: a publish whose outcome nobody
      // could record leaves the marks unable to tell what happened, and the
      // operator is the only one who will ever see this line.
      console.error(yellow(`Could not record the publish outcome: ${recordError.message}`))
    })
  }
  // A refusal names what only he can settle, in the terminal AND in the
  // record — the marks triangle on the recorded reason, so a vague one there
  // is a triangle that answers nothing. Only the mid-build race is transient:
  // the tree is being rewritten as this reads it, so running it again is the
  // fix, and a mark on a state that clears itself trains him to ignore the
  // column.
  const refuse = async (lines, detail) => {
    for (const line of lines) console.error(line)
    await recordOutcome(false, { ...detail, refused: true })
    process.exit(1)
  }
  // Individual document failures do not prevent publication of the linked
  // output. Hash verification and the inventory recheck below detect races.
  if (project.buildStatus !== 'success') {
    console.warn(yellow(`"${name}" build status is ${project.buildStatus || 'unbuilt'} on ${from}. Publishing the currently served outputs; this does not report the build as successful.`))
  }

  // A preview copy carries the canvas as well as the site, so it asks for both
  // halves; the class site is the static bytes and nothing else. The two halves
  // are different content rather than the same content at different paths, so
  // this is what to publish rather than how to name it.
  const treeQuery = fullCopy ? '?tree=all' : tree === 'rendered' ? '?tree=rendered' : ''
  const inventory = await apiAt(sourceUrl, 'GET', `/api/projects/${encodeURIComponent(name)}/published-tree${treeQuery}`, null, { token: getReadToken() })
    .catch(async error => {
      await refuse(
        [red(`${sourceUrl} cannot list what it is serving for "${name}": ${error.message}`),
          'A surface that cannot be asked for its published tree cannot be published from; it is running code without that route.'],
        { error: `${sourceUrl} cannot list what it is serving for "${name}": ${error.message}` },
      )
    })
  if (!inventory.files?.length) {
    await refuse(
      [red(`"${name}" is serving no published tree.`)],
      { error: `"${name}" is serving no published tree` },
    )
  }
  if (tree === 'rendered') {
    console.log(`Publishing rendered documents and their referenced assets for "${name}".`)
    for (const path of inventory.missing || []) console.warn(yellow(`Referenced output is absent: ${path}`))
  }
  console.log(`Publishing ${bold(name)}${project.sourceRevision ? `@${project.sourceRevision.slice(0, 7)}` : ''} — ${inventory.files.length} files from ${bold(from)} (${sourceUrl})...`)

  // WHAT EACH HALF IS FETCHED AS. Every file in the inventory is fetched as
  // itself — including the canvas pages, which the surface serves raw for
  // publish (`?_tldaPublishRaw=1`) instead of answering the reader shell.
  // The halves are different content and may differ; each ships as served,
  // hash-checked against the inventory, so a difference is carried
  // faithfully rather than refusing. The honesty gate is that per-file hash
  // check, not identity between the halves.
  //
  // A surface without the raw-app route cannot be published from: its app
  // pages answer the shell, and staging the shell as the page is exactly
  // the wrong bytes under an honest name.
  if (fullCopy && (!inventory.halves?.includes('static') || !inventory.halves?.includes('app'))) {
    await refuse([red(`Full-copy publication requires static and app trees; ${sourceUrl} listed ${JSON.stringify(inventory.halves || [])} for "${name}".`)],
      { error: `Full-copy publication is missing a publication half for "${name}"` })
  }
  if (fullCopy && !surfaceServesPublishRawApp(inventory)) {
    await refuse(
      [red(`"${name}" on ${from} cannot serve its canvas half for publish.`),
        `${sourceUrl} is running code without the publish raw-app route, so this cannot fetch the app pages it lists. Deploy a server with the route (check ${sourceUrl}/api/build-info for what is running) and run this again.`],
      { error: `"${name}" on ${from} cannot serve its canvas half for publish` },
    )
  }
  const { staging } = await stagePublishedTree({
    serverUrl: sourceUrl,
    project: name,
    files: inventory.files,
    // Both-halves paths already name their half; a single half is the prefix.
    half: fullCopy || tree === 'rendered' ? '' : 'static',
    // WHERE EACH HALF LANDS IN THE COPY. `static/` and `app/` are peers by
    // design (Skip, 2026-09-26), so both halves keep the prefix the build gave
    // them: the static half at `static/`, the canvas half at `app/` exactly as
    // the document manifest names its pages. Stripping `static/` to the root
    // breaks three consumers at once -- the shell's `/static/...` switch links
    // 404 against the file server, the copy patcher finds no static twin to
    // inject the App link into, and the preview-content hook refuses the tree.
    layout: undefined,
    headers: getReadToken() ? { authorization: `Bearer ${getReadToken()}` } : {},
  })
  try {
    // The served tree is swapped into place by a rename, so no half-written
    // file is ever served — but the swap can land BETWEEN two of the requests
    // this fetch makes, and then the staged copy is half of one publication and
    // half of another. Both halves hash correctly against their own build, so
    // checking each file proves nothing about the set.
    //
    // Asking the inventory again is the direct question: is the tree I just
    // copied still the tree being served. It also covers the case a revision
    // check misses, a forced rebuild of the SAME revision, because the answer
    // comes from the files rather than from a name for them.
    const recheck = await apiAt(sourceUrl, 'GET', `/api/projects/${encodeURIComponent(name)}/published-tree${treeQuery}`, null, { token: getReadToken() })
    const inventoryPrint = (rows) => rows.map(f => `${f.path}:${f.sha256}`).sort().join('\n')
    if (inventoryPrint(recheck.files || []) !== inventoryPrint(inventory.files)) {
      // A race, not a verdict: the tree moved under the read, and the rerun
      // will see the build that finished. Transient, so the marks stay quiet.
      await refuse(
        [red(`"${name}" was republished while this was reading it.`),
          `Its tree went from ${inventory.files.length} file(s) to ${(recheck.files || []).length}, so the copy is part of two builds.`,
          'Nothing was written. Run it again against the build that finished.'],
        { error: `"${name}" was republished while this was reading it`, transient: true },
      )
    }
    let carries
    if (fullCopy) {
      const landing = await apiAt(sourceUrl, 'GET', `/docs/${encodeURIComponent(name)}/index.html?_tldaPublishRaw=1`, null, { token: getReadToken() })
      if (typeof landing !== 'string' || !landing.trim()) {
        throw new Error(`${sourceUrl} served no build-root index for "${name}". Nothing was published.`)
      }
      writeFileSync(join(staging, 'index.html'), landing)
      // THE PAGE LIST THE CANVAS USES, which is not the one the site uses.
      // A publication writes two: the static half's names its pages `book/…`,
      // for the site; the output root's names them `app/…`, which is what the
      // canvas loads and what the server matches a served page against. The
      // copy is the site at its root, so the static one arrives there by
      // layout — and is replaced here, because a copy that carries the canvas
      // needs the canvas's list.
      const canvasPages = await apiAt(sourceUrl, 'GET', `/docs/${encodeURIComponent(name)}/page-info.json`, null, { token: getReadToken() })
      if (!Array.isArray(canvasPages) || !canvasPages.length) {
        throw new Error(
          `${sourceUrl} served no page list for "${name}" at /docs/${name}/page-info.json, so the copy would carry the site's ` +
          'list in place of the canvas\'s and load the wrong half of the publication. Nothing was pushed.',
        )
      }
      writeFileSync(join(staging, 'page-info.json'), `${JSON.stringify(canvasPages, null, 2)}\n`)

      // AND THE DOCUMENT MANIFEST, which is what the loader asks for first and
      // which neither half contains: the build describes its documents at the
      // output ROOT, beside `static/` and `app/` rather than inside either, so
      // no `tree=` lists it. Without it the copy gets as far as resolving the document and
      // then stops on `404 could not load document-manifest.json` -- measured
      // here before this line existed. Its pages are named `app/…`, which is
      // where they are in the copy, so it needs no rewriting.
      // The copy is one published document: the source project's document at
      // the origin, composed from its build output's per-root manifests.
      const { readOriginManifest } = await import('../shared/origin-document.mjs')
      const documentManifest = await readOriginManifest(async path => {
        try {
          return await apiAt(sourceUrl, 'GET', `/docs/${encodeURIComponent(name)}/${path.split('/').map(encodeURIComponent).join('/')}`, null, { token: getReadToken() })
        } catch (error) {
          if (error.status === 404) return null
          throw error
        }
      })
      if (!Array.isArray(documentManifest?.pages) || !documentManifest.pages.length) {
        throw new Error(
          `${sourceUrl} served no built document for "${name}" (no document index or manifest under /docs/${name}/), and the copy's ` +
          'loader asks for that before anything else. Nothing was staged.',
        )
      }
      writeFileSync(join(staging, 'document-manifest.json'), `${JSON.stringify(documentManifest, null, 2)}\n`)
      const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
      const { patchStagedTreeForDestination } = await import('../server/lib/publish-copy.mjs')
      const patched = await patchStagedTreeForDestination({
        staging,
        distDir: join(tldaRoot, 'dist'),
        configDir: getFlag('to-preview-config') || join(tldaRoot, 'config', 'deployments', 'preview-store'),
        document: { name, record: project },
      })
      carries = `The copy carries the app at /${patched.shell}, pointed at ${bold(patched.config.store.ws)}${patched.config.licenseKey ? '' : ' (unlicensed — the canvas will render empty)'}.`
      if (!previewApp && /(?:src|href)=["']\/(?!\/)/i.test(readFileSync(join(staging, patched.shell), 'utf8'))) {
        throw new Error('The client bundle uses root-relative assets; Git full-copy needs a client built with VITE_BASE_PATH=./. Nothing was published.')
      }
    }
    if (previewApp) {
      const machine = stageTo ? null : (getFlag('to-preview-machine') || await resolvePreviewMachine(previewApp))
      if (stageTo) {
        rmSync(stageTo, { recursive: true, force: true })
        mkdirSync(stageTo, { recursive: true })
        cpSync(staging, stageTo, { recursive: true })
        console.log(green(`Staged ${inventory.files.length} file(s) to ${stageTo} — NOT pushed.`))
        console.log(carries)
        console.log(`Serve it: ${bold(`TLDA_STATIC_DIR=${stageTo} HOST=127.0.0.1 PORT=5193 node server/serve-static-dir.mjs`)}`)
        return
      }
      const put = await pushTreeToPreviewBox({ staging, app: previewApp, machine, directory: previewDirectory })
      await recordOutcome(true, { files: inventory.files.length })
      console.log(green(`Published ${inventory.files.length} file(s) to ${put.app}:${put.directory} — ${put.entries} entries, ${put.kilobytes} kB.`))
      console.log(carries)
      return
    }
    const result = await publishReviewedClassSite({
      staging,
      checkout,
      subdirectory,
      allowDeletions: hasFlag('drop-missing'),
      repositoryInputs: resolve(checkout, subdirectory) === resolve(checkout) && configured?.workflow
        ? await publicationWorkflowInputs({ checkout, workflow: configured.workflow }) : null,
      project: name,
      revision: project.sourceRevision,
      push: !hasFlag('no-push'),
    })
    // Remembered only after it worked, so a failed first run does not leave a
    // destination recorded that nobody has ever successfully published to.
    saveCliConfig({ ...config, classSites: { ...config.classSites, [name]: { checkout, subdirectory, from } } })
    if (!result.changed) {
      // Recorded as a success: the site is serving this revision, which is the
      // thing the outcome is about. Publishing twice is how somebody checks the
      // first one worked, and the second run must not report a failure.
      await recordOutcome(true, { files: 0 })
      console.log(green(`The class site already serves this. Nothing changed.`))
      return
    }
    await recordOutcome(result.pushed, result.pushed ? { files: result.files } : { error: 'committed but not pushed (--no-push)' })
    console.log(green(`Published ${result.files} file(s) to ${checkout}/${subdirectory}${result.pushed ? ' and pushed' : ' — NOT pushed (--no-push)'}.`))
    if (result.commit) console.log(`Commit ${result.commit.slice(0, 7)}.`)
    if (carries) console.log(carries)
  } catch (error) {
    await recordOutcome(false, { error: error.message })
    throw error
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function cmdBookPath() {
  const positionals = getPositionals()
  const query = positionals[1]
  if (hasFlag('list') ? positionals.length !== 1 : positionals.length !== 2 || !query) {
    throw new Error('Usage: tlda book path <project> | --list')
  }
  const bindings = bookSourceBindings(CONFIG_DIR, DAEMON_WORLD_SUFFIX)
  if (hasFlag('list')) {
    const names = bindings.filter(row => row.documentRoots.some(root => /\.qmd$/i.test(typeof root === 'string' ? root : root?.path || '')))
      .map(row => row.name)
    for (const name of [...new Set(names)].sort()) console.log(name)
    return
  }
  const name = resolveBookProject(query, bindings)
  const project = await api('GET', `/api/projects/${encodeURIComponent(name)}`)
  // The item's QMD: its first declared .qmd root.
  const qmd = (project.documentRoots || []).map(root => typeof root === 'string' ? root : root?.path).find(path => /\.qmd$/i.test(path || ''))
  console.log(bookMainDirectory(name, qmd, bindings))
}

async function cmdBookComplete() {
  const positionals = getPositionals()
  const name = positionals[1]
  if (positionals.length !== 2 || !name) {
    throw new Error('Usage: tlda book complete <project>')
  }
  const result = await api('PATCH', `/api/projects/${encodeURIComponent(name)}/archive`, {
    archived: true,
    completeBook: true,
  })
  console.log(green(`✓ Completed ${name} (merged into ${result.completedBook?.book || 'book'} main at ${result.completedBook?.revision?.slice(0, 8) || 'HEAD'}, worktree closed)`))
}

async function cmdProjectMergeMain() {
  const positionals = getPositionals()
  const name = positionals[0]
  if (positionals.length !== 1 || !name) throw new Error('Usage: tlda project merge-main <project>')
  const result = await api('POST', `/api/projects/${encodeURIComponent(name)}/merge-book`, {})
  console.log(green(`✓ Merged ${name} into ${result.mergedBook.book} main; project remains open`))
}

async function cmdBookEdit() {
  const positionals = getPositionals()
  const name = positionals[1]
  if (positionals.length !== 2 || !name) {
    throw new Error('Usage: tlda book edit <project>')
  }
  const result = await api('POST', `/api/projects/${encodeURIComponent(name)}/edit`, {})
  const reopened = result.document?.documentRoots?.[0]
  console.log(green(`✓ Reopened ${name} for editing (${(typeof reopened === 'string' ? reopened : reopened?.path) || name})`))
}

/**
 * `tlda book link [dir]` — one project per manifest item, each on its own worktree.
 *
 * Skip's design: *"you have a like, quarto book. you can say like tlda book link or
 * whatever it is"*, *"that creates projects for each element in the manifest"*,
 * *"each branch has a manifest item [chatper, hw, deck] as the live root"*,
 * *"everything else is a dead root"*. And the premise the whole verb rests on:
 * *"tlda books are not tlda projects"* — a book is the manifest, the items are the
 * projects, and nothing here creates or needs a project standing for the book.
 *
 * ONE WORKTREE PER ITEM, which is what makes an item buildable. This verb used to
 * create each item as a PROJECTION of an owner project bound to the checkout, and a
 * projection names no build tree, so its build refuses by name — `git-project-sync`
 * says so itself and names this as the way back:
 *
 *     "a projection is the one-branch pretence this replaces, its retained
 *      artifacts stay served, and the way to build one again is to re-link it
 *      as an item project on its own worktree"
 *
 * That is why nothing linked this way had ever built. Projections are ruled out on
 * his word, 2026-10-06: *"nobody fucking wants that shit / it's assholes refusing to
 * delete a broken design"*. The owner lookup and the owner-tracks-the-whole-manifest
 * precondition went with them — both existed only because a projection resolved its
 * root inside the owner's closure, and an item worktree is a full checkout that
 * tracks everything.
 *
 * APPEND-ONLY, which is his word for it: *"append only obviously; when something gets
 * stripped out of the manifest the project remains it's just not in the book"*. An
 * item whose project exists is left exactly as it is — not recreated, not rebound,
 * not deleted when it leaves the manifest. An item whose branch already exists
 * attaches to that branch rather than refusing, which is the same rule one level down.
 */
async function cmdBookLinkManifest() {
  await cliQuietWindowPrecheck('base-propagation', 'tlda book link-manifest')
  const dirArg = getPositional(1) || '.'
  let dir
  try {
    dir = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: resolve(dirArg) })
      .toString().trim()
  } catch (error) {
    // The git error is carried, not discarded: "not a git repository" and a broken
    // git install read identically without it, and the reader is the person whose
    // command just refused.
    console.error(red(`${resolve(dirArg)} is not inside a Git repository: ${error?.message || error}`))
    process.exit(1)
  }

  const config = findQuartoProjectConfigSync(dir, { eligible: isAnyProjectConfig, fallback: true })
  if (!config) {
    console.error(red(`No Quarto project config in ${dir} (_quarto.yml, _quarto.yaml, _quarto_book.yml or _quarto_book.yaml).`))
    process.exit(1)
  }
  const items = bookRootsFrom(config.parsed)
  if (!items.length) {
    console.error(red(`${config.rel} declares no book items: book.chapters is empty or absent.`))
    process.exit(1)
  }

  console.log(`Book manifest: ${dim(config.rel)} — ${items.length} item(s)`)
  console.log(`Checkout: ${dim(dir)}`)

  const created = []
  const existing = []
  const failed = []
  for (const item of items) {
    const name = bookItemProjectName(item)
    let alreadyThere = false
    try {
      await api('GET', `/api/projects/${name}`)
      alreadyThere = true
    } catch (error) {
      if (retryableCliOperationError(error)) throw error
    }
    if (alreadyThere) {
      existing.push(name)
      console.log(`  ${dim('=')} ${name} ${dim(`(exists, left alone) ${item}`)}`)
      continue
    }
    const worktree = join(dir, '_projects', name)
    const branch = `tlda/${name}`
    try {
      // Based on the checkout's current HEAD, so the item starts from the book as it
      // stands rather than from whatever `main` happens to be.
      if (!existsSync(worktree)) {
        const haveBranch = runGitForBookLink(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok
        const add = haveBranch
          ? ['worktree', 'add', worktree, branch]
          : ['worktree', 'add', '-b', branch, worktree, 'HEAD']
        const result = runGitForBookLink(dir, add)
        // git's own stderr, inline. "fatal: invalid reference" and "already used by
        // worktree" are different problems with the same shape from out here, and the
        // reader of this line is the person whose command just refused.
        if (!result.ok) throw new Error(`git ${add.join(' ')} failed: ${result.stderr || result.error}`)
        if (haveBranch) console.log(`  ${dim('·')} ${name} ${dim(`attached to existing ${branch}`)}`)
      }
      await createProjectApi({ name, title: bookItemTitle(item), documentRoots: [{ path: item, format: 'qmd' }] })
      const projectMetadata = await api('GET', `/api/projects/${name}`)
      await callLocalDaemonLifecycle('project-source-link', {
        project: name,
        sourceDir: worktree,
        projectMetadata,
        documentRoots: [item],
        server: getFlag('server') || null,
      })
      created.push(name)
      console.log(`  ${green('+')} ${name} ${dim(`live root ${item}`)}`)
      console.log(`      ${dim(worktree)}`)
    } catch (error) {
      if (retryableCliOperationError(error)) throw error
      // The worktree path is carried because a half-created item is state a person has
      // to undo by hand, and `git worktree remove` needs the path. A bare project name
      // does not say where it is.
      failed.push({ name, item, worktree, message: error?.message || String(error) })
      console.log(`  ${red('x')} ${name} ${dim(item)} — ${error?.message || error}`)
    }
  }

  console.log('')
  console.log(`${created.length} created, ${existing.length} already existed, ${failed.length} failed.`)
  if (created.length) {
    console.log(dim('Each item is a project on its own worktree, with that item as its live root:'))
    console.log(dim(`  git -C ${dir} worktree list`))
  }
  if (failed.length) {
    console.log('')
    console.log(red('Left half-created, with their worktrees still on disk:'))
    for (const row of failed) console.log(dim(`    git -C ${dir} worktree remove ${row.worktree}`))
  }
  // A failure is reported as a failure. Half a book is not a linked book, and the
  // exit status is what a script or a person reads.
  if (failed.length) process.exit(1)
}

/**
 * One git call for `book link`, returning its stderr instead of throwing it away.
 * `execFileSync` puts the child's stderr on the thrown error rather than in its
 * message, so a caller that reports `error.message` reports "Command failed" and
 * loses the one sentence git wrote for the reader.
 */
function runGitForBookLink(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return {
    ok: result.status === 0,
    stderr: (result.stderr || '').trim(),
    error: result.error?.message || '',
  }
}

async function cmdScratch() {
  await cliQuietWindowPrecheck('relink', 'tlda project scratch')
  const filePath = getPositional(0)
  if (!filePath) {
    console.error('Usage: tlda project scratch <file.md> [--title "Title"]')
    process.exit(1)
  }

  const absPath = resolve(filePath)
  if (!existsSync(absPath)) {
    console.error(red(`File not found: ${absPath}`))
    process.exit(1)
  }

  const fileName = basename(absPath)
  if (!fileName.endsWith('.md')) {
    console.error(red('File must be a .md markdown file.'))
    process.exit(1)
  }

  const dir = dirname(absPath)
  const stem = fileName.replace(/\.md$/, '')
  const name = `scratch-${stem}`

  // Extract title from first heading if not provided
  let title = getFlag('title')
  if (!title) {
    const content = readFileSync(absPath, 'utf8')
    const headingMatch = content.match(/^#\s+(.+)$/m)
    title = headingMatch ? headingMatch[1].trim() : stem
  }

  console.log(dim(`  File: ${absPath}`))
  console.log(dim(`  Project: ${name}`))
  console.log(dim(`  Title: ${title}`))

  // Create or update markdown project
  try {
    await createProjectApi({ name, title, documentRoots: [{ path: fileName, format: 'markdown' }] })
    console.log(green(`Created scratch project "${name}".`))
  } catch (e) {
    if (e.message.includes('already exists')) {
      console.log(`Project "${name}" exists, pushing update.`)
    } else {
      throw e
    }
  }
  const projectMetadata = await api('GET', `/api/projects/${name}`)
  // `--server` governs this command's git remote as well as its API calls. It
  // used to govern only the API, so a scratch aimed at a preview was created
  // there and its content pushed to the configured server.
  const linked = await callLocalDaemonLifecycle('project-source-link', { project: name, sourceDir: dir, projectMetadata, server: getFlag('server') || null })
  printSubmittedRevision(linked.submission)

  const server = getServer()
  console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
}

async function cmdCreate() {
  await cliQuietWindowPrecheck('relink', 'tlda project link')
  const name = getPositional(0)
  const rootArgs = getPositionals().slice(1)
  const restore = hasFlag('restore')
  if (restore) {
    if (!name || !rootArgs.length) throw new Error('Usage: tlda project link <existing-project> <root> [root ...] --restore')
    for (const flag of ['version', 'github', 'source-owner', 'accept-contained-server-history', 'continue-server-source-head', 'title', 'format', 'main']) {
      if (hasFlag(flag)) throw new Error(`--restore cannot be combined with --${flag}`)
    }
  }
  // RELINKING AN EXISTING PROJECT DOES NOT REQUIRE RESTATING ITS DOCUMENTS.
  //
  // This demanded roots before it knew whether the project existed, so the only
  // way to relink one was to name its documents again -- and for a project that
  // declares none, there was no way at all except to INVENT some and write them
  // into its record. That is the stored declaration that has caused every
  // document-loss bug in this area, and a repair should not manufacture one.
  //
  // Found 2026-08-26 while classifying bound checkouts for repair: existing
  // projects that declare no roots are common, and this check was the only
  // thing preventing them being relinked at all. (The candidate counts from
  // that sweep are not repeated here -- they moved as the classification was
  // corrected, and a number in a comment goes stale where the rule does not.)
  //
  // So: roots are required to CREATE a project and optional to relink one. An
  // existing project keeps the declaration it has, including an empty one.
  const existingProject = name
    ? await api('GET', `/api/projects/${encodeURIComponent(name)}`).catch(() => null)
    : null
  if (!name || (rootArgs.length === 0 && !existingProject)) { console.error('Usage: tlda project link <name> <root> [root ...] [--version <branch>@<commit>]'); process.exit(1) }

  // An existing project's FORMAT and main file come from the project, the same
  // as its roots. Re-inferring them on a relink is how relinking a markdown
  // project went looking for a .tex file with \documentclass -- the CLI
  // guessing at facts the record already holds.
  const relinkBase = (existingProject?.project || existingProject) || null
  const expectedDocumentRoots = relinkBase?.documentRoots
  const existingRecord = rootArgs.length === 0 ? relinkBase : null
  const explicitFormat = getFlag('format') ?? null
  // An existing project's format is the one its roots' build is owned by; a
  // record that declares no roots predates them and keeps its own.
  let format = explicitFormat || (existingRecord?.documentRoots?.length ? ownerFormatOfRoots(existingRecord) : existingRecord?.format) || null
  let dir = resolve('.')
  let repoRoot
  try {
    repoRoot = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  } catch {
    console.error(red(`Refusing to link ${dir}`))
    console.error(red('  — tlda project link requires the current working copy to be an existing Git repository.'))
    process.exit(1)
  }
  const documentRoots = rootArgs.length
    ? rootArgs.map(root => relative(repoRoot, resolve(dir, root)).replace(/\\/g, '/'))
    // Paths for checkout selection only. Keep the typed declaration below.
    : ((existingProject?.project || existingProject)?.documentRoots || [])
        .map(root => (typeof root === 'string' ? root : root?.path)).filter(Boolean)
  if (documentRoots.some(root => !root || root === '..' || root.startsWith('../'))) {
    console.error(red('Every document root must be inside the current Git working copy.'))
    process.exit(1)
  }
  dir = repoRoot
  if (restore) {
    const restored = await callLocalDaemonLifecycle('project-source-link', {
      project: name, sourceDir: dir, documentRoots, restore: true,
      server: getFlag('server') || null,
    })
    if (restored?.restored !== true) throw new Error(`Daemon did not acknowledge registration-only restore (restored=${JSON.stringify(restored?.restored ?? null)}); restoration is unconfirmed`)
    console.log(`Restored binding for "${name}" to ${restored.sourceDir}.`)
    console.log(`Document roots: ${restored.documentRoots.join(', ')}.`)
    console.log(`Checkout remains on ${restored.branch}; files and index unchanged. No history seeded or source submitted.`)
    console.log('Ordinary synchronization still requires the project work branch; off-branch notices remain enabled.')
    return
  }
  // --main names the landing root, which goes first; else the first root given.
  let mainArg = getFlag('main') || documentRoots[0] || null
  const title = getFlag('title') || name
  const version = getFlag('version')
  const acceptContainedServerHistory = hasFlag('accept-contained-server-history')
  const continueServerSourceHead = hasFlag('continue-server-source-head')
  const sourceOwner = getFlag('source-owner') || null
  let seedBranch = null
  let seedRevision = 'HEAD'
  let linkedRemote = null
  if (version) {
    const split = version.lastIndexOf('@')
    if (split <= 0 || split === version.length - 1) {
      console.error(red('--version must be <branch>@<commit>.'))
      process.exit(1)
    }
    seedBranch = version.slice(0, split)
    seedRevision = version.slice(split + 1)
  }

  if (hasFlag('github')) {
    execFileSync('gh', ['repo', 'create', name, '--private', '--source', repoRoot], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const gitUrl = execFileSync('gh', ['repo', 'view', name, '--json', 'sshUrl', '--jq', '.sshUrl'], { encoding: 'utf8' }).trim()
    if (!gitUrl) throw new Error(`gh did not return a Git URL for ${name}`)
    const remotes = createGitRemotes({ sourceDir: repoRoot })
    await remotes.add('github', gitUrl)
    const branch = seedBranch || execFileSync('git', ['-C', repoRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    await remotes.push('github', branch, seedRevision)
    linkedRemote = { kind: 'git', remote: 'github', branch }
    console.log(dim(`  GitHub remote: ${gitUrl}`))
  }

  const bindLocalSource = async () => {
    const binding = await callLocalDaemonLifecycle('project-source-link', {
      project: name,
      sourceDir: dir,
      acceptContainedServerHistory,
      continueServerSourceHead,
      preflightOnly: true,
      server: getFlag('server') || null,
      sourceOwner,
      ...linkedRemote,
    })
    if (binding.alreadyLinked) console.log(dim(`Project "${name}" is already linked to ${dir}.`))
    return binding.alreadyLinked
  }
  const activateLocalSource = async (defaultRoots = [], { forceRebuild = false } = {}) => {
    if (sourceOwner) {
      await api('PATCH', `/api/projects/${name}/source-owner`, { sourceOwner })
    }
    const projectMetadata = await api('GET', `/api/projects/${name}`)
    return callLocalDaemonLifecycle('project-source-link', {
      project: name,
      sourceDir: dir,
      projectMetadata,
      seedBranch,
      seedRevision,
      documentRoots: documentRoots.length ? documentRoots : defaultRoots,
      forceRebuild,
      acceptContainedServerHistory,
      continueServerSourceHead,
      // THE CALL THAT ACTUALLY PUSHES. `bindLocalSource` above sends `server`
      // and this one did not, so `--server` governed the API calls and the
      // preflight while the history-seed push -- which happens on THIS call --
      // still went to the daemon's own server. Measured against pic-dev:
      //
      //   Created markdown project "classroom-link-verify-0829"    <- pic-dev
      //   fatal: repository 'https://tlda-fly…/git/classroom-link-verify-0829/'
      //           not found                                         <- the seed
      //
      // The link then fails outright, so a classroom could not be set up on any
      // box that is not the daemon's default.
      server: getFlag('server') || null,
      sourceOwner,
      ...linkedRemote,
    })
  }

  // Infer the format from the file argument when --format is omitted. Without
  // this, `tlda project link x README.md` falls through to the LaTeX/svg
  // path, which uploads the ENTIRE directory — gigabytes if --dir is a code repo.
  // Explicit --format always wins; .tex/unknown keep the existing LaTeX default.
  // Both of these asked the extension what a file is, and both answered from
  // their own hand-written list while `formatForDocumentPath` — the map that
  // already decides this everywhere else — sat imported at the top of the file.
  //
  // Three encodings of one fact, and they had drifted: neither list knew about
  // `.pdf`, so linking a PDF produced a project correctly typed `pdf` whose own
  // document root was recorded `svg`. A root recorded `svg` is a LaTeX render
  // target — `latexDocumentRootPaths` selects exactly `format === 'svg'` — so
  // the project and its only document disagreed about what it was.
  //
  // Using the shared map deletes both lists. `.tex` still resolves to `svg`,
  // which is what the old code left it as by falling through.
  if (!format) {
    format = formatForDocumentPath(mainArg)
    if (format) console.log(dim(`  Inferred format: ${format} (from --main ${mainArg})`))
  }
  const projectDocumentRoots = documentRootsToDeclare({
    supplied: rootArgs.length ? documentRoots : [],
    existing: relinkBase?.documentRoots,
    mainFile: mainArg,
    mainFormat: explicitFormat,
    projectExists: Boolean(existingRecord),
  })

  // Slides format: push HTML files, no TeX
  if (format === 'slides') {
    await bindLocalSource()
    console.log(dim(`  Source: ${dir}`))
    console.log(dim(`  Format: slides`))

    // Resolve the deck BEFORE creating the project, so the record names the file
    // it actually renders. Creating first meant passing no mainFile at all, and
    // createProject's default stamped `main.tex` on a deck that has no TeX in it
    // — which is how both imagined-randomization projects have declared a main
    // file that does not exist since the day they were made.
    const slidesMain = htmlArtifactMainForSource(mainArg)
    const artifact = collectHtmlArtifactFiles(dir, { mainFile: slidesMain })
    const allFiles = artifact.files
    const deckHtml = artifact.paths.filter(f => /\.(?:html|htm)$/i.test(f))

    if (deckHtml.length === 0) {
      const hint = slidesMain ? ` (${slidesMain})` : ''
      console.error(`No .html files found in ${dir}${hint}`)
      process.exit(1)
    }

    // Create or update project
    try {
      const project = await createProjectApi({ name, title, documentRoots: declaredRoots(projectDocumentRoots, slidesMain || deckHtml[0], 'slides'), expectedDocumentRoots, relink: true })
      console.log(green(project.relinked ? relinkedMessage(name, project) : `Created slides project "${name}".`))
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log(`Project "${name}" exists, pushing files.`)
      } else {
        throw e
      }
    }
    const linked = await activateLocalSource([slidesMain || deckHtml[0]])

    if (artifact.missing.length > 0) {
      console.warn(yellow(`  Warning: ${artifact.missing.length} referenced local asset(s) were not found.`))
      for (const rel of artifact.missing.slice(0, 10)) console.warn(dim(`    missing: ${rel}`))
      if (artifact.missing.length > 10) console.warn(dim(`    ... ${artifact.missing.length - 10} more`))
    }

    printSubmittedRevision(linked.submission)

    const server = getServer()
    console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
    return
  }

  // HTML format: push HTML chapters (e.g. from Quarto book render)
  if (format === 'html') {
    await bindLocalSource()
    console.log(dim(`  Source: ${dir}`))
    console.log(dim(`  Format: html`))

    // Create or update project
    try {
      const project = await createProjectApi({ name, title, documentRoots: declaredRoots(projectDocumentRoots, mainArg, 'html'), expectedDocumentRoots, relink: true })
      console.log(green(project.relinked ? relinkedMessage(name, project) : `Created HTML project "${name}".`))
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log(`Project "${name}" exists, pushing files.`)
      } else {
        throw e
      }
    }
    const linked = await activateLocalSource(mainArg ? [mainArg] : [])

    // Collect all files from the directory (HTML, CSS, JS, fonts, images, site_libs)
    const allFiles = []
    function collectDir(base, prefix = '') {
      for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          collectDir(base, relPath)
        } else {
          const content = readFileSync(join(base, relPath))
          allFiles.push({
            path: relPath,
            content: content.toString('base64'),
            encoding: 'base64',
          })
        }
      }
    }
    collectDir(dir)

    if (allFiles.filter(f => f.path.endsWith('.html')).length === 0) {
      console.error(`No .html files found in ${dir}`)
      process.exit(1)
    }

    printSubmittedRevision(linked.submission)

    const server = getServer()
    console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
    return
  }

  // Quarto format: push the .qmd and everything it renders against; the SERVER
  // runs quarto. Unlike --format slides, which takes an already-rendered deck
  // from this machine, the source is what travels — so a bot can rebuild the
  // document without a machine of its own.
  if (format === 'qmd') {
    await bindLocalSource()
    const mainFile = mainArg || readdirSync(dir).find(f => f.toLowerCase().endsWith('.qmd'))
    if (!mainFile) { console.error(`No .qmd file found in ${dir}`); process.exit(1) }

    console.log(dim(`  Source: ${dir}`))
    console.log(dim(`  Format: qmd`))
    console.log(dim(`  Main file: ${mainFile}`))

    try {
      const project = await api('POST', '/api/projects', { name, title, documentRoots: declaredRoots(projectDocumentRoots, mainFile, 'qmd'), expectedDocumentRoots, relink: true })
      console.log(green(project.relinked ? relinkedMessage(name, project) : `Created Quarto project "${name}".`))
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log(`Project "${name}" exists, pushing files.`)
      } else {
        throw e
      }
    }
    const linked = await activateLocalSource([mainFile])

    // A .qmd renders against its whole directory — _quarto.yml, _extensions/,
    // data files, images — and there is no reference graph to walk before the
    // render that would reveal which of them it touches. So the directory IS
    // the closure, minus what a previous render produced: those are rebuilt
    // server-side, and shipping them would push stale output into the version.
    // isSourceFilePath is the one rule; the watcher that pushes his later
    // saves asks the same function, so a file this drops does not come back
    // through the other door.
    const qmdContext = { format: 'qmd', mainFile }
    // Paths and sizes only. Reading every file up front cost 527 MB of base64 —
    // over a gigabyte once V8 holds it as strings — before the first request was
    // sent, on a tree the server then takes in 20 MB pieces. Content is read a
    // batch at a time below, so at most one batch is ever resident.
    const qmdFiles = []
    const sourceRoot = realpathSync(dir)
    const insideSourceRoot = target => {
      const rel = relative(sourceRoot, target)
      return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\'))
    }
    function collectQmdDir(base, prefix = '', ancestors = new Set([sourceRoot])) {
      for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
        const fullPath = join(base, relPath)
        let resolvedPath
        try {
          resolvedPath = realpathSync(fullPath)
        } catch {
          continue
        }
        if (!insideSourceRoot(resolvedPath)) continue
        const stats = statSync(fullPath)
        if (stats.isDirectory()) {
          if (entry.name === '.git' || isIgnoredSourceDir(entry.name)) continue
          if (ancestors.has(resolvedPath)) continue
          collectQmdDir(base, relPath, new Set([...ancestors, resolvedPath]))
        } else {
          // The same predicate the manifest is built from. Asking only
          // isQuartoRenderOutput here sent five .pdf and two .log files that
          // normalizeSourceManifest then dropped, so the push declared a
          // manifest its own files did not match — a 409 on whichever batch
          // carried one, not an OOM.
          if (!isSourceFilePath(relPath, qmdContext)) continue
          qmdFiles.push({ path: relPath, fullPath, size: stats.size })
        }
      }
    }
    collectQmdDir(dir)

    printSubmittedRevision(linked.submission)

    const server = getServer()
    console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
    return
  }

  // Markdown format: push .md file, server renders to HTML with KaTeX
  if (format === 'markdown') {
    await bindLocalSource()
    const mainFile = mainArg || readdirSync(dir).find(f => f.endsWith('.md'))
    if (!mainFile) { console.error(`No .md file found in ${dir}`); process.exit(1) }

    console.log(dim(`  Source: ${dir}`))
    console.log(dim(`  Format: markdown`))
    console.log(dim(`  Main file: ${mainFile}`))

    try {
      const project = await createProjectApi({ name, title, documentRoots: declaredRoots(projectDocumentRoots, mainFile, 'markdown'), expectedDocumentRoots, relink: true })
      console.log(green(project.relinked ? relinkedMessage(name, project) : `Created markdown project "${name}".`))
    } catch (e) {
      if (e.message.includes('already exists')) {
        console.log(`Project "${name}" exists, pushing files.`)
      } else {
        throw e
      }
    }
    const linked = await activateLocalSource([mainFile])

    const closure = scanMarkdownDependencyClosure(mainFile, dir)
    const linkedCount = Math.max(0, closure.markdown.length - 1)
    console.log(`Submitting ${mainFile}${linkedCount ? ` + ${linkedCount} linked document(s)` : ''}${closure.assets.length ? ` + ${closure.assets.length} asset(s)` : ''}...`)
    if (closure.missing.length) {
      const labels = closure.missing.slice(0, 5).map(item => `${item.from} → ${item.ref}`)
      console.log(dim(`  Skipped ${closure.missing.length} unresolved local ref(s): ${labels.join(', ')}${closure.missing.length > 5 ? '…' : ''}`))
    }
    printSubmittedRevision(linked.submission)

    const server = getServer()
    console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
    return
  }

  const mainFile = mainArg || findMainTex(dir)
  if (!mainFile) { console.error(`No .tex file with \\documentclass found in ${dir}`); process.exit(1) }
  // AN EXISTING PROJECT'S EMPTY DECLARATION IS AN ANSWER, NOT A GAP.
  //
  // Deriving roots from the main file whenever none were supplied meant
  // relinking a project that declares no roots wrote one in on its behalf --
  // the invention lived one step later than the usage gate.
  //
  // Only relinking is affected. Creating a project still derives roots from the
  // main file, because a new project has no declaration to preserve.
  const effectiveDocumentRoots = documentRootsToDeclare({
    supplied: projectDocumentRoots,
    existing: projectDocumentRoots,
    mainFile,
    projectExists: rootArgs.length === 0 && Boolean(existingRecord),
  })

  await bindLocalSource()
  console.log(dim(`  Source: ${dir}`))
  console.log(dim(`  Main file: ${mainFile}`))

  // Create or update project on server
  const project = await createProjectApi({ name, title,
    documentRoots: declaredRoots(effectiveDocumentRoots, mainFile, format || null), relink: true, expectedDocumentRoots })
  console.log(green(project.relinked ? relinkedMessage(name, project) : `Created project "${name}".`))
  const linked = await activateLocalSource([mainFile], { forceRebuild: Boolean(project.relinked) })
  printSubmittedRevision(linked.submission)

  const server = getServer()
  console.log(`\nViewer: ${cyan(`${server}/?project=${name}`)}`)
}

async function cmdPush() {
  await cliQuietWindowPrecheck('relink', 'tlda project push')
  const name = getPositional(0) || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda project push <name>')

  const dir = resolve(getFlag('dir') || '.')

  // A push establishes the same owning-daemon binding as `project link`.
  // Without it, the server can build and version source that no daemon will
  // mirror back into the working-copy Git history.
  const projectMetadata = await api('GET', `/api/projects/${name}`)
  const linked = await callLocalDaemonLifecycle('project-source-link', {
    project: name,
    sourceDir: dir,
    projectMetadata,
    sourceOwner: projectMetadata.sourceOwner || null,
  })

  // Session tagging: --session <id> or CLAUDE_SESSION_ID env var
  const session = getFlag('session') || process.env.CLAUDE_SESSION_ID || null

  console.log(`Submitting to "${name}"...`)
  // `projectMetadata` was read before the submission, so it carries the
  // revision the server had going in. Handing it over is what lets the push
  // report that nothing moved instead of describing the condition.
  printPushBuildStatus(
    linked.submission,
    'No changes detected (use `tlda build` to force a rebuild).',
    projectMetadata?.sourceRevision,
  )
  printDocumentsNotInRevision(linked.submission)
}

function isGitUrl(source) {
  return /^(?:https?|ssh|git|file):\/\//i.test(source) || /^[^/@\s]+@[^:\s]+:.+/.test(source)
}

async function cmdLink() {
  if (args.includes('--from')) {
    console.error('Unknown option: --from')
    process.exit(1)
  }
  const source = getPositional(1)
  // A RELINK NEEDS NO SOURCE, because the project already says what its
  // documents are. Requiring one here meant the only way to relink a project
  // that declares no roots was to invent some and write them into its record --
  // and a repair that manufactures a declaration is the shape of defect this
  // area has produced before. Roots are required to CREATE, optional to relink.
  if (!source) {
    const name = getPositional(0)
    const existing = name ? await api('GET', `/api/projects/${encodeURIComponent(name)}`).catch(() => null) : null
    if (!existing) {
      console.error('Usage: tlda project link <name> <source> [--main <file>]')
      console.error('  (a source is only optional when relinking a project that already exists)')
      process.exit(1)
    }
  } else if (isGitUrl(source)) {
    console.error('A Git URL is not a project source. Run project link from an existing Git checkout and manage its remotes with `tlda project remote`.')
    process.exit(1)
  }
  await cmdCreate()
  await bindLinkedPaperLane(getPositional(0))
}

// A linked project with a TeX root is a paper; its checkout runs on the math lane.
async function bindLinkedPaperLane(name) {
  const record = await api('GET', `/api/projects/${encodeURIComponent(name)}`)
  const checkoutDir = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const result = bindLinkedProjectLane({ project: record?.project || record, checkoutDir })
  if (!result) return
  if (result.action === 'wrote' || result.action === 'appended') {
    console.log(dim(`  Paper lane: agentConfigDir: ${result.agentConfigDir} (${result.file})`))
  } else if (result.action === 'kept') {
    console.log(dim(`  Paper lane: kept agentConfigDir: ${result.agentConfigDir}${result.file ? ` (${result.file})` : ''}`))
  } else {
    console.warn(yellow(`  Paper lane not set: ${result.file} governs this checkout and sets no agentConfigDir; agents here launch on the base lane.`))
  }
}

async function cmdUnlink() {
  const name = getPositional(0)
  const source = getPositional(1)
  if (!name || !source) {
    console.error('Usage: tlda project unlink <name> <source>')
    process.exit(1)
  }
  const sourcePath = resolve(source)
  let sourceDir = existsSync(sourcePath) && !statSync(sourcePath).isDirectory() ? dirname(sourcePath) : sourcePath
  if (sourcePath.toLowerCase().endsWith('.tex')) {
    sourceDir = execFileSync('git', ['-C', sourceDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  }
  const result = await callLocalDaemonLifecycle('project-source-unlink', { project: name, sourceDir })
  console.log(result.alreadyUnlinked ? dim(`Project "${name}" is not linked on this machine.`) : `Unlinked ${name} from ${result.sourceDir}.`)
}

/**
 * `tlda project add <file...>` — put a file into a project this checkout is
 * already linked to, by putting it on the project's branch.
 *
 * Skip, 2026-09-02 02:28:21 EDT: *"do we not need an add when we want to like,
 * pull a new file from main into our tlda project?"*
 *
 * IT DOES NOT UNLINK AND IT DOES NOT RE-DECLARE. The project's documents ARE
 * the documents on its tlda branch — roots are a computed property of that
 * branch, not a stored list — so getting a file in is putting it on the branch.
 * Relinking would re-run the history seed, and the thing that must survive is
 * the project's existing tlda branch and history, so there is nothing for a
 * reseed to buy.
 *
 * TWO STEPS, AND THE ORDER IS LOAD-BEARING.
 *
 *   1. get the file into the working tree — it may only exist on another
 *      branch, which is the `--from` case and literally "pull a new file from
 *      main"
 *   2. stage it, if it is untracked, and submit. The settle stages tracked
 *      changes only (`git add -u` in daemon/git-project-sync.mjs
 *      `settledCommit`), so an untracked file is not in the settled tree; the
 *      `git add` is what lets the settle carry it onto the branch.
 *
 * IDEMPOTENT. A file that is already tracked is not re-staged, and a submit
 * whose tree already equals the branch's submits nothing.
 */
async function cmdProjectAdd() {
  await cliQuietWindowPrecheck('relink', 'tlda project add')
  const files = getPositionals()
  if (!files.length) {
    console.error('Usage: tlda project add <file> [file ...] [--project <name>] [--from <branch>]')
    process.exit(1)
  }

  const dir = resolve(getFlag('dir') || '.')
  let repoRoot
  try {
    repoRoot = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  } catch {
    console.error(red(`Refusing to add from ${dir}`))
    console.error(red('  — tlda project add requires the current working copy to be an existing Git repository.'))
    process.exit(1)
  }

  const name = getFlag('project') || getFlag('name') || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda project add <file> --project <name>')

  const record = await api('GET', `/api/projects/${encodeURIComponent(name)}`).catch(() => null)
  const project = (record?.project || record) || null
  if (!project) {
    console.error(red(`No project "${name}".`))
    process.exit(1)
  }

  const fromBranch = getFlag('from')
  const addedRoots = []
  const git = (...gitArgs) => execFileSync('git', ['-C', repoRoot, ...gitArgs], { encoding: 'utf8' }).trim()
  const isTracked = path => {
    try {
      execFileSync('git', ['-C', repoRoot, 'ls-files', '--error-unmatch', '--', path], { stdio: 'ignore' })
      return true
    } catch { return false }
  }

  for (const file of files) {
    const absolute = resolve(dir, file)
    const path = relative(repoRoot, absolute).replace(/\\/g, '/')
    if (!path || path === '..' || path.startsWith('../')) {
      console.error(red(`${file} is outside ${repoRoot} — a document root must be inside the linked working copy.`))
      process.exit(1)
    }

    // Validate before staging or taking a file from another branch. A known
    // root can have an explicit format that its extension cannot express.
    try {
      normalizeDocumentRoots([path], { existing: project.documentRoots })
    } catch (error) {
      console.error(red(error.message))
      process.exit(1)
    }

    // A file that is only on another branch. `git checkout <branch> -- <path>`
    // writes it into the working tree AND stages it, which is both of the first
    // two steps at once. It refuses on its own if the branch has no such path.
    if (!existsSync(absolute)) {
      if (!fromBranch) {
        console.error(red(`${path} is not in this working copy.`))
        console.error(`  If it is on another branch, take it from there: tlda project add ${file} --from <branch>`)
        process.exit(1)
      }
      try {
        git('checkout', fromBranch, '--', path)
      } catch (e) {
        // Not swallowed — this exits. `git checkout` already says exactly what
        // was wrong (no such branch, no such path on it), and letting the throw
        // bubble would print that same text wrapped in a stack trace under a
        // wrapper's name. Nothing has been written yet, so there is no state to
        // unwind.
        console.error(red(`Could not take ${path} from ${fromBranch}: ${e.message.trim()}`))
        process.exit(1)
      }
      console.log(dim(`  took ${path} from ${fromBranch}`))
    } else if (fromBranch) {
      // Overwriting a file that is already here with another branch's copy is a
      // different operation and it destroys work. `--from` is for a file this
      // tree does not have.
      console.error(red(`${path} is already in this working copy; --from would overwrite it.`))
      console.error('  Drop --from to add the file you have, or resolve the two versions with git first.')
      process.exit(1)
    }

    addedRoots.push(path)

    if (!isTracked(path)) {
      git('add', '--', path)
      console.log(dim(`  staged ${path}`))
    }
  }

  // Submit now, through the same daemon call `tlda project push` makes, so the
  // file is in the project when this command returns. Without it the file waits
  // for whatever settles next, and the person is told it was added while the
  // document is not there.
  //
  // ONLY THIS STEP RETRIES. The staging above is not re-runnable in a loop --
  // `--from` refuses a file that is already in the tree, which is exactly the
  // state a retry would find. Resubmitting is, and it is the step that flakes,
  // so the retry goes around it and nothing else.
  // The server's record of the project's documents is the authority; the
  // daemon's binding follows it. So the new roots are written to the server
  // first, and the binding is given exactly the list the server then holds.
  // Writing only the local binding, as this used to, let the two disagree: a
  // root the server never heard of, later deleted, stopped every settle.
  for (const path of addedRoots) {
    await api('POST', `/api/projects/${encodeURIComponent(name)}/document-roots`, { path })
  }
  const linked = await finishCliOperation('project add submission', async () => {
    const projectMetadata = await api('GET', `/api/projects/${encodeURIComponent(name)}`)
    const declared = (projectMetadata?.project || projectMetadata)?.documentRoots
    const documentRoots = Array.isArray(declared) && declared.length
      ? declared.map(root => typeof root === 'string' ? root : root.path)
      : null
    return callLocalDaemonLifecycle('project-source-link', {
      project: name,
      sourceDir: repoRoot,
      projectMetadata,
      ...(documentRoots ? { documentRoots } : {}),
    })
  })
  printSubmittedRevision(linked.submission)
}

async function cmdRemote() {
  const operation = getPositional(0)
  const remote = getPositional(1)
  const value = getPositional(2)
  const project = getFlag('project') || await inferProjectName()
  if (!project) throw new Error('Could not infer the linked project; pass --project <name>')
  if (!['add', 'delete', 'pull', 'push', 'checkout'].includes(operation) || !remote) {
    console.error('Usage: tlda project remote add <remote> <url> [--project <name>]')
    console.error('       tlda project remote delete <remote> [--project <name>]')
    console.error('       tlda project remote pull|push|checkout <remote> [branch] [--project <name>]')
    process.exit(1)
  }
  if (operation === 'add' && !value) throw new Error('remote add requires a URL')
  const branch = value
  const result = await callLocalDaemonLifecycle('project-git-remote', {
    project,
    operation,
    name: remote,
    ...(operation === 'add' ? { url: value } : {}),
    ...(branch ? { branch } : {}),
  }, { timeoutMs: 300000 })
  console.log(JSON.stringify(result, null, 2))
}

// Fleet-daemon control: `tlda daemon start | stop | status | log | run`
//
// The fleet-daemon is the per-machine local agent that owns JSONL
// watching, terminal-chat extraction, and document source watching for
// the tlda hub server. See bin/fleet-daemon.mjs and the spec at
// scratch/fleet-daemon-spec.md for the full picture.
//
// This command coexists with the older `tlda daemon <path>` per-project
// shorthand and `tlda daemon start` — Phase 1 doesn't deprecate
// either. If the first positional is start/stop/status/log/run we
// route here, otherwise we fall through to the existing watcher.
let DAEMON_WORLD_NAME
try {
  DAEMON_WORLD_NAME = getActiveEnvName() || 'default'
} catch {
  DAEMON_WORLD_NAME = process.env.TLDA_ENV || 'default'
}
const DAEMON_WORLD_SUFFIX = daemonStateSuffix(DAEMON_WORLD_NAME)
const FLEET_DAEMON_LOGFILE = join(homedir(), '.config', 'tlda', `fleet-daemon${DAEMON_WORLD_SUFFIX}.log`)
const FLEET_DAEMON_PIDFILE = join(homedir(), '.config', 'tlda', `fleet-daemon${DAEMON_WORLD_SUFFIX}.pid`)
const FLEET_DAEMON_SOCKET = daemonLifecycleSocketPath(CONFIG_DIR, DAEMON_WORLD_NAME)
const FLEET_DAEMON_LABEL = `com.tlda.fleet-daemon${DAEMON_WORLD_SUFFIX}`
const FLEET_DAEMON_PLIST = join(homedir(), 'Library', 'LaunchAgents', `${FLEET_DAEMON_LABEL}.plist`)

/**
 * Every process running a fleet daemon other than the one launchd supervises.
 *
 * `daemon status` used to report only the launchd job, so a daemon started by
 * hand -- from a worktree, a stale clone, a test harness -- was invisible to the
 * one command whose job is to say what is running. On 2026-10-11 three were live
 * at once: the supervised one, one from a worktree up 25 hours, and one a test
 * run had started minutes earlier. They contended for the same fleet websocket,
 * `project push` answered "daemon websocket is not connected", no build could be
 * triggered, and the author spent the evening reading a render thirteen hours
 * old. `daemon status` said everything was fine, because what it reports was
 * fine. The omission was the defect.
 *
 * Identity comes from launchd rather than from a path: whatever pid launchd
 * reports is the supervised one, and any other process running the daemon is
 * not, whichever checkout it came from.
 */
function otherFleetDaemonProcesses(supervisedPid) {
  let listing
  try {
    listing = execFileSync('/bin/ps', ['-eo', 'pid=,etime=,command='], { encoding: 'utf8' })
  } catch {
    return null  // Cannot enumerate; say so rather than imply none exist.
  }
  const found = []
  for (const line of listing.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)
    if (!match) continue
    const pid = parseInt(match[1], 10)
    if (!pid || pid === supervisedPid || pid === process.pid) continue
    const argv = match[3].split(/\s+/)
    // The script must appear as an argument that is a PATH to it, not merely as
    // a string somewhere in the command line. Anything that mentions the daemon
    // -- a shell running a script about it, an editor with it open, a grep -- is
    // not a daemon, and reporting one as unsupervised would send the reader
    // hunting a process that was never the problem. The real cases all carry an
    // absolute path, which is what this requires.
    const script = argv.find(token => token.endsWith('/fleet-daemon.mjs'))
    if (!script) continue
    // And it has to be node executing it: `node … /…/fleet-daemon.mjs`.
    if (!/\bnode$/.test(argv[0]) && !argv.some(token => /\bnode$/.test(token))) continue
    found.push({ pid, uptime: match[2], script })
  }
  return found
}

function reportUnsupervisedFleetDaemons(supervisedPid) {
  const others = otherFleetDaemonProcesses(supervisedPid)
  if (others === null) {
    console.error(yellow('  could not enumerate processes, so unsupervised daemons are unchecked here'))
    return
  }
  if (!others.length) return
  console.error('')
  console.error(red(`UNSUPERVISED: ${others.length} other process(es) are running a fleet daemon.`))
  for (const { pid, uptime, script } of others) {
    console.error(red(`  pid ${pid}  up ${uptime}  ${script}`))
  }
  console.error(dim('  They contend for the same fleet websocket as the supervised daemon, which'))
  console.error(dim('  shows up as source pushes failing with "daemon websocket is not connected"'))
  console.error(dim('  and builds that never trigger. Stop each one:'))
  for (const { pid } of others) console.error(dim(`    kill ${pid}`))
}

const _cliDir = dirname(fileURLToPath(import.meta.url))
const _cliDaemonScript = join(_cliDir, '..', 'bin', 'fleet-daemon.mjs')
let _cliDaemonIdentity = { isWorktree: false, mainCheckoutPath: null }
try {
  const gitdir = readFileSync(join(_cliDir, '..', '.git'), 'utf8').trim()
  const worktree = gitdir.match(/^gitdir: (.+)\/\.git\/worktrees\/[^/]+$/)
  if (worktree) _cliDaemonIdentity = { isWorktree: true, mainCheckoutPath: worktree[1] }
} catch {
  // A packaged install has no .git file and already points at its own daemon.
}
const FLEET_DAEMON_SCRIPT = resolveMainDaemonScript(_cliDaemonScript, () => _cliDaemonIdentity) || _cliDaemonScript
const FLEET_DAEMON_MAIN_ROOT = dirname(dirname(FLEET_DAEMON_SCRIPT))
const FLEET_DAEMON_DNS_ALIAS_PRELOAD = join(FLEET_DAEMON_MAIN_ROOT, 'shared', 'node-dns-alias.cjs')

function fleetDaemonSocketForConfig(configName) {
  return daemonLifecycleSocketPath(CONFIG_DIR, configName)
}

function plistEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function daemonLaunchdTarget(label = FLEET_DAEMON_LABEL) {
  return launchdTarget(label, { uid: process.getuid() })
}

function daemonLaunchdDomain() {
  return launchdDomain({ uid: process.getuid() })
}

function daemonPathEnv() {
  return [
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    // Quarto's macOS installer puts its binary here and adds this directory to
    // interactive shells only, so a daemon-spawned server got no quarto and lost
    // .qmd rendering entirely while still reporting healthy. The deployed image
    // has quarto on PATH; this is what makes a local server match it.
    '/Applications/quarto/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].join(':')
}

// Where THIS environment's daemon runs, per `environments.<env>.runtimeRoot`.
// Undeclared falls back to the tree the CLI itself was loaded from, which is the
// standing behavior. Never throws: a config this cannot read must not stop
// `tlda config apply` from writing the jobs it was already writing.
function daemonRuntimeRootForEnv(envName) {
  try {
    const values = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR)).environments?.values || {}
    return resolveRuntimeRootForEnv(values, envName, FLEET_DAEMON_MAIN_ROOT).runtimeRoot
  } catch {
    return FLEET_DAEMON_MAIN_ROOT
  }
}

function daemonEnvironmentEntries({ configDir = null, envName = DAEMON_WORLD_NAME, processTitle = null, extraEnv = [], runtimeRoot = FLEET_DAEMON_MAIN_ROOT } = {}) {
  const entries = [
    ['PATH', daemonPathEnv()],
    ['NODE_OPTIONS', `--require=${join(runtimeRoot, 'shared', 'node-dns-alias.cjs')}`],
  ]
  if (existsSync(TLS_CA_PATH)) entries.push(['NODE_EXTRA_CA_CERTS', TLS_CA_PATH])
  entries.push(['TLDA_ENV', envName])
  if (configDir) {
    entries.push(['TLDA_CONFIG_DIR', configDir])
  }
  if (processTitle) entries.push(['TLDA_DAEMON_PROCESS_TITLE', processTitle])
  for (const [key, value] of extraEnv) entries.push([key, String(value)])
  return entries
}

function daemonEnvironmentPlist({ configDir = null, envName = DAEMON_WORLD_NAME, processTitle = null, extraEnv = [], runtimeRoot = FLEET_DAEMON_MAIN_ROOT } = {}) {
  return renderEnvironmentPlist(daemonEnvironmentEntries({ configDir, envName, processTitle, extraEnv, runtimeRoot }))
}

function daemonPlistContent({ label = FLEET_DAEMON_LABEL, logFile = FLEET_DAEMON_LOGFILE, configDir = null, envName = DAEMON_WORLD_NAME, cliPath = null, processTitle = null, extraEnv = [], runtimeRoot = daemonRuntimeRootForEnv(envName) } = {}) {
  // Script, working directory and preload must all name the same tree, or the
  // daemon runs one environment's code under another environment's name.
  const daemonScript = runtimeRoot === FLEET_DAEMON_MAIN_ROOT ? FLEET_DAEMON_SCRIPT : join(runtimeRoot, 'bin', 'fleet-daemon.mjs')
  const command = `exec /opt/homebrew/bin/node --import tsx ${JSON.stringify(daemonScript)}`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${plistEscape(label)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/zsh</string>
        <string>-lc</string>
        <string>${plistEscape(command)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${plistEscape(runtimeRoot)}</string>
    <key>ProcessType</key>
    <string>Background</string>
    <key>EnvironmentVariables</key>
    <dict>
${daemonEnvironmentPlist({ configDir, envName, processTitle, extraEnv, runtimeRoot })}
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${plistEscape(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${plistEscape(logFile)}</string>
    <key>ThrottleInterval</key>
    <integer>5</integer>
</dict>
</plist>
`
}

async function writeDaemonPlist({ plist = FLEET_DAEMON_PLIST, label = FLEET_DAEMON_LABEL, logFile = FLEET_DAEMON_LOGFILE, configDir = null, envName = DAEMON_WORLD_NAME, cliPath = null, processTitle = null } = {}) {
  if (!existsSync(dirname(plist))) mkdirSync(dirname(plist), { recursive: true })
  if (!existsSync(dirname(logFile))) mkdirSync(dirname(logFile), { recursive: true })
  writeFileSync(plist, daemonPlistContent({ label, logFile, configDir, envName, cliPath, processTitle }))
  return plist
}

async function runLaunchctl(args, { ignoreFailure = false, allowManagedRemoval = false } = {}) {
  const verb = args[0]
  if (!allowManagedRemoval && (verb === 'bootout' || verb === 'unload' || verb === 'remove')) {
    throw new Error(`Refusing launchctl ${verb}: unloading a managed job can strand it outside the owner login session.`)
  }
  const { execFileSync } = await import('child_process')
  const invocation = launchctlCommand(args, { uid: process.getuid() })
  try {
    return execFileSync(invocation.command, invocation.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    if (ignoreFailure) return e.stdout?.toString?.() || ''
    const detail = e.stderr?.toString?.().trim()
    throw new Error(detail || e.message)
  }
}

function requireLaunchd() {
  if (process.platform !== 'darwin') {
    console.error('launchd is macOS-only.')
    process.exit(1)
  }
}

function printLaunchdLoadInstructions(label, plist, { log = console.error } = {}) {
  log(dim('  Loading or unloading a launchd job needs the owner login session:'))
  log(`      launchctl bootstrap ${daemonLaunchdDomain()} ${JSON.stringify(plist)}`)
  log(dim(`  Check it with: launchctl print ${daemonLaunchdTarget(label)}`))
}

function printSupervisedJobRefusal(verb, { label, restartCommand }) {
  console.error(red(`Refusing tlda ${verb}: ${label} is a KeepAlive launchd job.`))
  console.error(dim('  Change its declaration, then run `tlda config apply`; use restart for routine maintenance.'))
  console.error(dim(`  Restart: ${restartCommand}`))
}

// A bot's files, and nothing about a terminal. There is no per-bot launchd label
// any more — one bot manager supervises every bot on this machine — and no tmux
// session name, which is the string that made the old per-bot supervisor restart
// a healthy bot forever.
// Both of these live in shared/bot-declaration.mjs now, because wake resolves a
// bot's files from the declaration too and two encodings of where a bot's pidfile
// is would be the same defect this change removes.
function botServicePaths(name, { configName = null } = {}) {
  return declaredBotServicePaths(name, { configName })
}

function resolveBotScriptForCli(script) {
  return resolveBotScript(script, FLEET_DAEMON_MAIN_ROOT)
}

function configuredBots() {
  return getManagedBots()
}

function findBotUnits(name) {
  const units = managedBotUnits()
  if (!name) return units
  const matched = units.filter(unit => unit.bot.name === name)
  if (!matched.length) throw new Error(`No supervised bot named "${name}". Run \`tlda bot list\`.`)
  return matched
}

function botMachineId(bot) {
  return bot.machine_id || localMachineId()
}

// The declared `env:` arrives as one JSON argument. Malformed is an error rather
// than an empty object: silently launching a bot without the settings its config
// declares is the failure this whole path is being fixed for, and a second, quieter
// version of it is not an improvement.
function parseBotEnvFlag(raw) {
  if (!raw) return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`--bot-env must be a JSON object: ${e.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--bot-env must be a JSON object of NAME=value pairs')
  }
  return parsed
}

function botEnvironmentEntries(bot, paths) {
  const entries = [
    ['PATH', daemonPathEnv()],
    ['TLDA_BOT_NAME', bot.name],
    ['TLDA_BOT_PIDFILE', paths.pidFile],
    ['TLDA_BOT_HEARTBEAT', paths.heartbeatFile],
    ['TLDA_BOT_MACHINE_ID', botMachineId(bot)],
    // No TLDA_BOT_TMUX_SESSION — see agent-launch/harness/bot.mjs. No terminal name
    // appears anywhere on this path: the bot manager asks the pidfile the bot itself
    // wrote, so there is nothing left to reconstruct.
  ]
  if (existsSync(TLS_CA_PATH)) entries.push(['NODE_EXTRA_CA_CERTS', TLS_CA_PATH])
  if (bot.environment) entries.push(['TLDA_ENV', String(bot.environment)])
  for (const [key, value] of Object.entries(bot.env || {})) entries.push([key, String(value)])
  return entries
}

const BOT_MANAGER_LABEL = 'com.tlda.bot-manager'

function botManagerPaths() {
  return {
    label: BOT_MANAGER_LABEL,
    plist: labelPlistPath(BOT_MANAGER_LABEL),
    logFile: join(CONFIG_DIR, 'bot-manager.log'),
  }
}

function botManagerEnvironmentPlist() {
  const entries = [['PATH', daemonPathEnv()]]
  if (existsSync(TLS_CA_PATH)) entries.push(['NODE_EXTRA_CA_CERTS', TLS_CA_PATH])
  return entries
    .map(([key, value]) => `        <key>${plistEscape(key)}</key>\n        <string>${plistEscape(value)}</string>`)
    .join('\n')
}

// One job for every bot on this machine, in every environment. It carries no
// TLDA_ENV of its own: each bot's environment is declared in bots.yaml and reaches
// the bot through the launch this process performs.
function botManagerPlistContent(paths = botManagerPaths()) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${plistEscape(paths.label)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/zsh</string>
        <string>-fc</string>
        <string>${plistEscape('exec tlda bot manager')}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${plistEscape(FLEET_DAEMON_MAIN_ROOT)}</string>
    <key>ProcessType</key>
    <string>Background</string>
    <key>EnvironmentVariables</key>
    <dict>
${botManagerEnvironmentPlist()}
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${plistEscape(paths.logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${plistEscape(paths.logFile)}</string>
    <key>ThrottleInterval</key>
    <integer>5</integer>
</dict>
</plist>
`
}

function launchAgentsDir() {
  return join(homedir(), 'Library', 'LaunchAgents')
}

function labelPlistPath(label) {
  return join(launchAgentsDir(), `${label}.plist`)
}

function daemonConfigSuffix(configName) {
  return configName === 'default' ? '' : `.${String(configName).replace(/[^a-zA-Z0-9._-]+/g, '-')}`
}

function daemonJobForEnvName(envName, daemonConfig = null, runtimeRoot) {
  const suffix = daemonConfigSuffix(envName)
  const label = `com.tlda.fleet-daemon${suffix}`
  const logFile = join(CONFIG_DIR, `fleet-daemon${suffix}.log`)
  const plist = labelPlistPath(label)
  // Declared operator env rides the generated content: values come from this
  // process's own environment, so the same config plus the same environment
  // renders the same plist. Undeclared extras already on disk are dropped by
  // construction — the generator owns the whole file.
  const generated = daemonEnvironmentEntries({ envName })
  const { entries: extraEnv } = resolveLaunchdEnv(declaredLaunchdEnvNames(daemonConfig), {
    env: process.env,
    reserved: generated.map(([key]) => key),
  })
  return {
    kind: 'daemon',
    name: envName,
    label,
    plist,
    content: daemonPlistContent({ label, logFile, envName, extraEnv, runtimeRoot }),
  }
}

function botManagerJob() {
  const paths = botManagerPaths()
  return {
    kind: 'bot-manager',
    name: 'bot-manager',
    label: paths.label,
    plist: paths.plist,
    content: botManagerPlistContent(paths),
  }
}

// Every bot the declaration puts in an environment this machine's daemon config
// knows about. The bot manager supervises exactly this list, and `tlda bot status`
// reports exactly this list, so the two cannot disagree.
function managedBotUnits() {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
  const envNames = Object.keys(daemonConfig.environments?.values || {})
  const botsByName = new Map(configuredBots().map(bot => [bot.name, bot]))
  const units = []
  for (const [envName, botNames] of Object.entries(getManagedBotEnvironments()).sort(([a], [b]) => a.localeCompare(b))) {
    if (!envNames.includes(envName)) throw new Error(`bots.yaml names unknown environment "${envName}"`)
    for (const botName of botNames) {
      const bot = botsByName.get(botName)
      if (!bot) throw new Error(`bots.yaml environment ${envName} references unknown bot "${botName}"`)
      units.push({
        bot: { ...bot, environment: envName },
        envName,
        label: `${botName}:${envName}`,
        paths: botServicePaths(botName, { configName: envName }),
      })
    }
  }
  return units
}

function serverLaunchdLabel() {
  return 'com.tlda.server'
}

function serverPlistPath() {
  return labelPlistPath(serverLaunchdLabel())
}

function serverScriptPath() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'unified-server.mjs')
}

function nodePathForLaunchd() {
  try {
    return execFileSync('which', ['node'], { stdio: 'pipe', encoding: 'utf8' }).trim()
  } catch {
    return '/opt/homebrew/bin/node'
  }
}

function serverPlistContent({ nodePath = nodePathForLaunchd(), port = getPort(), logFile = LOGFILE } = {}) {
  const tokenEnvLines = []
  const tokenRw = getRwToken()
  const tokenRead = getReadToken()
  if (tokenRw) tokenEnvLines.push(`        <key>TLDA_TOKEN_RW</key>\n        <string>${plistEscape(tokenRw)}</string>`)
  if (tokenRead) tokenEnvLines.push(`        <key>TLDA_TOKEN_READ</key>\n        <string>${plistEscape(tokenRead)}</string>`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${serverLaunchdLabel()}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${plistEscape(nodePath)}</string>
        <string>--import</string>
        <string>tsx</string>
        <string>${plistEscape(serverScriptPath())}</string>
        <string>--i-am-tlda-cli</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PORT</key>
        <string>${plistEscape(port)}</string>
        <key>PATH</key>
        <string>${plistEscape(`${dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin`)}</string>
${tokenEnvLines.join('\n')}
${hasTls ? `        <key>NODE_EXTRA_CA_CERTS</key>\n        <string>${plistEscape(TLS_CA_PATH)}</string>` : ''}
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${plistEscape(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${plistEscape(logFile)}</string>
    <key>ThrottleInterval</key>
    <integer>5</integer>
</dict>
</plist>
`
}

function serverJobIfInstalled() {
  const plist = serverPlistPath()
  if (!existsSync(plist)) return null
  return {
    kind: 'server',
    name: 'server',
    label: serverLaunchdLabel(),
    plist,
    content: serverPlistContent(),
  }
}

function desiredLaunchdJobs() {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
  const envNames = fleetDaemonEnvironmentNames(daemonConfig.environments?.values)
  const jobs = envNames.map(name => daemonJobForEnvName(name, daemonConfig))
  if (managedBotUnits().length) jobs.push(botManagerJob())
  const serverJob = serverJobIfInstalled()
  if (serverJob) jobs.push(serverJob)
  return jobs
}

// `com.tlda.bot.` stays here with no job left that writes it: the per-bot plists
// this machine already carries are managed, so an apply plans them for removal.
function isManagedLaunchdLabel(label) {
  return label === 'com.tlda.fleet-daemon' ||
    label.startsWith('com.tlda.fleet-daemon.') ||
    label.startsWith('com.tlda.bot.') ||
    label === BOT_MANAGER_LABEL ||
    label === serverLaunchdLabel()
}

async function existingManagedLaunchdJobs() {
  const dir = launchAgentsDir()
  const desiredJobs = desiredLaunchdJobs()
  const onDisk = existsSync(dir) ? readdirSync(dir)
    .filter(file => file.endsWith('.plist')).map(file => {
      const label = file.slice(0, -'.plist'.length)
      if (!isManagedLaunchdLabel(label)) return null
      const plist = join(dir, file)
      return { label, plist, content: readFileSync(plist, 'utf8') }
    }).filter(Boolean) : []
  const byLabel = new Map(onDisk.map(job => [job.label, job]))
  for (const desired of desiredJobs) {
    if (!byLabel.has(desired.label)) byLabel.set(desired.label, { label: desired.label, plist: desired.plist, content: null })
  }
  const desiredByLabel = new Map(desiredJobs.map(job => [job.label, job]))
  return [...byLabel.values()].map(job => {
    const loadedDefinition = readLoadedLaunchdJob(job.label)
    const desired = desiredByLabel.get(job.label)
    return {
      ...job,
      loaded: loadedDefinition !== null,
      loadedDefinitionMatches: loadedDefinition === null || !desired
        ? null
        : launchdDefinitionMatches(desired.content, loadedDefinition),
    }
  })
}

function readLoadedLaunchdJob(label) {
  try {
    const invocation = launchctlCommand(['print', daemonLaunchdTarget(label)], { uid: process.getuid() })
    return execFileSync(invocation.command, invocation.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return null
  }
}

function isLaunchdJobLoaded(label) {
  return readLoadedLaunchdJob(label) !== null
}

function decodePlistString(value) {
  return String(value)
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

function launchdDefinitionMatches(plist, printed) {
  const argumentArray = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1]
  const expectedArguments = argumentArray
    ? [...argumentArray.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => decodePlistString(match[1]))
    : null
  const expectedWorkingDirectory = plist.match(/<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/)?.[1]
  const environmentDict = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1]
  const expectedEnvironment = environmentDict
    ? new Map([...environmentDict.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)]
      .map(match => [decodePlistString(match[1]), decodePlistString(match[2])]))
    : null
  const loadedArguments = printed.match(/(?:^|\n)\s*arguments = \{\n([\s\S]*?)\n\s*\}/)?.[1]
    ?.split('\n').map(line => line.trim()).filter(Boolean)
  const loadedWorkingDirectory = printed.match(/(?:^|\n)\s*working directory = (.+)/)?.[1]?.trim()
  const loadedEnvironmentBlock = printed.match(/(?:^|\n)\s*environment = \{\n([\s\S]*?)\n\s*\}/)?.[1]
  const loadedEnvironment = loadedEnvironmentBlock
    ? new Map(loadedEnvironmentBlock.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
      const separator = line.indexOf(' => ')
      return separator < 0 ? [line, null] : [line.slice(0, separator), line.slice(separator + 4)]
    }))
    : null
  if (!expectedArguments || !expectedWorkingDirectory || !expectedEnvironment || !loadedArguments || !loadedWorkingDirectory || !loadedEnvironment) return null
  return expectedArguments.length === loadedArguments.length &&
    expectedArguments.every((argument, index) => argument === loadedArguments[index]) &&
    decodePlistString(expectedWorkingDirectory) === loadedWorkingDirectory &&
    [...expectedEnvironment].every(([key, value]) => loadedEnvironment.get(key) === value)
}

function writeLaunchdJob(job) {
  if (!existsSync(dirname(job.plist))) mkdirSync(dirname(job.plist), { recursive: true })
  const logPath = job.content.match(/<key>StandardOutPath<\/key>\s*<string>([^<]+)/)?.[1]
  if (logPath && !existsSync(dirname(logPath))) mkdirSync(dirname(logPath), { recursive: true })
  const pending = `${job.plist}.pending-${process.pid}`
  writeFileSync(pending, job.content)
  try {
    execFileSync('/usr/bin/plutil', ['-lint', pending], { stdio: ['ignore', 'pipe', 'pipe'] })
    renameSync(pending, job.plist)
  } catch (error) {
    if (existsSync(pending)) unlinkSync(pending)
    const detail = error?.stderr?.toString?.().trim() || error?.message || String(error)
    throw new Error(`invalid launchd plist for ${job.label}: ${detail}`)
  }
}

function launchdApplySupervisor({ rejectAlreadyLoaded = false, onBootstrapped = () => {} } = {}) {
  const logOffsets = new Map()
  const bootoutIfLoaded = async targetJob => {
    const target = daemonLaunchdTarget(targetJob.label)
    const previousPid = parseLaunchdPid(readLoadedLaunchdJob(targetJob.label))
    try {
      await runLaunchctl(['bootout', target], { allowManagedRemoval: true })
    } catch (e) {
      const text = e?.message || String(e)
      if (!/No such process|Could not find service/i.test(text)) throw e
    }
    await waitForLaunchdRemoval({
      target, previousPid, isPidAlive: pidIsAlive,
      readState: async () => {
        try { return parseLaunchdJobState(await runLaunchctl(['print', target])) }
        catch (error) {
          if (/No such process|Could not find service/i.test(error.message)) return {loaded: false}
          throw error
        }
      },
    })
    console.log(`Removed ${target}; previous pid ${previousPid || 'absent'} has exited.`)
  }
  const bootstrapAndKickstart = async targetJob => {
    const logFile = plistValue(targetJob.content, 'StandardOutPath')
    logOffsets.set(targetJob.label, logFile && existsSync(logFile) ? statSync(logFile).size : 0)
    await bootstrapLaunchdJob({
      plist: targetJob.plist,
      label: targetJob.label,
      domain: daemonLaunchdDomain(),
      runLaunchctl,
      log: message => console.error(message),
      rejectAlreadyLoaded,
      onBootstrapped: () => onBootstrapped(targetJob),
    })
  }
  return {
    bootout: bootoutIfLoaded,
    bootstrap: bootstrapAndKickstart,
    verify: targetJob => verifyAppliedLaunchdJob(targetJob, logOffsets.get(targetJob.label)),
  }
}

async function applyLaunchdOperation(job, operation) {
  try {
    return await transitionLaunchdJob(job, operation, {
      install: async targetJob => writeLaunchdJob(targetJob),
      remove: async targetJob => {
        if (existsSync(targetJob.plist)) unlinkSync(targetJob.plist)
      },
      ...launchdApplySupervisor(),
      beforeRollback: previous => restoreDaemonRuntimeDeclaration(job, previous),
    })
  } catch (e) {
    return { ok: false, error: e?.message || String(e) }
  }
}

function restoreDaemonRuntimeDeclaration(job, previous) {
  if (!previous || !job.label.startsWith('com.tlda.fleet-daemon')) return
  const oldRoot = plistValue(previous.content, 'WorkingDirectory')
  const proposedRoot = plistValue(job.content, 'WorkingDirectory')
  if (!oldRoot || oldRoot === proposedRoot) return
  const file = defaultDaemonConfigPath(CONFIG_DIR)
  const envName = job.name || (job.label === 'com.tlda.fleet-daemon' ? 'default' : job.label.slice('com.tlda.fleet-daemon.'.length))
  writeFileSync(file, restoredDaemonRuntimeText(readFileSync(file, 'utf8'), {envName, proposedRoot, oldRoot}))
  console.error(`Restored ${envName} runtimeRoot to ${oldRoot} before restarting the previous daemon.`)
}

function readApplyLogSince(file, offset = 0) {
  if (!file || !existsSync(file)) return ''
  const size = statSync(file).size
  const start = size < offset ? 0 : offset
  const buffer = Buffer.alloc(size - start)
  const fd = openSync(file, 'r')
  try { return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start)).toString('utf8') }
  finally { closeSync(fd) }
}

async function verifyAppliedLaunchdJob(job, logOffset = 0) {
  const daemon = job.label.startsWith('com.tlda.fleet-daemon')
  const expectedRoot = plistValue(job.content, 'WorkingDirectory')
  const script = expectedRoot && join(expectedRoot, 'bin', 'fleet-daemon.mjs')
  const root = expectedRoot && realpathSync(expectedRoot)
  const deadline = Date.now() + DEFAULT_SUPERVISED_START_TIMEOUT_MS
  let last = 'not observed'
  do {
    const printed = readLoadedLaunchdJob(job.label)
    const runtime = parseLaunchdJobState(printed)
    let command = '', cwd = null
    const alive = runtime.pid != null && pidIsAlive(runtime.pid)
    if (daemon && alive) {
      try {
        command = execFileSync('ps', ['-p', String(runtime.pid), '-o', 'command='], {encoding: 'utf8'}).trim()
        cwd = execFileSync('lsof', ['-a', '-p', String(runtime.pid), '-d', 'cwd', '-Fn'], {encoding: 'utf8'}).split('\n').find(line => line.startsWith('n'))?.slice(1)
      } catch (error) { last = error.message }
    }
    const state = appliedJobState({printed, definitionMatches: launchdDefinitionMatches(job.content, printed || ''), alive,
      daemon, command, cwd, root, script, logText: daemon ? readApplyLogSince(plistValue(job.content, 'StandardOutPath'), logOffset) : ''})
    if (state.ready) {
      console.log(`Verified ${job.label}: pid ${state.pid}${daemon ? `, command ${script}, cwd ${cwd}, daemon welcome, ${state.projects} projects` : ''}`)
      return
    }
    last = state.reason || last
    await new Promise(resolve => setTimeout(resolve, 500))
  } while (Date.now() < deadline)
  throw new Error(`${job.label}: verification failed after ${DEFAULT_SUPERVISED_START_TIMEOUT_MS}ms: ${last}`)
}

async function requireOwnerLaunchdConfigurationContext() {
  const managerName = await runLaunchctl(['managername'])
  assertOwnerCapableLaunchdManager(managerName)
}

function printApplyGroup(title, jobs) {
  console.log(`${title}: ${jobs.length}`)
  for (const job of jobs) {
    console.log(`  ${job.label}`)
    console.log(dim(`    ${job.plist}`))
  }
}

// Completion means every declared job in the apply scope is actually up, not
// just that its plist matches and launchctl accepted a transition. Re-read
// each job's service state and carry the observed state inline when one is
// not running; never direct the operator to go look elsewhere for it. The pid
// launchctl reports must also be live (the liveBotPid probe): a parsed number
// alone can name a process that already exited.
function pidIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

function verifyDeclaredLaunchdJobsRunning(jobs) {
  const notRunning = []
  for (const job of jobs) {
    const runtime = parseLaunchdJobState(readLoadedLaunchdJob(job.label))
    if (!runtime.loaded) {
      notRunning.push(job)
      console.error(red(`${job.label}: not loaded (launchctl print found no service ${daemonLaunchdTarget(job.label)})`))
    } else if (runtime.running && pidIsAlive(runtime.pid)) {
      console.log(green(`Running ${job.label} (pid ${runtime.pid})`))
    } else {
      notRunning.push(job)
      const detail = runtime.pid == null
        ? 'no pid reported by launchctl print'
        : runtime.state !== 'running'
          ? `pid ${runtime.pid} reported`
          : `pid ${runtime.pid} is not alive`
      console.error(red(`${job.label}: loaded but not running (state = ${runtime.state || 'unknown'}; ${detail})`))
    }
  }
  return notRunning
}

async function applyStagedDaemon(file, only, admitAir) {
  const { planStagedDaemon, readStagedDaemonFile, stagedDaemonFileSteps } = await import('./lib/config-apply-staged-daemon.mjs')
  if (!file) throw new Error('--from requires a staged daemon.yaml path')
  const envName = getActiveEnvName()
  const labelFor = name => 'com.tlda.fleet-daemon' + daemonConfigSuffix(name)
  const label = labelFor(envName)
  if (only !== label) throw new Error('Staged daemon preview requires the exact daemon label --only ' + label)
  const daemonFile = defaultDaemonConfigPath(CONFIG_DIR)
  const plistFile = labelPlistPath(label)
  const current = readStagedDaemonFile(daemonFile)
  const installed = readStagedDaemonFile(plistFile)
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  if (hasFlag('expect-daemon') || hasFlag('expect-plist')) {
    if (hash(current.bytes) !== getFlag('expect-daemon') || hash(installed.bytes) !== getFlag('expect-plist')) {
      throw new Error('Staged preview requires both installed hashes to match --expect-daemon and --expect-plist')
    }
  }
  const plan = planStagedDaemon({
    daemonFile, plistFile, envName, label, current, installed,
    staged: readStagedDaemonFile(file),
    renderPlist: (config, runtimeRoot) => {
      const names = fleetDaemonEnvironmentNames(config.environments.values).filter(name => labelFor(name) === label)
      if (names.length !== 1) throw new Error('Ambiguous daemon label in the current declaration: ' + label)
      const { missing } = resolveLaunchdEnv(declaredLaunchdEnvNames(config), { env: process.env })
      if (admitAir && missing.length) throw new Error(formatMissingLaunchdEnvWarning(missing))
      for (const name of missing) console.error(red(formatMissingLaunchdEnvWarning([name])))
      return daemonJobForEnvName(envName, config, runtimeRoot).content
    },
  })
  if (admitAir) {
    if (daemonLaunchdDomain() !== 'gui/501') throw new Error('Air apply requires the owner gui/501 launchd domain')
    const { validateAirStagedPlan, transitionStagedAirDaemon } = await import('./lib/air-staged-daemon.mjs')
    validateAirStagedPlan(plan, getFlag('expect-daemon'), getFlag('expect-plist'))
    const plist = plan.files[1]
    const previous = { label, plist: plist.path, content: plist.before.bytes.toString('utf8') }
    const next = { ...previous, content: plist.after.bytes.toString('utf8') }
    if (!statSync(join(plan.plannedRoot, 'bin/fleet-daemon.mjs')).isFile()) throw new Error('Missing staged Air daemon entry')
    execFileSync('/usr/bin/plutil', ['-lint', '-'], {input: plist.after.bytes, stdio: ['pipe', 'pipe', 'pipe']})
    let registeredCurrent = false
    // Registration belongs to this apply only after its bootstrap succeeds;
    // launchd may assign the PID later or replace it through KeepAlive.
    const ops = launchdApplySupervisor({
      rejectAlreadyLoaded: true,
      onBootstrapped(job) {
        if (job === next) registeredCurrent = true
      },
    })
    const previousSupervised = () => {
      const printed = readLoadedLaunchdJob(label)
      const state = parseLaunchdJobState(printed)
      return state.running && pidIsAlive(state.pid) && launchdDefinitionMatches(previous.content, printed) === true
    }
    const startUnloaded = async job => {
      try {
        await runLaunchctl(['print', daemonLaunchdTarget(label)])
        throw new Error('Air service already loaded during staged transition')
      } catch (error) {
        if (!/No such process|Could not find service/i.test(error.message)) throw error
      }
      await ops.bootstrap(job)
    }
    await transitionStagedAirDaemon(plan, {
      admit: admitAir,
      checkPrevious() {
        if (!previousSupervised()) throw new Error('Previous supervised Air job does not match its installed plist')
      },
      stop: () => ops.bootout(previous),
      startCurrent: () => startUnloaded(next),
      verifyCurrent: () => ops.verify(next),
      async stopCurrent() {
        // Distinguish an absent job from a failed supervisor observation.
        try {
          const printed = await runLaunchctl(['print', daemonLaunchdTarget(label)])
          if (launchdDefinitionMatches(next.content, printed) !== true) throw new Error('Loaded job changed during activation')
          if (!registeredCurrent) {
            throw new Error(`Loaded Air job was not registered by this invocation; preserved (pid ${parseLaunchdPid(printed)}, observed ${new Date().toISOString()})`)
          }
        } catch (error) {
          if (/No such process|Could not find service/i.test(error.message)) return
          throw error
        }
        await ops.bootout(next)
      },
      startPrevious: () => startUnloaded(previous),
      async verifyPrevious() {
        const deadline = Date.now() + DEFAULT_SUPERVISED_START_TIMEOUT_MS
        do {
          if (previousSupervised()) return
          await new Promise(resolve => setTimeout(resolve, 500))
        } while (Date.now() < deadline)
        throw new Error('Previous supervised job did not restart with its prior definition')
      },
    })
    return
  }
  const forward = stagedDaemonFileSteps(plan.files, plan.files.map(row => readStagedDaemonFile(row.path)))
  const rollback = stagedDaemonFileSteps(plan.files, plan.files.map(row => row.after), { rollbackAfter: forward.length })
  console.log('Dry run for ' + label + ' (file plan only). Staged activation requires reviewed deployment provisioning.')
  console.log('Current declaration: ' + (plan.currentRoot || '(undeclared)'))
  console.log('Installed WorkingDirectory: ' + plan.installedRoot)
  console.log('Planned WorkingDirectory: ' + plan.plannedRoot)
  if (!forward.length) console.log('Both files already match the plan.')
  for (const file of forward) console.log('Planned SHA-256 ' + hash(file.bytes) + '  ' + file.path)
  for (const file of rollback) console.log('Rollback SHA-256 ' + hash(file.bytes) + '  ' + file.path)
}

async function cmdConfigApply() {
  const dryRun = hasFlag('dry-run')
  const only = getFlag('only')
  if (getFlagAll('only').includes('air-daemon-authority') || args.includes('--only=air-daemon-authority')) {
    const { applyAirDaemonAuthority } = await import('./lib/air-daemon-authority.mjs')
    console.log(await applyAirDaemonAuthority(args.slice(2)))
    return
  }
  if (!dryRun && only === 'com.tlda.fleet-daemon.testing' && hasFlag('from') && getMachineId() === 'air') {
    const fields = ['--only', '--from', '--expect-daemon', '--expect-plist']
    const options = args.slice(2)
    if (options.length !== 8 || fields.some(field => options.filter(arg => arg === field).length !== 1)
        || options.some((arg, i) => i % 2 === 0 ? !fields.includes(arg) : !arg || arg.startsWith('--'))
        || !['expect-daemon', 'expect-plist'].every(key => /^[0-9a-f]{64}$/.test(getFlag(key)))) {
      throw new Error('Air staged apply requires only its exact label, --from and both SHA-256 preimages')
    }
    const { inspectAirDaemonAuthority } = await import('./lib/air-daemon-authority.mjs')
    const admit = () => inspectAirDaemonAuthority(getActiveEnvName())
    console.log(await admit())
    return applyStagedDaemon(getFlag('from'), only, admit)
  }
  // A Fly reader apply checks the guard after resolving its actual deployment.
  if (!dryRun && only !== 'fly-readers') await requireTeachingOperation('config-apply', cliTeachingOverride())
  if (only !== 'imac-role' && only !== 'fly-readers') {
    if (args.some(value => /^--(?:from|expect-daemon|expect-plist)=/.test(value))) throw new Error('Use --from <staged daemon.yaml>')
    if (hasFlag('from') || hasFlag('expect-daemon') || hasFlag('expect-plist')) {
      if (!dryRun) throw new Error('Staged daemon apply is preview-only pending reviewed deployment provisioning')
      if (['--from', '--only', '--expect-daemon', '--expect-plist'].some(flag => args.filter(value => value === flag).length > 1)) {
        throw new Error('Specify a single staged file and daemon label, with each expected hash at most once')
      }
      return applyStagedDaemon(getFlag('from'), only)
    }
  }
  const applyLog = beginConfigApplyLog(CONFIG_DIR)
  if (!only || only === 'mcp') {
    const plan = planMcpConfigApply({ envName: getActiveEnvName(), agentConfigDir: readDaemonConfigForCwd(process.cwd()).agentConfigDir })
    applyMcpConfigPlan(plan, { dryRun })
    if (only === 'mcp') return
  }
  if (getFlag('only') === 'imac-role') {
    const { applyMacRoleConfig } = await import('./lib/config-apply-mac-role.mjs')
    const role = getFlag('role-root') || join(homedir(), 'apps/tlda')
    if (!role.startsWith('/')) throw new Error('--role-root must name an explicit absolute installed role directory')
    await applyMacRoleConfig({ role, envName: getActiveEnvName(), file: getFlag('from'), dryRun: hasFlag('dry-run'), applyLog, teaching: cliTeachingOverride(), authorizeAccount: getFlag('authorize-cloud-account') ?? undefined,
      publicationBaseline: getFlag('publication-baseline'), expectedPublicationBaseline: getFlag('expect-publication-baseline') })
    return
  }
  if (only === 'fly-readers') {
    const { applyFlyReaderConfig } = await import('./lib/config-apply-fly-readers.mjs')
    await applyFlyReaderConfig({ file: getFlag('from'), expectedServer: getFlag('expect-server'),
      expectedDaemon: getFlag('expect-daemon'), dryRun, applyLog, teaching: cliTeachingOverride() })
    return
  }
  requireLaunchd()
  const desired = desiredLaunchdJobs()
  // Declared-but-missing vars warn visibly (one line each, names only) and the
  // apply continues: the plist simply omits them, so a half-configured
  // operator shell cannot wedge every job. Warns on dry runs too — that is
  // when the operator is checking what an apply would do.
  {
    const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
    const { missing } = resolveLaunchdEnv(declaredLaunchdEnvNames(daemonConfig), { env: process.env })
    for (const name of missing) console.error(red(formatMissingLaunchdEnvWarning([name])))
  }
  const existing = await existingManagedLaunchdJobs()
  const plan = planLaunchdApply({ desiredJobs: desired, existingJobs: existing })

  // --only <label-substring> narrows the apply to the jobs whose label matches,
  // so a supervision change can be staged on one job and observed before the
  // rest move. Without it this command is all-or-nothing across every managed
  // job, which is not something you want to be true the first time a plist's
  // launch model changes.
  if (only) {
    const match = label => label.includes(only)
    let kept = 0
    for (const group of ['add', 'update', 'remove', 'unchanged']) {
      const before = plan[group].length
      plan[group] = plan[group].filter(job => match(job.label))
      kept += plan[group].length
      const dropped = before - plan[group].length
      if (dropped) console.log(dim(`Filtered out ${dropped} ${group} job(s) not matching --only ${only}`))
    }
    if (!kept) {
      console.error(red(`--only ${only} matched no managed launchd job.`))
      process.exit(1)
    }
  }

  if (dryRun) console.log(yellow('Dry run: installed plists unchanged; no launchctl commands run.'))
  console.log(`Declaration: ${CONFIG_DIR}`)
  console.log(`LaunchAgents: ${launchAgentsDir()}`)
  printApplyGroup('Add', plan.add)
  printApplyGroup('Update', plan.update)
  printApplyGroup('Remove', plan.remove)
  printApplyGroup('Unchanged', plan.unchanged)

  for (const job of [...plan.add, ...plan.update, ...plan.unchanged]) {
    const rendered = join(applyLog.directory, `${applyLog.id}-${job.label}.plist`)
    writeFileSync(rendered, job.content, {mode: 0o600, flag: 'wx'})
    console.log(`Rendered ${job.label}: ${rendered}`)
    if (job.kind === 'daemon') console.log(`Desired runtime: ${plistValue(job.content, 'WorkingDirectory')}`)
  }

  if (dryRun) return

  if (!(plan.add.length || plan.update.length || plan.remove.length)) {
    const notRunning = verifyDeclaredLaunchdJobsRunning(plan.unchanged)
    if (notRunning.length) {
      console.error(red(`tlda config apply incomplete: ${notRunning.length} declared job(s) not running.`))
      process.exit(1)
    }
    console.log(green('tlda config apply complete.'))
    return
  }

  try {
    await requireOwnerLaunchdConfigurationContext()
  } catch (error) {
    console.error(red(error?.message || String(error)))
    process.exit(1)
  }

  const failures = []
  const runGroup = async (jobs, op, doneVerb) => {
    for (const job of jobs) {
      const result = await applyLaunchdOperation(job, op)
      if (!result.ok) failures.push({ job, op, error: result.error })
      else console.log(green(`${doneVerb} ${job.label}`))
    }
  }
  await runGroup(plan.add, 'add', 'Added')
  await runGroup(plan.update, 'update', 'Updated')
  await runGroup(plan.remove, 'remove', 'Removed')

  if (failures.length) {
    for (const failure of failures) console.error(red(`${failure.op} ${failure.job.label}: ${failure.error}`))
    process.exit(1)
  }

  for (const job of plan.unchanged) {
    console.log(dim(`Unchanged ${job.label}`))
  }

  const notRunning = verifyDeclaredLaunchdJobsRunning([...plan.add, ...plan.update, ...plan.unchanged])
  if (notRunning.length) {
    console.error(red(`tlda config apply incomplete: ${notRunning.length} declared job(s) not running.`))
    process.exit(1)
  }

  console.log(green('tlda config apply complete.'))
}

function printBotPlan(unit) {
  console.log(`${unit.label}`)
  console.log(dim(`  Script: ${resolveBotScriptForCli(unit.bot.script)}`))
  console.log(dim(`  Machine: ${botMachineId(unit.bot)}`))
  console.log(dim(`  Log: ${unit.paths.logFile}`))
}

// The bot manager. One launchd job supervises every bot the declaration puts in
// an environment, and it asks one question per bot: does the pidfile that bot
// wrote itself hold a live pid? That is the same test packages/bot/index.mjs uses
// to refuse to start twice, so the manager and the bot agree by construction.
//
// What this replaces: twelve per-bot jobs, each of which relaunched `tlda agent
// mint || tlda agent wake` and then looked for a tmux session named
// `fleet-bot-<bot>_<env>`. A mint names the session after the agent, not after the
// supervisor's configuration, so on testing that name never existed; the check
// exited 1, KeepAlive relaunched the job, and it went around forever while the bot
// was healthy. There is no terminal name on this path to be wrong about now.
const BOT_SUPERVISION_POLL_MS = parseInt(process.env.TLDA_BOT_SUPERVISION_POLL_MS, 10) || 5000

function liveBotPid(paths) {
  if (!existsSync(paths.pidFile)) return 0
  const pid = Number(readFileSync(paths.pidFile, 'utf8').trim())
  if (!Number.isInteger(pid) || pid <= 0) return 0
  try {
    process.kill(pid, 0)
    return pid
  } catch (error) {
    if (error?.code === 'ESRCH') return 0
    if (error?.code === 'EPERM') return pid
    throw error
  }
}

// A live pid is not a healthy bot. dev:testing proved it: alive, 0% CPU, no
// heartbeat for 14h, while the loop below asked nothing past the pidfile and
// left it alone. So a live pid earns a second question — when did this bot
// last beat? — answered by heartbeat-file mtime, which every beating bot
// updates and which needs no knowledge of the file's format.
//
// Three deliberate non-restarts. A missing heartbeat file is not staleness:
// some declared bots have no heartbeat instrument, and a bot that never beat
// cannot be told from one that only just started. A freshly written pidfile
// is the just-started grace — bots rewrite it on every start, and the stale
// file a wedged predecessor left behind must not kill its replacement before
// its first beat. And CPU is not consulted at all: a healthy idle bot reads
// 0% between probes, and a spinning wedged one reads high.
const BOT_HEARTBEAT_STALE_MS = parseInt(process.env.TLDA_BOT_HEARTBEAT_STALE_MS, 10) || 15 * 60 * 1000

function fileAgeMs(pathname) {
  try {
    return Date.now() - statSync(pathname).mtimeMs
  } catch {
    return null
  }
}

// label -> { attempts, notBeforeMs }. Consecutive heartbeat restarts the
// heartbeat does not answer back off instead of looping: the Nth restart
// waits 2^(N-2) stale windows (15m, 30m, 1h at the default), capped at 8
// windows. A fresh beat clears the entry. In-memory like the code state: a
// manager restart forgets the count, which only costs one prompt restart.
const botHeartbeatState = new Map()

// The stale-heartbeat door out of a live pid. Stops the bot and does nothing
// else, exactly like the code-change door above: the next pass takes the
// ordinary start path. A repeat stop says restart N on its log line, which is
// the manager's visible side of the failure; Todd's bot-watch keeps flagging
// the quiet heartbeat itself, so the fleet-visible alert needs nothing new.
function stopBotIfHeartbeatStale(unit, pid) {
  const heartbeatAgeMs = fileAgeMs(unit.paths.heartbeatFile)
  if (heartbeatAgeMs === null || heartbeatAgeMs <= BOT_HEARTBEAT_STALE_MS) {
    if (heartbeatAgeMs !== null) botHeartbeatState.delete(unit.label)
    return
  }
  const pidAgeMs = fileAgeMs(unit.paths.pidFile)
  if (pidAgeMs !== null && pidAgeMs < BOT_HEARTBEAT_STALE_MS) return
  const state = botHeartbeatState.get(unit.label) || { attempts: 0, notBeforeMs: 0 }
  if (Date.now() < state.notBeforeMs) return
  state.attempts += 1
  state.notBeforeMs = Date.now() + Math.min(2 ** (state.attempts - 1), 8) * BOT_HEARTBEAT_STALE_MS
  botHeartbeatState.set(unit.label, state)
  if (state.attempts === 1) {
    botManagerLog(`${unit.label}: heartbeat stale ${Math.round(heartbeatAgeMs / 1000)}s — stopping pid ${pid}; the next pass starts it`)
  } else {
    botManagerLog(`${unit.label}: heartbeat still stale (restart ${state.attempts}) — stopping pid ${pid}; backing off, next restart no earlier than ${new Date(state.notBeforeMs).toISOString()}`)
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (error?.code !== 'ESRCH') botManagerLog(`${unit.label}: could not stop pid ${pid}: ${error.message}`)
  }
}

function botManagerLog(message) {
  console.log(`${new Date().toISOString()} bot-manager: ${message}`)
}

// A bot's code is the tree its declared script lives in, minus `node_modules`
// and `.git`. The bot manager restarts a supervised bot when its code changes.
//
// Why the tree and not the entry file's mtime: a bot is more than one file, and
// an entry-mtime check silently misses a change to a module the bot imports from
// its own repo — which is the class of change most likely to be made and least
// likely to be noticed.
//
// Why `node_modules` is excluded, and what that costs: `@tlda/bot` is a symlink
// inside `node_modules` pointing into this repository, so a tree walk that
// followed it would restart every bot on the box on every commit here. The
// exclusion is what makes the boundary fall out instead of needing a special
// case. The price is real and is stated rather than hidden: **a change to
// `@tlda/bot` does not restart bots.** The alternative is worse.
//
// Mtime and size rather than content hashing. The question is only "is this the
// tree I started", not "what changed", and this walks a bot repo in a few ms.
function botCodeFingerprint(unit) {
  const root = dirname(resolveBotScriptForCli(unit.bot.script))
  const parts = []
  const walk = dir => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = join(dir, entry.name)
      // Never follow a symlink: `isDirectory()` is false for one, so a link into
      // another tree contributes its own entry and nothing beneath it.
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        try {
          const st = statSync(full)
          parts.push(`${full}:${st.mtimeMs}:${st.size}`)
        } catch { /* vanished mid-walk; the next pass sees the settled tree */ }
      }
    }
  }
  walk(root)
  return `${parts.length}|${createHash('sha1').update(parts.join('\n')).digest('hex')}`
}

// label -> { running, pending }
const botCodeState = new Map()

function rememberBotCode(unit) {
  botCodeState.set(unit.label, { running: botCodeFingerprint(unit), pending: null })
}

// True once, when the tree has changed AND has held still for a full pass.
//
// The settle is not optional. Working copies here are edited in place, not only
// pushed to: `npm install` in a bot's directory rewrites many files over several
// seconds, and a change observed mid-write would restart the bot repeatedly while
// the write continued — the relaunch storm this supervision model exists to end,
// arriving through a new door.
//
// A bot seen for the first time records its tree and does NOT restart. Otherwise
// every manager start would bounce every healthy bot on the box.
function botCodeChanged(unit) {
  const current = botCodeFingerprint(unit)
  const prior = botCodeState.get(unit.label)
  if (!prior) {
    botCodeState.set(unit.label, { running: current, pending: null })
    return false
  }
  if (current === prior.running) {
    prior.pending = null
    return false
  }
  if (prior.pending !== current) {
    prior.pending = current
    return false
  }
  prior.running = current
  prior.pending = null
  return true
}

function runBotCliCommand(args, unit) {
  const env = { ...process.env, ...Object.fromEntries(botEnvironmentEntries(unit.bot, unit.paths)) }
  const logFd = openSync(unit.paths.logFile, 'a')
  return new Promise(resolve => {
    let settled = false
    const finish = code => {
      if (settled) return
      settled = true
      closeSync(logFd)
      resolve(code)
    }
    const child = cpSpawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
      cwd: FLEET_DAEMON_MAIN_ROOT,
      env,
      stdio: ['ignore', logFd, logFd],
    })
    child.on('error', error => {
      botManagerLog(`${unit.label}: ${args.slice(0, 2).join(' ')} could not run: ${error.message}`)
      finish(1)
    })
    child.on('exit', code => finish(code === null ? 1 : code))
  })
}

// A supervised bot is one durable fleet participant per environment, not a new
// agent per restart, so its mint id is derived from the pair that identifies it.
// The mint core requests a server seat only when the mint has no fleet id yet
// (daemon/mint-core.mjs), so the second and every later start reuses the identity
// this one recorded and asks the allocator for nothing. That is what makes a bot
// moved off its name stay moved: it never re-requests the name it lost.
export function botMintId(envName, botName) {
  return `bot:${envName}:${botName}`
}

// Is there already a bot of this model in the daemon ledger? `bot:<env>:<model>`
// is that ledger's key for one: the declaration key in bots.yaml IS the bot's
// model — `todd`, `dev`, `grammar` — and renaming a bot changes the name its
// fleet row holds, never which model it is. So this lookup is name-independent
// by construction, which is the whole point.
//
// Skip, 2026-08-18 14:27 EDT: "if we have no bot of this model in the ledger [we
// mint]. Otherwise, we wake them. That's name-independent, right? It's
// model-specific."
//
// Why not key it on the name. Renaming a bot is the sanctioned way to stop one,
// and a name-keyed check reads a rename as a vacancy — which a KeepAlive
// launcher fills within seconds, so stopping a bot causes its replacement and
// you "can basically never have" a stopped bot. Keyed on the model there is no
// vacancy to fill and the duplicate is impossible rather than prevented.
async function recordedBotOfModel(unit) {
  const { MintStore } = await import('../daemon/mint-store.mjs')
  const store = new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: unit.envName })
  try {
    const row = store.get(botMintId(unit.envName, unit.bot.name))
    return row?.fleetId ? row : null
  } finally {
    store.close()
  }
}

// One bot of a model, for its whole life.
//
// Skip, 2026-08-18 14:21 EDT: "what it's supposed to do is call mint with a
// special argument that says instead of, like, rotating, fail if I don't get the
// name I'm asking for. AND IF YOU FAIL, WAKE"
//
// A name collision hands a mint an alternate name rather than rejecting it, and
// that is the design — for two different beings wanting one name. A bot starting
// again is not a different being, so it must not take the substitute: it comes
// up, sees it is not under its canonical name, and goes inert. That is how the
// `dev` bot spent 2026-08-18 running as `quiet-dev` sweeping nothing while the
// box reached 120 MB free.
async function startBot(unit) {
  const mintId = botMintId(unit.envName, unit.bot.name)
  const wake = async why => {
    botManagerLog(`${unit.label}: ${why} — waking ${mintId}`)
    const code = await runBotCliCommand(['agent', 'wake', mintId], unit)
    if (code !== 0) botManagerLog(`${unit.label}: wake exited ${code}`)
    return code
  }
  if (await recordedBotOfModel(unit)) return await wake('already in the ledger')

  // `bots.yaml`'s `env:` travels as an argument, not as ambient environment. It
  // is configuration the operator wrote for this bot, so it is data; the
  // environment this process happens to hold is a different thing, and the
  // harness allowlist exists to keep that from leaking into a launched bot.
  // Putting the declared values into our own environment and hoping they carry
  // meant they met that allowlist and were dropped — the config file has been
  // describing settings the bot never received.
  const declaredEnv = Object.fromEntries(
    Object.entries(unit.bot.env || {}).map(([key, value]) => [key, String(value)]),
  )
  const code = await runBotCliCommand([
    'agent', 'mint', unit.bot.name,
    '--mint-id', mintId,
    '--model', 'bot',
    '--kind', 'bot',
    // Fail rather than rotate. Without this the launcher accepts whatever name
    // it is handed and the bot discovers at runtime that it is not itself.
    '--fail-if-not-fresh',
    '--cwd', FLEET_DAEMON_MAIN_ROOT,
    '--bot-script', resolveBotScriptForCli(unit.bot.script),
    '--bot-name', unit.bot.name,
    '--bot-pid-file', unit.paths.pidFile,
    '--bot-heartbeat-file', unit.paths.heartbeatFile,
    ...(Object.keys(declaredEnv).length ? ['--bot-env', JSON.stringify(declaredEnv)] : []),
  ], unit)
  if (code === 0) return code
  // "AND IF YOU FAIL, WAKE". If the ledger has this model under some other name
  // the wake starts it; if it has nothing, `wake` says so, and that is the honest
  // end of it — the name belongs to something that is not this bot and there is
  // nobody to wake. Launching anyway would only add a second inert process.
  return await wake(`mint did not get the name "${unit.bot.name}"`)
}

async function runBotManager() {
  const wait = () => new Promise(resolve => setTimeout(resolve, BOT_SUPERVISION_POLL_MS))
  botManagerLog(`starting (pid ${process.pid})`)
  // The declaration is re-read every pass rather than captured at start, so a bot
  // added to bots.yaml is picked up without restarting this job — a plist whose
  // content does not mention any bot would otherwise be Unchanged by config apply.
  let announced = null
  const missingBotScripts = new Map()
  for (;;) {
    let units
    try {
      units = managedBotUnits()
    } catch (error) {
      botManagerLog(`bots.yaml unusable, supervising nothing this pass: ${error.message}`)
      await wait()
      continue
    }
    const declaration = units.map(unit => unit.label).join(', ')
    if (declaration !== announced) {
      botManagerLog(`supervising ${units.length} bot(s): ${declaration || '(none)'}`)
      announced = declaration
    }
    for (const unit of units) {
      const pid = liveBotPid(unit.paths)
      if (pid) {
        // A code change stops the bot and does nothing else. The next pass finds
        // no live pid and goes through the ordinary start path below — so the
        // ledger check and the canonical-name guard are not merely still applied,
        // they are the same code. There is no second start path to keep in sync,
        // and in particular a renamed bot cannot come back under its old name
        // through this door.
        if (botCodeChanged(unit)) {
          botManagerLog(`${unit.label}: code changed — stopping pid ${pid}; the next pass starts it`)
          try {
            process.kill(pid, 'SIGTERM')
          } catch (error) {
            if (error?.code !== 'ESRCH') botManagerLog(`${unit.label}: could not stop pid ${pid}: ${error.message}`)
          }
        } else {
          stopBotIfHeartbeatStale(unit, pid)
        }
        continue
      }
      // A bot whose script is not there cannot start, and starting it anyway is
      // a wake that crashes on load and is retried for five minutes, every five
      // minutes: the teacher bot did that 13,356 times after its script moved
      // on 2026-10-31. It is said once, per script path, and not started.
      const script = resolveBotScriptForCli(unit.bot.script)
      if (!existsSync(script)) {
        if (missingBotScripts.get(unit.label) !== script) {
          botManagerLog(`${unit.label}: not starting it: bots.yaml names its script as ${script}, and there is no file there`)
          missingBotScripts.set(unit.label, script)
        }
        continue
      }
      missingBotScripts.delete(unit.label)
      botManagerLog(`${unit.label}: no live process — starting`)
      await startBot(unit)
      rememberBotCode(unit)
    }
    await wait()
  }
}

function botPermissionFacts() {
  const cwd = FLEET_DAEMON_MAIN_ROOT
  const daemonConfig = readDaemonConfigForCwd(cwd)
  const config = withDaemonModelAliases(readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR)), daemonConfig)
  const permissionLedger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, CONFIG_DIR))
  try {
    const requester = { id: 'localhost', human: true }
    const spawnerGrant = permissionLedger.grantFor(requester)
    const defaultProfile = daemonConfig?.default || null
    const grantConfig = defaultProfile
      ? { ...config, projectPermissionProfiles: { ...(config.projectPermissionProfiles || {}), [cwd]: defaultProfile } }
      : config
    return resolveDirectSpawnGrant({
      requester,
      spawnerPermissionSet: compilePermissionGrant(grantConfig, spawnerGrant.permissionGrant, { cwd }),
      spawnerPermissionProfile: permissionGrantProfileName(spawnerGrant.permissionGrant),
      model: 'bot',
      kind: 'bot',
      modelCap: null,
      config: grantConfig,
      cwd,
    })
  } finally {
    void permissionLedger.close?.()
  }
}


function sandboxDaemonConfig(configDir, label) {
  const source = resolveConfig()
  const envName = 'sandbox'
  return {
    envName,
    server: {},
    daemon: {
      machineId: `${label}.${hostname().split('.')[0]}.${process.pid}`,
      environments: {
        default: envName,
        values: {
          [envName]: {
            database: source.database.http,
            store: source.store.http,
            licenseKey: source.licenseKey,
          },
        },
      },
      regions: {},
      profiles: {},
      grants: {},
      models: {},
    },
    tokens: { tokenRw: getRwToken() || '' },
  }
}

async function writeSandboxDaemonPlist() {
  const label = getFlag('label') || 'com.tlda.fleet-daemon.SANDBOXTEST'
  const baseDir = getFlag('dir') || join(CONFIG_DIR, 'launchd-sandboxtest')
  const plist = getFlag('plist') || join(baseDir, `${label}.plist`)
  const configDir = join(baseDir, 'config')
  const logFile = join(configDir, 'fleet-daemon.log')
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true })
  const authority = sandboxDaemonConfig(configDir, label)
  writeFileSync(join(configDir, 'server.yaml'), stringifyYaml(authority.server))
  writeFileSync(join(configDir, 'daemon.yaml'), stringifyYaml(authority.daemon))
  writeFileSync(join(configDir, 'tokens.json'), JSON.stringify(authority.tokens, null, 2))
  await writeDaemonPlist({
    plist,
    label,
    logFile,
    configDir,
    envName: authority.envName,
    cliPath: join(_cliDir, 'tlda.mjs'),
    processTitle: `tlda-fleet-daemon-${label.replace(/[^A-Za-z0-9_.-]/g, '-')}`,
  })
  console.log(`Wrote test plist: ${plist}`)
  console.log(`  Label: ${label}`)
  console.log(`  Config dir: ${configDir}`)
  console.log(`  WorkingDirectory: ${daemonRuntimeRootForEnv(authority.envName)}`)
  console.log(`  Log: ${logFile}`)
  console.log('\nYolo acceptance commands:')
  console.log(`  launchctl bootout ${daemonLaunchdTarget(label)} 2>/dev/null || true`)
  console.log(`  launchctl bootstrap ${daemonLaunchdDomain()} ${JSON.stringify(plist)}`)
  console.log(`  launchctl kickstart ${daemonLaunchdTarget(label)}`)
  console.log(`  tail -f ${JSON.stringify(logFile)}`)
  console.log(`  kill "$(cat ${JSON.stringify(join(configDir, 'fleet-daemon.pid'))})"`)
  console.log(`  launchctl print ${daemonLaunchdTarget(label)}`)
  console.log(`\nCleanup after proof:`)
  console.log(`  launchctl bootout ${daemonLaunchdTarget(label)} 2>/dev/null || true`)
  return
}

function lastDaemonConnectedTarget() {
  try {
    const log = readFileSync(FLEET_DAEMON_LOGFILE, 'utf8')
    const matches = [...log.matchAll(/\[daemon\] connecting to (wss?:\/\/[^?\s]+)/g)]
    return matches.length ? matches[matches.length - 1][1] : null
  } catch {
    return null
  }
}

function runningFleetDaemonPid() {
  if (!existsSync(FLEET_DAEMON_PIDFILE)) return null
  const pid = parseInt(readFileSync(FLEET_DAEMON_PIDFILE, 'utf8').trim(), 10)
  if (!Number.isFinite(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return pid
  } catch {
    return null
  }
}

function parseFleetDaemonPidfile() {
  if (!existsSync(FLEET_DAEMON_PIDFILE)) return null
  const pid = parseInt(readFileSync(FLEET_DAEMON_PIDFILE, 'utf8').trim(), 10)
  return Number.isFinite(pid) && pid > 0 ? pid : null
}

function actualFleetDaemonPids() {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    return parseFleetDaemonPids(out)
  } catch {
    return []
  }
}

function parentPid(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    const ppid = parseInt(out, 10)
    return Number.isFinite(ppid) && ppid > 0 ? ppid : null
  } catch {
    return null
  }
}

function processTreeOwnsPid(ancestorPid, childPid) {
  if (!ancestorPid || !childPid) return false
  if (ancestorPid === childPid) return true
  const seen = new Set()
  let pid = childPid
  while (pid && !seen.has(pid)) {
    seen.add(pid)
    pid = parentPid(pid)
    if (pid === ancestorPid) return true
  }
  return false
}

function daemonTargetIdentity() {
  const server = getFleetServerUrl()
  const envName = getActiveEnvName()
  if (!envName) throw new Error('cannot identify daemon target: active config name is missing')
  const machineId = getMachineId() || hostname().split('.')[0]
  const lockScope = `${machineId}:${envName}`
  const lockPath = daemonSingletonLockPath({ configDir: CONFIG_DIR, origin: lockScope })
  return { machineId, envName, server, lockScope, lockPath }
}

async function launchdDaemonPid(label = FLEET_DAEMON_LABEL) {
  try {
    const out = await runLaunchctl(['print', daemonLaunchdTarget(label)])
    return parseLaunchdPid(out)
  } catch {
    return null
  }
}

async function waitForFleetDaemonPid({ previousPid = null, timeoutMs = 30_000, supervised = false } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pid = supervised ? await launchdDaemonPid() : runningFleetDaemonPid()
    if (pid && pid !== previousPid) return pid
    await new Promise(r => setTimeout(r, 500))
  }
  return null
}

async function terminateFleetDaemon(pid) {
  const identity = daemonTargetIdentity()
  await terminatePidAndWait({
    pid,
    timeoutMs: 10_000,
    inspectLock: () => inspectSingletonLock({ lockPath: identity.lockPath }),
  })
}

function targetServerHostPort(serverUrl) {
  const u = new URL(serverUrl)
  return {
    host: u.hostname,
    port: u.port || (u.protocol === 'http:' ? '80' : '443'),
  }
}

function hasEstablishedTcpToTarget(pid, serverUrl) {
  const { host, port } = targetServerHostPort(serverUrl)
  try {
    const out = execFileSync('lsof', ['-P', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED'], { encoding: 'utf8' })
    return out.split('\n').some(line =>
      line.includes(`->${host}:${port}`) &&
      line.includes('(ESTABLISHED)'),
    )
  } catch {
    return false
  }
}

function hasDaemonReadyLogMarker(pid, identity) {
  try {
    return daemonReadyLogEvidence(readFileSync(FLEET_DAEMON_LOGFILE, 'utf8'), {
      pid,
      server: identity.server,
      machineId: identity.machineId,
      envName: identity.envName,
    })
  } catch {
    return false
  }
}

function recentDaemonLogLines({ maxLines = 12 } = {}) {
  try {
    return readFileSync(FLEET_DAEMON_LOGFILE, 'utf8')
      .split('\n')
      .filter(line => line.trim())
      .slice(-maxLines)
  } catch {
    return []
  }
}

function printRecentDaemonLog({ maxLines = 12 } = {}) {
  const lines = recentDaemonLogLines({ maxLines })
  if (!lines.length) {
    console.error(dim(`  No daemon log entries found at ${FLEET_DAEMON_LOGFILE}`))
    return
  }
  console.error(dim(`  Recent daemon log (${FLEET_DAEMON_LOGFILE}):`))
  for (const line of lines) console.error(dim(`    ${line}`))
}

async function inspectTargetFleetDaemonReadiness(expectedPid, { supervised = false } = {}) {
  const identity = daemonTargetIdentity()
  const lockInspection = inspectSingletonLock({ lockPath: identity.lockPath })
  const launchdPid = supervised ? await launchdDaemonPid() : null
  const launchdOwnsDaemon = !!(supervised && launchdPid && processTreeOwnsPid(launchdPid, expectedPid))
  return isCompleteTargetDaemonReady({
    expectedPid,
    lockInspection,
    pidFilePid: parseFleetDaemonPidfile(),
    launchdPid,
    launchdOwnsDaemon,
    observedDaemonPids: actualFleetDaemonPids(),
    flyWsConnected: hasEstablishedTcpToTarget(expectedPid, identity.server),
    watcherReady: hasDaemonReadyLogMarker(expectedPid, identity),
  })
}

async function waitForSupervisedFleetDaemonReady({ previousPid = null, timeoutMs = DEFAULT_SUPERVISED_START_TIMEOUT_MS } = {}) {
  const result = await pollTargetDaemonReadiness({
    previousPid,
    timeoutMs,
    getCandidatePid: () => launchdDaemonPid(),
    inspectReadiness: (pid) => inspectTargetFleetDaemonReadiness(pid, { supervised: true }),
  })
  return result.ready ? result.pid : null
}

async function waitForTargetFleetDaemonCompletion({ previousPid = null } = {}) {
  let attempt = 0
  for (;;) {
    attempt++
    const result = await pollTargetDaemonReadiness({
      previousPid,
      timeoutMs: 5_000,
      getCandidatePid: () => launchdDaemonPid(),
      inspectReadiness: (pid) => inspectTargetFleetDaemonReadiness(pid, { supervised: true }),
    })
    if (result.ready) return result.pid
    console.error(yellow(`Fleet daemon is not ready after attempt ${attempt}: ${result.reason}; continuing to wait.`))
    printRecentDaemonLog()
  }
}

async function verifyTargetFleetDaemon(expectedPid, { supervised = false } = {}) {
  const identity = daemonTargetIdentity()
  const lockInspection = inspectSingletonLock({ lockPath: identity.lockPath })
  const launchdPid = supervised ? await launchdDaemonPid() : null
  const launchdOwnsDaemon = !!(supervised && launchdPid && processTreeOwnsPid(launchdPid, expectedPid))
  assertTargetEnvironmentDaemon({
    expectedPid,
    lockInspection,
    pidFilePid: parseFleetDaemonPidfile(),
    launchdPid,
    launchdOwnsDaemon,
    observedDaemonPids: actualFleetDaemonPids(),
  })
  const readiness = isCompleteTargetDaemonReady({
    expectedPid,
    lockInspection,
    pidFilePid: parseFleetDaemonPidfile(),
    launchdPid,
    launchdOwnsDaemon,
    observedDaemonPids: actualFleetDaemonPids(),
    flyWsConnected: hasEstablishedTcpToTarget(expectedPid, identity.server),
    watcherReady: hasDaemonReadyLogMarker(expectedPid, identity),
  })
  if (!readiness.ready) throw new Error(readiness.reason)
  return identity
}

function currentDaemonCodeSha() {
  try {
    return execFileSync('git', ['-C', FLEET_DAEMON_MAIN_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

/**
 * `tlda daemon start` where there is no launchd: the daemon detached from this
 * shell, stdout and stderr appended to the daemon log (as launchd does on
 * macOS), and this command attached until that process logs `daemon-ready`.
 * A daemon this one did not start is reported, not replaced.
 */
async function startUnsupervisedFleetDaemon(daemonScript) {
  const running = runningFleetDaemonPid()
  if (running) {
    console.log(`Fleet daemon already running (pid ${running}).`)
    return
  }
  if (!existsSync(daemonScript)) {
    console.error(red(`Daemon script not found: ${daemonScript}`))
    process.exit(1)
  }
  mkdirSync(dirname(FLEET_DAEMON_LOGFILE), { recursive: true })
  const offset = existsSync(FLEET_DAEMON_LOGFILE) ? statSync(FLEET_DAEMON_LOGFILE).size : 0
  const logFd = openSync(FLEET_DAEMON_LOGFILE, 'a')
  const child = cpSpawn(process.execPath, ['--import', 'tsx', daemonScript], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    ...(process.env.TLDA_DAEMON_PROCESS_TITLE ? { argv0: process.env.TLDA_DAEMON_PROCESS_TITLE } : {}),
    env: {
      ...process.env,
      TMUX: undefined,
      TMUX_PANE: undefined,
      ...(hasTls && !process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: TLS_CA_PATH } : {}),
    },
  })
  closeSync(logFd)
  let exited = null
  child.on('exit', (code, signal) => { exited = { code, signal } })
  child.unref()
  const logSince = () => {
    try {
      const fd = openSync(FLEET_DAEMON_LOGFILE, 'r')
      try {
        const length = Math.max(0, statSync(FLEET_DAEMON_LOGFILE).size - offset)
        const buffer = Buffer.alloc(length)
        readSync(fd, buffer, 0, length, offset)
        return buffer.toString('utf8')
      } finally { closeSync(fd) }
    } catch { return '' }
  }
  const timeoutMs = parseInt(process.env.TLDA_DAEMON_START_TIMEOUT_MS, 10) || 60_000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (logSince().includes(`daemon-ready pid=${child.pid}`)) {
      console.log(green('Fleet daemon running') + dim(` (pid ${child.pid}, unsupervised: it does not restart after a crash or reboot)`))
      console.log(dim(`  Config target: ${getFleetServerUrl()}`))
      console.log(dim(`  Log: ${FLEET_DAEMON_LOGFILE}`))
      return
    }
    if (exited) break
    await new Promise(r => setTimeout(r, 250))
  }
  const tail = logSince().split('\n').slice(-30).join('\n')
  if (exited) {
    console.error(red(`Fleet daemon exited before it was ready (pid ${child.pid}, ${exited.signal ? `signal ${exited.signal}` : `exit ${exited.code}`}). Its log since this start, ${FLEET_DAEMON_LOGFILE}:`))
  } else {
    console.error(red(`Fleet daemon (pid ${child.pid}) is running but logged no daemon-ready line within ${Math.round(timeoutMs / 1000)}s; it was left running. Its log since this start, ${FLEET_DAEMON_LOGFILE}:`))
  }
  console.error(tail || dim('  (nothing logged)'))
  process.exit(1)
}

async function cmdFleetWatch(sub) {
  const daemonScript = FLEET_DAEMON_SCRIPT

  if (sub === 'install') {
    requireLaunchd()
    if (!existsSync(daemonScript)) {
      console.error(red(`Daemon script not found: ${daemonScript}`))
      process.exit(1)
    }
    await writeDaemonPlist()
    console.log(`Installed ${FLEET_DAEMON_PLIST}`)
    console.log(`  Label: ${FLEET_DAEMON_LABEL}`)
    console.log(`  WorkingDirectory: ${daemonRuntimeRootForEnv(DAEMON_WORLD_NAME)}`)
    console.log(`  Log: ${FLEET_DAEMON_LOGFILE}`)
    console.log('\nThe fleet daemon will auto-restart on crash and start on login.')
    printLaunchdLoadInstructions(FLEET_DAEMON_LABEL, FLEET_DAEMON_PLIST, { log: console.log })
    return
  }

  if (sub === 'uninstall') {
    requireLaunchd()
    console.error(red(`Refusing to uninstall ${FLEET_DAEMON_LABEL} from this shell.`))
    console.error(dim('  Uninstall is an explicit owner operation. From the owner login session:'))
    console.error(`      launchctl bootout ${daemonLaunchdTarget()}`)
    console.error(`      rm ${JSON.stringify(FLEET_DAEMON_PLIST)}`)
    process.exit(1)
  }

  if (sub === 'write-test-plist') {
    requireLaunchd()
    return writeSandboxDaemonPlist()
  }

  if (sub === 'stop') {
    requireLaunchd()
    console.error(red('Refusing to unload the supervised fleet daemon.'))
    console.error(dim('  An agent/background shell cannot bootstrap it again. Use `tlda daemon restart` for routine maintenance or `tlda daemon uninstall` to remove the service.'))
    process.exit(1)
  }

  if (sub === 'restart') {
    requireLaunchd()
    const previousPid = await launchdDaemonPid()
    try {
      await runLaunchctl(['print', daemonLaunchdTarget()])
    } catch (e) {
      console.error(red(`Fleet daemon launchd job is not loaded: ${FLEET_DAEMON_LABEL}`))
      console.error(dim('  Configuration is not applied; routine restart does not bootstrap launchd jobs.'))
      process.exit(1)
    }
    // Rotate BEFORE the kickstart, which is the only safe point for this log.
    // launchd owns the descriptor through `StandardOutPath`, so renaming the
    // file under a running daemon does not redirect it — it keeps filling the
    // renamed inode while the file at the original path stays empty, which
    // looks like successful rotation and leaves the current log blank. The
    // restart is where launchd opens the path again.
    //
    // Nothing had ever rotated it: 342 MB on 2026-08-18, on the machine Skip
    // works on, on a volume that hit 100%.
    const rotatedDaemonLog = rotateBeforeOpen(join(CONFIG_DIR, `fleet-daemon${daemonConfigSuffix(DAEMON_WORLD_NAME)}.log`))
    if (rotatedDaemonLog) console.log(dim('  rotated the daemon log before restart'))
    await runLaunchctl(['kickstart', '-k', daemonLaunchdTarget()])
    const pid = await waitForTargetFleetDaemonCompletion({ previousPid })
    console.log(green(`Fleet daemon restarted through launchd`) + dim(` (pid ${pid})`))
    return
  }

  if (sub === 'status') {
    if (process.platform === 'darwin' && existsSync(FLEET_DAEMON_PLIST)) {
      try {
        const out = await runLaunchctl(['print', daemonLaunchdTarget()])
        const pidLine = out.split('\n').find(line => line.trim().startsWith('pid ='))
        const stateLine = out.split('\n').find(line => line.trim().startsWith('state ='))
        console.log(green('Fleet daemon launchd job loaded'))
        if (stateLine) console.log(dim(`  ${stateLine.trim()}`))
        if (pidLine) console.log(dim(`  ${pidLine.trim()}`))
        console.log(dim(`  Config target: ${getFleetServerUrl()}`))
        const connectedTarget = lastDaemonConnectedTarget()
        if (connectedTarget) console.log(dim(`  Last WS target: ${connectedTarget}`))
        console.log(dim(`  Plist: ${FLEET_DAEMON_PLIST}`))
        console.log(dim(`  Log: ${FLEET_DAEMON_LOGFILE}`))
        reportUnsupervisedFleetDaemons(pidLine ? parseInt(pidLine.split('=')[1].trim(), 10) : 0)
        return
      } catch {
        // Expected when a plist exists on disk but the launchd job is not loaded.
      }
    }
    if (existsSync(FLEET_DAEMON_PIDFILE)) {
      const pid = parseInt(readFileSync(FLEET_DAEMON_PIDFILE, 'utf8').trim(), 10)
      try {
        process.kill(pid, 0)
        if (process.platform !== 'darwin') {
          // No launchd here: a detached daemon is the normal state, not a fault.
          console.log(green('Fleet daemon running') + dim(` (pid ${pid}, unsupervised: it does not restart after a crash or reboot)`))
          console.log(dim(`  Config target: ${getFleetServerUrl()}`))
          const connectedTarget = lastDaemonConnectedTarget()
          if (connectedTarget) console.log(dim(`  Last WS target: ${connectedTarget}`))
          console.log(dim(`  Log: ${FLEET_DAEMON_LOGFILE}`))
          return
        }
        console.error(red('UNSUPERVISED: fleet daemon is running outside launchd') + dim(` (pid ${pid})`))
        console.error(dim(`  Config target: ${getFleetServerUrl()}`))
        const connectedTarget = lastDaemonConnectedTarget()
        if (connectedTarget) console.error(dim(`  Last WS target: ${connectedTarget}`))
        console.error(dim(`  Log: ${FLEET_DAEMON_LOGFILE}`))
        printLaunchdLoadInstructions(FLEET_DAEMON_LABEL, FLEET_DAEMON_PLIST)
        process.exit(1)
      } catch {}
    }
    console.log(red('Fleet daemon not running.'))
    reportUnsupervisedFleetDaemons(0)
    return
  }

  if (sub === 'log' || sub === 'logs') {
    if (existsSync(FLEET_DAEMON_LOGFILE)) {
      const { execSync } = await import('child_process')
      execSync(`tail -50 "${FLEET_DAEMON_LOGFILE}"`, { stdio: 'inherit' })
    } else {
      console.log('No fleet daemon log.')
    }
    return
  }

  if (sub === 'run') {
    // Foreground — exec the daemon directly so SIGINT etc. work normally.
    const child = cpSpawn(process.execPath, ['--import', 'tsx', daemonScript], {
      stdio: 'inherit',
      ...(process.env.TLDA_DAEMON_PROCESS_TITLE ? { argv0: process.env.TLDA_DAEMON_PROCESS_TITLE } : {}),
      env: {
        ...process.env,
        TMUX: undefined,
        TMUX_PANE: undefined,
        ...(hasTls && !process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: TLS_CA_PATH } : {}),
      },
    })
    child.on('exit', (code) => process.exit(code ?? 0))
    return
  }

  if (sub === 'start') {
    // Off macOS there is no launchd to supervise the daemon, so start runs it
    // detached, as `server start` does the server (docs/hosting.md has systemd
    // user units for restart on crash and boot).
    if (process.platform !== 'darwin') return startUnsupervisedFleetDaemon(daemonScript)
    requireLaunchd()
    printSupervisedJobRefusal('daemon start', { label: FLEET_DAEMON_LABEL, restartCommand: 'tlda daemon restart' })
    if (!(await launchdDaemonPid())) printLaunchdLoadInstructions(FLEET_DAEMON_LABEL, FLEET_DAEMON_PLIST)
    process.exit(1)
  }

  console.error(`Unknown subcommand: tlda daemon ${sub}`)
  console.error('Usage: tlda daemon [start|restart|stop|status|log|run|install|uninstall|write-test-plist]')
  process.exit(1)
}

async function cmdBot() {
  const sub = getPositional(0) || 'list'
  const name = getPositional(1)

  if (sub === 'manager') {
    await runBotManager()
    return
  }

  if (sub === 'list') {
    for (const unit of findBotUnits(name)) printBotPlan(unit)
    return
  }

  if (sub === 'start' || sub === 'stop') {
    requireLaunchd()
    printSupervisedJobRefusal(`bot ${sub}`, { label: BOT_MANAGER_LABEL, restartCommand: `tlda bot restart${name ? ` ${name}` : ''}` })
    process.exit(1)
  }

  if (sub === 'uninstall') {
    requireLaunchd()
    const paths = botManagerPaths()
    console.error(red(`Refusing to uninstall ${paths.label} from this shell.`))
    console.error(dim('  Uninstall is an explicit owner operation. From the owner login session:'))
    console.error(`      launchctl bootout ${daemonLaunchdTarget(paths.label)}`)
    console.error(`      rm ${JSON.stringify(paths.plist)}`)
    process.exit(1)
  }

  if (sub === 'restart') {
    requireLaunchd()
    const manager = botManagerPaths()
    if (!isLaunchdJobLoaded(manager.label)) {
      console.error(red(`Bot manager launchd job is not loaded: ${manager.label}`))
      printLaunchdLoadInstructions(manager.label, manager.plist)
      process.exit(1)
    }
    const units = findBotUnits(name)
    for (const unit of units) {
      const previousPid = liveBotPid(unit.paths)
      if (!previousPid) {
        console.error(red(`${unit.label}: no supervised bot process is running.`))
        process.exitCode = 1
        continue
      }
      process.kill(previousPid, 'SIGTERM')
      let replacement = 0
      for (let i = 0; i < 120 && (!replacement || replacement === previousPid); i++) {
        await new Promise(resolve => setTimeout(resolve, 250))
        replacement = liveBotPid(unit.paths)
      }
      if (!replacement || replacement === previousPid) {
        console.error(red(`${unit.label}: KeepAlive did not produce a replacement within 30s.`))
        process.exitCode = 1
      } else {
        console.log(green(`${unit.label}: restarted`) + dim(` (pid ${previousPid} → ${replacement})`))
      }
    }
    return
  }

  if (sub === 'status') {
    const units = findBotUnits(name)
    const paths = botManagerPaths()
    let managerRunning = false
    if (process.platform === 'darwin') {
      try {
        await runLaunchctl(['print', daemonLaunchdTarget(paths.label)])
        managerRunning = true
      } catch (error) {
        const detail = error?.message || String(error)
        if (!/Could not find service|No such process|service not found/i.test(detail)) throw error
      }
    }
    console.log(managerRunning
      ? green(`bot manager: running`) + dim(` (${paths.label})`)
      : red(`bot manager: not running`) + dim(` (${paths.label})`))
    console.log(dim(`  Log: ${paths.logFile}`))
    for (const unit of units) {
      const pid = liveBotPid(unit.paths)
      console.log(pid
        ? green(`${unit.label}: running`) + dim(` (pid ${pid})`)
        : red(`${unit.label}: not running`))
      console.log(dim(`  Log: ${unit.paths.logFile}`))
    }
    return
  }

  if (sub === 'log' || sub === 'logs') {
    const units = findBotUnits(name)
    const { execSync } = await import('child_process')
    for (const unit of units) {
      console.log(bold(unit.label))
      if (existsSync(unit.paths.logFile)) execSync(`tail -50 "${unit.paths.logFile}"`, { stdio: 'inherit' })
      else console.log(`No bot log: ${unit.label}`)
    }
    return
  }

  console.error(`Unknown subcommand: tlda bot ${sub}`)
  console.error('Usage: tlda bot [list|start|restart|stop|status|log|uninstall|manager] [name]')
  process.exit(1)
}

async function cmdDaemon() {
  const sub = getPositional(0)

  const daemonSubs = new Set(['start', 'restart', 'stop', 'status', 'log', 'logs', 'run', 'install', 'uninstall', 'write-test-plist'])
  if (daemonSubs.has(sub)) {
    return cmdFleetWatch(sub)
  }

  if (sub) console.error(`Unknown subcommand: tlda daemon ${sub}`)
  console.error('Usage: tlda daemon [start|restart|stop|status|log|run|install|uninstall]')
  process.exit(1)
}

// `tlda daemon` is now an alias for `tlda daemon start/stop/status` —
// the per-machine fleet-daemon watches every project's source dir AND
// every Claude Code session JSONL. The legacy multi-watcher process
// (one Node per project, HTTP push, no JSONL handling) is gone.
async function cmdWatchAll() {
  const sub = getPositional(0) || 'start'
  return cmdFleetWatch(sub)
}


async function cmdOpen() {
  const name = getPositional(0) || await inferProjectName()
  const server = getServer()
  const token = getToken()
  const browser = getFlag('browser') || loadCliConfig().browser || null
  const redirect = name ? `/?project=${name}` : '/'
  const url = token
    ? `${server}/auth/login?token=${token}&redirect=${encodeURIComponent(redirect)}`
    : `${server}${redirect}`
  console.log(`Opening ${server}${redirect}`)

  const { execFile } = await import('child_process')
  if (browser) {
    execFile('open', ['-a', browser, url])
  } else {
    execFile('open', [url])
  }
}

/**
 * Ask the box named in a share URL whether its token authenticates.
 *
 * `/auth/login` answers 302 for a token the box accepts and 401 for one it does
 * not, so this is the whole question in one request. Three outcomes, and the
 * third is not the second: `ok: false` means the box answered and rejected the
 * token; `ok: null` means nothing answered, which says nothing about the token
 * and must not be reported as a bad link.
 */
async function probeLoginUrl(url, { timeoutMs = 10000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: controller.signal })
    if (res.status === 401 || res.status === 400) return { ok: false, status: res.status }
    return { ok: true, status: res.status }
  } catch (e) {
    return { ok: null, error: e.name === 'AbortError' ? `no response in ${timeoutMs / 1000}s` : e.message }
  } finally {
    clearTimeout(timer)
  }
}

async function cmdShare() {
  const arg = getPositional(0)
  let name
  if (arg === undefined) {
    name = null
  } else if (arg === '.') {
    name = await inferProjectName()
    if (!name) {
      console.error('No project found for the current directory. Run `tlda project share <name>` or `tlda project share` for the index page.')
      process.exit(1)
    }
  } else {
    name = arg
  }

  const serverUrl = getServer()
  const port = new URL(serverUrl).port || getPort()
  const readToken = getReadToken()

  const printQr = async (url) => {
    try {
      const qr = await import('qrcode-terminal')
      qr.default.generate(url, { small: true })
    } catch {}
  }

  const sel = selectDocShareBase({
    serverUrl,
    port,
    funnelUrl: getFunnelUrl(),
    tailscaleIp: findTailscaleIPv4(),
    lanIp: findLanIPv4(),
    hasTls,
  })

  // The destination says whether it uses token login. A server that does not
  // gets the plain project URL and no token in it; one that does gets the
  // token-login link, checked against that server; one that cannot answer gets
  // the plain URL and the reason, never a credential (servers without token
  // auth should never receive token-login share links).
  const auth = await detectAuthMode(sel.base)
  const link = shareLinkFor({ base: sel.base, docName: name, mode: auth.mode, readToken, reason: auth.error })
  if (link.error) {
    console.error(red(link.error))
    process.exit(1)
  }
  const url = link.url

  if (auth.mode === 'token') {
    const probe = await probeLoginUrl(url)
    if (probe.ok === false) {
      const host = new URL(sel.base).host
      console.error(red(`Read token rejected by ${host} (HTTP ${probe.status}).`))
      console.error()
      if (process.env.TLDA_TOKEN_READ) {
        console.error(`The token in ${bold('TLDA_TOKEN_READ')} is not ${bold(getActiveEnvName())}'s read token.`)
        console.error(`This link would fail for whoever you gave it to. Check the read token for ${bold(getActiveEnvName())}.`)
      } else {
        console.error(`This machine's read token is not ${bold(getActiveEnvName())}'s read token — ${host} is a`)
        console.error('different box with its own secrets, so this link would fail for whoever you gave it to.')
        console.error()
        console.error(`Supply that box's read token and re-run this command:`)
        console.error(`  ${dim(`TLDA_TOKEN_READ=<${getActiveEnvName()} read token> <this command>`)}`)
      }
      process.exit(1)
    }
    if (probe.ok === null) link.warning = `Unverified: could not reach ${new URL(sel.base).host} to check the token (${probe.error}).`
  }

  const unavailable = sel.shareable === false
  console.log(`${bold(sel.label)}${unavailable ? ` ${dim('(not reachable from other devices)')}` : ''}`)
  console.log(`  ${cyan(url)}`)
  if (link.note) console.log(`  ${dim(link.note)}`)
  if (sel.note) console.log(`  ${dim(sel.note)}`)
  if (link.warning) console.log(`  ${yellow(link.warning)}`)
  console.log()
  if (!unavailable) {
    await printQr(url)
    if (auth.mode === 'unknown') process.exit(1)
    return
  }
  console.log(dim(`Reason: ${sel.reason}`))
  console.log(dim('To share over the network: install Tailscale, or run `tailscale funnel start`'))
}

async function cmdList() {
  const data = await api('GET', '/api/projects')
  if (data.projects.length === 0) {
    console.log('No projects.')
    return
  }
  for (const p of data.projects) {
    const statusColor = p.buildStatus === 'success' ? green : p.buildStatus === 'error' ? red : dim
    const status = p.buildStatus === 'success' ? '' : ` ${statusColor(`[${p.buildStatus}]`)}`
    console.log(`  ${bold(p.name)}: ${p.title || p.name} ${dim(`(${p.pages} pages)`)}${status}`)
  }
}

async function cmdStatus() {
  const name = getPositional(0) || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda project status <name>')

  const data = await api('GET', `/api/projects/${name}/build/status`)
  const statusColor = data.status === 'success' ? green : data.status === 'error' ? red : dim
  console.log(`Project: ${bold(name)}`)
  console.log(`  Status: ${statusColor(data.status)}`)
  if (data.sourceRevision) console.log(`  Revision: ${data.sourceRevision} (submission ${data.acceptSeq})`)
  if (data.phase) console.log(`  Phase: ${data.phase}`)
  if (data.lastBuild) console.log(`  Build timestamp: ${data.lastBuild}`)
  if (data.log) {
    // Lifecycle status and the retained log have separate publication times.
    // Neither status nor mtime proves which revision produced this file.
    console.log(data.logModified ? `\nRetained build log (written ${data.logModified}):` : '\nRetained build log:')
    if (data.status === 'building') console.log('A build is in progress; this log may be from an earlier attempt.')
    console.log(data.log)
  }
}

async function cmdBuild() {
  if (getPositional(0) === 'cancel') {
    const name = getPositional(1)
    if (!name || getPositional(2) || hasFlag('accepted-revision')) {
      console.error('Usage: tlda build cancel <project>')
      process.exit(1)
    }
    const data = await api('POST', `/api/projects/${encodeURIComponent(name)}/builds/cancel`)
    if (!Array.isArray(data?.builds)) throw new Error(`Build cancel for "${name}" returned an unexpected response`)
    if (!data.builds.length) console.log(`${name}: nothing pending or running`)
    for (const row of data.builds) {
      console.log(`${name}: submission ${row.id}, revision ${row.revision}: ${row.action === 'cancel_requested' ? 'cancellation requested' : 'cancelled'} (queue state: ${row.state}${row.reason ? `; ${row.reason}` : ''})`)
    }
    return
  }
  await cliQuietWindowPrecheck('rebuild', 'tlda build')
  const name = getPositional(0) || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda build <name>')
  if (hasFlag('accepted-revision')) {
    let previousState = null
    const result = await rebuildAcceptedRevisionAndWait(api, name, getFlag('accepted-revision'), status => {
      if (status.state === previousState) return
      previousState = status.state
      console.error(`${name}: revision ${status.revision}, submission ${status.submissionId}: ${status.state}`)
    })
    console.log(green(`Built accepted revision ${result.revision} for "${name}" (submission ${result.submissionId}).`))
    return
  }
  const result = await callLocalDaemonLifecycle('project-rebuild', { project: name })
  // The daemon reports SubmittedToBuildQueue only after the server's admission
  // callback settles; every other result is a refusal, not a triggered build.
  if (result?.ok === true && result.status === 'SubmittedToBuildQueue') {
    printSubmittedRevision(result)
    console.log(green(`Build triggered for "${name}".`))
    return
  }
  const head = result?.head ? ` (accepted head ${result.head})` : ''
  console.error(red(`Build not triggered for "${name}": ${result?.status || 'the daemon returned no submission status'}${head}`))
  process.exit(1)
}

async function cmdErrors() {
  const name = getPositional(0) || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda project errors <name>')

  const wait = hasFlag('wait') || hasFlag('w')
  const revision = getFlag('revision')
  const timeoutSec = Number(getFlag('timeout') || 900)

  let data = await api('GET', `/api/projects/${name}/build/errors`)

  if (revision) {
    // A build answers for this revision when it built exactly it, or a later
    // revision the project's bound checkout knows contains it.
    const checkout = bookSourceBindings(CONFIG_DIR, DAEMON_WORLD_SUFFIX)
      .find(row => row.name === name && existsSync(join(row.sourceDir, '.git')))?.sourceDir || null
    const covers = built => {
      if (!built) return false
      if (built.startsWith(revision) || revision.startsWith(built)) return true
      if (!checkout) return false
      try {
        execFileSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', revision, built], { stdio: 'ignore' })
        return true
      } catch { return false }
    }
    const started = Date.now()
    process.stderr.write(checkout
      ? `Waiting for a finished build of ${revision.slice(0, 12)}...`
      : `No bound checkout of ${name} on this machine, so ancestry can't be checked here; waiting for an exact build of ${revision.slice(0, 12)}...`)
    while (data.building || !covers(data.sourceRevision)) {
      if (Date.now() - started > timeoutSec * 1000) {
        process.stderr.write('\n')
        console.error(red(`No finished build of ${revision} after ${timeoutSec} s. The server's latest build is ${data.sourceRevision || 'none'} (submission ${data.acceptSeq ?? '?'}, ${data.building ? (data.queued ? 'queued' : 'building') : data.status}).`))
        process.exit(1)
      }
      await new Promise(r => setTimeout(r, 2000))
      data = await api('GET', `/api/projects/${name}/build/errors`)
    }
    process.stderr.write('\n')
  }

  if (data.building && wait) {
    const phaseLabel = p => p ? ` (${p})` : ''
    process.stderr.write(`Waiting for build${phaseLabel(data.phase)}...`)
    let lastPhase = data.phase
    while (data.building) {
      await new Promise(r => setTimeout(r, 2000))
      data = await api('GET', `/api/projects/${name}/build/errors`)
      if (data.phase !== lastPhase) {
        process.stderr.write(`\rWaiting for build${phaseLabel(data.phase)}...`)
        lastPhase = data.phase
      }
    }
    process.stderr.write('\n')
  }

  if (data.building) {
    const phase = data.phase ? ` (${data.phase})` : ''
    console.log(data.queued ? `[queued${phase}: waiting for the executor, not started...]` : `[building${phase}...]`)
    console.log('Retained diagnostics may be from an earlier attempt.')
  } else if (data.lastBuild) {
    const ago = Math.round((Date.now() - new Date(data.lastBuild).getTime()) / 1000)
    const stamp = ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)}m ago` : `${Math.round(ago / 3600)}h ago`
    console.log(`Build timestamp: ${stamp} (current status: ${data.status})`)
  }
  if (data.sourceRevision) console.log(`Revision: ${data.sourceRevision} (submission ${data.acceptSeq}, ${data.status})`)
  if (data.errors?.length > 0) {
    console.log(red(`${data.errors.length} error(s):`))
    for (const e of data.errors) console.log(red(`  ${e}`))
  }
  if (data.warnings?.length > 0) {
    console.log(`${data.warnings.length} warning(s):`)
    for (const w of data.warnings) console.log(dim(`  ${typeof w === 'string' ? w : w.message}`))
  }
  if (data.pipelineWarnings?.length > 0) {
    // These are parsed out of the LAST build's log, so they describe whenever
    // that build ran -- not now. Printed bare, a 2h27m-old mirror failure read
    // as a live fault on 2026-08-17 and cost a server restart. Say when.
    const buildAge = data.lastBuild
      ? (() => {
          const ago = Math.round((Date.now() - new Date(data.lastBuild).getTime()) / 1000)
          return ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)}m ago` : `${Math.round(ago / 3600)}h ago`
        })()
      : 'unknown time'
    console.log(`${data.pipelineWarnings.length} pipeline issue(s), from the build ${buildAge}:`)
    for (const w of data.pipelineWarnings) console.log(dim(`  ${w}`))
  }
  if (!data.errors?.length && !data.warnings?.length && !data.pipelineWarnings?.length && !data.building) {
    // `Clean.` is a claim about the build log, so it may only be said when
    // there was one. A failed build used to land here — its log died with the
    // build instance, `errors` came back empty for want of anything to read,
    // and the CLI reported `Clean.` about a build the server called `error`.
    if (data.logMissing) {
      console.log(data.status === 'error'
        ? `Build failed and left no log — nothing to show. This is a defect: report it.`
        : dim('No build log yet — nothing to check.'))
    } else {
      console.log(green('Clean.'))
    }
  }
}

async function cmdClearCache() {
  const name = getPositional(0) || await inferProjectName()
  if (!name) exitNotLinkedHere('tlda project clear-cache <name>')
  const dryRun = hasFlag('dry-run') || hasFlag('dryrun')
  const data = await api('POST', `/api/projects/${encodeURIComponent(name)}/cache/clear${dryRun ? '?dryRun=1' : ''}`)
  if (!data || !Array.isArray(data.removed)) {
    console.error(red(`Cache clear for "${name}" returned an unexpected response.`))
    process.exit(1)
  }
  if (data.removed.length === 0) {
    console.log(dryRun ? `No compiler caches held on the server for "${name}".` : green(`No compiler caches held on the server for "${name}" — nothing cleared there.`))
  } else {
    console.log(dryRun ? `Would clear ${data.removed.length} cached item(s) on the server for "${name}":` : green(`Cleared ${data.removed.length} cached item(s) on the server for "${name}":`))
    for (const entry of data.removed) {
      console.log(`  ${entry.path} (${formatBytes(entry.bytes)})`)
    }
  }
  // The build executor's copy (build-cache, .biber-par-cache, _freeze, .quarto,
  // chunk caches) lives where the server cannot reach; it goes at the next build.
  if (data.executorWorkspace?.discardedAtNextBuild) {
    console.log(`The build executor's cached copy for "${name}" is discarded at its next build (cleared at ${data.executorWorkspace.clearedAt}).`)
  } else if (dryRun) {
    console.log(`The build executor's cached copy for "${name}" would be discarded at its next build.`)
  }
}

/**
 * Restore revision lifecycles stranded at `pending` by the 31 October 2026
 * admission reset, from the queue rows that hold their real terminal state.
 *
 * Diagnoses by default, like `repo-doctor`: the plan is the thing to read
 * before anything is written, and `--apply` has to be asked for. The server
 * refuses an apply with no evidence directory, so a run whose before-state was
 * not recorded cannot happen by forgetting a flag.
 */
async function cmdReconcileLifecycle() {
  const apply = hasFlag('apply')
  const project = getFlag('project') || getPositional(0) || null
  const evidenceDir = getFlag('evidence-dir')
  if (apply && !evidenceDir) {
    console.error(red('--apply requires --evidence-dir <path>, where the before-state of every journal'))
    console.error(red('it would write to is recorded before the first write. Refusing an irreversible run.'))
    process.exit(1)
  }
  const data = await api('POST', '/api/projects/lifecycle-reconciliation', {
    apply, ...(project ? { project } : {}), ...(evidenceDir ? { evidenceDir } : {}),
  })
  if (!data || !data.summary) {
    console.error(red(`Lifecycle reconciliation returned an unexpected response: ${JSON.stringify(data)}`))
    process.exit(1)
  }
  const { summary } = data
  const verb = data.applied ? 'Restored' : 'Would restore'
  if (summary.writes === 0) {
    console.log(`No revision lifecycle is stranded${project ? ` in "${project}"` : ''}. Nothing to restore.`)
    console.log(`Examined and left alone: ${summary.skipped} entr${summary.skipped === 1 ? 'y' : 'ies'}.`)
    printReconciliationSkips(summary)
    return
  }
  console.log(`${verb} ${summary.writes} revision lifecycle(s) across ${summary.projects} project(s).`)
  // Broken out by population because the two come from different defects: the
  // 31 October admission reset, and the older killed submissions that never
  // recorded a disposition. A reader has to be able to see the older group
  // resolving to killed and failed rather than to something unexpected.
  for (const [population, counts] of Object.entries(summary.byPopulation || {})) {
    const label = population === 'sweep' ? '31 October 2026 admission reset'
      : population === 'older' ? 'older entries (a separate, earlier defect)'
        : 'entries with no usable timestamp'
    console.log(`\n  ${label}: ${counts.writes} in ${counts.projects} project(s)`)
    console.log(`    queue row said:   ${describeTally(counts.fromQueueRowState)}`)
    console.log(`    restored phase:   ${describeTally(counts.toState)}`)
    console.log(`    inferred:         ${counts.inferred}`)
  }
  if (summary.inferred > 0) {
    console.log(`\n${yellow(`${summary.inferred} of these are inferred, not read.`)} A \`complete\` queue row records`)
    console.log('neither `built` nor `not_required` — the worker distinguishes them and the row does')
    console.log('not — so a completed revision is restored as `built`. The third reading, `partial`,')
    console.log('has no producer in the current code, so this cannot mask a build that left error')
    console.log('pages standing.')
    // Only the latest revision can drive anything a person sees: the served
    // `buildStatus` is `projectRevisionStatus`'s verdict over the highest
    // `acceptSeq`, and the build-currency pill reads it. Elsewhere an inferred
    // phase is bookkeeping. Named, not just counted, so the projects are known
    // before the write rather than after.
    const atLatest = summary.inferredAtLatestRevision ?? 0
    if (atLatest === 0) {
      console.log(green('\nNone of the inferred restorations is a project\'s latest revision, so none of'))
      console.log(green('them can reach a build-currency display. The inference is invisible.'))
    } else {
      console.log(yellow(`\n${atLatest} of the inferred restorations IS a project's latest revision, so it drives`))
      console.log(yellow('the served `buildStatus` and the build-currency pill. Where the truth was'))
      console.log(yellow('`not_required`, that pill would read as rendered-and-current instead of'))
      console.log(yellow('"latest save produced no render":'))
      for (const entry of summary.inferredAtLatestRevisionProjects || []) {
        console.log(yellow(`  ${entry.project} ${String(entry.revision).slice(0, 12)} → ${entry.to} (${entry.population})`))
      }
    }
  }
  console.log(`\nLeft alone: ${summary.skipped} entr${summary.skipped === 1 ? 'y' : 'ies'}.`)
  printReconciliationSkips(summary)
  if (data.applied) {
    console.log(green(`\nBefore-state recorded at ${data.beforeStatePath} before the first write.`))
    if (summary.failed > 0) {
      console.error(red(`\n${summary.failed} of ${summary.planned} planned write(s) failed:`))
      for (const failure of data.failures || []) {
        console.error(red(`  ${failure.project} ${failure.revision}: ${failure.error}`))
      }
      process.exit(1)
    }
  } else {
    console.log('\nNothing was written. Re-run with --apply --evidence-dir <path> to restore these.')
  }
}

function describeTally(tally) {
  const entries = Object.entries(tally || {})
  if (!entries.length) return 'none'
  return entries.sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${key} ${count}`).join(', ')
}

function printReconciliationSkips(summary) {
  for (const [reason, count] of Object.entries(summary.skippedByReason || {}).sort(([a], [b]) => a.localeCompare(b))) {
    const why = {
      'already-settled': 'journal already agrees with its queue row',
      'worker-running': 'a worker is live for it; its own disposition is coming',
      'queue-row-live': 'the build is queued or running, so `pending` is the truth',
      'no-queue-row': 'no queue row, so no recoverable terminal state — not guessed',
      'settled-between-plan-and-write': 'a real build settled it after the plan was read',
      'unmapped-row-state': 'the row state maps to no phase; reported rather than written',
    }[reason] || reason
    console.log(`  ${count} — ${why}`)
  }
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function requiredClassroomSetupFlag(name) {
  const value = getFlag(name)
  if (!value) {
    console.error(`Missing required --${name}.`)
    console.error(COMMAND_HELP.classroom)
    process.exit(1)
  }
  return value
}

async function createOrUpdateClassroomProject({ name, title, mainFile, format }) {
  try {
    await createProjectApi({ name, title, documentRoots: declaredRoots([], mainFile, format || null) })
  } catch (error) {
    if (!error.message?.includes('already exists')) throw error
  }
}

function commitClassroomProjectSource(sourceDir, message) {
  execFileSync('git', ['init'], { cwd: sourceDir, stdio: 'pipe' })
  execFileSync('git', ['add', '--all'], { cwd: sourceDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '--allow-empty', '-m', message], {
    cwd: sourceDir,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'tlda classroom setup',
      GIT_AUTHOR_EMAIL: 'classroom-setup@tlda.local',
      GIT_COMMITTER_NAME: 'tlda classroom setup',
      GIT_COMMITTER_EMAIL: 'classroom-setup@tlda.local',
    },
  })
}

async function linkClassroomGitProject({ name, title, mainFile, format, sourceDir, documentRoots }) {
  commitClassroomProjectSource(sourceDir, `classroom setup: ${name}`)
  await createOrUpdateClassroomProject({ name, title, mainFile, format })
  const projectMetadata = await api('GET', `/api/projects/${encodeURIComponent(name)}`)
  // `--server` governs this command's git remote as well as its API calls,
  // exactly like the other project-link callers: without it the seed push
  // falls back to the daemon's own server. The per-call token rides the same
  // existing override seam — the gated sandbox daemon holds no RW token of
  // its own, so a passwordless push URL prompts and dies with `could not
  // read Password ... Device not configured`. The caller's token reaches the
  // push through the daemon's existing serverOverride path; nothing is
  // stored, and the git layer already redacts it from failure messages.
  return callLocalDaemonLifecycle('project-source-link', {
    project: name,
    sourceDir,
    projectMetadata,
    documentRoots,
    server: getFlag('server') || null,
    token: getToken(),
  }, { timeoutMs: 300000 })
}

async function cmdClassroomSetup() {
  if (hasFlag('help')) {
    console.log(COMMAND_HELP.classroom)
    return
  }
  await cliQuietWindowPrecheck('relink', 'tlda classroom setup')
  const courseId = requiredClassroomSetupFlag('course')
  const courseTitle = requiredClassroomSetupFlag('course-title')
  const instructorTokenFile = getFlag('instructor-token-file')
  if (hasFlag('instructor-token-file') && !instructorTokenFile) throw new Error('Missing required value for --instructor-token-file <path>')
  const instructorPreferredName = instructorTokenFile ? null : requiredClassroomSetupFlag('instructor-preferred-name')
  const instructorPronouns = getFlag('instructor-pronouns')
  const instructorLogin = instructorTokenFile ? null : requiredClassroomSetupFlag('instructor-login')
  const assignmentId = requiredClassroomSetupFlag('assignment')
  const assignmentTitle = requiredClassroomSetupFlag('assignment-title')
  const dueAt = requiredClassroomSetupFlag('due')
  const homeworkRoot = resolve(requiredClassroomSetupFlag('homework-root'))
  const homeworkPath = requiredClassroomSetupFlag('homework')
  const projectPrefix = getFlag('project-prefix') || `${courseId}-${assignmentId}`
  const sourceDocKey = getFlag('source') || `${projectPrefix}-source`
  const handoutDocKey = getFlag('handout') || `${projectPrefix}-handout`
  const solutionsDocKey = getFlag('solutions') || `${projectPrefix}-solutions`
  const solutionsVersion = getFlag('solutions-version')
  const quartoBin = getFlag('quarto-bin') || 'quarto'
  const handoutGenerator = requiredClassroomSetupFlag('handout-generator')
  let classroomToken = null
  if (instructorTokenFile) {
    const tokenPath = resolve(instructorTokenFile)
    try {
      classroomToken = readFileSync(tokenPath, 'utf8').trim()
    } catch (error) {
      throw new Error(`Cannot read instructor token file ${tokenPath}: ${error.code || 'read failed'}`)
    }
    if (!classroomToken || /\s/.test(classroomToken)) throw new Error(`Instructor token file ${tokenPath} must contain one nonempty token`)
    // Membership is checked before rendering or linking anything. A bad,
    // student, or other-course credential never falls back to bootstrap.
    const principal = await api('GET', `/api/classroom/me?course=${encodeURIComponent(courseId)}`, null,
      { headers: { 'x-tlda-student-token': classroomToken } })
    if (principal?.role !== 'instructor' || principal.courseId !== courseId) {
      throw new Error(`Course ${courseId} requires its existing instructor credential; resolved role: ${principal?.role || 'none'}`)
    }
  }
  const outDir = getFlag('work-dir')
    ? resolve(getFlag('work-dir'))
    : mkdtempSync(join(tmpdir(), 'tlda-classroom-'))

  const started = Date.now()
  const elapsed = () => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`
  const onProgress = ({ message, raw }) => {
    if (raw) {
      for (const line of message.split('\n')) {
        if (line.trim()) process.stderr.write(`${dim(`  ${elapsed()} │ ${line.trim()}`)}\n`)
      }
      return
    }
    process.stderr.write(`${dim(elapsed())} ${message}\n`)
  }

  console.log(`Working in ${outDir}`)
  // The first daemon call comes after the renders, which take tens of minutes.
  // A daemon that does not serve `--server` refuses the link then, so ask it
  // now: the daemon checks the named server before it reads anything else.
  await callLocalDaemonLifecycle('project-source-link', {
    project: sourceDocKey,
    sourceDir: join(outDir, '.classroom-projects', sourceDocKey),
    preflightOnly: true,
    server: getFlag('server') || null,
  })
  const rendered = await renderHomeworkVariants({
    sourceRoot: homeworkRoot,
    outDir,
    homeworkPath,
    title: courseTitle,
    outputStem: assignmentId,
    quartoBin,
    handoutGenerator,
    solutionFilter: getFlag('solution-filter'),
    supportFiles: getFlagAll('support-file'),
    extensions: getFlagAll('extension'),
    routing: { server: getServer(), assignmentId },
    onProgress,
  })
  const handoutFilter = getFlag('handout-filter') || rendered.handoutGenerator
  const solutionFilter = rendered.solutionFilter
  const bookDir = join(rendered.outDir, '_book')
  const projectRoot = join(rendered.outDir, '.classroom-projects')
  const sourceDir = join(projectRoot, sourceDocKey)
  const handoutDir = join(projectRoot, handoutDocKey)
  const solutionDir = join(projectRoot, solutionsDocKey)
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(handoutDir, { recursive: true })
  mkdirSync(solutionDir, { recursive: true })

  const handoutSourceDir = `${dirname(rendered.handoutSource)}/`
  copyClassroomFiles(rendered.outDir, sourceDir, relPath => (
    rendered.copiedFiles.includes(relPath)
      || (relPath.startsWith(handoutSourceDir)
        && !relPath.includes('_cache/')
        && !relPath.includes('_files/'))
  ))
  copyRenderedVariantProject(bookDir, handoutDir, rendered.handoutOutput, rendered.solutionOutput)
  copyRenderedVariantProject(bookDir, solutionDir, rendered.solutionOutput, rendered.handoutOutput)

  // The source project's build renders a homework master as a pair: the
  // master and the handout companion beside it, which the course's own
  // build generates in pre-render. This staged tree carries no pre-render,
  // so setup generates the companion with the course's generator in its
  // page mode before linking. Matching the build's own pair predicate:
  // only a master it would pair needs one.
  const isHomeworkMaster = /^homework\/[^/]+\.qmd$/i.test(rendered.homeworkPath)
    && !/\.(?:handout|solutions)\.qmd$/i.test(rendered.homeworkPath)
  if (isHomeworkMaster) {
    const companionPath = `${rendered.homeworkPath.replace(/\.qmd$/i, '')}.handout.qmd`
    onProgress({ message: `Generating handout companion: ${companionPath}` })
    try {
      execFileSync('python3', [
        join(sourceDir, rendered.handoutGenerator), '--web',
        join(sourceDir, rendered.homeworkPath), join(sourceDir, companionPath),
      ], { cwd: sourceDir, stdio: 'pipe' })
    } catch (error) {
      throw new Error(`classroom setup could not generate ${companionPath} with ${rendered.handoutGenerator}: ${error.stderr?.toString() || error.message}`)
    }
  }

  // Only the server and daemon calls are retried. Rendering is minutes of Quarto
  // per variant and depends on nothing that a retry would change, so a daemon
  // timeout on the last link used to re-render the whole assignment — which is
  // what a caller sees as a command that never finishes.
  await publishClassroomAssignment({
    rendered, courseId, courseTitle, instructorPreferredName, instructorPronouns, instructorLogin, assignmentId, assignmentTitle, dueAt,
    sourceDocKey, handoutDocKey, solutionsDocKey, solutionsVersion,
    handoutFilter, solutionFilter, sourceDir, handoutDir, solutionDir, classroomToken, onProgress,
  })
}

// Re-runnable: creating a project that exists is ignored, git init and an empty
// commit converge, and each link is the same call with the same bytes.
async function publishClassroomAssignment({
  rendered, courseId, courseTitle, instructorPreferredName, instructorPronouns, instructorLogin, assignmentId, assignmentTitle, dueAt,
  sourceDocKey, handoutDocKey, solutionsDocKey, solutionsVersion,
  handoutFilter, solutionFilter, sourceDir, handoutDir, solutionDir, classroomToken = null, onProgress,
}) {
  onProgress({ message: `Linking project 1 of 3: ${sourceDocKey}` })
  await finishCliOperation('classroom source link', () => linkClassroomGitProject({
    name: sourceDocKey,
    title: `${assignmentTitle} source`,
    mainFile: rendered.homeworkPath,
    format: 'qmd',
    sourceDir,
    documentRoots: [rendered.homeworkPath],
  }))
  onProgress({ message: `Linking project 2 of 3: ${handoutDocKey}` })
  await finishCliOperation('classroom handout link', () => linkClassroomGitProject({
    name: handoutDocKey,
    title: `${assignmentTitle} handout`,
    mainFile: rendered.handoutOutput,
    format: 'html',
    sourceDir: handoutDir,
    documentRoots: [rendered.handoutOutput],
  }))
  onProgress({ message: `Linking project 3 of 3: ${solutionsDocKey}` })
  await finishCliOperation('classroom solutions link', () => linkClassroomGitProject({
    name: solutionsDocKey,
    title: `${assignmentTitle} solutions`,
    mainFile: rendered.solutionOutput,
    format: 'html',
    sourceDir: solutionDir,
    documentRoots: [rendered.solutionOutput],
  }))

  onProgress({ message: `Recording course, assignment, and frozen handout` })
  const course = classroomToken ? { id: courseId, title: courseTitle } : await api('POST', '/api/classroom/courses', {
    id: courseId,
    title: courseTitle,
    preferredName: instructorPreferredName,
    ...(instructorPronouns == null ? {} : { pronouns: instructorPronouns }),
    instructorDisplayName: instructorPreferredName,
    instructorUniversityLogin: instructorLogin,
  })
  // The first setup mints the instructor row and returns its per-person token
  // once; the remaining setup calls are instructor-gated, so they carry the
  // minted token as the classroom identity for this run — the bearer admitted
  // the bootstrap, it does not resolve to an instructor. The token stays in
  // memory for this run only: it is never printed, never stored, never placed
  // anywhere by this command.
  //
  // Existing-course runs carry the privately read and preflighted instructor
  // credential instead. They do not POST a course or mint/rotate an identity.
  classroomToken ||= course?.token || null
  if (!classroomToken) {
    throw new Error(
      `Course ${courseId} is already bootstrapped: the course response carried no instructor token, ` +
      `and setup without --instructor-token-file is unsupported for a second run. ` +
      `Use --instructor-token-file <path> with that course's existing instructor credential.`,
    )
  }
  const classroomHeaders = { 'x-tlda-student-token': classroomToken }
  const setupRecords = classroomSetupRecords({ rendered, assignmentId, assignmentTitle, dueAt,
    solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter })
  const assignment = await api('POST', `/api/classroom/courses/${encodeURIComponent(courseId)}/assignments`, setupRecords.assignment, { headers: classroomHeaders })
  // The frozen template is read as SOURCE TEXT, not served: strayAnswers diffs
  // the student's uploaded QMD against it line by line, and missingAnswers reads
  // the answer-block ids out of it. So it has to be a QMD, and specifically the
  // one the student started from — the GENERATED HANDOUT QMD in the source
  // project's immutable build tree. The rendered handout project contains
  // HTML assets, not this QMD or the tooling needed to derive its archive.
  //
  // It could not be named before: classroomTemplateSource read the project's
  // mainFile and nothing else, and the handout project's mainFile is the
  // rendered HTML, whose lines never match a QMD's. Freezing THAT made the
  // document's own narrative read as text the student typed under an unanswered
  // box — a 422 refusing a correct hand-in. Freezing the master instead avoided
  // the 422 and cost the other half: the master has no answer blocks at all, so
  // missingAnswers extracted zero ids from it and could not fire, silently,
  // against a rule Skip stated — students should not be deleting answer blocks.
  // Naming the file is what lets both checks have the document they need.
  //
  // A source build may still be running after all three daemon links have been
  // accepted. Retry only this readiness-dependent request: retrying the whole
  // publish operation creates a new source revision each time and restarts the
  // very build this request is waiting for.
  const templateFile = rendered.handoutSource
  const frozen = await finishCliOperation('classroom template freeze', () => api('PUT', `/api/classroom/assignments/${encodeURIComponent(assignmentId)}/template`, setupRecords.template, { headers: classroomHeaders }))

  console.log(green('Classroom setup complete.'))
  console.log(`Course: ${course.title || courseTitle} (${course.id || courseId})`)
  console.log(`Assignment: ${assignment.title || assignmentTitle} (${assignment.id || assignmentId})`)
  console.log(`Due: ${assignment.dueAt || dueAt}`)
  console.log(`Template frozen: ${frozen.templateDocKey || sourceDocKey}/${frozen.templateFile || templateFile}@${frozen.templateVersion || '(server version)'}`)
  console.log(`Handout: ${handoutDocKey}`)
  console.log(`Source: ${assignment.sourceDocKey || sourceDocKey}`)
  console.log(`Generated from: ${rendered.homeworkPath}`)
  console.log(`Filters: handout=${assignment.handoutFilter || handoutFilter}; solution=${assignment.solutionFilter || solutionFilter}`)
  console.log(`Solutions: ${assignment.solutionsDocKey || solutionsDocKey}${assignment.solutionsVersion ? `@${assignment.solutionsVersion}` : ''}`)
  console.log()
  console.log('Next paths:')
  // `project` is not decoration: ClassroomRegistration renders "Continue to
  // class" only when it is present, so a registration path without it registers
  // the student and then offers them nowhere to go.
  //
  // It is the HANDOUT, because this is the project the student opens.
  // The source project's mainFile is the master QMD — solutions included — and
  // nothing stops them reading it: solutionDocumentAccess only restricts a key
  // that assignmentsForSolutionsDoc matches, and a source key is neither a
  // solutions doc nor a submission, so it answers {restricted: false, allowed:
  // true} for a student as readily as for an instructor. The guarantee that the
  // student gets the blanked document was being enforced on the artifact the
  // generator produced and not on the route that hands it to them.
  //
  // This is not the frozen template, which is a different thing for a different
  // reader: that is read as source text server-side and diffed against the
  // student's uploaded QMD, so it stays the source. The student never opens it.
  console.log(`  Registration: ?workspace=classroom-register&course=${encodeURIComponent(courseId)}&project=${encodeURIComponent(handoutDocKey)}`)
  console.log(`  Gradebook:    ?workspace=classroom-gradebook&course=${encodeURIComponent(courseId)}`)
  console.log(`  Student work: ?workspace=classroom-work&assignment=${encodeURIComponent(assignmentId)}`)
  // The instructor's own way into the browser. The marking path above is gated
  // on a classroom instructor identity, which no browser holds after setup —
  // the minted token is in this process's memory and nowhere else. So setup
  // spends it on one last call: mint a single-use ten-minute handoff code for
  // this assignment and print the opaque URL. The raw token never appears in
  // the output; opening the URL is what logs the browser in.
  const handoff = await api('POST', `/api/classroom/courses/${encodeURIComponent(courseId)}/instructor-handoff`, {
    assignment: assignmentId,
  }, { headers: classroomHeaders })
  const markingUrl = new URL(handoff.handoffUrl)
  markingUrl.searchParams.delete('handoff')
  console.log(`  Marking:      ${markingUrl}`)
  console.log(`  Instructor login: ${handoff.handoffUrl}`)
}

// The instructor's way back in after the first setup: the server rotates the
// instructor's per-person token and mints a single-use handoff with it. Only
// the handoff URL is printed. Explicit export alone saves the new token to a
// newly created private file; the credential is never printed.
async function cmdClassroomLogin() {
  const usage = 'Usage: tlda classroom login --course <id> [--assignment <id>] [--login <instructor university login>] [--instructor-token-out <new-private-path>]'
  if (hasFlag('help')) {
    console.log(usage)
    return
  }
  const courseId = getFlag('course')
  if (!courseId) {
    console.error(usage)
    process.exit(1)
  }
  const login = getFlag('login')
  const assignment = getFlag('assignment')
  const tokenOut = getFlag('instructor-token-out')
  if (hasFlag('instructor-token-out') && !tokenOut) throw new Error('Missing required value for --instructor-token-out <new-private-path>; recovery was not requested')
  let tokenFd = null
  if (tokenOut) {
    // Reserve the actual destination before a request can rotate anything.
    // wx also refuses directories, existing files and dangling symlinks.
    try {
      tokenFd = openSync(resolve(tokenOut), 'wx', 0o600)
      fchmodSync(tokenFd, 0o600)
    } catch (error) {
      if (tokenFd !== null) { closeSync(tokenFd); unlinkSync(resolve(tokenOut)) }
      throw new Error(`Cannot create new private instructor credential file (${error.code || 'file error'}); recovery was not requested`)
    }
  }
  let result
  try {
    result = await api('POST', `/api/classroom/courses/${encodeURIComponent(courseId)}/instructor-recovery`, {
      ...(login ? { universityLogin: String(login).trim().toLowerCase() } : {}),
      ...(assignment ? { assignment } : {}),
      ...(tokenOut ? { exportInstructorToken: true } : {}),
    })
    if (tokenOut) {
      if (!/^[a-f0-9]{64}$/.test(result.instructorToken || '')) throw new Error('Recovery did not return an instructor credential')
      writeFileSync(tokenFd, `${result.instructorToken}\n`)
      fsyncSync(tokenFd)
      closeSync(tokenFd)
      tokenFd = null
    }
  } catch (error) {
    if (!tokenOut) throw error
    if (tokenFd !== null) { try { closeSync(tokenFd) } catch { /* report the export failure below */ } }
    let cleanup = 'No credential file was retained.'
    try { unlinkSync(resolve(tokenOut)) } catch { cleanup = 'The incomplete private output file could not be removed.' }
    // HTTP error bodies and write errors can contain response data. Never
    // print them on this credential-bearing path, or retry a possible rotation.
    throw new Error(`Instructor credential export did not complete${Number.isInteger(error.status) ? ` (HTTP ${error.status})` : ''}; the instructor token may have changed. ${cleanup}`)
  }
  if (tokenOut) console.log(`Instructor credential saved to ${resolve(tokenOut)} (0600). Use it with setup --instructor-token-file.`)
  console.log(`Instructor: ${result.instructor.displayName} (${result.instructor.id})`)
  console.log(`Open this in the browser you want to mark from. Single use; expires ${result.expiresAt}.`)
  console.log(`  ${result.handoffUrl}`)
  console.log(dim('The previous instructor token no longer resolves; browsers already signed in stay signed in.'))
}

const CLASSROOM_NEW_USAGE = `Usage: tlda classroom new <${CLASSROOM_NEW_KINDS.join('|')}> <name> [--course-dir <dir>] [--title "Title"] [--assignment <id>] [--unscheduled | --backup] [--existing]

  Starts one course item the canonical way: <decks|chapters|homework>/<name>.qmd
  on a new branch tlda/<name> from course main, checked out at
  <course checkout>/_projects/<name>, with template front matter
  (title, tlda-role: main; a deck takes the course's own revealjs format; a
  homework starts with tlda-classroom-server, tlda-classroom-assignment and
  withhold-solutions: true) committed on that branch.
  Then creates project <name> and links it to that checkout, as tlda book link does.

  --existing: the source is already on course main with no project. Cuts the
  same branch and checkout from main without writing a template (it keeps its
  own front matter and title), then creates and links its project.

  The item must be on the schedule: bin/schedule.json at main names it as a
  session's primary or links it from a row. Pass --unscheduled or --backup when
  it deliberately has no session. Refuses, before writing anything, when the
  item already exists on main, on any tlda/* branch, in any checkout, or as a project.

  --course-dir  Any checkout of the course repository (default: the current directory).`

async function cmdClassroomNew() {
  if (hasFlag('help')) {
    console.log(CLASSROOM_NEW_USAGE)
    return
  }
  const kind = getPositional(1)
  const name = getPositional(2)
  if (!kind || !name || getPositional(3)) {
    console.error(CLASSROOM_NEW_USAGE)
    process.exit(1)
  }
  if (hasFlag('unscheduled') && hasFlag('backup')) {
    console.error(red('Pass --unscheduled or --backup, not both'))
    process.exit(1)
  }
  const scheduling = hasFlag('unscheduled') ? 'unscheduled' : hasFlag('backup') ? 'backup' : null
  let exists = false
  try {
    await api('GET', `/api/projects/${encodeURIComponent(name)}`)
    exists = true
  } catch (error) {
    if (retryableCliOperationError(error) || error?.status !== 404) throw error
  }
  if (exists) {
    console.error(red(`Project ${name} already exists on ${getServer()}; nothing was created`))
    process.exit(1)
  }
  let item
  try {
    item = scaffoldCourseItem({
      courseDir: resolve(getFlag('course-dir') || '.'),
      kind,
      name,
      title: getFlag('title') || null,
      scheduling,
      assignmentId: hasFlag('assignment') ? (getFlag('assignment') ?? '') : null,
      existing: hasFlag('existing'),
    })
  } catch (error) {
    console.error(red(error.message))
    process.exit(1)
  }
  console.log(`${green('+')} ${item.path} on ${item.branch} ${dim(`from main ${item.mainRevision.slice(0, 12)}, commit ${item.commit.slice(0, 12)}`)}`)
  console.log(`    ${dim(item.worktree)}`)
  console.log(item.scheduling.dates
    ? `    scheduled: ${item.scheduling.dates.join(', ')}`
    : `    ${item.scheduling.mode}: no session in bin/schedule.json`)
  if (item.inBookChapters === false) {
    console.log(`    added ${item.path} to book.chapters of ${item.quartoConfig} on ${item.branch}`)
  }
  if (item.inSlidesRender === false) {
    console.log(`    added ${item.path} to project.render of _quarto-slides.yml on ${item.branch}`)
  }
  // The checkout is already made and committed; a failure here leaves a
  // complete item with no project, and says so with the way to finish it.
  const linkFailure = what => error => {
    throw Object.assign(new Error(`${what} failed after ${item.path} was committed on ${item.branch} at ${item.worktree}: ${error?.message || error}. `
      + `The checkout is complete; to finish: cd ${item.worktree} && tlda project link ${name} ${item.path}`), { status: error?.status, code: error?.code })
  }
  await createProjectApi({ name, title: item.title, documentRoots: [{ path: item.path, format: 'qmd' }] }).catch(linkFailure('Creating project'))
  const projectMetadata = await api('GET', `/api/projects/${encodeURIComponent(name)}`).catch(linkFailure('Reading the new project'))
  await callLocalDaemonLifecycle('project-source-link', {
    project: name,
    sourceDir: item.worktree,
    projectMetadata,
    documentRoots: [item.path],
    server: getFlag('server') || null,
  }).catch(linkFailure('Linking the checkout'))
  console.log(`${green('+')} project ${name} ${dim(`live root ${item.path}`)}`)
  console.log(`Open in tlda: ${getServer()}/?project=${encodeURIComponent(name)}`)
}

async function cmdClassroomRepair() {
  if (hasFlag('help')) {
    console.log('Usage: tlda classroom repair --course <id> --student <university login> [--project <project>] [--assignment <id>]')
    return
  }
  const courseId = getFlag('course')
  const student = getFlag('student')
  if (!courseId || !student) {
    console.error('Usage: tlda classroom repair --course <id> --student <university login> [--project <project>] [--assignment <id>]')
    process.exit(1)
  }
  // Registered students are keyed `<course>:<login>`; a student id given whole
  // (it contains the colon) is used as is.
  const studentId = String(student).includes(':') ? String(student) : `${courseId}:${String(student).trim().toLowerCase()}`
  const body = {}
  if (getFlag('project')) body.project = getFlag('project')
  if (getFlag('assignment')) body.assignmentId = getFlag('assignment')
  const result = await api('POST', `/api/classroom/courses/${encodeURIComponent(courseId)}/students/${encodeURIComponent(studentId)}/repair-link`, body)
  console.log(`Student: ${result.student.displayName} (${result.student.id})`)
  console.log(`Send them this link. Single use; expires ${result.expiresAt}.`)
  console.log(`  ${result.repairUrl}`)
}

async function cmdClassroomAssignments() {
  if (hasFlag('help')) {
    console.log('Usage: tlda classroom assignments --course <id>')
    return
  }
  const courseId = getFlag('course')
  if (!courseId) { console.error('Usage: tlda classroom assignments --course <id>'); process.exit(1) }
  const { assignments } = await api('GET', `/api/classroom/courses/${encodeURIComponent(courseId)}/assignments`)
  if (!assignments.length) { console.log(dim(`Course ${courseId} has no assignments.`)); return }
  for (const a of assignments) {
    const markable = a.solutionsDocKey && a.bookPageFile
    console.log(`${bold(a.id)}  ${a.title}  due ${a.dueAt}`)
    console.log(markable
      ? `  marking: ${a.solutionsDocKey} / ${a.bookPageFile}`
      : dim(`  marking: not attached (run tlda classroom attach --course ${courseId} --assignment ${a.id} --solutions <project>)`))
  }
}

async function cmdClassroomAttach() {
  if (hasFlag('help')) {
    console.log('Usage: tlda classroom attach --course <id> --assignment <id> --solutions <project> [--page <file.html>]')
    return
  }
  const courseId = getFlag('course')
  const assignmentId = getFlag('assignment')
  const solutions = getFlag('solutions')
  if (!courseId || !assignmentId || !solutions) {
    console.error('Usage: tlda classroom attach --course <id> --assignment <id> --solutions <project> [--page <file.html>]')
    process.exit(1)
  }
  const body = { solutionsDocKey: solutions }
  if (getFlag('page')) body.bookPageFile = getFlag('page')
  const a = await api('POST', `/api/classroom/courses/${encodeURIComponent(courseId)}/assignments/${encodeURIComponent(assignmentId)}/solutions`, body)
  console.log(`${bold(a.id)} now marks against ${a.solutionsDocKey} / ${a.bookPageFile}`)
}

async function cmdClassroom() {
  const sub = getPositional(0)
  if (!sub || sub === '--help') {
    console.log(`tlda classroom — classroom course and assignment setup

${formatCommandRows(CLASSROOM_COMMANDS)}`)
    return
  }
  switch (sub) {
    case 'setup': await cmdClassroomSetup(); break
    case 'login': await cmdClassroomLogin(); break
    case 'repair': await cmdClassroomRepair(); break
    case 'assignments': await cmdClassroomAssignments(); break
    case 'attach': await cmdClassroomAttach(); break
    case 'new': await cmdClassroomNew(); break
    default:
      console.error(`Unknown tlda classroom subcommand: ${sub}`)
      process.exit(1)
  }
}

async function cmdDelete() {
  const name = getPositional(0)
  if (!name) { console.error('Usage: tlda project delete <name>'); process.exit(1) }

  const result = await deleteProjectAndLocalBinding(name)
  console.log(result.deleted
    ? green(`Project "${name}" deleted.`)
    : dim(`Project "${name}" is already absent.`))
}

export async function deleteProjectAndLocalBinding(name, {
  apiImpl = api,
  lifecycleImpl = callLocalDaemonLifecycle,
} = {}) {
  let deleted = true
  try {
    await apiImpl('DELETE', `/api/projects/${name}`)
  } catch (error) {
    if (Number(error?.status) !== 404) throw error
    deleted = false
  }
  let binding
  try {
    binding = await lifecycleImpl('project-source-unlink', { project: name })
  } catch (error) {
    const serverState = deleted ? 'deleted on the server' : 'already absent from the server'
    throw new Error(`Project "${name}" was ${serverState}, but the local source binding could not be removed (${error.message}). Re-run the same command once the daemon is up.`, { cause: error })
  }
  return { deleted, binding }
}

async function fetchAgentsByExactCwd(cwd, { apiImpl = api } = {}) {
  const agents = []
  let cursor = null
  do {
    const query = new URLSearchParams({
      limit: '500',
    })
    if (cursor) query.set('cursor', cursor)
    const page = await apiImpl('GET', `/api/fleet-table?${query.toString()}`)
    agents.push(...(Array.isArray(page?.agents) ? page.agents : []))
    cursor = page?.nextCursor || null
  } while (cursor)
  return agents.filter(agent => resolve(agent.cwd || '') === cwd)
}

async function cmdMoveProject() {
  if (!hasFlag('dry-run')) await cliQuietWindowPrecheck('relink', 'tlda project move')
  const name = getPositional(0) || await inferProjectName()
  const targetConfig = getPositional(1)
  if (!name || !targetConfig) {
    console.error('Usage: tlda project move <project> <config>')
    process.exit(1)
  }
  const selectedConfig = getActiveEnvName()
  const target = resolveConfig(targetConfig)
  let project = await api('GET', `/api/projects/${encodeURIComponent(name)}`)
  if (!project.sourceDir) throw new Error(`Project "${name}" has no local source directory; cannot change daemon ownership.`)
  const sourceDir = resolve(project.sourceDir)
  const projectWorlds = readProjectWorlds(projectWorldsPath(CONFIG_DIR))
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
  const recordedSourceConfig = projectWorlds[sourceDir]
  const sourceConfig = recordedSourceConfig && daemonConfig.environments?.values?.[recordedSourceConfig]
    ? recordedSourceConfig
    : selectedConfig
  const alreadyOwned = sourceConfig === targetConfig
  if (sourceConfig !== selectedConfig) {
    const source = resolveConfig(sourceConfig)
    project = await apiAt(source.store.http.replace(/\/+$/, ''), 'GET', `/api/projects/${encodeURIComponent(name)}`)
  }
  if (!existsSync(sourceDir)) throw new Error(`Project source directory does not exist: ${sourceDir}`)
  const targetServer = target.store.http.replace(/\/+$/, '')
  const associatedAgents = await fetchAgentsByExactCwd(sourceDir)
  if (hasFlag('dry-run')) {
    console.log(`[dry-run] would ${alreadyOwned ? 'ensure' : 'move'} project "${name}" ${alreadyOwned ? `in ${targetConfig}` : `from ${sourceConfig} to ${targetConfig}`}`)
    console.log(`  working directory stays: ${sourceDir}`)
    console.log(`  daemon ownership becomes: ${targetConfig}`)
    console.log(`  target viewer: ${targetServer}/?project=${encodeURIComponent(name)}`)
    if (associatedAgents.length) {
      console.log(`  associated agents: ${associatedAgents.map(agent => agent.friendly_name || agent.name || agent.id).join(', ')}`)
      for (const agent of associatedAgents) {
        await moveAgentToEnvironment({ agent, targetEnv: targetConfig, sourceEnv: sourceConfig, dryRun: true, logPrefix: '  ' })
      }
    } else {
      console.log('  associated agents: none')
    }
    return
  }

  try {
    await apiAt(targetServer, 'POST', '/api/projects', {
      name: project.name,
      title: project.title || project.name,
      documentRoots: project.documentRoots,
      sourceDir,
    })
  } catch (e) {
    if (!String(e.message).includes('already exists')) throw e
  }
  writeProjectWorld(projectWorldsPath(CONFIG_DIR), sourceDir, targetConfig)

  const daemonEnv = { ...process.env, TLDA_ENV: targetConfig }
  delete daemonEnv.TLDA_SERVER
  delete daemonEnv.TLDA_SYNC_SERVER
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'daemon', 'restart', '--env', targetConfig], {
    cwd: FLEET_DAEMON_MAIN_ROOT,
    stdio: 'inherit',
    env: daemonEnv,
  })
  await callLocalDaemonLifecycle('project-source-link', {
    project: name,
    sourceDir,
    projectMetadata: await apiAt(targetServer, 'GET', `/api/projects/${encodeURIComponent(name)}`),
  }, { socketPath: fleetDaemonSocketForConfig(targetConfig), timeoutMs: 120000 })

  console.log(green(`${alreadyOwned ? 'Confirmed' : 'Moved'} project "${name}" ${alreadyOwned ? `in ${targetConfig}` : `from ${sourceConfig} to ${targetConfig}`}.`))
  console.log(dim(`  Working directory unchanged: ${sourceDir}`))
  console.log(dim(`  Daemon ownership: ${targetConfig}`))
  console.log(dim(`  Target viewer: ${targetServer}/?project=${encodeURIComponent(name)}`))
  console.log(green(`  ${targetConfig} daemon world is running.`))
  if (!associatedAgents.length) {
    console.log(dim('  Associated agents: none'))
    return
  }
  console.log(`Moving ${associatedAgents.length} associated agent${associatedAgents.length === 1 ? '' : 's'} whose cwd is ${sourceDir}:`)
  const moved = []
  for (const agent of associatedAgents) {
    const result = await moveAgentToEnvironment({ agent, targetEnv: targetConfig, sourceEnv: sourceConfig, logPrefix: '  ' })
    moved.push(result)
  }
  console.log(green(`  Associated agents moved: ${moved.map(result => result.name).join(', ')}`))
}

async function cmdRenameProject() {
  const name = getPositional(0) || await inferProjectName()
  const dirFlag = getFlag('dir')
  const nameFlag = getFlag('name')
  const titleFlag = getFlag('title') ?? getPositional(1)
  if (nameFlag != null) {
    // The project's name itself: the server, its rows and every linked
    // checkout move to it, in phases (server/lib/project-rename-operation.mjs).
    const to = String(nameFlag).trim()
    if (!name || !to || titleFlag != null || dirFlag != null) {
      console.error('Usage: tlda project rename <project> --name <new-name>   (--name runs on its own)')
      process.exit(1)
    }
    const { renameFailureLines, renameReportLines } = await import('./lib/project-rename.mjs')
    try {
      const report = await api('POST', `/api/projects/${encodeURIComponent(name)}/rename`, { newName: to }, { timeoutMs: 10 * 60 * 1000 })
      for (const line of renameReportLines(report)) console.log(`  ${line}`)
      console.log(green(`Renamed project "${name}" to "${to}". Links to ${name} lead to ${to}; the name ${name} stays reserved for it.`))
    } catch (error) {
      for (const line of renameFailureLines(error, name, to)) console.error(line)
      process.exit(1)
    }
    return
  }
  if (!name || (!titleFlag && !dirFlag)) {
    console.error('Usage: tlda project rename <project> [--title "Title"] [--dir <name-or-path>] | --name <new-name>')
    process.exit(1)
  }
  if (titleFlag != null) {
    const title = String(titleFlag).trim()
    if (!title) throw new Error('--title must be a non-empty string')
    const result = await api('PATCH', `/api/projects/${encodeURIComponent(name)}/title`, { title })
    console.log(green(`Renamed project "${name}" title to "${result.title}".`))
  }
  if (dirFlag != null) {
    const target = String(dirFlag).trim()
    if (!target) throw new Error('--dir must be a non-empty directory name or path')
    const current = await api('GET', `/api/projects/${encodeURIComponent(name)}/directory`)
    const isBareName = !target.includes('/') && !target.includes('\\') && target !== '.' && target !== '..'
    const body = isBareName
      ? { directoryName: target, expectedSourceDir: current.sourceDir, bindingId: current.bindingId }
      : { destinationDir: resolve(target), expectedSourceDir: current.sourceDir, bindingId: current.bindingId }
    const moved = await api('PATCH', `/api/projects/${encodeURIComponent(name)}/directory`, body)
    console.log(green(`Renamed directory for "${name}": ${current.sourceDir} → ${moved.sourceDir}`))
  }
}

async function cmdMcpSetup() {
  const configName = getActiveEnvName()
  const mcp = managedMcpCommand({ envName: configName })
  const outPath = join(process.cwd(), '.mcp.json')
  const before = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '{}'
  const existing = JSON.parse(before)
  writeFileSync(outPath, reconcileJsonMcpText(before, {
    ...mcp, env: { ...existing.mcpServers?.tlda?.env, TLDA_ENV: configName },
  }, { create: true }))
  console.log(`Wrote ${outPath}`)
  console.log(`  tlda MCP:  ${mcp.args[0]}`)
  console.log(`  config:    ${configName}`)
  console.log()
  console.log('Open a new harness session in this directory to load the tlda tools.')
}

function cmdMcp() {
  const envName = getActiveEnvName()
  const mcp = managedMcpCommand({ envName })
  if (hasFlag('dry-run')) { console.log(JSON.stringify(mcp)); return }
  // Replace this CLI process: stdio, signals and exit status belong directly
  // to the deployed MCP, even when tlda on PATH comes from a source install.
  process.execve(mcp.command, [mcp.command, ...mcp.args], { ...process.env, TLDA_ENV: envName })
}

function printEnvironments() {
  const environments = listEnvironments()
  console.log('Environments:')
  for (const env of environments) {
    console.log(`  ${env.active ? '* ' : '  '}${env.name}${env.active ? ' (active)' : ''}`)
  }
  console.log()
  console.log('Use --env <name> with any tlda command to use a different environment for that run.')
  console.log(`Settings: ${CONFIG_DIR}/daemon.yaml`)
}

async function cmdConfig() {
  const sub = getPositional(0)
  if (sub === 'apply') {
    await cmdConfigApply()
  } else if (sub === 'init') {
    for (const { path, created } of initConfig()) {
      console.log(created ? `${green('✓')} created ${path}` : `${dim('·')} ${path} already exists — unchanged`)
    }
    console.log()
    printEnvironments()
  } else if (sub === 'set') {
    const key = getPositional(1)
    const value = getPositional(2)
    if (!key || !value) { console.error('Usage: tlda config set <key> <value>'); process.exit(1) }
    if (key !== 'browser') throw new Error('cli.yaml supports only the browser preference')
    saveCliConfig({ ...loadCliConfig(), browser: value })
    console.log(`Set ${key} = ${value}`)
  } else if (sub === 'get') {
    const key = getPositional(1)
    const config = loadCliConfig()
    console.log(key ? (config[key] || '') : JSON.stringify(config, null, 2))
  } else {
    printEnvironments()
    console.log(`CLI config: ${CONFIG_DIR}/cli.yaml`)
  }
}

async function cmdAuth() {
  const sub = getPositional(0)

  if (hasFlag('help')) {
    console.log('Usage: tlda config auth [init|show]')
    console.log('  init   Generate and save new tokens')
    console.log('  show   Show current tokens')
    return
  }

  if (sub === 'init') {
    const tokenRw = randomBytes(24).toString('base64url')
    const tokenRead = randomBytes(24).toString('base64url')
    // Tokens live in their own tokens.json — never config.json or daemon.yaml.
    saveTokens({ tokenRw, tokenRead })

    console.log(green('Tokens generated and saved to tokens.json.'))
    console.log()
    console.log(`  RW token:   ${bold(tokenRw)}`)
    console.log(`  Read token: ${bold(tokenRead)}`)
    console.log()
    console.log(dim(`CLI config: ${CONFIG_DIR}/cli.yaml`))
    console.log(dim(`Restart the server for tokens to take effect.`))
    return
  }

  if (sub === 'show') {
    console.log(`  RW token:   ${getRwToken() || dim('(not set)')}`)
    console.log(`  Read token: ${getReadToken() || dim('(not set)')}`)
    return
  }

  console.log('Usage: tlda config auth [init|show]')
  console.log('  init   Generate and save new tokens')
  console.log('  show   Show current tokens')
}


function cmdCompletions() {
  // Fetch project names at completion time via a helper function in the script
  const commandEntries = TOP_LEVEL_COMMANDS
    .map(([name, description]) => `    '${name}:${description}'`)
    .join('\n')
  const projectSubs = PROJECT_COMMANDS.map(([name]) => `'${name}'`).join(' ')
  const serverSubs = SERVER_COMMANDS.map(([name]) => `'${name}'`).join(' ')
  const daemonSubs = DAEMON_COMMANDS.map(([name]) => `'${name}'`).join(' ')
  const botSubs = BOT_COMMANDS.map(([name]) => `'${name}'`).join(' ')
  const agentSubs = [
    'list', 'mint', 'wake', 'reanimate', 'move', 'set-mint-machine',
    'attach', 'hibernate', 'dismiss', 'mode', 'permission', 'permissions', 'models',
  ].map(s => `'${s}'`).join(' ')
  const configSubs = ['init', 'apply', 'set', 'get', 'setup', 'mcp-setup', 'auth'].map(s => `'${s}'`).join(' ')

  console.log(`#compdef tlda
# Install: tlda completions > ~/.zsh/completions/_tlda && fpath=(~/.zsh/completions $fpath)
# Then restart your shell or run: autoload -Uz compinit && compinit

_tlda_projects() {
  local -a projects
  projects=(\${(f)"$(tlda project list 2>/dev/null | sed 's/^ *//' | cut -d: -f1)"})
  _describe 'project' projects
}

_tlda_spawn_model_aliases() {
  local -a models
  models=(\${(f)"$(tlda agent models --json 2>/dev/null | node -e '
let s=\"\"; process.stdin.on(\"data\", d => s += d); process.stdin.on(\"end\", () => {
  try {
    const c = JSON.parse(s || \"{}\");
    for (const m of c.models || []) console.log(String(m.alias) + \":\" + String(m.description || m.id || m.alias));
  } catch { /* completion probe failed: emit no model candidates */ }
})')"})
  _describe 'model' models
}

_tlda_spawn_model_arg() {
  local i
  for (( i = 1; i < \${#words}; i++ )); do
    if [[ \${words[$i]} == "--model" ]]; then
      echo \${words[$((i+1))]}
      return
    fi
  done
}

_tlda_spawn_option_flags() {
  local model="$(_tlda_spawn_model_arg)"
  [[ -z "$model" ]] && return
  local -a opts
  opts=(\${(f)"$(tlda agent models --json 2>/dev/null | MODEL="$model" TLDA_COMP_WORDS="\${(pj:\n:)words}" node -e '
let s=\"\"; process.stdin.on(\"data\", d => s += d); process.stdin.on(\"end\", () => {
  try {
    const c = JSON.parse(s || \"{}\");
    const m = (c.models || []).find(x => x.alias === process.env.MODEL);
    const words = (process.env.TLDA_COMP_WORDS || \"\").split(\"\\n\").filter(Boolean);
    const kwargs = {};
    for (let i = 0; i < words.length - 1; i++) if (words[i].startsWith(\"--\")) kwargs[words[i].slice(2)] = words[i + 1];
    const active = {};
    function visit(options) {
      for (const [name, spec] of Object.entries(options || {})) {
        active[name] = spec;
        const value = kwargs[name] || spec.default;
        const child = spec.values?.[value]?.options;
        if (child) visit(child);
      }
    }
    visit(m?.options || {});
    for (const name of Object.keys(active)) console.log(\"--\" + name + \":\" + name);
  } catch { /* completion probe failed: emit no option flags */ }
})')"})
  _describe 'model option' opts
}

_tlda_spawn_option_values() {
  local flag="\${words[$((CURRENT-1))]#--}"
  local model="$(_tlda_spawn_model_arg)"
  [[ -z "$model" || -z "$flag" ]] && return
  local -a vals
  vals=(\${(f)"$(tlda agent models --json 2>/dev/null | MODEL="$model" OPT="$flag" TLDA_COMP_WORDS="\${(pj:\n:)words}" node -e '
let s=\"\"; process.stdin.on(\"data\", d => s += d); process.stdin.on(\"end\", () => {
  try {
    const c = JSON.parse(s || \"{}\");
    const m = (c.models || []).find(x => x.alias === process.env.MODEL);
    const words = (process.env.TLDA_COMP_WORDS || \"\").split(\"\\n\").filter(Boolean);
    const kwargs = {};
    for (let i = 0; i < words.length - 1; i++) if (words[i].startsWith(\"--\")) kwargs[words[i].slice(2)] = words[i + 1];
    const active = {};
    function visit(options) {
      for (const [name, spec] of Object.entries(options || {})) {
        active[name] = spec;
        const value = kwargs[name] || spec.default;
        const child = spec.values?.[value]?.options;
        if (child) visit(child);
      }
    }
    visit(m?.options || {});
    const opt = active[process.env.OPT];
    for (const value of Object.keys(opt?.values || {})) console.log(value + (value === opt.default ? \":default\" : \"\"));
  } catch { /* completion probe failed: emit no option values */ }
})')"})
  _describe "$flag" vals
}

_tlda_agent_spawn_args() {
  if [[ \${words[$((CURRENT-1))]} == "--model" ]]; then
    _tlda_spawn_model_aliases
    return
  fi
  if [[ \${words[$((CURRENT-1))]} == --* ]]; then
    _tlda_spawn_option_values
    return
  fi
  if [[ \${words[$CURRENT]} == --* ]]; then
    local -a base=(--model --cwd --permissions --permission)
    _describe 'option' base
    _tlda_spawn_option_flags
    return
  fi
}

_tlda() {
  local -a commands
  commands=(
${commandEntries}
  )

  _arguments -C '1:command:->cmd' '*::arg:->args'

  case $state in
    cmd)
      _describe 'command' commands
      ;;
    args)
      case $words[1] in
        project)
          if (( CURRENT == 2 )); then
            local -a subs=(${projectSubs})
            _describe 'subcommand' subs
          else
            case $words[2] in
              link|push|open|status|errors|delete)
                _tlda_projects
                ;;
            esac
          fi
          ;;
        server)
          local -a subs=(${serverSubs})
          _describe 'subcommand' subs
          ;;
        daemon)
          local -a subs=(${daemonSubs})
          _describe 'subcommand' subs
          ;;
        bot)
          local -a subs=(${botSubs})
          _describe 'subcommand' subs
          ;;
        agent)
          if (( CURRENT == 2 )); then
            local -a subs=(${agentSubs})
            _describe 'subcommand' subs
          else
            case $words[2] in
              mint|wake|enroll)
                _tlda_agent_spawn_args
                ;;
            esac
          fi
          ;;
        config)
          local -a subs=(${configSubs})
          _describe 'subcommand' subs
          ;;
      esac
      ;;
  esac
}

_tlda "$@"`)
}

const LOGFILE = join(homedir(), '.config', 'tlda', 'server.log')

function getPort() {
  try { return new URL(getServer()).port || String(DEFAULT_PORT) } catch { return String(DEFAULT_PORT) }
}

// ---- setup: one-time setup tasks ----
async function cmdSetup() {
  const sub = process.argv[3]
  if (!sub || sub === '--help') {
    console.log(`tlda config setup — one-time setup tasks

Subcommands:
  editor [--editor CMD] [--source-host HOST]
                          Install the texsync:// URL handler so Cmd-click
                          opens source in your editor (default: zed)
                          Supported: zed, code, cursor, codium, nvim, vim, sublime
                          Pin an existing NFS export host with --source-host

Example:
  tlda config setup editor                # set up for Zed
  tlda config setup editor --editor code  # set up for VS Code
`)
    return
  }

  if (sub === 'editor') {
    const { spawn: cpSpawn } = await import('child_process')
    const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'install-texsync.sh')
    if (!existsSync(script)) {
      console.error(red(`install-texsync.sh not found: ${script}`))
      process.exit(1)
    }
    const args = process.argv.slice(4) // everything after "tlda setup editor"
    const child = cpSpawn('bash', [script, ...args], { stdio: 'inherit' })
    child.on('exit', (code) => process.exit(code ?? 0))
    await new Promise(() => {})
  } else {
    console.error(red(`Unknown setup subcommand: ${sub}`))
    console.error('Run "tlda setup" for available options.')
    process.exit(1)
  }
}

// ---- agent commands ----
// `create` starts a new agent; `wake` brings back an existing hibernating one. The
// implementation still uses the spawn library internally, but that is not part
// of the operator-facing lifecycle vocabulary.

function agentSessionName(name) {
  return name.startsWith('fleet-') ? name : `fleet-${name}`
}

function tmuxBase() {
  const sock = readDaemonConfig().tmuxSocket || null
  return sock ? ['-L', sock] : []
}

async function assertNotAgentContext() {
  const agentEnv = ['FLEET_ID', 'FLEET_HARNESS', 'FLEET_TMUX_SESSION', 'FLEET_NAME'].filter(k => process.env[k])
  if (agentEnv.length) {
    throw new Error(`Refusing: this tlda agent command is user/operator-only and cannot run from an agent context (${agentEnv.join(', ')} set).`)
  }

  if (process.env.TMUX) {
    const { spawnSync } = await import('child_process')
    const res = spawnSync('tmux', [...tmuxBase(), 'display-message', '-p', '#S'], { encoding: 'utf8' })
    const session = res.status === 0 ? res.stdout.trim() : ''
    if (session.startsWith('fleet-')) {
      throw new Error(`Refusing: this tlda agent command is user/operator-only and cannot run from fleet tmux session "${session}".`)
    }
  }
}

export async function attachToAgent(name, {
  spawnSyncImpl = null,
  log = console,
  exitImpl = code => process.exit(code),
  openLedger = () => new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() }),
} = {}) {
  if (!name) {
    log.error('Usage: tlda agent attach <name>')
    exitImpl(1)
    return { ok: false, error: 'missing-name' }
  }
  const ledger = openLedger()
  let agent = null
  let sameNameAgents = []
  try {
    agent = ledger.resolve(name)
    if (agent && name !== agent.mintId && name !== agent.fleetId) {
      sameNameAgents = (ledger.getAllByFriendlyName(name) || [])
        .filter(row => row.envName === agent.envName && row.fleetId && !row.processState?.retired)
    }
  } finally {
    ledger.close()
  }
  if (!agent) {
    log.error(`No local agent found for "${name}".`)
    exitImpl(1)
    return { ok: false, error: 'agent-not-found' }
  }
  const spawnSync = spawnSyncImpl || (await import('child_process')).spawnSync
  const terminalPresent = row => {
    const session = row.processState?.tmux_session
    if (!session) return false
    const result = spawnSync('tmux', [...tmuxBase(), 'has-session', '-t', exactTmuxTarget(session)], { stdio: 'ignore' })
    return result?.status === 0
  }
  // A newer unfinished mint can carry the same requested name as an agent
  // already running. Attach resolves a terminal, so that empty row must not
  // hide the bound terminal. Keep exact mint/fleet identifiers exact, and
  // refuse to guess if more than one bound terminal answers to the name.
  if (!agent.processState?.tmux_session && sameNameAgents.length) {
    const present = sameNameAgents.filter(terminalPresent)
    if (present.length > 1) {
      log.error(`Multiple local agents named "${name}" have terminals: ${present.map(row => `${row.fleetId} (${row.processState.tmux_session})`).join(', ')}. Attach using a fleet id.`)
      exitImpl(1)
      return { ok: false, error: 'ambiguous-name' }
    }
    if (present.length === 1) agent = present[0]
  }
  const tmuxSession = agent.processState?.tmux_session || null
  if (!tmuxSession) {
    log.error(`Cannot attach to ${agent.friendlyName || agent.fleetId || agent.mintId}: local mint has no terminal process.`)
    exitImpl(1)
    return { ok: false, error: 'process-missing', agent }
  }
  // A mint record can name a session that is no longer running — which is what
  // an agent still marked awake with no process behind it looks like from here.
  // Without this check the caller gets tmux's own `can't find session: fleet-x`,
  // which describes the terminal and says nothing about the two states that
  // actually differ: no such agent, or this agent has no session. Skip hit the
  // second and read it as the first.
  //
  // This asserts NOTHING about whether the agent is dead. Death is a flag
  // somebody sets explicitly; a missing terminal is not evidence of one, and
  // nothing here writes anything.
  const present = spawnSync('tmux', [...tmuxBase(), 'has-session', '-t', exactTmuxTarget(tmuxSession)], { stdio: 'ignore' })
  if ((present?.status ?? 1) !== 0) {
    const label = agent.friendlyName || agent.fleetId || agent.mintId
    log.error(`${label} has no running terminal — its recorded session "${tmuxSession}" is not there.`)
    log.error(`The agent record is intact and nothing here changes it. \`tlda agent wake ${label}\` starts it again.`)
    exitImpl(1)
    return { ok: false, error: 'session-missing', agent, tmuxSession }
  }
  const result = spawnSync('tmux', [...tmuxBase(), 'attach-session', '-t', exactTmuxTarget(tmuxSession)], { stdio: 'inherit' })
  const status = result.status ?? 0
  exitImpl(status)
  return { ok: status === 0, status, agent, tmuxSession }
}

/**
 * Put one message into one local agent's terminal, without touching the server.
 *
 * **The point is the resolution, not the delivery.** `chat()` resolves a name or a
 * label through the server's roster, so when that host is sick the fleet goes mute
 * exactly when it has an outage to report. Measured on 2026-08-19 at 06:38Z, while
 * `testing` was unreachable:
 *
 *   chat(to: "chief-night")    -> NOT sent, "couldn't fetch the agent roster"
 *   chat(to: "fleet:8a7763d5") -> queued
 *
 * A name needed the roster; an id did not. This resolves out of the daemon's own
 * ledger — the same `MintStore` lookup `attach` uses — so it keeps working with the
 * server gone. **If this ever makes a server call to resolve a name, it has failed
 * at the one thing it exists for.**
 *
 * Break-glass and deliberately small: this machine, one agent, one message. No
 * labels, no filters, no broadcast — every one of those needs the roster, which is
 * the thing being routed around. Wanting a filter here means rebuilding `chat()` on
 * the wrong side of the boundary.
 */
// Per-harness submit behaviour for `tlda agent message`, established against
// real panes 2026-09-13 on scratch sessions running the same binaries:
//
// muse:   `send-keys -l` + immediate Enter LOSES the Enter (text sits after
//         ❯; 1/1 immediate lost, 5/5 accepted once the text is confirmed
//         visible first). Submitting mid-turn steers the running turn.
// claude: input arrives SLOW (seconds) but in order — nothing is lost, the
//         text just renders late. Working state shows a spinner line.
//
// A harness with no entry here is REFUSED, not attempted: typing hopefully
// into an unknown TUI leaves a line sitting at a prompt nobody knows is
// there, which is the entire defect this verb exists to avoid.
const MESSAGE_SUBMIT_DRIVERS = {
  muse: {
    // Words that prove the TUI took the submission. "Queued input" is
    // reported, not personally verified (PM, 2026-09-13, on a
    // harness-driven muse pane); a non-match fails loud, never false.
    evidence: [/Working/, /Thinking/, /Queued input/, /steering the running turn/],
    // Empty compose. muse renders a bare ❯; any text there is someone composing.
    composeClear: /^❯\s*$/,
  },
  claude: {
    evidence: [/Forging/, /Sautéed/, /Churned/, /esc to interrupt/],
    // Claude renders a ghost placeholder when empty (`❯ Try "..."`, seen 3x);
    // anything else on the prompt line is someone composing.
    composeClear: /^❯\s*(Try\s.+)?$/,
  },
}

function messageSleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function capturePaneLines(spawnSync, target) {
  const r = spawnSync('tmux', [...tmuxBase(), 'capture-pane', '-t', target, '-p', '-S', '-100'])
  return String(r.stdout || '').split('\n')
}

function lastPromptLine(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('❯')) return lines[i]
  }
  return ''
}

// One sender per pane. Two `tlda agent message` runs are separate processes,
// so the exclusion has to be a file lock, not a variable. A sender that finds
// the pane locked fails loudly instead of interleaving its text with the
// holder's — stacked lines at one prompt are indistinguishable afterwards.
async function withPaneMessageLock(tmuxSession, fn) {
  const { default: lockfile } = await import('proper-lockfile')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const sock = (readDaemonConfig().tmuxSocket || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  const dir = path.join(os.tmpdir(), 'tlda-agent-message-locks')
  mkdirSync(dir, { recursive: true })
  const sentinel = path.join(dir, `pane-${sock}-${tmuxSession.replace(/[^a-zA-Z0-9_-]/g, '_')}`)
  writeFileSync(sentinel, '', { flag: 'a' })
  let release = null
  try {
    release = await lockfile.lock(sentinel, {
      stale: 30000, update: 10000, realpath: false,
      retries: { retries: 30, minTimeout: 500, maxTimeout: 500 },
    })
  } catch (error) {
    throw new Error(`another sender is messaging this pane; not interleaving (${error.message})`)
  }
  try {
    return await fn()
  } finally {
    await release()
  }
}

function submitFailure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

// Evidence the TUI took the submission, read from the pane itself: either a
// harness working-state word, or our text moved from the compose line into
// the transcript. A transcript match alone is not enough — the check runs
// only once the compose line is clear of our text.
function submitEvidence(driver, lines, probe) {
  const body = lines.join('\n')
  const hit = driver.evidence.find(re => re.test(body))
  if (hit) return `tui state ${hit}`
  const prompts = lines.filter(l => l.includes('❯'))
  if (prompts.slice(0, -1).some(l => l.includes(probe))) return 'transcript'
  return null
}

function readPane(spawnSync, target) {
  const r = spawnSync('tmux', [...tmuxBase(), 'capture-pane', '-t', target, '-p', '-S', '-100'])
  if ((r.status ?? 0) !== 0) throw submitFailure('pane-gone', 'pane became unreadable mid-submit')
  return String(r.stdout || '').split('\n')
}

// The probe is the message's first line, shortened: a narrow pane wraps long
// compose lines, so the full text may never sit on one row. The 💬 marker the
// wrapper stamps makes even the prefix distinctive under the pane lock.
function messageProbe(marked) {
  const first = String(marked).split('\n').map(l => l.trim()).filter(Boolean)[0] || ''
  return first.slice(0, 32) || String(marked).slice(0, 32)
}

async function typeAndSubmitVerified(spawnSync, target, marked, driver) {
  const probe = messageProbe(marked)
  // Someone else's text in the compose box may be Skip mid-sentence — never
  // hijack it. Our own probe already there means a previous run typed but
  // never submitted; skip typing (retyping would duplicate it) and go submit.
  const busy = lastPromptLine(readPane(spawnSync, target))
  if (!busy.includes(probe)) {
    if (!driver.composeClear.test(busy)) {
      throw submitFailure('compose-busy', `prompt holds someone else's text (${JSON.stringify(busy.trim().slice(0, 60))}); refusing to type over it`)
    }
    // `-l` sends the text literally, so a message containing `Enter`, `C-c`
    // or a semicolon is typed rather than interpreted as tmux key names.
    const typed = spawnSync('tmux', [...tmuxBase(), 'send-keys', '-t', target, '-l', marked])
    if ((typed.status ?? 0) !== 0) {
      throw submitFailure('send-failed', `tmux send-keys failed: ${typed.stderr?.toString().trim() || `status ${typed.status}`}`)
    }
    // The TUI consumes typed input asynchronously (measured seconds on
    // claude) — an Enter sent before the text lands is processed first or
    // dropped. Wait for our text, bounded; never Enter blindly.
    const deadline = Date.now() + 10000
    let landed = false
    while (Date.now() < deadline) {
      messageSleepMs(300)
      if (lastPromptLine(readPane(spawnSync, target)).includes(probe)) { landed = true; break }
    }
    if (!landed) throw submitFailure('type-not-accepted', 'typed text never appeared in the prompt; not submitting blindly')
  }
  // The Enter is the one keystroke we do mean, so it goes without `-l` — and
  // it can be lost (measured on muse: text sitting after ❯ after the Enter).
  // Retry while our text is still in the compose box, bounded; once it is
  // gone, require positive evidence before calling it submitted.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const submitted = spawnSync('tmux', [...tmuxBase(), 'send-keys', '-t', target, 'Enter'])
    if ((submitted.status ?? 0) !== 0) {
      throw submitFailure('send-failed', `tmux send-keys Enter failed: ${submitted.stderr?.toString().trim() || `status ${submitted.status}`}`)
    }
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      messageSleepMs(400)
      const lines = readPane(spawnSync, target)
      if (!lastPromptLine(lines).includes(probe)) {
        const evidence = submitEvidence(driver, lines, probe)
        if (evidence) return evidence
      }
    }
    if (attempt === 3) break
  }
  throw submitFailure('submit-unconfirmed', 'message still in the prompt after 3 Enters, or no submit evidence; refusing to claim it sent')
}

export async function messageLocalAgent(name, text, {
  spawnSyncImpl = null,
  log = console,
  exitImpl = code => process.exit(code),
  openLedger = () => new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() }),
  withPaneLock = withPaneMessageLock,
} = {}) {
  if (!name || !text) {
    log.error('Usage: tlda agent message <agent> <text>')
    exitImpl(1)
    return { ok: false, error: 'missing-argument' }
  }
  const ledger = openLedger()
  let agent = null
  try {
    agent = ledger.resolve(name)
  } finally {
    ledger.close()
  }
  if (!agent) {
    log.error(`No local agent found for "${name}". This reads the daemon ledger on this machine only.`)
    exitImpl(1)
    return { ok: false, error: 'agent-not-found' }
  }
  const tmuxSession = agent.processState?.tmux_session || null
  if (!tmuxSession) {
    log.error(`Cannot message ${agent.friendlyName || agent.fleetId || agent.mintId}: local mint has no terminal process.`)
    exitImpl(1)
    return { ok: false, error: 'process-missing', agent }
  }
  // The harness decides whether this verb may drive the pane at all. Read from
  // the launch recipe on the already-resolved agent — read-only; this verb
  // never writes launch_recipe, which is what `wake` relaunches from.
  const harnessKind = agent.launchRecipe?.kind || null
  const driver = harnessKind ? MESSAGE_SUBMIT_DRIVERS[harnessKind] : null
  if (!driver) {
    log.error(`Cannot message ${agent.friendlyName || agent.fleetId || agent.mintId}: harness "${harnessKind || 'unknown'}" has no verified submit behaviour — refusing rather than typing hopefully. Supported: ${Object.keys(MESSAGE_SUBMIT_DRIVERS).join(', ')}.`)
    exitImpl(1)
    return { ok: false, error: 'unsupported-harness', agent, harnessKind }
  }
  const spawnSync = spawnSyncImpl || (await import('child_process')).spawnSync
  // Resolve the pane rather than reusing `attach`'s target. `exactTmuxTarget`
  // yields `=session`, which is exact-match SESSION syntax: `attach-session`
  // accepts it and `send-keys` answers `can't find pane: =fleet-chief-night`.
  // Caught by running it against a live agent, not by reading it.
  const paneLookup = spawnSync('tmux', [...tmuxBase(), 'list-panes', '-t', tmuxSession, '-F', '#{pane_id}'])
  const target = String(paneLookup.stdout || '').split('\n').map(s => s.trim()).filter(Boolean)[0]
  if (!target) {
    log.error(`No tmux pane for ${tmuxSession}: ${paneLookup.stderr?.toString().trim() || 'session has no panes'}`)
    exitImpl(1)
    return { ok: false, error: 'pane-missing', agent, tmuxSession }
  }
  // The marker is the whole point of delivering into a terminal: this arrives on
  // the same channel Skip types into, so without it the receiving agent cannot
  // tell an injected message from something he said. `systemMessage` is the one
  // place that vocabulary lives — do not write the glyph here, or there are two.
  const { chatMessage } = await import('../shared/terminal-system-markers.mjs')
  const marked = chatMessage(text)
  // Type-and-submit is one operation under the pane lock: type, confirm the
  // text landed, Enter, confirm the TUI took it, retrying a lost Enter —
  // instead of two hopeful calls. A bare `send-keys` status 0 only proves
  // tmux accepted the keystroke, not that the TUI submitted anything.
  let evidence = null
  try {
    evidence = await withPaneLock(tmuxSession, () => typeAndSubmitVerified(spawnSync, target, marked, driver))
  } catch (error) {
    log.error(`Could not message ${agent.friendlyName || agent.fleetId || agent.mintId} in ${tmuxSession}: ${error.message}`)
    exitImpl(1)
    return { ok: false, error: error.code || 'submit-unconfirmed', agent, tmuxSession }
  }
  // Says "not in history": the message reaches the terminal and nothing records
  // it, so a bare success word would be a success line for work that half
  // happened — the shape this whole verb exists because of.
  // "Delivered" is reserved for recipient notification through the real notify
  // path (AGENTS.md §"Fleet communication uses mail words"); typing into a pane
  // is not that, so the line says what happened: typed and submitted.
  log.log(`Message submitted in ${tmuxSession} (${evidence}) — terminal only, not in history.`)
  exitImpl(0)
  return { ok: true, agent, tmuxSession }
}

async function callLocalDaemonLifecycle(op, params = {}, { socketPath = FLEET_DAEMON_SOCKET, timeoutMs = null, onEvent = null } = {}) {
  const guarded = ['project-source-link', 'project-source-reline', 'project-rebuild', 'project-publish-revision'].includes(op)
  try {
    return await callLocalDaemonRpc(op, guarded ? { ...params, teaching: cliTeachingOverride() } : params, { socketPath, timeoutMs, onEvent })
  } catch (error) {
    throw namingEarlierChanges(error, cliWrites)
  }
}

function cliTeachingOverride() {
  // Removed flags are refused by name: left unrecognised, a removed value flag
  // would leave its value behind as a positional argument (a project name).
  for (const removed of ['teaching-override', 'teaching-message-id']) {
    if (hasFlag(removed)) throw new Error(`--${removed} was removed; quiet windows take --quiet-window-override, with no message ID`)
  }
  if (args.filter(value => value === '--quiet-window-override').length > 1) throw new Error('duplicate --quiet-window-override')
  return { override: hasFlag('quiet-window-override') }
}

function cliTeachingHeaders() {
  return cliTeachingOverride().override ? { 'X-Tlda-Quiet-Window-Override': 'true' } : {}
}

// Before a command's first write: refuse while the server is inside a quiet
// window, unless --quiet-window-override is given. The server enforces the
// window on the operation itself too; this keeps a refused command from
// changing anything first.
// `command` is what the person ran, for the refusal; `operation` decides.
async function cliQuietWindowPrecheck(operation, command) {
  return requireServerQuietWindowClear(operation, {
    command,
    server: `server ${getServer()}`,
    override: cliTeachingOverride().override,
    readState: async () => (await api('GET', '/api/health', null, { timeoutMs: 10000 }))?.quietWindow,
  })
}

function printMintLifecycleEvent(event, data = {}) {
  const fleetId = data.fleet_id || data.fleetId || null
  const localId = data.local_agent_id || data.localAgentId || null
  const tmuxSession = data.tmux_session || data.tmuxSession || null
  if (event === 'local-mint') {
    console.log(`Local mint ${localId || '(pending local id)'}${tmuxSession ? ` in ${tmuxSession}` : ''}`)
    return
  }
  if (event === 'local-launch') {
    console.log(`Local launch ${localId || '(pending local id)'}${tmuxSession ? ` in ${tmuxSession}` : ''}`)
    if (localId) console.log(`  Agent is running locally; press Ctrl-Z to background this wait, then run: tlda agent attach ${localId}`)
    return
  }
  if (event === 'server-registration-joined') {
    console.log(`Server registration joined ${fleetId || '(pending fleet id)'}`)
    return
  }
  if (event === 'server-registration-attempt') {
    console.log(`Server registration attempt ${data.attempt || 1}${localId ? ` for ${localId}` : ''}`)
    return
  }
  if (event === 'server-binding-joined') {
    console.log(`Route published${fleetId ? ` for ${fleetId}` : ''}`)
    return
  }
  if (event === 'server-binding-deferred') {
    const retry = data.retry_in_ms ? `; retrying in ${Math.ceil(data.retry_in_ms / 1000)}s` : ''
    console.log(`Route publication pending${fleetId ? ` for ${fleetId}` : ''}: ${data.reason || 'binding incomplete'}${retry}`)
    return
  }
  if (event === 'server-registration-deferred') {
    const retry = data.retry_in_ms ? `; retrying in ${Math.ceil(data.retry_in_ms / 1000)}s` : ''
    console.log(`Server registration deferred${fleetId ? ` for ${fleetId}` : ''}: ${data.reason || 'server unavailable'}${retry}`)
    return
  }
  // A mint that gives up. Both retry loops used to be unbounded, so there was no
  // such thing as a mint that stopped trying and nothing here to print.
  if (event === 'server-registration-abandoned') {
    console.error(`Server registration ABANDONED${localId ? ` for ${localId}` : ''} after ${data.attempts || 0} attempts: ${data.reason || 'no seat'}`)
    return
  }
  if (event === 'server-binding-abandoned') {
    console.error(`Route publication ABANDONED${fleetId ? ` for ${fleetId}` : ''} after ${data.attempts || 0} attempts: ${data.reason || 'binding incomplete'}`)
    return
  }
  if (event === 'server-binding-error') {
    console.log(`Route publication failed${fleetId ? ` for ${fleetId}` : ''}: ${data.reason || 'binding error'}`)
    return
  }
  if (event === 'server-reconciliation-deferred') {
    console.error(`Server wake reconciliation deferred${fleetId ? ` for ${fleetId}` : ''}: ${data.reason || 'server unavailable'}`)
    return
  }
  if (event === 'terminal-command') {
    console.log(data.ok
      ? `Terminal command delivered${tmuxSession ? ` to ${tmuxSession}` : ''}`
      : `Terminal command unverified${tmuxSession ? ` for ${tmuxSession}` : ''}: ${data.reason || 'unknown'}`)
    return
  }
  if (event === 'terminal-local-only') {
    console.log(`Terminal local-only${tmuxSession ? ` in ${tmuxSession}` : ''}: ${data.reason || 'server registration deferred'}`)
    return
  }
  if (event === 'wake-attempt') {
    console.log(`Wake attempt ${data.attempt || 1}${fleetId ? ` for ${fleetId}` : ''}`)
    return
  }
  if (event === 'wake-deferred') {
    const retry = data.retry_in_ms ? `; retrying in ${Math.ceil(data.retry_in_ms / 1000)}s` : ''
    console.log(`Wake deferred${fleetId ? ` for ${fleetId}` : ''}: ${data.reason || 'runtime not yet live'}${retry}`)
  }
}

function printLocalDaemonOutcome(result = {}) {
  for (const failure of result.lifecycle_errors || []) {
    console.error(`Lifecycle delivery failed for ${failure.event || 'unknown event'}: ${failure.error || 'unknown error'}`)
  }
  if (result.reconciliation?.deferred) {
    console.error(`Server wake reconciliation deferred: ${result.reconciliation.error || 'server unavailable'}`)
  }
  if (result.cleanup_error) console.error(result.cleanup_error)
}

// `mint` makes a FRESH agent only. Adopting an already-running external session
// is a separate verb (`enlist`) so creating and enrolling are never overloaded.
function agentMintArgs(rawArgs) {
  if (flagFromRaw(rawArgs, 'session')) {
    console.error(red('`tlda agent mint` makes a FRESH agent. To adopt an existing session, use:\n  tlda agent enlist --kind <codex|claude> <session-id> [name]'))
    process.exit(1)
  }
  return hasRawFlag(rawArgs, 'fresh') ? rawArgs : ['--fresh', ...rawArgs]
}

function takeFirstRawPositional(rawArgs) {
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (arg.startsWith('--')) {
      if (VALUE_FLAGS.has(arg.slice(2))) i++
      continue
    }
    return { value: arg, rest: [...rawArgs.slice(0, i), ...rawArgs.slice(i + 1)] }
  }
  return { value: null, rest: rawArgs }
}

// `enlist` adopts an already-running external session as a fleet agent. The harness
// KIND is required and explicit — session ids are not unique across harnesses, so
// nothing is guessed.
function agentEnlistArgs(rawArgs) {
  const { value: session, rest } = takeFirstRawPositional(rawArgs)
  if (!session) {
    console.error(red('Usage: tlda agent enlist --kind <codex|claude> <session-id> [name] [--permissions <profile>]'))
    process.exit(1)
  }
  const kind = flagFromRaw(rawArgs, 'kind')
  if (kind !== 'codex' && kind !== 'claude') {
    console.error(red('`tlda agent enlist` requires --kind <codex|claude> (session ids are not unique across harnesses).'))
    process.exit(1)
  }
  return ['--enroll', '--session', session, ...rest]
}

export async function runFleetSpawn(spawnArgs, {
  spawnImpl = null,
  configDir = CONFIG_DIR,
  loadDaemonConfigImpl = () => ({}),
  localAgentLedgerPath = null,
  apiImpl = api,
  lifecycleImpl = callLocalDaemonLifecycle,
  cleanupFailedBindingImpl = cleanupFailedFreshBinding,
} = {}) {
  if (spawnArgs.includes('--list-models')) {
    const { listModels } = await import('../agent-launch/models.mjs')
    const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
    console.log(JSON.stringify(listModels(withDaemonModelAliases({}, daemonConfig)), null, 2))
    return
  }
  const session = flagFromRaw(spawnArgs, 'session')
  const refresh = hasRawFlag(spawnArgs, 'refresh')
  const fresh = hasRawFlag(spawnArgs, 'fresh')
  const failIfNotFresh = hasRawFlag(spawnArgs, 'fail-if-not-fresh')
  const name = spawnPositionalFromRaw(spawnArgs, 0)
  if (!name && !session) {
    console.error(red('Usage: tlda agent <create|wake> <agent> [--model model] [--cwd path] [--permissions <profile>] [--i-like-to-live-dangerously]'))
    process.exit(1)
  }
  // The ONE permission knob is --permissions <profile>, a named profile from
  // daemon.yaml.
  // Naming a profile asks for that configured profile. Without --permissions,
  // fresh spawns use the configured default and wake restores the durable grant.
  const spawnMode = session ? 'session' : (refresh ? 'refresh' : (fresh ? 'fresh' : 'respawn'))
  const explicitPermissionArg = flagFromRaw(spawnArgs, 'permissions') || undefined
  const explicitCwd = hasRawFlag(spawnArgs, 'cwd')
  const explicitModelArg = flagFromRaw(spawnArgs, 'model') || undefined
  const explicitCenterArg = hasRawFlag(spawnArgs, 'center') ? flagFromRaw(spawnArgs, 'center') : undefined
  if (explicitCenterArg !== undefined) {
    const { validateClaudeCenter } = await import('../agent-launch/claude-center.mjs')
    validateClaudeCenter(explicitCenterArg, { accounts: readDaemonConfig(defaultDaemonConfigPath(configDir)).accounts })
    if (spawnMode !== 'respawn') throw new Error('--center is supported only by agent wake')
  }
  // A warned option value is available and still launches; choosing it prints
  // the warning configured beside that value. Said here so it covers mint, wake
  // and refresh alike, and before any of them commits to a launch. An
  // unresolvable model is the launch's own error to report, not this line's.
  try {
    const { formatModelOptionWarnings, normalizeSpawnModelKwargs } = await import('../agent-launch/models.mjs')
    const effortArg = flagFromRaw(spawnArgs, 'effort') || undefined
    const chosen = normalizeSpawnModelKwargs(
      {
        model: explicitModelArg,
        ...collectSpawnModelOptionsFromRaw(spawnArgs),
        ...(effortArg ? { effort: effortArg } : {}),
      },
      { config: withDaemonModelAliases({}, readDaemonConfig(defaultDaemonConfigPath(configDir))) },
    )
    for (const line of formatModelOptionWarnings(chosen.warnings, { agent: name || session })) console.warn(yellow(`  ${line}`))
  } catch (e) {
    // Only a model that will not resolve is swallowed, and only because the
    // launch below resolves the same model and reports it properly -- a wake
    // with no --model reaches here before its recorded model is known. Anything
    // else is a fault in this block and must not be hidden: an empty catch here
    // silently ate a ReferenceError while this was being written.
    if (!/daemon model|model option/i.test(e?.message || '')) throw e
  }
  // A named --permissions profile must be one the operator actually configured in
  // daemon.yaml. Unknown profile → loud error listing the real ones, never a
  // silent fallback. Checked here so it covers wake as well: the wake branch
  // returns before the launcher runs, and for a year the flag it was given was
  // neither validated nor sent.
  if (explicitPermissionArg) {
    // Naming a profile here CONFERS it, and the wake path confers it unclamped —
    // the daemon takes wakeParams.permissionGrant ahead of everything and applies
    // no intersection to it, because that path was only ever reachable by an
    // operator. It stopped being operator-only the moment this flag started
    // working: it had been dropped before the RPC, so the door was shut by
    // accident, not by a check. Same gate as `agent permissions`, for the same
    // reason: agents must not be able to invoke it because it is a real
    // privilege-escalation boundary.
    //
    // Scoped to the flag, not the command: an agent may still mint and wake, it
    // just cannot choose the grant. Do not relax this to a clamp — the daemon
    // wake path has nothing to clamp against.
    try {
      await assertNotAgentContext()
    } catch (e) {
      console.error(red(e.message))
      process.exit(1)
    }
    const known = Object.keys(readDaemonConfig(defaultDaemonConfigPath(configDir))?.profiles || {})
    if (!known.includes(explicitPermissionArg)) {
      console.error(red(`unknown permission profile "${explicitPermissionArg}". Profiles (daemon.yaml): ${known.join(', ') || '(none configured)'}`))
      process.exit(1)
    }
  }
  if (spawnMode === 'session') {
    const cwd = resolve(flagFromRaw(spawnArgs, 'cwd') || process.cwd())
    const result = await lifecycleImpl('spawn', {
      name,
      model: flagFromRaw(spawnArgs, 'model') || undefined,
      kind: flagFromRaw(spawnArgs, 'kind') || undefined,
      cwd,
      effort: flagFromRaw(spawnArgs, 'effort') || undefined,
      mode: flagFromRaw(spawnArgs, 'mode') || undefined,
      permissionRequest: explicitPermissionArg ? permissionsFromRaw(spawnArgs) : undefined,
      acknowledgeNoSecurity: hasRawFlag(spawnArgs, 'i-like-to-live-dangerously'),
      requester: { id: 'localhost', human: true },
      session_id: session,
      enroll: hasRawFlag(spawnArgs, 'enroll'),
      respawn: false,
      refresh: false,
    }, { onEvent: printMintLifecycleEvent })
    if (!result?.ok) throw new Error(result?.error || result?.reason || `enlist failed for ${name || session}`)
    printLocalDaemonOutcome(result)
    const agentId = result.agent_id || result.fleet_id
    if (!agentId) throw new Error(`enlist completed without a public fleet_id for ${name || session}`)
    console.log(`Enlisted ${result.tmux_session || result.tmuxSession || result.name || name || session} (${agentId}) in ${cwd}`)
    return
  }
  if (spawnMode === 'fresh') {
    const cwd = resolve(flagFromRaw(spawnArgs, 'cwd') || process.cwd())
    const mintStore = new MintStore(localAgentLedgerPath || resolve(configDir, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() })
    // --mint-id names the mint outright, for a caller whose agent is the same
    // agent on every start (a supervised bot). Naming it is the whole mechanism:
    // the mint core requests a server seat only when the mint has no fleet id, so
    // a named mint that already recorded one is relaunched rather than re-created,
    // and the allocator is never asked for the name a second time.
    const explicitMintId = flagFromRaw(spawnArgs, 'mint-id') || null
    let mintId = explicitMintId || randomUUID()
    try {
      const known = explicitMintId ? mintStore.get(explicitMintId) : (name ? mintStore.resolve(name) : null)
      if (explicitMintId && known?.fleetId) {
        console.log(`Reusing mint ${mintId} (${known.fleetId}${known.friendlyName ? ` as ${known.friendlyName}` : ''})`)
      } else if (known && !known.joinedAt) {
        mintId = known.mintId
        console.log(`Resuming partial mint ${mintId}${known.processState?.tmux_session ? ` in ${known.processState.tmux_session}` : ''}`)
      }
    } finally {
      mintStore.close()
    }
    const result = await lifecycleImpl('mint', {
      mint_id: mintId,
      name,
      model: flagFromRaw(spawnArgs, 'model') || undefined,
      kind: flagFromRaw(spawnArgs, 'kind') || undefined,
      cwd,
      effort: flagFromRaw(spawnArgs, 'effort') || undefined,
      modelOptions: collectSpawnModelOptionsFromRaw(spawnArgs),
      mode: flagFromRaw(spawnArgs, 'mode') || undefined,
      permissionRequest: explicitPermissionArg ? permissionsFromRaw(spawnArgs) : undefined,
      acknowledgeNoSecurity: hasRawFlag(spawnArgs, 'i-like-to-live-dangerously'),
      requester: { id: 'localhost', human: true },
      fresh: true,
      respawn: false,
      failIfNotFresh,
      // An exhausted seat refuses the mint unless forced (the daemon's rpcMint).
      ...(hasRawFlag(spawnArgs, 'force') ? { force: true } : {}),
      botScript: flagFromRaw(spawnArgs, 'bot-script') || undefined,
      botName: flagFromRaw(spawnArgs, 'bot-name') || undefined,
      botPidFile: flagFromRaw(spawnArgs, 'bot-pid-file') || undefined,
      botHeartbeatFile: flagFromRaw(spawnArgs, 'bot-heartbeat-file') || undefined,
      botWaitChannel: flagFromRaw(spawnArgs, 'bot-wait-channel') || undefined,
      botEnv: parseBotEnvFlag(flagFromRaw(spawnArgs, 'bot-env')),
    }, { onEvent: printMintLifecycleEvent })
    if (result?.reason === 'seat-exhausted') {
      console.error(red(`${result.error} (--force)`))
      process.exit(1)
    }
    if (!result?.ok) throw new Error(result?.error || result?.reason || `mint failed for ${name}`)
    printLocalDaemonOutcome(result)
    if (result.seat_warning) console.warn(yellow(`  ${result.seat_warning}`))
    if (result.lane_warning) console.warn(yellow(`  ${result.lane_warning}`))
    const agentId = result.agent_id || result.fleet_id || result.mint_id
    // The AGENT's name, not its tmux session. `rpcMint` returns the assigned
    // name as `name`, and this line used to prefer `tmux_session` over it — so
    // on a rotated mint the one string the caller saw was the session, and the
    // agent's actual name was never printed at all. Measured 2026-08-22: asked
    // for `login-broken`, printed `Created fleet-login-broken-2`, and the agent
    // was `kogin-broken`. Those are two independent uniquifiers and they do not
    // have to agree.
    const assignedName = result.name || result.friendly_name || result.assigned_name || null
    console.log(`Created ${assignedName || result.tmux_session || result.tmuxSession || name} (${agentId}) in ${cwd}`)
    if (result.tmux_session || result.tmuxSession) {
      console.log(dim(`  session: ${result.tmux_session || result.tmuxSession}`))
    }
    // Rotation on collision is the design — a mint takes an alternate name
    // rather than being rejected. Saying nothing about it is what makes it a
    // trap: you cannot attach to a name nobody told you, and the only other
    // place the fact exists is `tmux ls`. Skip walked s → r → q on one name
    // without being told once.
    if (assignedName && name && assignedName !== name) {
      console.log(yellow(`  "${name}" was taken — this agent is "${assignedName}".`))
      console.log(`  Attach with: tlda agent attach ${assignedName}`)
    }
    if (result.registration_deferred) {
      console.error(`Server registration deferred for ${name}: ${result.registration_error || 'server unavailable'}`)
    }
    return
  }
  if (spawnMode === 'respawn') {
    const { MintStore } = await import('../daemon/mint-store.mjs')
    const mintStore = new MintStore(localAgentLedgerPath || resolve(configDir, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() })
    let restored
    try {
      const stored = mintStore.resolve(name)
      if (!stored) throw new Error(`no local mint recorded for ${name}`)
      restored = {
        identifier: stored.mintId,
        agentId: stored.fleetId || null,
        cwd: stored.launchRecipe?.cwd || null,
        model: stored.launchRecipe?.model || null,
        facts: stored,
      }
    } finally {
      mintStore.close()
    }
    if (explicitModelArg && explicitModelArg !== restored.model && !parseBotMintId(restored.identifier)) {
      resolveWakeModelOverride({
        facts: restored.facts,
        requestedModel: explicitModelArg,
        config: withDaemonModelAliases({}, readDaemonConfigForCwd(restored.cwd, defaultDaemonConfigPath(configDir))),
      })
    } else {
      assertWakeModelMatches({ name, mintId: restored.identifier, requestedModel: explicitModelArg, recipeModel: restored.model })
    }
    // The daemon has taken `permissionGrant` on wake since wake-permission-profile
    // existed; this call is the wire that was never connected, so `--permissions`
    // on wake resolved to nothing at all. The daemon writes the ledger from what
    // it actually launched, so passing it here is what makes the change durable.
    const result = await lifecycleImpl('wake', {
      mint_id: restored.identifier,
      wait_until_complete: true,
      ...(explicitModelArg && explicitModelArg !== restored.model ? { model: explicitModelArg } : {}),
      ...(explicitPermissionArg ? { permissionGrant: explicitPermissionArg } : {}),
      ...(explicitCenterArg !== undefined ? { claudeCenter: explicitCenterArg } : {}),
    }, { onEvent: printMintLifecycleEvent })
    if (!result?.ok) throw new Error(result?.error || result?.reason || `wake failed for ${name}`)
    printLocalDaemonOutcome(result)
    const identity = result.agent_id || result.fleetId || result.mint_id || restored.identifier
    console.log(`Woke ${result.tmux_session || result.tmuxSession || name} (${identity}) in ${restored.cwd}`)
    if (explicitPermissionArg) {
      const verified = await readDurablePermissionGrant(identity, { configDir })
      if (permissionGrantProfileName(verified) !== explicitPermissionArg) {
        console.error(red(`wake did not take: ${identity} durable grant is ${describePermissionGrant(verified)}, not "${explicitPermissionArg}"`))
        process.exitCode = 1
        return
      }
      console.log(`  permissions: ${explicitPermissionArg} (verified in the daemon permission ledger)`)
    }
    return
  }
  const { spawn: defaultSpawn } = await import('../agent-launch/index.mjs')
  const spawn = spawnImpl || defaultSpawn
  let permissionArg = explicitPermissionArg
  let permissionRequest = explicitPermissionArg ? permissionsFromRaw(spawnArgs) : undefined
  let cwd = resolve(flagFromRaw(spawnArgs, 'cwd') || process.cwd())
  let wakeLocalAgentId = null
  let wakeAgentId = null
  const model = flagFromRaw(spawnArgs, 'model') || undefined
  const kind = undefined
  const acknowledgeNoSecurity = hasRawFlag(spawnArgs, 'i-like-to-live-dangerously')
  let ledger = null
  try {
    const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(configDir))
    if (spawnMode === 'respawn') {
      const { createLocalAgentLedger } = await import('../agent-launch/local-agent-ledger.mjs')
      const localLedger = createLocalAgentLedger(localAgentLedgerPath || undefined)
      try {
        const stored = localLedger.get(name) || localLedger.findByFriendlyName(name)
        const restored = resolveWakeRecipeFields({
          name,
          stored,
          explicitCwd,
          explicitPermissionArg,
          explicitModelArg,
        })
        cwd = restored.cwd
        wakeLocalAgentId = restored.localAgentId
        wakeAgentId = restored.agentId
        permissionArg = restored.permissionArg
        permissionRequest = restored.permissionRequest
      } finally {
        localLedger.close()
      }
    }
    const modelOptions = collectSpawnModelOptionsFromRaw(spawnArgs)
    ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, configDir))
    applyDaemonGrants(ledger, daemonConfig)
    const config = withDaemonModelAliases(loadDaemonConfigImpl(), daemonConfig)
    const localhostGrant = ledger.grantFor({ id: 'localhost' })
    const grant = (spawnMode === 'respawn' && !explicitPermissionArg)
      ? durableWakeGrant(ledger, { agentId: wakeAgentId, name, config, cwd })
      : resolveDirectSpawnGrant({
          permissionRequest,
          model,
          kind,
          config,
          cwd,
          spawnerPermissionSet: compilePermissionGrant(config, localhostGrant.permissionGrant, { cwd }),
          spawnerPermissionProfile: permissionGrantProfileName(localhostGrant.permissionGrant),
        })
    const grantedProfile = grant.permissionGrant
    const permissionLine = permissionTransparencyLine(grant)
    const suppliedAgentId = flagFromRaw(spawnArgs, 'agent-id') || undefined
    // Local creation begins with the daemon-scoped local_agent_id. The server
    // assigns the fleet id through mint-shell; only an explicit caller-supplied
    // id bypasses that join.
    const preallocatedAgentId = suppliedAgentId
    const launchAgentId = spawnMode === 'respawn' ? wakeAgentId : preallocatedAgentId
    if (preallocatedAgentId) {
      await ledger.set(preallocatedAgentId, {
        permissionGrant: grant.permissionGrant,
        source: 'agent-lifecycle-cli',
      })
    }
    const params = {
      spawnMode,
      name,
      agentId: launchAgentId,
      model,
      kind,
      config,
      cwd,
      effort: flagFromRaw(spawnArgs, 'effort') || undefined,
      modelOptions,
      permissionMode: flagFromRaw(spawnArgs, 'mode') || undefined,
      permissionRequest: explicitPermissionArg ? permissionRequest : undefined,
      permissionGrant: grantedProfile,
      permissionSet: grant.permissionSet,
      permissionLedger: ledger,
      explicitPermissionRequest: !!explicitPermissionArg,
      acknowledgeNoSecurity,
      enforceFence: true,
      sessionId: session || undefined,
      enroll: hasRawFlag(spawnArgs, 'enroll'),
      startFreshIdentityPolling: (result) => pollLifecycleResumeIdentity(result, {
        cwd,
        name,
      }),
    }
    let result
    try {
      result = await spawn(params)
    } catch (e) {
      if (preallocatedAgentId) {
        await ledger.markDead(preallocatedAgentId).catch(cleanupError => {
          console.error(`warning: failed to clean preallocated grant for ${preallocatedAgentId}: ${cleanupError.message}`)
        })
      }
      throw e
    }
    // A local-origin launch receives its fleet id from mint-shell. Persist the
    // already-authorized grant under that server id before runtime binding.
    await persistAssignedAgentGrant({ ledger, result, grant, grantedProfile, preallocatedAgentId, params })
    let boundResume
    try {
      boundResume = await bindSpawnRuntimeIfNeeded({ spawnMode, result, bindLifecycleImpl: bindLifecycleCodexResumeIdentity, options: {
        ledger,
        cwd,
        name,
      } })
    } catch (e) {
      throw e
    }
    const promptDeliveryFailed = result?.promptDelivery?.ok === false
    if (!boundResume.bound && (boundResume.submitError || boundResume.readError)) {
      throw boundResume.submitError || boundResume.readError
    }
    if (spawnMode === 'respawn' && wakeLocalAgentId && grantedProfile) {
      const { createLocalAgentLedger } = await import('../agent-launch/local-agent-ledger.mjs')
      const localLedger = createLocalAgentLedger(localAgentLedgerPath || undefined)
      try {
        localLedger.updateProcess(wakeLocalAgentId, { cwd, permissionGrant: grantedProfile })
      } finally {
        localLedger.close()
      }
    }
    if (promptDeliveryFailed) {
      console.error(red(`fresh Codex prompt delivery was unverified for ${result.fleetId}; runtime/session binding remains pending`))
      process.exitCode = 1
      return
    }
    const action = params.enroll ? 'Enrolled' : (params.spawnMode === 'fresh' || params.spawnMode === 'session' ? 'Created' : 'Woke')
    console.log(`${action} ${result.tmuxSession} (${result.fleetId}) in ${params.cwd || process.cwd()}`)
    if (permissionLine) console.log(permissionLine)
    const clampLine = permissionClampLine(grant.permissionClamp)
    if (clampLine) console.error(red(clampLine))
  } catch (e) {
    console.error(red(e?.message || String(e)))
    process.exitCode = 1
  } finally {
    if (ledger) await ledger.close()
  }
}

export async function bindSpawnRuntimeIfNeeded({ spawnMode, result, bindLifecycleImpl = bindLifecycleCodexResumeIdentity, options } = {}) {
  // Wake resumes the runtime/session binding already used to locate the exact
  // session. Rebinding would rotate its terminal capability and conflict with
  // the current server record.
  if (spawnMode === 'respawn') return { bound: true, reused: true, existing: true }
  return bindLifecycleImpl(result, options)
}

export async function persistAssignedAgentGrant({ ledger, result, grant, grantedProfile, preallocatedAgentId, params } = {}) {
  const shouldPersistGrant = params?.spawnMode !== 'respawn' || params?.explicitPermissionRequest
  if (!shouldPersistGrant || (preallocatedAgentId && result?.fleetId === preallocatedAgentId)) return false
  await ledger.set(result.fleetId, {
    permissionGrant: grant.permissionGrant,
    source: 'agent-lifecycle-cli',
  })
  return true
}

export function resolveWakeRecipeFields({
  name,
  stored,
  explicitCwd = false,
  explicitPermissionArg = undefined,
  explicitModelArg = undefined,
} = {}) {
  const label = name || stored?.friendlyName || stored?.serverAgentId || stored?.localAgentId || '(unknown)'
  if (explicitCwd) {
    throw new Error(`wake refused: --cwd is not valid for wake; wake restores the durable recipe cwd for "${label}"`)
  }
  if (!stored) {
    throw new Error(`wake refused: local durable recipe missing for "${label}"`)
  }
  if (!stored.process?.cwd) {
    throw new Error(`wake refused: local durable recipe for "${label}" has no cwd`)
  }
  if (!stored.serverAgentId || !stored.serverAgentId.startsWith('fleet:')) {
    throw new Error(`wake refused: local durable recipe for "${label}" has no fleet_id binding`)
  }
  assertWakeModelMatches({ name: label, mintId: stored.mintId, requestedModel: explicitModelArg, recipeModel: stored.launchRecipe?.model || null })
  const permissionArg = explicitPermissionArg || stored.process.permissionGrant || undefined
  return {
    cwd: resolve(stored.process.cwd),
    localAgentId: stored.localAgentId,
    agentId: stored.serverAgentId,
    permissionArg,
    permissionRequest: explicitPermissionArg || undefined,
  }
}

// Checked against whatever actually decides the model, which is not the same
// source for a bot as for anyone else.
//
// A bot's model is declared in `bots.yaml` and carried in its mint id —
// `bot:<env>:<model>`. It used to be checked against the stored recipe, where
// every bot's model was the literal string `bot`, so the check compared a
// requested `todd` against a recorded `bot` and the recorded value described the
// harness rather than the model. Reading the declaration is the fix; renaming
// the function around the old source would not have been.
//
// For every other agent the recipe's model is the only record of what was
// launched, so it stays the source there.
function assertWakeModelMatches({ name, mintId, requestedModel, recipeModel } = {}) {
  if (!requestedModel) return
  const label = name || '(unknown)'
  const bot = parseBotMintId(mintId)
  if (bot) {
    if (!getManagedBots().some(declared => declared.name === bot.model)) {
      throw new Error(`wake refused: bots.yaml does not declare a bot named "${bot.model}" for "${label}"`)
    }
    if (String(bot.model) !== String(requestedModel)) {
      throw new Error(`wake refused: --model ${requestedModel} does not match the declared bot model ${bot.model} for "${label}"`)
    }
    return
  }
  if (!recipeModel) {
    throw new Error(`wake refused: local durable recipe for "${label}" has no model; cannot assert --model ${requestedModel}`)
  }
  if (String(recipeModel) !== String(requestedModel)) {
    throw new Error(`wake refused: --model ${requestedModel} does not match local durable recipe model ${recipeModel} for "${label}"`)
  }
}

function durableWakeGrant(ledger, { agentId, name, config, cwd } = {}) {
  const rec = ledger.get(agentId)
  if (!rec?.permissionGrant) {
    throw new Error(`wake refused: durable grant missing for "${name || agentId || '(unknown)'}"`)
  }
  return {
    permissionGrant: rec.permissionGrant,
    permissionSet: compilePermissionGrant(config, rec.permissionGrant, { cwd }),
  }
}

export function permissionTransparencyLine(grant = {}) {
  return permissionGrantTransparencyLine(grant.permissionGrant, grant.permissionSet)
}

export async function bindLifecycleCodexResumeIdentity(result, {
  cwd,
  name,
  resolveIdentity = null,
  timeoutMs = process.env.TLDA_SPAWN_RESUME_ID_TIMEOUT_MS ? Number(process.env.TLDA_SPAWN_RESUME_ID_TIMEOUT_MS) : null,
  intervalMs = 250,
} = {}) {
  if (result?.fleetId && result.tmuxSession && result.resumeId) {
    return { bound: true, existing: true }
  }
  if (!result?.fleetId || !result.tmuxSession || !(await import(`../agent-launch/harness/${result.harness}.mjs`).catch(() => null))?.resolveLiveSessionIdentity) {
    return { bound: false, skipped: true }
  }
  let resolution = result.identityResolution || null
  if (!resolution?.identity?.sessionId || !resolution?.identity?.model) {
    resolution = await pollLifecycleResumeIdentity(result, {
      cwd,
      name,
      resolveIdentity,
      timeoutMs,
      intervalMs,
    })
  }
  const identity = resolution?.identity || null
  if (!identity?.sessionId || !identity?.model) {
    return { bound: false, pending: true, reason: 'exact-identity-pending', identity, diagnostics: resolution?.diagnostics || null }
  }
  result.resumeId = identity.sessionId
  return { bound: true, identity }
}

export async function pollLifecycleResumeIdentity(result, {
  cwd,
  name,
  resolveIdentity = null,
  timeoutMs = process.env.TLDA_SPAWN_RESUME_ID_TIMEOUT_MS ? Number(process.env.TLDA_SPAWN_RESUME_ID_TIMEOUT_MS) : null,
  intervalMs = 250,
} = {}) {
  if (!result?.fleetId || !result.tmuxSession) {
    return { identity: null, diagnostics: { failureStage: 'skipped' } }
  }
  const resolver = resolveIdentity || (await import(`../agent-launch/harness/${result.harness}.mjs`).catch(() => ({})))?.resolveLiveSessionIdentity || null
  if (!resolver) {
    return { identity: null, diagnostics: { failureStage: 'unsupported-harness' } }
  }
  const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
  let identity = null
  while (deadline == null || Date.now() <= deadline) {
    identity = await resolver({
      agent: {
        id: result.fleetId,
        friendly_name: name || result.name || result.fleetId,
        cwd,
      },
      tmuxSession: result.tmuxSession,
      diagnose: result.harness === 'codex',
    })
    if (identity?.sessionId && identity?.model) break
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return {
    identity,
    diagnostics: identity?.sessionId && identity?.model
      ? null
      : { failureStage: identity?.failureStage || (!identity?.sessionId ? 'session-id' : 'model') },
  }
}

export async function cleanupFailedFreshBinding(result, {
  api = null,
  localAgentLedgerPath = null,
  terminateImpl = terminateTmuxSession,
} = {}) {
  const terminated = await terminateImpl(result.tmuxSession)
  if (!terminated) throw new Error(`terminal seat binding failed, but exact runtime ${result.tmuxSession} could not be terminated`)
  if (result.localAgentId) {
    const { createLocalAgentLedger } = await import('../agent-launch/local-agent-ledger.mjs')
    const localLedger = createLocalAgentLedger(localAgentLedgerPath || undefined)
    try { localLedger.markDead(result.localAgentId) } finally { localLedger.close() }
  }
  if (result.fleetId && api) await api('POST', `/api/agents/${encodeURIComponent(result.fleetId)}/mark-dead`)
  return { terminated: true }
}

export async function bindDoctorYoloDurableSeat(launched, {
  cwd,
  name,
  api,
  configDir = CONFIG_DIR,
  daemonConfig = null,
  ledger = null,
  bindLifecycleImpl = bindLifecycleCodexResumeIdentity,
  cleanupFailedBindingImpl = cleanupFailedFreshBinding,
} = {}) {
  const resolvedDaemonConfig = daemonConfig || readDaemonConfig(defaultDaemonConfigPath(configDir))
  const permissionLedger = ledger || createPermissionLedger(permissionLedgerPathFromDaemonConfig(resolvedDaemonConfig, configDir))
  const ownsLedger = !ledger
  let seededGrant = false
  try {
    applyDaemonGrants(permissionLedger, resolvedDaemonConfig)
    if (!permissionLedger.get(launched.fleetId)) {
      const baseGrant = permissionLedger.grantFor({ id: 'localhost' })
      permissionLedger.setSync(launched.fleetId, {
        permissionGrant: baseGrant.permissionGrant,
        source: 'doctor-yolo',
      })
      seededGrant = true
    }
    const binding = await bindLifecycleImpl(launched, {
      ledger: permissionLedger,
      cwd,
      name,
      api,
      requireReadback: true,
    })
    if (!binding?.bound) {
      throw new Error(`Break-glass launch FAILED: ${launched.fleetId} logged in but did not create a current durable seat`)
    }
    return binding
  } catch (error) {
    let cleanupError = null
    try {
      await cleanupFailedBindingImpl(launched, { api })
    } catch (e) {
      cleanupError = e
    }
    if (seededGrant) {
      try {
        await permissionLedger.markDead(launched.fleetId)
      } catch (e) {
        cleanupError ||= e
      }
    }
    if (cleanupError) {
      error.message = `${error.message}; cleanup failed: ${cleanupError.message}`
    }
    throw error
  } finally {
    if (ownsLedger) await permissionLedger.close()
  }
}

function flagFromRaw(rawArgs, name) {
  const idx = rawArgs.indexOf(`--${name}`)
  if (idx === -1) return null
  const next = rawArgs[idx + 1]
  if (!next || next.startsWith('--')) return ''
  return next
}

function hasRawFlag(rawArgs, name) {
  return rawArgs.includes(`--${name}`)
}

function spawnFlagTakesValue(name) {
  return !SPAWN_BOOLEAN_FLAGS.has(name)
}

export function collectSpawnModelOptionsFromRaw(rawArgs) {
  const modelOptions = {}
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (!arg.startsWith('--')) continue
    const name = arg.slice(2)
    if (!spawnFlagTakesValue(name)) continue
    const next = rawArgs[i + 1]
    const value = !next || next.startsWith('--') ? '' : next
    if (!SPAWN_NON_MODEL_OPTION_FLAGS.has(name)) modelOptions[name] = value
    if (value !== '') i++
  }
  return modelOptions
}

export function spawnPositionalFromRaw(rawArgs, index = 0) {
  let pos = 0
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (a.startsWith('--')) {
      if (spawnFlagTakesValue(a.slice(2))) {
        const next = rawArgs[i + 1]
        if (next && !next.startsWith('--')) i++
      }
      continue
    }
    if (pos === index) return a
    pos++
  }
  return null
}

function positionalFromRaw(rawArgs, index = 0) {
  let pos = 0
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (VALUE_FLAGS.has(key)) i++
      continue
    }
    if (pos === index) return a
    pos++
  }
  return null
}

function permissionsFromRaw(rawArgs) {
  const value = flagFromRaw(rawArgs, 'permissions')
  if (!value) return undefined
  if (existsSync(value)) {
    const text = readFileSync(value, 'utf8')
    try { return JSON.parse(text) } catch { return { source: text, sourcePath: value } }
  }
  return value
}

function quoteCommandArg(value) {
  const raw = String(value)
  return /^[A-Za-z0-9_./:=@+-]+$/.test(raw)
    ? raw
    : `'${raw.replace(/'/g, `'\\''`)}'`
}

function agentWakeSuggestion(rawArgs) {
  return ['tlda', 'agent', 'wake', ...rawArgs].map(quoteCommandArg).join(' ')
}

function padRight(value, width) {
  const s = String(value ?? '')
  return s.length >= width ? s : s + ' '.repeat(width - s.length)
}

function displayNameFromTmux(tmuxName) {
  const name = String(tmuxName || '').trim()
  return name ? name.replace(/^fleet-/, '') : null
}

function isRawFleetId(value) {
  return /^fleet:[0-9a-f]{8,}$/i.test(String(value || '').trim())
}

async function listFleetAgents() {
  const limit = Number(getFlag('limit', '50')) || 50
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
  const dbPath = permissionLedgerPathFromDaemonConfig(daemonConfig, CONFIG_DIR)
  const processLedger = createPermissionLedger(dbPath)
  const localLedger = createLocalAgentLedger(dbPath)
  let processRows
  let localRows
  try {
    processRows = processLedger.listProcessBindings()
    localRows = localLedger.list()
  } finally {
    processLedger.close()
    localLedger.close()
  }

  const { spawnSync } = await import('child_process')
  const tmuxSessions = new Map()
  // Per pane, not per session: under `remain-on-exit` a session outlives the
  // process it was started for, so a session name on its own does not mean
  // anything is running. A session counts as running if any of its panes is.
  const tmuxResult = spawnSync('tmux', [...tmuxBase(), 'list-panes', '-a', '-F', '#{session_name}\t#{session_attached}\t#{pane_dead}\t#{pane_current_command}\t#{pane_current_path}'], { encoding: 'utf8' })
  if (tmuxResult.status === 0) {
    for (const line of tmuxResult.stdout.split('\n')) {
      if (!line.trim()) continue
      const [name, attachedRaw, deadRaw, command, path] = line.split('\t')
      if (!name) continue
      const existing = tmuxSessions.get(name)
      const running = deadRaw?.trim() !== '1'
      if (existing) {
        if (running && !existing.running) Object.assign(existing, { running, command, path })
        continue
      }
      tmuxSessions.set(name, { name, attached: attachedRaw !== '0', running, command, path })
    }
  }

  const localByServerId = new Map()
  const localByTmux = new Map()
  for (const row of localRows) {
    if (row?.serverAgentId) localByServerId.set(row.serverAgentId, row)
    if (row?.process?.tmuxName) localByTmux.set(row.process.tmuxName, row)
  }

  const rowsByKey = new Map()
  function upsertRow(key, next) {
    const existing = rowsByKey.get(key) || {}
    rowsByKey.set(key, { ...existing, ...next })
  }

  const localDaemonKey = `${localMachineId()}:${localDaemonEnvName()}`
  for (const row of processRows) {
    if (row.daemonKey !== localDaemonKey) continue
    const local = localByServerId.get(row.id) || localByTmux.get(row.tmuxSession) || null
    upsertRow(row.id, { process: row, local })
  }

  const assembled = [...rowsByKey.values()].map(({ process, local }) => ({
    process,
    local,
    id: process?.id || local?.serverAgentId || local?.localAgentId || 'unknown',
    tmuxSession: process?.tmuxSession || local?.process?.tmuxName || null,
    lastSeen: process?.lastSeen || process?.updatedAt || null,
  }))

  // A binding records its tmux session by name, and seat names are reused, so
  // "this name is live" is true of every binding that ever held it. Only the
  // session's current occupant is running; the rest are hibernating agents that
  // happen to share a name with one that isn't.
  const runningSessionNames = [...tmuxSessions.values()].filter(s => s.running).map(s => s.name)
  const occupantIds = new Set(awakeLocalAgentBindings({
    processBindings: assembled,
    sessionNames: runningSessionNames,
  }).map(row => row.id))

  const rows = assembled.map(({ process, local, id, tmuxSession: tmuxName }) => {
    const tmux = tmuxName && occupantIds.has(id) ? tmuxSessions.get(tmuxName) || null : null
    const friendly = [process?.friendlyName, local?.friendlyName]
      .find(name => name && !isRawFleetId(name))
    const tmuxDisplayName = displayNameFromTmux(tmuxName)
    return {
      id,
      name: friendly || tmuxDisplayName || 'unnamed local agent',
      state: tmux ? (tmux.attached ? 'attached' : 'awake') : 'hibernating',
      tmuxName,
      kind: process?.sessionKind || local?.conversation?.harness || '-',
      model: process?.model || local?.conversation?.model || '-',
      cwd: process?.cwd || local?.process?.cwd || '',
    }
  })

  // Sessions running on this box that no binding on this daemon accounts for.
  // The ledger is a record of what the daemon started; the box also carries
  // processes it did not, and a list that reports only the record describes the
  // record rather than the machine. Declared bots are named as such, because a
  // bot is continuity infrastructure rather than an agent that can be retired.
  const declaredBots = new Set(getManagedBots().map(bot => bot.name))
  const accountedFor = new Set(rows.map(row => row.tmuxName).filter(Boolean))
  for (const session of tmuxSessions.values()) {
    if (!session.running || accountedFor.has(session.name)) continue
    const displayName = displayNameFromTmux(session.name) || session.name
    const bot = [...declaredBots].find(name => displayName === name || displayName.startsWith(`${name}-`))
    rows.push({
      id: '-',
      name: displayName,
      state: session.attached ? 'attached' : 'awake',
      tmuxName: session.name,
      kind: bot ? `bot:${bot}` : (session.command || 'unbound'),
      model: '-',
      cwd: session.path || '',
    })
  }

  rows.sort((a, b) => {
    const statusRank = { attached: 0, awake: 0, hibernating: 1 }
    return (statusRank[a.state] ?? 2) - (statusRank[b.state] ?? 2) || a.name.localeCompare(b.name)
  })

  const shown = rows.slice(0, limit)
  const awake = rows.filter(row => row.state === 'awake' || row.state === 'attached').length
  const hibernating = rows.length - awake
  console.log(`Local daemon agents (${localDaemonKey}): ${awake} awake · ${hibernating} hibernating · ${rows.length} total`)
  if (rows.length > shown.length) {
    console.log(dim(`Showing ${shown.length}/${rows.length}; use --limit ${rows.length} for the full table.`))
  }
  if (!shown.length) {
    console.log('No local daemon agents.')
    return
  }

  const kindWidth = Math.max(7, ...shown.map(row => Math.min(String(row.kind).length, 16)))
  console.log(`  ${padRight('state', 9)} ${padRight('agent', 30)} ${padRight('kind', kindWidth)} ${padRight('model', 14)} cwd`)
  for (const row of shown) {
    const agent = row.name.length > 30 ? `${row.name.slice(0, 29)}…` : row.name
    const model = row.model.length > 14 ? `${row.model.slice(0, 13)}…` : row.model
    const kind = String(row.kind).length > 16 ? `${String(row.kind).slice(0, 15)}…` : String(row.kind)
    console.log(`  ${padRight(row.state, 9)} ${padRight(agent, 30)} ${padRight(kind, kindWidth)} ${padRight(model, 14)} ${row.cwd}`)
  }
}

async function hibernateAgent(name) {
  if (!name) {
    console.error('Usage: tlda agent hibernate <name>')
    process.exit(1)
  }
  const res = await hibernateLocalAgent(name)
  process.exit(res.status)
}

async function hibernateLocalAgent(name, { allowMissing = false } = {}) {
  const { spawnSync } = await import('child_process')
  const mintStore = new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() })
  let stored
  try {
    stored = mintStore.resolve(name)
  } finally {
    mintStore.close()
  }
  if (!stored) {
    console.error(`No local agent found for "${name}".`)
    return { status: 1, hibernated: false, session: null }
  }
  const sess = stored.processState?.tmux_session || null
  if (!sess) {
    console.error(`Cannot hibernate ${stored.friendlyName || stored.fleetId || stored.mintId}: local mint has no terminal process.`)
    return { status: 1, hibernated: false, session: null }
  }
  const has = spawnSync('tmux', [...tmuxBase(), 'has-session', '-t', exactTmuxTarget(sess)], { stdio: 'ignore' })
  if (has.status !== 0) {
    const message = `No live session "${sess}" on this machine — already hibernating.`
    if (!allowMissing) {
      console.error(message)
      return { status: 1, hibernated: false, session: sess }
    }
    console.log(`${message} Continuing with metadata update and wake.`)
    return { status: 0, hibernated: false, session: sess }
  }
  const res = spawnSync('tmux', [...tmuxBase(), 'kill-session', '-t', exactTmuxTarget(sess)], { stdio: 'inherit' })
  const short = name.replace(/^fleet-/, '')
  if (res.status === 0) {
    console.log(`Hibernated ${short} — its thread is intact; \`tlda agent wake ${short}\` brings it back locally.`)
  }
  return { status: res.status ?? 0, hibernated: res.status === 0, session: sess }
}

async function reanimateAgentCommand(name) {
  if (!name) {
    console.error('Usage: tlda agent reanimate <name>')
    process.exit(1)
  }
  const data = await api('POST', `/api/agents/${encodeURIComponent(name)}/reanimate`)
  const label = data.agent || data.agent_id || name
  console.log(`Reanimated ${label}.`)
}

export async function dismissAgent(name, {
  apiImpl = api,
  log = console,
  exitImpl = code => process.exit(code),
} = {}) {
  if (!name) {
    log.error('Usage: tlda agent dismiss <name>')
    exitImpl(1)
    return { ok: false, error: 'missing-name' }
  }
  // `/api/state` carries one uncursored page of the live roster — 100 rows
  // against a fleet of tens of thousands — so a record past that page was
  // unreachable, and real agents answered "No agent found" (measured
  // 2026-10-10 on a never-logged-in mint, which the alive pages exclude
  // entirely, not merely off page one). The fleet table is the filtered read
  // the fleet tools' roster already uses: one bounded call reaches the whole
  // fleet by name or id.
  const table = await apiImpl('GET', `/api/fleet-table?limit=500&filter=${encodeURIComponent(name)}`)
  // The table's row is a projection, not the agent record: the display name
  // rides `name` and death rides `status`. Normalize to the vocabulary the
  // shared resolver and the dead-check below read.
  const agents = (Array.isArray(table?.agents) ? table.agents : [])
    .map(row => ({ id: row.id, friendly_name: row.name, dead: row.status === 'dead' }))
  const agent = resolveAgentQuery(agents, name)
  if (!agent) {
    const elsewhere = (Array.isArray(table?.resolved_elsewhere) ? table.resolved_elsewhere : [])
      .map(r => `${r.token} is known to the store as ${(r.ids || []).join(', ')}`)
      .join('; ')
    log.error(elsewhere
      ? `No agent found for "${name}" — ${elsewhere}, but it has no roster row to act on.`
      : `No agent found for "${name}".`)
    exitImpl(1)
    return { ok: false, error: 'agent-not-found' }
  }
  const label = agent.friendly_name || agent.id
  if (agent.dead) {
    log.log(`${label} is already dismissed.`)
    return { ok: true, already: true, agent }
  }
  // Kill-first: reap the process before the row dies (pre-Jul-28 shape;
  // 1504c1278 deleted the kill along with the route lookup). No route lookup
  // here — kill-session resolves the route server-side now. Refuse on any
  // unverified kill: transport/HTTP failure, or ok-but-terminal_unresolved
  // (the daemon did nothing and the process is very likely still running —
  // see resolveTerminalEndpoint in daemon/terminal-rpc.mjs). A
  // confirmed-absent session proceeds: nothing left to reap.
  let killResult = null
  try {
    killResult = await apiImpl('POST', '/api/kill-session', { agent: agent.id })
  } catch (e) {
    log.error(`Failed to kill ${label}; not marking it dismissed: ${e?.message || e}`)
    exitImpl(1)
    return { ok: false, error: 'kill-failed' }
  }
  if (killResult?.terminal_unresolved) {
    log.error(`Failed to kill ${label}; not marking it dismissed: terminal unresolved (${killResult?.reason || 'daemon could not resolve a terminal'})`)
    exitImpl(1)
    return { ok: false, error: 'kill-unresolved' }
  }
  await apiImpl('POST', `/api/agents/${encodeURIComponent(agent.id)}/mark-dead`, { actor: 'tlda-agent-dismiss' })
  log.log(`Dismissed ${label} (${agent.id}) — marked dead and removed from the live roster.`)
  return { ok: true, agent, killed: !killResult?.already_unavailable }
}

/**
 * `tlda agent mode <agent> [talk|look|write]` — read or set an agent's
 * interaction mode through the server routes the UI uses
 * (GET and POST /api/fleet/agents/:id/interaction-mode).
 *
 * It authenticates like every other `tlda agent` command: `api()` sends the
 * CLI's own token for the active server, and the routes ask only for read
 * access. It does not add authority and does not make the route human-only.
 * The name is resolved through the same filtered fleet-table read `dismiss`
 * uses, so a name or a fleet id reaches the whole roster.
 */
export async function agentModeCommand(name, mode, {
  apiImpl = api,
  log = console,
  exitImpl = code => process.exit(code),
} = {}) {
  const usage = `Usage: tlda agent mode <agent> [${INTERACTION_MODES.join('|')}]`
  if (!name) {
    log.error(usage)
    exitImpl(1)
    return { ok: false, error: 'missing-name' }
  }
  if (mode && !INTERACTION_MODES.includes(mode)) {
    log.error(`"${mode}" is not an interaction mode. ${usage}`)
    exitImpl(1)
    return { ok: false, error: 'unknown-mode' }
  }
  const table = await apiImpl('GET', `/api/fleet-table?limit=500&filter=${encodeURIComponent(name)}`)
  const agents = (Array.isArray(table?.agents) ? table.agents : [])
    .map(row => ({ id: row.id, friendly_name: row.name, dead: row.status === 'dead' }))
  const agent = resolveAgentQuery(agents, name)
  if (!agent) {
    log.error(`No agent found for "${name}".`)
    exitImpl(1)
    return { ok: false, error: 'agent-not-found' }
  }
  const label = agent.friendly_name || agent.id
  const path = `/api/fleet/agents/${encodeURIComponent(agent.id)}/interaction-mode`
  const describe = state => state
    ? `${INTERACTION_MODE_LABELS[state.mode] || state.mode} (${state.mode}), revision ${state.revision}, set by ${state.setBy} at ${state.at}`
    : 'no mode recorded on the server (the daemon writes the mint default, write, to the agent\'s mode file at launch)'
  if (!mode) {
    const read = await apiImpl('GET', path)
    log.log(`${label} (${agent.id}): ${describe(read?.interactionMode)}`)
    return { ok: true, agent, interactionMode: read?.interactionMode ?? null }
  }
  const set = await apiImpl('POST', path, { mode, setBy: 'tlda agent mode' })
  log.log(`${label} (${agent.id}): ${describe(set?.interactionMode)}`)
  log.log('The daemon mirrors this to the agent\'s mode file; the PreToolUse hook enforces it across claude, codex, muse, and agy.')
  return { ok: true, agent, interactionMode: set?.interactionMode ?? null }
}

// The profile list in help is DERIVED from daemon.yaml — never hardcoded — so it
// can't drift from the real config. Each profile's human description is the inert
// `description:` field in the YAML.
// One place defines names and descriptions: the config.
function daemonProfileHelpBlock() {
  let profiles = {}
  try {
    const cfg = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
    profiles = cfg?.profiles && typeof cfg.profiles === 'object' && !Array.isArray(cfg.profiles) ? cfg.profiles : {}
  } catch {
    profiles = {}
  }
  const names = Object.keys(profiles)
  if (!names.length) return '  (no profiles configured in daemon.yaml)'
  const width = Math.max(...names.map((n) => n.length))
  return names
    .map((n) => {
      const desc = profiles[n]?.description
      return desc ? `  ${n.padEnd(width)}  ${desc}` : `  ${n}`
    })
    .join('\n')
}

function usageAgentPermissions() {
  const out = `Usage: tlda agent permissions <agent> [profile] [--on-wake] [--dry-run]

Profiles (from daemon.yaml):
${daemonProfileHelpBlock()}

Default behavior:
  With a profile, update the agent's next-wake permissions and wake it now.
  --on-wake  update metadata only; the next wake applies it
  --dry-run  print the change without mutating or waking`
  if (hasFlag('help')) console.log(out)
  else console.error(out)
}

// Observed runtimes, excluding bare shells. The daemon also reserves launches
// while their calls are in progress; those are not yet awake runtimes.
async function countAwakeAgentsHere() {
  const probe = await listRuntimeSessionNames({ tmuxSocket: readDaemonConfig().tmuxSocket || null })
  return {
    awake: countAwakeLocalAgents({ sessionNames: probe.names, probed: probe.probed }),
    probeError: probe.uncertain.join('; '),
  }
}

async function cmdAgentCap() {
  const plan = agentCapCommandPlan(getPositional(1))
  const where = `${localMachineId()}:${localDaemonEnvName()}`

  if (plan.action === 'read') {
    const cap = readAgentCap()
    const { awake, probeError } = await countAwakeAgentsHere()
    const count = awake === null ? `unknown (runtime probe: ${probeError})` : String(awake)
    console.log(cap === NO_CAP
      ? `No agent cap on ${where}. ${count} verified runtime sessions awake now; launches are not limited.`
      : `Agent cap on ${where}: ${cap}. ${count} verified runtime sessions awake now. In-flight launches also reserve cap slots.`)
    if (cap !== NO_CAP && awake !== null && awake >= cap) {
      console.log('At or over the cap — the daemon is refusing new launches until something hibernates.')
    }
    return
  }

  if (plan.action === 'clear') {
    saveAgentCap(null)
    console.log(`Agent cap removed on ${where}. Launches are no longer limited by a ceiling.`)
    return
  }

  const { awake } = await countAwakeAgentsHere()
  saveAgentCap(plan.cap)
  console.log(`Agent cap on ${where}: ${plan.cap}.`)
  if (awake !== null && awake > plan.cap) {
    console.log(`${awake} agents are awake, which is over the new cap. Nothing was killed — `
      + 'the cap refuses launches, it does not hibernate anything. New launches are refused until '
      + `${awake - plan.cap + 1} of them hibernate.`)
  }
  console.log('The running daemon reads this on each launch; no restart is needed.')
}

function usageAgent() {
  console.log(`tlda agent — manage fleet agents

Usage:
  tlda agent list [--limit N]
  tlda agent cap [N|none]              ceiling on agents awake on this box; no argument reads it
  tlda agent mint <name> [--model model] [--cwd path] [--permissions <profile>] [--force]
                                       --force mints even though the model's seat is exhausted
                                       mints on this machine; for another, delegate({ mint: { machine } })
  tlda agent enlist --kind <codex|claude> <session-id> [name] [--permissions <profile>]
  tlda agent message <agent> <text>    break-glass; this machine only, see below
  tlda agent wake <agent> [--model model] [--permissions <profile>] [--center <account>]
  tlda agent reanimate <agent>
  tlda agent move <agent> [name@][box:]env
  tlda agent set-mint-machine <agent-or-user> <machine>
  tlda agent attach <agent>
  tlda agent hibernate <agent>
  tlda agent dismiss <agent>
  tlda agent mode <agent> [talk|look|write]   read or set the interaction mode
  tlda agent permissions <agent> [profile] [--on-wake] [--dry-run]

Permission profiles (from daemon.yaml):
${daemonProfileHelpBlock()}

mint starts a FRESH agent; enlist adopts an already-running external session (kind
required); wake brings back an existing hibernating agent. All are local-operator gated
by machine access, and write the child grant to the daemon ledger.
For an existing Claude session, wake --model may explicitly select another configured
Claude-native model for that launch, preserving the session and durable grant. Hibernate
the old runtime first. Without an override, wake replays the saved model recipe.
For an existing Claude session, wake --center selects and saves that agent's account
after a successful resume; the accounts are daemon.yaml's accounts.claude. Hibernate the
old runtime first. Without --center, wake uses the saved account selection, or the
configured default if none was saved.

message is BREAK-GLASS and does two things, one of which does not work yet:
  It DOES reach an agent on this machine when the server is unreachable, because it
  resolves from the daemon's ledger rather than the server's roster — which is why
  it exists. chat() resolves names through the server, so the fleet goes mute
  exactly when there is an outage to report.
  It does NOT appear in history: nothing records it, so thread(), search() and the
  dashboard will not show it. Use it
  to reach someone during an outage, then say what you did through chat() once the
  server is back, or the only record is in their scrollback.
  This machine only. One agent, one message. No labels or filters — those need the
  roster, which is the thing being routed around. Refuses harnesses without a
  verified submit (currently muse, claude) rather than typing hopefully.
--permissions names one of the profiles above; without it, fresh uses the configured default and wake restores the durable grant.
Set TLDA_DISABLE_PERMISSION_CLASSIFIER=1 only as a mint/wake-time emergency override to launch Claude with --dangerously-skip-permissions.
move must be run on the agent's current daemon address; cross-box moves use SSH/rsync.
set-mint-machine stores the caller's default mint machine in fleet prefs.
The permissions command defaults to waking now; --on-wake stores only the next-wake profile.
list reads the local daemon ledger and tmux panes, with awake agents first.`)
}

function permissionGrantNamesForError() {
  let daemonProfiles = []
  try {
    const cfg = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
    if (cfg?.profiles && typeof cfg.profiles === 'object' && !Array.isArray(cfg.profiles)) {
      daemonProfiles = Object.keys(cfg.profiles)
    }
  } catch {
    daemonProfiles = []
  }
  return daemonProfiles.join(', ')
}

function normalizeAgentMetadata(meta) {
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}
}

function localMachineId() {
  return getMachineId() || hostname().split('.')[0]
}

function localDaemonEnvName() {
  try {
    return getActiveEnvName()
  } catch {
    return readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))?.environments?.default || process.env.TLDA_ENV || 'default'
  }
}

async function findAgentForPermission(agentQuery) {
  const state = await api('GET', '/api/state')
  const agents = Array.isArray(state?.agents) ? state.agents : []
  const agent = resolveAgentQuery(agents, agentQuery)
  if (!agent) {
    throw new Error(`No existing agent found for "${agentQuery}". Use an existing fleet id or friendly name.`)
  }
  if (runtimeStatusName(agent) === 'dead') {
    throw new Error(`Agent ${agent.id} is marked dead; refusing to create an impostor identity.`)
  }
  return agent
}

function spawnNameForAgent(agent, fallback) {
  return agent.friendly_name || agent.id || fallback
}

async function findSingleAgent(agentQuery, { apiImpl = api } = {}) {
  const state = await apiImpl('GET', '/api/state')
  const agents = Array.isArray(state?.agents) ? state.agents : []
  const agent = resolveAgentQuery(agents, agentQuery)
  if (!agent) throw new Error(`No existing agent found for "${agentQuery}".`)
  return agent
}

async function resolveFleetPrefUserId(query) {
  if (!query) throw new Error('missing agent-or-user')
  const state = await api('GET', '/api/state')
  const agents = Array.isArray(state?.agents) ? state.agents : []
  const agent = resolveAgentQuery(agents, query)
  if (agent) return agent.id
  if (query.startsWith('fleet:')) return query
  throw new Error(`No agent/user matched "${query}". Use an existing name or an explicit fleet:<id>.`)
}

// The daemon permission ledger is the durable grant — the store `agent move`
// already treats as authoritative and the one wake now reads. Every claim this
// CLI makes about an agent's permissions is read back from here.
async function readDurablePermissionGrant(agentId, { configDir = CONFIG_DIR } = {}) {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(configDir))
  const ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, configDir))
  try {
    return ledger.get(agentId)?.permissionGrant || null
  } finally {
    await ledger.close()
  }
}

async function writeDurablePermissionGrant(agentId, permissionGrant, { source, configDir = CONFIG_DIR } = {}) {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(configDir))
  const ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, configDir))
  try {
    await ledger.set(agentId, { permissionGrant, source })
  } finally {
    await ledger.close()
  }
}

function describePermissionGrant(grant) {
  if (!grant) return 'none'
  return typeof grant === 'string' ? `"${grant}"` : JSON.stringify(grant)
}

async function ensureAgentWakeGrant(agent, meta, { source = 'agent-move', configDir = CONFIG_DIR } = {}) {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(configDir))
  const spawnConfig = withDaemonModelAliases({}, daemonConfig)
  const ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, configDir))
  try {
    const existing = ledger.get(agent.id)
    const permissionGrant = meta?.permissionGrant || existing?.permissionGrant
    if (!permissionGrant) {
      throw new Error(`Agent ${agent.id} has no recorded permission grant; refusing to wake it under a fabricated grant`)
    }
    const permissionSet = compilePermissionGrant(spawnConfig, permissionGrant, { cwd: agent.cwd || process.cwd() })
    if (JSON.stringify(existing?.permissionGrant || null) !== JSON.stringify(permissionGrant)) {
      await ledger.set(agent.id, {
        permissionGrant,
        source,
      })
    }
    return { permissionGrant, permissionSet }
  } finally {
    await ledger.close()
  }
}

async function moveLocalAgentAddress(agentId, {
  fromMachineId,
  fromEnvName,
  toMachineId,
  toEnvName,
  configDir = CONFIG_DIR,
} = {}) {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(configDir))
  const ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, configDir))
  try {
    if (!ledger.get(agentId)) {
      throw new Error(`Agent ${agentId} has no daemon permission ledger entry; refusing to move its local address`)
    }
    return ledger.moveAddressSync(agentId, {
      fromMachineId,
      fromEnvName,
      toMachineId,
      toEnvName,
    })
  } finally {
    await ledger.close()
  }
}

export async function waitForMovedAgentRuntime(agentId, {
  machineId,
  envName,
  timeoutMs = null,
  pollMs = 250,
  configDir = CONFIG_DIR,
  openMintStore = () => new MintStore(resolve(configDir, 'daemon-mints.sqlite'), { defaultEnvName: envName }),
  inspectRuntime = sessionRuntimeState,
  sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms)),
} = {}) {
  const expectedDaemonKey = `${machineId}:${envName}`
  const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
  let last = null
  while (deadline == null || Date.now() < deadline) {
    const mintStore = openMintStore()
    let facts
    try {
      facts = mintStore.resolve(agentId)
    } finally {
      mintStore.close()
    }
    const tmuxSession = facts?.processState?.tmux_session || null
    const runtime = tmuxSession ? await inspectRuntime(tmuxSession) : null
    last = {
      mintEnv: facts?.processState?.env_name || null,
      mintDaemonKey: facts?.processState?.daemon_key || null,
      tmuxSession,
      runtime,
    }
    if (
      last.mintEnv === envName
      && last.mintDaemonKey === expectedDaemonKey
      && runtime?.runtime
      && runtime?.mcp
      && runtime?.fleetId === agentId
      && runtime?.envName === envName
      && runtime?.daemonKey === expectedDaemonKey
    ) {
      return { ok: true, facts, tmuxSession, runtime }
    }
    await sleep(pollMs)
  }
  throw new Error(
    `target runtime readback failed for ${agentId} on ${expectedDaemonKey}: ${JSON.stringify(last)}`,
  )
}

/**
 * Resolve an agent from this machine's daemon ledger, shaped like the server
 * roster rows the move path expects. No network: the ledger is the authority for
 * agents living on this box, and move must work while the source server is down.
 */
function resolveAgentFromDaemonLedger(agentQuery) {
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
  const ledger = createPermissionLedger(permissionLedgerPathFromDaemonConfig(daemonConfig, CONFIG_DIR))
  try {
    const row = ledger.get(agentQuery) || ledger.findByFriendlyName(agentQuery)
    if (!row) {
      throw new Error(`No agent named "${agentQuery}" in this machine's daemon ledger; run move from the machine that owns the agent.`)
    }
    return {
      id: row.id,
      friendly_name: row.friendlyName,
      machine_id: row.machineId,
      env_name: row.envName,
      metadata: {
        kind: row.sessionKind,
        model: row.model,
        cwd: row.cwd,
        sessionId: row.sessionId,
      },
    }
  } finally {
    ledger.close?.()
  }
}

export async function moveAgentToEnvironment({
  agent,
  agentQuery = null,
  rawTarget = null,
  targetEnv = null,
  sourceEnv = null,
  dryRun = hasFlag('dry-run'),
  log = console,
  logPrefix = '',
  hibernateImpl = hibernateLocalAgent,
  moveAddressImpl = moveLocalAgentAddress,
  reserveShellImpl = wsReserveShell,
  lifecycleImpl = callLocalDaemonLifecycle,
  readbackImpl = waitForMovedAgentRuntime,
  terminateRuntimeImpl = terminateTmuxSession,
  ensureWakeGrantImpl = ensureAgentWakeGrant,
} = {}) {
  // Resolve the agent from the local daemon ledger, never the source server.
  // move exists so an agent can be brought to a working environment WHEN THE
  // SOURCE ENVIRONMENT IS DOWN; asking the source server to resolve a name made
  // the command fail with a 500 in exactly the case it was built for. Everything
  // needed below — id, name, owning machine, current env, harness kind — is on
  // this box in the permission ledger.
  if (!agent) agent = resolveAgentFromDaemonLedger(agentQuery)
  const sourceMachine = localMachineId()
  const effectiveSourceEnv = sourceEnv || agent.env_name
  let targetMachine = sourceMachine
  let targetName = null
  if (rawTarget) {
    const parsedTarget = parseAgentMoveTarget(rawTarget)
    targetName = parsedTarget.targetName || null
    targetMachine = parsedTarget.machine_id || sourceMachine
    targetEnv = parsedTarget.env_name
  }
  if (!targetEnv) throw new Error('missing target environment')
  resolveConfig(targetEnv)
  const name = agent.friendly_name || agent.name || agent.id
  if (targetName && targetName !== name) throw new Error('move rename is parsed but not implemented in this slice')
  if (!agent.machine_id || !agent.env_name) throw new Error(`Agent ${agent.id} has no daemon address; cannot prove this is the source daemon.`)
  if (agent.machine_id !== sourceMachine) {
    throw new Error(`Agent ${agent.id} belongs to ${describeAgentAddress(agent.machine_id, agent.env_name)}; run move from ${describeAgentAddress(agent.machine_id, agent.env_name)}.`)
  }
  if (targetMachine !== sourceMachine) {
    throw new Error('cross-box agent move is not wired to the durable remote wake path yet; refusing to report a move without target-seat readback')
  }
  const alreadyOnTarget = agent.env_name === targetEnv
  if (!alreadyOnTarget && agent.env_name !== effectiveSourceEnv) {
    throw new Error(`Agent ${agent.id} belongs to ${describeAgentAddress(agent.machine_id, agent.env_name)}, not expected source ${describeAgentAddress(sourceMachine, effectiveSourceEnv)}.`)
  }

  const meta = normalizeAgentMetadata(agent.metadata)
  if (!meta.kind) throw new Error(`Agent ${agent.id} has no recorded harness kind; refusing to infer a wake command`)
  const hibernateName = agentQuery || name
  const targetSocket = fleetDaemonSocketForConfig(targetEnv)
  const targetServer = getFleetServerUrl(targetEnv)
  if (dryRun) {
    log.log(`${logPrefix}[dry-run] would ${alreadyOnTarget ? 'repair' : 'move'} ${name} (${agent.id}) ${describeAgentAddress(sourceMachine, effectiveSourceEnv)} -> ${describeAgentAddress(targetMachine, targetEnv)}`)
    log.log(`${logPrefix}  mode: same-box durable wake`)
    if (!alreadyOnTarget) log.log(`${logPrefix}  hibernate: ${hibernateName}`)
    log.log(`${logPrefix}  wake kind: ${meta.kind}`)
    log.log(`${logPrefix}  wake socket: ${targetSocket}`)
    return { ok: true, dryRun: true, agent, name }
  }

  const wakeGrant = await ensureWakeGrantImpl(agent, meta)
  let sourceHibernated = false
  let addressMoved = false
  let targetRuntime = null
  try {
    if (!alreadyOnTarget) {
      log.log(`${logPrefix}Moving ${name} (${agent.id}) ${describeAgentAddress(sourceMachine, effectiveSourceEnv)} -> ${describeAgentAddress(targetMachine, targetEnv)}`)
      const hibernate = await hibernateImpl(hibernateName, { allowMissing: true })
      if (hibernate.status !== 0) throw new Error(`failed to hibernate ${agent.id}`)
      sourceHibernated = true
    } else {
      log.log(`${logPrefix}Repairing ${name} (${agent.id}) on ${describeAgentAddress(targetMachine, targetEnv)}`)
    }
    await moveAddressImpl(agent.id, {
      fromMachineId: sourceMachine,
      fromEnvName: effectiveSourceEnv,
      toMachineId: targetMachine,
      toEnvName: targetEnv,
    })
    addressMoved = !alreadyOnTarget
    // Environments are sealed databases: reserve the same fleet id and friendly
    // name on the target before starting its runtime.
    await reserveShellImpl({
      fleetId: agent.id,
      name,
      cwd: meta.cwd || agent.cwd || null,
      kind: meta.kind,
      machineId: targetMachine,
      envName: targetEnv,
      api: targetServer,
    })
    const wake = await lifecycleImpl('wake', {
      fleet_id: agent.id,
      ...wakeGrant,
      ...(alreadyOnTarget ? { takeover_existing: true } : {}),
    }, { socketPath: targetSocket })
    if (!wake?.ok) throw new Error(wake?.error || `wake failed for ${agent.id}`)
    targetRuntime = await readbackImpl(agent.id, {
      machineId: targetMachine,
      envName: targetEnv,
    })
    log.log(`${logPrefix}${name} (${agent.id}) landed on ${describeAgentAddress(targetMachine, targetEnv)}; runtime and identity read back.`)
    return { ok: true, agent, name, wake, readback: targetRuntime }
  } catch (moveError) {
    if (alreadyOnTarget || (!sourceHibernated && !addressMoved)) throw moveError
    const rollbackErrors = []
    const targetSession = targetRuntime?.tmuxSession || (() => {
      const mintStore = new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() })
      try { return mintStore.resolve(agent.id)?.processState?.tmux_session || null } finally { mintStore.close() }
    })()
    if (targetSession) {
      try {
        if (!await terminateRuntimeImpl(targetSession)) {
          rollbackErrors.push(new Error(`could not terminate target runtime ${targetSession}`))
        }
      } catch (error) {
        rollbackErrors.push(error)
      }
    }
    try {
      await moveAddressImpl(agent.id, {
        fromMachineId: targetMachine,
        fromEnvName: targetEnv,
        toMachineId: sourceMachine,
        toEnvName: effectiveSourceEnv,
      })
    } catch (error) {
      rollbackErrors.push(error)
    }
    if (!rollbackErrors.length) {
      try {
        const sourceWake = await lifecycleImpl('wake', {
          fleet_id: agent.id,
          ...wakeGrant,
          takeover_existing: true,
        }, {
          socketPath: fleetDaemonSocketForConfig(effectiveSourceEnv),
        })
        if (!sourceWake?.ok) throw new Error(sourceWake?.error || `source wake failed for ${agent.id}`)
        await readbackImpl(agent.id, {
          machineId: sourceMachine,
          envName: effectiveSourceEnv,
        })
      } catch (error) {
        rollbackErrors.push(error)
      }
    }
    if (!rollbackErrors.length) {
      throw new Error(
        `move to ${targetEnv} failed: ${moveError.message}. Rolled back to ${effectiveSourceEnv}; runtime and identity read back.`,
        { cause: moveError },
      )
    }
    throw new Error(
      `move to ${targetEnv} failed: ${moveError.message}. Rollback incomplete: ${rollbackErrors.map(error => error.message).join('; ')}. `
      + `Repair with: tlda agent move ${agent.id} ${effectiveSourceEnv}`,
      { cause: moveError },
    )
  }
}

async function cmdAgentSetSpawnMachine() {
  const userQuery = getPositional(1)
  const machineId = getPositional(2) || getFlag('machine')
  if (hasFlag('help')) {
    console.log(`Usage: tlda agent set-mint-machine <agent-or-user> <machine>\n\nStores fleet_prefs.${SPAWN_MACHINE_PREF_KEY} for that fleet identity. New agents minted by that identity route to this daemon machine.`)
    return
  }
  if (!userQuery || !machineId) {
    console.error('Usage: tlda agent set-mint-machine <agent-or-user> <machine>')
    process.exit(1)
  }
  await assertNotAgentContext()
  const userId = await resolveFleetPrefUserId(userQuery)
  if (hasFlag('dry-run')) {
    console.log(`[dry-run] would set ${SPAWN_MACHINE_PREF_KEY} for ${userId} to ${machineId}`)
    return
  }
  await api('POST', `/api/fleet/prefs/${encodeURIComponent(SPAWN_MACHINE_PREF_KEY)}`, {
    user: userId,
    value: machineId,
  })
  const readback = await api('GET', `/api/fleet/prefs/${encodeURIComponent(SPAWN_MACHINE_PREF_KEY)}?user=${encodeURIComponent(userId)}`)
  if (readback?.value !== machineId) {
    throw new Error(`preference write did not stick for ${userId}: got ${JSON.stringify(readback?.value)}`)
  }
  console.log(`Set ${SPAWN_MACHINE_PREF_KEY} for ${userId} to ${machineId}.`)
}

async function cmdAgentMove() {
  const agentQuery = getPositional(1)
  const rawTarget = getPositional(2)
  if (hasFlag('help')) {
    console.log('Usage: tlda agent move <agent> [name@]env\n\nRun from the agent current daemon address. Same-box env moves hibernate the current runtime, wake through the target daemon, and verify the durable seat landed on the target config.')
    return
  }
  if (!agentQuery || !rawTarget) {
    console.error('Usage: tlda agent move <agent> [name@]env')
    process.exit(1)
  }
  await assertNotAgentContext()
  await moveAgentToEnvironment({ agentQuery, rawTarget })
}

async function cmdAgentPermissions() {
  const agentQuery = getPositional(1)
  const profileArg = getPositional(2)
  if (hasFlag('help')) {
    usageAgentPermissions()
    return
  }
  if (!agentQuery) {
    usageAgentPermissions()
    process.exit(1)
  }

  try {
    await assertNotAgentContext()
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }

  if (!profileArg) {
    const agent = await findSingleAgent(agentQuery)
    const durable = await readDurablePermissionGrant(agent.id)
    console.log(`${agent.friendly_name || agent.id} (${agent.id})`)
    console.log(`  permissions: ${describePermissionGrant(durable)}`)
    return
  }

  try {
    const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))
    const config = withDaemonModelAliases({}, daemonConfig)
    const profiles = config.permissionProfiles || {}
    const name = String(profileArg || '').trim()
    if (!profiles[name]) throw new Error('not configured')
  } catch (e) {
    const detail = e?.message ? `: ${e.message}` : ''
    console.error(`Unknown permission profile "${profileArg}"${detail}. Supported profiles: ${permissionGrantNamesForError()}`)
    process.exit(1)
  }
  const description = profileArg
  const wakeNow = !hasFlag('on-wake')

  if (hasFlag('dry-run')) {
    console.log(`[dry-run] would set ${agentQuery} permissions to ${description}`)
    console.log('  1. look up existing agent identity')
    console.log('  2. update the durable permission grant')
    console.log(wakeNow
      ? `  3. run locally: ${agentWakeSuggestion([agentQuery, '--permissions', profileArg])}`
      : '  3. leave the change for the next wake')
    return
  }

  const agent = await findAgentForPermission(agentQuery)
  const spawnName = spawnNameForAgent(agent, agentQuery)
  // The durable grant — what the agent's next launch actually runs under. This
  // command used to write only the server metadata below, which no launch path
  // reads, and then report success.
  await writeDurablePermissionGrant(agent.id, profileArg, { source: 'tlda-agent-permissions-cli' })
  // Server metadata is a different question with a different reader: it is this
  // agent's profile AS A SPAWNER, used by the server-relayed spawn path to clamp
  // what it may confer on children. One command, both consumers of "what profile
  // is this agent at".
  await api('POST', '/api/set-metadata', {
    agent: agent.id,
    permissionRequest: profileArg,
    permissionGrant: profileArg,
    permissionGrantChangedBy: 'tlda-agent-permissions-cli',
    permissionGrantChangedAt: new Date().toISOString(),
  })
  // No success line for a write nobody read back.
  const verified = await readDurablePermissionGrant(agent.id)
  if (permissionGrantProfileName(verified) !== profileArg) {
    console.error(red(`Refusing to report success: ${agent.id} durable grant reads back as ${describePermissionGrant(verified)}, not "${profileArg}". Nothing about the next launch has changed.`))
    process.exitCode = 1
    return
  }
  if (!wakeNow) {
    console.log(`Updated ${agent.id} permissions to ${description} (verified in the daemon permission ledger); applies on its next wake.`)
    return
  }
  console.log(`Updated ${agent.id} permissions to ${description} (verified in the daemon permission ledger).`)
  console.log(`It takes effect at the next launch. Wake locally with: ${agentWakeSuggestion([spawnName, '--permissions', profileArg])}`)
}

async function cmdAgentModels() {
  const { listModels } = await import('../agent-launch/models.mjs')
  const daemonConfig = readDaemonConfig()
  const catalog = listModels(withDaemonModelAliases({}, daemonConfig))
  if (hasFlag('json')) {
    console.log(JSON.stringify(catalog, null, 2))
    return
  }
  const groups = new Map()
  for (const model of catalog.models || []) {
    const group = model.group || model.kind || 'models'
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(model)
  }
  for (const [group, models] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const items = models
      .sort((a, b) => (a.level ?? 0) - (b.level ?? 0) || a.alias.localeCompare(b.alias))
      .map(model => model.alias === model.id ? model.alias : `${model.alias} -> ${model.id}`)
    console.log(`${group}: ${items.join(', ')}`)
  }
  if (catalog.defaultAlias) console.log(`default: ${catalog.defaultAlias}`)
  // Each seat's remaining allowance and reset, from every connected daemon.
  try {
    // The reading each daemon holds, answered from its memory: no probe.
    const { seatUsageLinesFromSeats } = await import('../shared/spawn-model-options.mjs')
    const data = await api('GET', '/api/fleet/seat-usage')
    for (const [machine, reading] of Object.entries(data?.machines || {})) {
      if (reading?.ok === false) { console.log(`seats on ${machine}: usage could not be read (${reading.error || 'no reply'})`); continue }
      if (!reading?.seats) { console.log(`seats on ${machine}: no usage read yet; it is being read now`); continue }
      const lines = seatUsageLinesFromSeats(reading.seats)
      console.log(lines.length ? [`seats on ${machine}:`, ...lines].join('\n') : `seats on ${machine}: no usage reported`)
    }
  } catch (e) {
    console.log(`seats: usage could not be read (${e.message})`)
  }
}

// A cloud worker's identity: minted like any agent, with its subscriptions, but
// no daemon route and no process. Its route is the hostedEvents binding.
async function cmdAgent() {
  const sub = getPositional(0)
  if (!sub || (hasFlag('help') && sub !== 'permissions' && sub !== 'move' && sub !== 'set-mint-machine')) {
    usageAgent()
    return
  }
  switch (sub) {
    case 'list':
    case 'ls':        await listFleetAgents(); break
    case 'mint':      await runFleetSpawn(agentMintArgs(process.argv.slice(4))); break
    case 'enlist':    await runFleetSpawn(agentEnlistArgs(process.argv.slice(4))); break
    case 'wake':      await runFleetSpawn(process.argv.slice(4)); break
    case 'reanimate': await finishCliOperation('agent reanimate', () => reanimateAgentCommand(getPositional(1))); break
    case 'move':      await finishCliOperation('agent move', cmdAgentMove); break
    case 'set-mint-machine': await finishCliOperation('agent set-mint-machine', cmdAgentSetSpawnMachine); break
    case 'attach':    await attachToAgent(getPositional(1)); break
    case 'message':   await messageLocalAgent(getPositional(1), process.argv.slice(5).join(' ')); break
    case 'hibernate': await hibernateAgent(getPositional(1)); break
    case 'dismiss':   await finishCliOperation('agent dismiss', () => dismissAgent(getPositional(1))); break
    case 'mode':      await finishCliOperation('agent mode', () => agentModeCommand(getPositional(1), getPositional(2))); break
    case 'permissions': await finishCliOperation('agent permissions', cmdAgentPermissions); break
    case 'models': await cmdAgentModels(); break
    case 'cap':       await finishCliOperation('agent cap', cmdAgentCap); break
    default:
      console.error('Usage: tlda agent <list|cap|mint|enlist|wake|reanimate|move|set-mint-machine|attach|hibernate|dismiss|mode|permissions|models> [name]')
      process.exit(1)
  }
}

// Dev-only — surfaced as `tlda-dev restart-mcp`, kept out of `tlda --help`.
//   tlda-dev restart-mcp foo bar          → those agents
//   tlda-dev restart-mcp --all [--except foo bar]
//
// Hibernate then wake. That is the whole mechanism, and it is deliberately not
// the old one: `bin/fleet-mcp-restart` drove Claude Code's interactive `/mcp`
// menu by typing keystrokes into the pane and matching the rendered output.
// That only ever worked on claude seats — codex answers `/mcp` with a static
// listing and offers no reconnect action — so most of the fleet could not be
// restarted at all, and the failure was reported by scraping the last line of a
// terminal, which read a normal status footer as an error message.
//
// Hibernate/wake works on every harness, restores the session (same session id,
// conversation intact — a bounce costs nothing but the seconds), and is the same
// path the daemon already owns. Skip, 2026-08-08 17:20:23 EDT: "if it works by
// messing around with some readline menu, it's not supposed to do that. It's
// supposed to hibernate and wake."
//
// Why this exists at all: MCP-client code under `mcp-server/` reaches an agent
// ONLY when that agent's process restarts. A fix can be merged, deployed and
// invisible to every running agent — which on 2026-08-08 left the whole fleet on
// a client that could wedge silently mid-conversation.
async function restartMcpAgents(rest) {
  let targets
  if (rest.includes('--all')) {
    const { spawnSync } = await import('child_process')
    const ei = rest.indexOf('--except')
    const except = new Set((ei >= 0 ? rest.slice(ei + 1) : []).map(n => n.replace(/^fleet-/, '')))
    const res = spawnSync('tmux', [...tmuxBase(), 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
    const all = (res.status === 0 ? res.stdout.trim().split('\n') : [])
      .filter(n => n.startsWith('fleet-') && !n.startsWith('fleet-bot-'))
      .map(n => n.replace(/^fleet-/, ''))
    targets = all.filter(n => !except.has(n))
  } else {
    targets = rest.filter(a => !a.startsWith('--'))
  }

  if (targets.length === 0) {
    console.error('Usage: tlda-dev restart-mcp <agent…> | --all [--except <agent…>]')
    process.exit(1)
  }

  // The daemon does the kill and the wake; we only ask. That is what lets an
  // agent restart ITSELF: hibernating from your own shell kills the tmux session
  // your CLI is running in, so the process that would have issued the wake dies
  // first and you never come back. The daemon outlives you and finishes the job.
  const mintStore = new MintStore(resolve(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: localDaemonEnvName() })
  let ok = 0
  let failed = 0
  const pending = [...targets]
  let attempt = 0
  try {
    while (pending.length) {
      attempt++
      for (let i = pending.length - 1; i >= 0; i--) {
        const name = pending[i]
        process.stdout.write(`restart-mcp ${name} … `)
        let disclosed = false
        try {
          const choice = restartMcpTarget(name, mintStore.get(name) || mintStore.getByFleetId(name), mintStore.getAllByFriendlyName(name), { envName: localDaemonEnvName() })
          if (choice.error) {
            const resolutionError = new Error(choice.error)
            resolutionError.permanent = true
            throw resolutionError
          }
          const stored = choice.target
          if (!disclosed) {
            console.log(`\n  this hibernates and wakes ${stored.friendlyName || name}'s whole session (${stored.fleetId}), not only its MCP`)
            disclosed = true
          }
          const res = await callLocalDaemonLifecycle('restart', {
            mint_id: stored.mintId,
            agent_id: stored.fleetId,
            // So the daemon can check tmux rather than believe kill-session, which
            // answers ok when it cannot place the agent at all.
            tmux_session: `fleet-${stored.friendlyName || name}`,
            wait_until_complete: true,
          }, {
            socketPath: fleetDaemonSocketForConfig(stored.envName || localDaemonEnvName()),
            timeoutMs: RESTART_MCP_CALL_TIMEOUT_MS,
            onEvent: printMintLifecycleEvent,
          })
          if (res?.ok === false) throw Object.assign(new Error(res?.woke?.error || res?.error || 'the wake did not complete'), { requestSent: true, daemonAnswered: true })
          console.log('ok (session hibernated and woken; the agent restarted whole, not only its MCP)')
          pending.splice(i, 1)
          ok++
        } catch (e) {
          const disposition = restartMcpErrorDisposition(e)
          if (disposition === 'unknown') {
            console.log(`failed: the restart was sent and its outcome is unknown (${e.message}); see whether ${name} came back with: tlda agent list`)
            pending.splice(i, 1)
            failed++
            continue
          }
          if (disposition === 'final') e.permanent = true
          if (e?.permanent) {
            console.log(`failed: ${e.message}`)
            pending.splice(i, 1)
            failed++
            continue
          }
          // This target remains pending and is retried after the other targets run,
          // up to the bound: a refusal that repeats is not going to clear itself.
          if (attempt >= RESTART_MCP_MAX_ATTEMPTS) {
            console.log(`failed after ${attempt} attempts (each waiting up to ${RESTART_MCP_CALL_TIMEOUT_MS / 60_000} min for the daemon): ${e?.message || String(e)}`)
            pending.splice(i, 1)
            failed++
            continue
          }
          console.log(`unfinished: ${e?.message || String(e)}`)
        }
      }
      if (pending.length) {
        const delayMs = Math.min(30_000, 500 * (2 ** Math.min(attempt - 1, 6)))
        console.error(`${pending.length} restart-mcp operation(s) remain; retrying in ${Math.ceil(delayMs / 1000)}s`)
        await new Promise(resolve => setTimeout(resolve, delayMs))
      }
    }
  } finally {
    mintStore.close()
  }
  console.log(`Done: ${ok} ok${failed ? `, ${failed} failed` : ''}.`)
  if (failed) process.exitCode = 1
}

// Top-level attach is rejected earlier with a noun-first message; this helper
// remains for the dev command switch below.
async function cmdAttach() { await attachToAgent(getPositional(0)) }

async function cmdRepoDoctor() {
  const name = getPositional(0)
  const wantRescue = process.argv.includes('--rescue')
  const wantApply = process.argv.includes('--apply')
  if (!name) {
    console.error('Usage:')
    console.error('  tlda repo-doctor <project>             Diagnose only (read-only)')
    console.error('  tlda repo-doctor <project> --rescue    Compute a rescue plan (DRY RUN)')
    console.error('  tlda repo-doctor <project> --apply     Execute the rescue plan')
    console.error('')
    console.error('Inspects a project\'s source repo for tlda-induced damage.')
    console.error('Without flags: prints diagnosis only.')
    console.error('--rescue: finds the content-fork point with upstream and dry-runs a')
    console.error('  3-way merge. Read-only.')
    console.error('--apply: executes the rescue. Creates a backup branch, opens a new')
    console.error('  rescue branch at the content-fork on origin\'s chain, replays your')
    console.error('  working tree, merges origin/master. Stops in conflict state for you')
    console.error('  to resolve. Never touches your master branch directly.')
    process.exit(1)
  }
  if (process.argv.includes('--rollback')) {
    const { rollbackRescue } = await import('./lib/repo-doctor.mjs')
    const deleteRefs = process.argv.includes('--delete-refs')
    const result = await rollbackRescue(name, { deleteRefs })
    if (!result.ok) { console.error(`rollback: ${result.error}`); process.exit(1) }
    console.log(`Rolled back: HEAD ${result.rolledBackFrom} → ${result.rolledBackTo}`)
    console.log(`Working tree untouched. ${result.deletedRefs.length ? 'Deleted refs: ' + result.deletedRefs.join(', ') : '(Use --delete-refs to also delete the rescue/backup branches.)'}`)
    process.exit(0)
  }
  if (process.argv.includes('--cleanup')) {
    const { cleanupApplyState } = await import('./lib/repo-doctor.mjs')
    const deleteRescueBranches = process.argv.includes('--delete-rescue-branches')
    const result = await cleanupApplyState(name, { deleteRescueBranches })
    if (!result.ok) { console.error(`cleanup: ${result.error}`); process.exit(1) }
    console.log(`Cleanup in ${result.sourceDir}:`)
    for (const d of result.did) console.log(`  ✓ ${d}`)
    if (!result.did.length) console.log('  (nothing to clean)')
    console.log('Working tree untouched.')
    process.exit(0)
  }
  if (wantApply) {
    const { applyRescue, formatRescueResult } = await import('./lib/repo-doctor.mjs')
    const result = await applyRescue(name)
    console.log(formatRescueResult(result))
    process.exit(result.ok ? 0 : 1)
  }
  if (wantRescue) {
    const { rescuePlan, formatRescuePlan } = await import('./lib/repo-doctor.mjs')
    const result = await rescuePlan(name)
    console.log(formatRescuePlan(result))
    process.exit(result.ok ? 0 : 1)
  }
  const { diagnose, formatDiagnose } = await import('./lib/repo-doctor.mjs')
  const result = await diagnose(name)
  console.log(formatDiagnose(result))
  process.exit(result.ok ? 0 : 1)
}

async function cmdInitShadow() {
  const name = getPositional(0)
  if (!name) {
    console.error('Usage: tlda init-shadow <project>')
    console.error('  Initialize (or re-initialize) the shadow repo from the project\'s')
    console.error('  working-copy git history, filtered to paper-scope paths only.')
    console.error('  Existing shadow is renamed to shadow-repo-dirty-<timestamp>.')
    process.exit(1)
  }
  const { spawn } = await import('child_process')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const script = join(root, 'bin', 'tlda-init-shadow.mjs')
  const child = spawn('node', [script, name], { stdio: 'inherit' })
  await new Promise((resolve) => child.on('exit', (code) => {
    process.exit(code ?? 0)
  }))
}

async function cmdDoctor() {
  const sub = getPositional(0)
  if (sub === 'yolo') return await cmdDoctorYolo()

  const { execSync, spawnSync } = await import('child_process')
  const autoFix = process.argv.includes('--fix')
  const fixes = []  // { label, fn } — accumulated during checks, run at end if --fix
  const ok  = (msg) => console.log(green('✓') + ' ' + msg)
  const fail = (msg, fix) => {
    console.log(red('✗') + ' ' + msg)
    if (fix) console.log('  ' + dim(fix))
  }
  const warn = (msg, fix) => {
    const yellow = (s) => isTTY ? `\x1b[33m${s}\x1b[0m` : s
    console.log(yellow('!') + ' ' + msg)
    if (fix) console.log('  ' + dim(fix))
  }

  let issues = 0

  // 1. Node version
  const nodeVer = process.versions.node
  const [major] = nodeVer.split('.').map(Number)
  if (major >= 18) {
    ok(`Node ${nodeVer}`)
  } else {
    fail(`Node ${nodeVer} (need ≥18)`, 'brew install node')
    issues++
  }

  // 2. LaTeX tools + git
  const checkBin = (bin) => {
    try { execSync(`which ${bin}`, { stdio: 'pipe' }); return true } catch { return false }
  }
  if (checkBin('latexmk')) {
    ok('latexmk found')
  } else {
    fail('latexmk not found', 'brew install --cask mactex-no-gui  (or: brew install basictex)')
    issues++
  }
  if (checkBin('dvisvgm')) {
    ok('dvisvgm found')
  } else {
    fail('dvisvgm not found', 'Included in MacTeX. If using BasicTeX: tlmgr install dvisvgm')
    issues++
  }
  if (checkBin('git')) {
    ok('git found')
  } else {
    fail('git not found — change review and history features will not work', 'brew install git')
    issues++
  }

  // 3. Server
  const serverUrl = getServer()
  const probeHealth = async (timeoutMs = 2000) => {
    try {
      const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) })
      return res.ok
    } catch { return false }
  }
  // A single slow /health probe false-negatives when the server is busy (build,
  // GC, heavy sync), and the old code reacted by force-restarting (kickstart -k)
  // a server that was actually alive — that's the restart-stampede. Retry before
  // concluding it's dead, and never force-kill below.
  let serverRunning = await probeHealth()
  for (let i = 0; i < 3 && !serverRunning; i++) {
    await new Promise(r => setTimeout(r, 1000))
    serverRunning = await probeHealth(4000)
  }

  if (serverRunning) {
    ok(`Server running at ${serverUrl}`)
  } else {
    console.log(red('✗') + ' Server not running — starting it...')
    try {
      // Check launchd
      const PLIST = join(homedir(), 'Library', 'LaunchAgents', 'com.tlda.server.plist')
      const hasLaunchd = process.platform === 'darwin' && existsSync(PLIST)
      if (hasLaunchd) {
        if (isLaunchdJobLoaded(serverLaunchdLabel())) {
          fail('Server is not healthy, but its KeepAlive launchd job remains loaded', 'launchd will retry; inspect `tlda server log`')
        } else {
          fail('Server launchd job is not loaded', '`tlda config apply`, then follow its owner-login-session load instruction')
        }
        issues++
      } else {
        const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
        const serverScript = join(tldaRoot, 'server', 'unified-server.mjs')
        const { spawn: cpSpawn } = await import('child_process')
        const { openSync: fsOpenSync } = await import('fs')
        const logFd = fsOpenSync(LOGFILE, 'a')
        const child = cpSpawn(process.execPath, ['--import', 'tsx', serverScript, '--i-am-tlda-cli'], {
          detached: true, stdio: ['ignore', logFd, logFd],
          env: { ...process.env, PORT: getPort(), TMUX: undefined, TMUX_PANE: undefined }
        })
        child.unref()
        for (let i = 0; i < 12; i++) {
          await new Promise(r => setTimeout(r, 500))
          try {
            const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(1000) })
            if (res.ok) { serverRunning = true; break }
          } catch (error) {
            if (!['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name)) throw error
          }
        }
        if (serverRunning) ok(`Server started at ${serverUrl}`)
        else {
          fail('Server failed to start', `Check log: tlda server log`)
          issues++
        }
      }
    } catch (e) {
      fail(`Server failed to start: ${e.message}`, 'tlda server log')
      issues++
    }
  }

  // 3b. SPA serves pages (not just health endpoint)
  let needsRebuild = false
  if (serverRunning) {
    const token = getToken()
    const tokenParam = token ? `?token=${token}` : ''
    try {
      const res = await fetch(`${serverUrl}/${tokenParam}`, { signal: AbortSignal.timeout(5000) })
      const body = await res.text()
      if (res.ok && body.includes('<div id="root">')) {
        ok('SPA serves pages')
      } else if (res.status === 404 || !body.includes('<div id="root">')) {
        fail('SPA not serving — bundle may be missing or stale', 'npm run build')
        needsRebuild = true
        issues++
      } else {
        fail(`SPA returned ${res.status}`)
        issues++
      }
    } catch (e) {
      fail(`SPA check failed: ${e.message}`)
      issues++
    }
  }

  // 3c. Bundle freshness — is dist/ newer than latest source commit?
  {
    const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const distIndex = join(tldaRoot, 'dist', 'index.html')
    if (existsSync(distIndex)) {
      const distMtime = statSync(distIndex).mtimeMs
      try {
        const { execSync: ex } = await import('child_process')
        const commitTs = parseInt(ex('git log -1 --format=%ct -- src/ vite.config.ts index.html package.json', { cwd: tldaRoot, stdio: 'pipe' }).toString().trim(), 10) * 1000
        if (distMtime >= commitTs) {
          ok('Bundle is current')
        } else {
          const agoMin = Math.round((Date.now() - distMtime) / 60000)
          warn(`Bundle is stale (built ${agoMin}m ago, source changed since)`, 'npm run build')
          needsRebuild = true
        }
      } catch {
        ok('Bundle exists (freshness check skipped — no git)')
      }
    } else {
      fail('No built bundle (dist/index.html missing)', 'npm run build')
      needsRebuild = true
      issues++
    }
  }

  if (needsRebuild) {
    const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    fixes.push({
      label: 'Rebuild SPA bundle',
      fn: () => {
        console.log(dim('  Running npm run build...'))
        execSync('npm run build', { cwd: tldaRoot, stdio: 'inherit' })
      }
    })
    fixes.push({
      label: 'Restart server',
      fn: () => {
        console.log(dim('  Restarting server...'))
        execFileSync(process.execPath, [join(tldaRoot, 'cli', 'tlda.mjs'), 'server', 'restart'], { stdio: 'inherit' })
      }
    })
  }

  // 4. launchd (auto-restart on login)
  {
    const PLIST = join(homedir(), 'Library', 'LaunchAgents', 'com.tlda.server.plist')
    if (existsSync(PLIST)) {
      ok('launchd service installed (server auto-restarts)')
    } else {
      warn('launchd service not installed (server won\'t restart after a crash or login)', 'tlda server install')
    }
  }

  // 5. Fleet daemon (formerly "watch-all" — same control surface, different
  //    implementation: one process per machine watches every project source
  //    dir AND every Claude Code session JSONL, pushing events to the tlda
  //    server over WebSocket).
  let watchRunning = false
  if (existsSync(FLEET_DAEMON_PIDFILE)) {
    const pid = parseInt(readFileSync(FLEET_DAEMON_PIDFILE, 'utf8').trim(), 10)
    try { process.kill(pid, 0); watchRunning = true } catch {}
  }
  const daemonLoaded = process.platform === 'darwin' && isLaunchdJobLoaded(FLEET_DAEMON_LABEL)
  if (watchRunning && daemonLoaded) ok('fleet daemon running (supervised by launchd)')
  else if (watchRunning) {
    fail(`fleet daemon running UNSUPERVISED — ${FLEET_DAEMON_LABEL} is not loaded`, `tlda config apply; then load it from the owner login session`)
    issues++
  } else if (daemonLoaded) {
    fail('fleet daemon job is loaded but its process is not running', 'launchd KeepAlive will retry; inspect `tlda daemon log`')
    issues++
  } else {
    fail(`fleet daemon not running and ${FLEET_DAEMON_LABEL} is not loaded`, 'run `tlda config apply` and follow its pending-load instruction')
    issues++
  }

  // 6. MCP servers configured (tlda + fleet)
  {
    const mcpConfigs = [
      join(homedir(), '.claude', 'settings.json'),
      join(homedir(), '.config', 'claude', 'settings.json'),
      // project-level .mcp.json — look up from cwd
      join(process.cwd(), '.mcp.json'),
    ]
    const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const tldaMcpEntry = join(tldaRoot, 'mcp-server', 'index.mjs')
    const fleetMcpEntry = join(tldaRoot, 'mcp-server', 'fleet.mjs')
    const configName = getActiveEnvName()

    let tldaFound = false
    let fleetFound = false
    for (const cfgPath of mcpConfigs) {
      if (!existsSync(cfgPath)) continue
      try {
        const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
        const servers = cfg.mcpServers || {}
        for (const s of Object.values(servers)) {
          const args = s.args || []
          if (args.some(a => String(a).includes('mcp-server/index.mjs'))) tldaFound = true
          if (args.some(a => String(a).includes('mcp-server/fleet.mjs'))) fleetFound = true
        }
      } catch {}
    }

    if (tldaFound) {
      ok('tlda MCP configured')
    } else {
      fail('tlda MCP not found in Claude settings')
      console.log()
      console.log('  Add to ~/.config/claude/settings.json:')
      console.log()
      console.log('  ' + cyan(JSON.stringify({
        mcpServers: {
          'tlda': {
            type: 'stdio',
            command: process.execPath,
            args: [tldaMcpEntry],
            env: { TLDA_ENV: configName }
          }
        }
      }, null, 2).split('\n').join('\n  ')))
      console.log()
      issues++
    }

    if (fleetFound) {
      ok('fleet MCP configured')
    } else {
      fail('fleet MCP not found in Claude settings')
      console.log()
      console.log('  Add to ~/.config/claude/settings.json:')
      console.log()
      console.log('  ' + cyan(JSON.stringify({
        mcpServers: {
          'fleet': {
            type: 'stdio',
            command: process.execPath,
            args: [fleetMcpEntry],
            cwd: tldaRoot
          }
        }
      }, null, 2).split('\n').join('\n  ')))
      console.log()
      issues++
    }
  }

  // 7. Project state — durable build errors and declared roots missing on disk.
  if (serverRunning) {
    try {
      const data = await api('GET', '/api/projects', null, { timeoutMs: 5000 })
      const projects = data.projects || []
      const projectIssues = []
      for (const p of projects) {
        if (p.buildStatus === 'error' || p.buildStatus === 'failed') {
          projectIssues.push({ p, kind: 'build-broken', detail: p.buildStatus })
          continue
        }
        if (p.sourceDir) {
          const missing = (p.documentRoots || []).map(root => typeof root === 'string' ? root : root?.path)
            .filter(path => path && !existsSync(join(p.sourceDir, path)))
          if (missing.length) {
            projectIssues.push({ p, kind: 'root-missing', detail: missing.join(', ') })
            continue
          }
        }
      }
      if (projectIssues.length === 0) {
        ok('All projects healthy (builds, document roots, freshness)')
      } else {
        for (const { p, kind, detail } of projectIssues) {
          if (kind === 'build-broken') {
            fail(`Project "${p.name}" build ${detail}`, `tlda project errors ${p.name}`)
          } else if (kind === 'root-missing') {
            fail(`Project "${p.name}" declares document roots that are not in ${p.sourceDir.replace(homedir(), '~')}: ${detail}`, `tlda project link ${p.name} <the roots that exist> (run in ${p.sourceDir.replace(homedir(), '~')})`)
          } else if (kind === 'stale') {
            fail(`Project "${p.name}" stale: ${detail}`, `tlda project push ${p.name} --dir ${p.sourceDir} && tlda build ${p.name}`)
          }
          issues++
        }
      }
    } catch {}
  }

  // 8. Sync health (docs with broken sync stores)
  if (serverRunning) {
    try {
      const health = await api('GET', '/api/projects/health?only=rooms', null, { timeoutMs: 5000 })
      const broken = Object.entries(health).filter(([, v]) => !v.ok)
      if (broken.length === 0) {
        ok('All doc sync stores healthy')
      } else {
        for (const [name, info] of broken) {
          fail(`Doc "${name}" sync broken: ${info.error}`, `POST /api/projects/${name}/sync/clear`)
          issues++
        }
      }
    } catch {}
  }

  // --- Auto-fix ---
  if (autoFix && fixes.length > 0) {
    console.log()
    console.log(bold(`Fixing ${fixes.length} issue${fixes.length === 1 ? '' : 's'}...`))
    let fixFailures = 0
    for (const fix of fixes) {
      console.log(cyan(`→ ${fix.label}`))
      try {
        fix.fn()
        ok(fix.label)
      } catch (e) {
        fail(`${fix.label}: ${e.message}`)
        fixFailures++
      }
    }
    if (fixFailures) {
      console.log(red(bold(`${fixFailures} fix${fixFailures === 1 ? '' : 'es'} did not complete.`)))
      process.exit(1)
    }
  }

  console.log()
  if (issues === 0 && fixes.length === 0) {
    console.log(green(bold('All checks passed.')))
  } else if (autoFix && fixes.length > 0) {
    console.log(green(bold('Fixes applied. Re-run `tlda doctor` to verify.')))
  } else {
    console.log(red(bold(`${issues} issue${issues === 1 ? '' : 's'} found.`)))
    if (fixes.length > 0) console.log(dim(`Run \`tlda doctor --fix\` to auto-fix.`))
    process.exit(1)
  }
}

async function cmdDoctorYolo() {
  if (hasFlag('help')) {
    console.log(COMMAND_HELP.doctor)
    return
  }

  const { launchDoctorYolo } = await import('../agent-launch/index.mjs')
  const { tmuxArgs } = await import('../agent-launch/tmux.mjs')

  const name = String(getFlag('name', 'yolo') || 'yolo')
  const cwd = resolve(getFlag('cwd') || process.cwd())
  const tmuxSocket = process.env.TMUX_SOCKET || null
  const dryRun = hasFlag('dry-run')
  const requestedModel = String(getFlag('model') || '').trim()
  const requestedKind = String(getFlag('kind') || '').trim().toLowerCase()
  const config = withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const defaultAlias = config.modelCatalog?.default
  const defaultSpec = defaultAlias ? config.modelCatalog?.values?.[defaultAlias] : null
  const modelAlias = requestedModel || String(defaultSpec?.id || '').trim()
  const kind = requestedKind || (requestedModel ? 'codex' : String(defaultSpec?.harness || '').trim().toLowerCase())
  if (!modelAlias || !kind) throw new Error('tlda doctor yolo has no configured default model; pass --model <provider-model> [--kind <harness>]')

  if (dryRun) {
    console.log('tlda doctor yolo dry run')
    console.log(`  name: ${name}`)
    console.log(`  cwd: ${cwd}`)
    console.log(`  model: ${modelAlias}`)
    console.log(`  kind: ${kind}`)
    console.log('  path: direct local tmux launch; opportunistic tlda binding if server is reachable')
    return
  }

  const launched = await launchDoctorYolo({
    name,
    cwd,
    model: modelAlias,
    kind,
    tmuxSocket,
  })
  const { localAgentId, fleetId, tmuxSession, harness: harnessKind, model } = launched
  const reportedName = launched.name || name
  if (launched.reused) {
    console.log(yellow(`${reportedName} is already running here; nothing was launched.`))
    console.log(dim('  Its mint record was re-recorded, so wake and routing resolve against it.'))
  }

  // Interactive terminal → drop the operator straight into the agent's session, the
  // way spawn used to. You watch it log in live, so there is no false "launched" — a
  // stuck prompt or crash is right in front of you. (--no-attach opts out.)
  if (process.stdout.isTTY && !hasFlag('no-attach')) {
    const { spawnSync } = await import('node:child_process')
    console.log(dim(`Attaching to ${tmuxSession} (detach with Ctrl-b d)…`))
    spawnSync('tmux', tmuxArgs(tmuxSocket, 'attach', '-t', exactTmuxTarget(tmuxSession)), { stdio: 'inherit' })
    return
  }

  console.log(green(bold(launched.reused ? 'Break-glass agent already running locally.' : 'Break-glass agent launched locally.')))
  if (fleetId) console.log(`  fleet_id: ${fleetId}`)
  console.log(`  local_agent_id: ${localAgentId}`)
  console.log(`  name: ${reportedName}`)
  console.log(`  kind: ${harnessKind}`)
  console.log(`  tmux: ${tmuxSession}`)
  console.log(`  cwd: ${cwd}`)
  console.log(`  model: ${model}`)
  if (launched.promptDelivery?.ok === false) {
    console.log(dim('  Prompt delivery was not verified; attach to inspect the local session.'))
  }
  if (fleetId) {
    console.log(dim('  tlda server binding is recorded for login()/resume.'))
  } else {
    console.log(dim(`  tlda server binding deferred: ${launched.registrationError || 'server unavailable'}`))
  }
}



/**
 * The broker `tlda config init` wrote for this machine (shared/config.mjs
 * machineBrokerFiles), brought up for an unsupervised `server start`/`restart`.
 * Returns the environment the server child needs: the broker password from
 * broker/password, unless the variable server.yaml names is already set.
 *
 * Acts only when server.yaml has a `broker:` block AND broker/nats-server.conf
 * exists, so a broker someone runs themselves (a Mini role, a supervised
 * nats-server, a hand-written block) is left exactly as it was. launchd-
 * supervised servers never reach here. If nothing listens on the configured
 * port, nats-server is started from that conf; if it cannot be, the server is
 * not started and the reason says what was tried and the command to run.
 */
async function ensureMachineBroker() {
  const broker = loadServerConfig().broker
  const files = machineBrokerFiles(CONFIG_DIR)
  if (!broker || !existsSync(files.conf)) return {}
  const env = {}
  if (broker.passwordEnv && !process.env[broker.passwordEnv] && existsSync(files.passwordFile)) {
    env[broker.passwordEnv] = readFileSync(files.passwordFile, 'utf8').trim()
  }
  const port = Number(new URL(broker.url).port)
  const wsPort = broker.clientWebsocketUrl ? Number(new URL(broker.clientWebsocketUrl).port) : null
  const { natsServerBinary, spawnBroker, brokerPortListening } = await import('./lib/preview-broker.mjs')
  if (await brokerPortListening(port)) {
    console.log(dim(`  Broker already listening on 127.0.0.1:${port}`))
    return env
  }
  const nats = natsServerBinary()
  if (!nats.path) {
    console.error(red(`Server not started: server.yaml's broker (${broker.url}) is not running, and nats-server could not be run to start it.`))
    console.error(dim(`  Tried: ${nats.tried} (${nats.error}). Install nats-server 2.11 or later on PATH, or set NATS_SERVER to its path.`))
    console.error(dim(`  Or start it yourself, then rerun tlda server start:  nats-server -c ${JSON.stringify(files.conf)}`))
    process.exit(1)
  }
  const child = await spawnBroker({ dir: files.dir, conf: files.conf, binary: nats.path, port, wsPort: wsPort || port, label: 'broker' })
  console.log(dim(`  Broker started: ${nats.version} (pid ${child.pid}) on 127.0.0.1:${port}; log ${join(files.dir, 'nats-server.log')}`))
  return env
}

async function cmdServer(action) {
  const sub = action || getPositional(0) || 'start'

  // Find the unified server script relative to this file's location
  const tldaRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const serverScript = join(tldaRoot, 'server', 'unified-server.mjs')

  const port = getPort()
  const { execSync } = await import('child_process')

  // Clean up stale PID file from old versions
  const oldPidFile = join(homedir(), '.config', 'tlda', 'server.pid')
  try { const fs = await import('fs'); fs.unlinkSync(oldPidFile) } catch {}

  const PLIST = join(homedir(), 'Library', 'LaunchAgents', 'com.tlda.server.plist')
  const hasLaunchd = process.platform === 'darwin' && existsSync(PLIST)

  if (sub === 'install') {
    if (process.platform !== 'darwin') {
      console.error('launchd is macOS-only.')
      process.exit(1)
    }

    // Find node binary
    let nodePath
    try { nodePath = execSync('which node', { stdio: 'pipe' }).toString().trim() } catch {
      nodePath = '/opt/homebrew/bin/node'
    }

    const tokenEnvLines = []
    const tokenRw = getRwToken()
    const tokenRead = getReadToken()
    if (tokenRw) tokenEnvLines.push(`        <key>TLDA_TOKEN_RW</key>\n        <string>${tokenRw}</string>`)
    if (tokenRead) tokenEnvLines.push(`        <key>TLDA_TOKEN_READ</key>\n        <string>${tokenRead}</string>`)

    const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.tlda.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>${nodePath}</string>
        <string>--import</string>
        <string>tsx</string>
        <string>${serverScript}</string>
        <string>--i-am-tlda-cli</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PORT</key>
        <string>${port}</string>
        <key>PATH</key>
        <string>${dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin</string>
${tokenEnvLines.join('\n')}
${hasTls ? `        <key>NODE_EXTRA_CA_CERTS</key>\n        <string>${TLS_CA_PATH}</string>` : ''}
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${LOGFILE}</string>
    <key>StandardErrorPath</key>
    <string>${LOGFILE}</string>
    <key>ThrottleInterval</key>
    <integer>5</integer>
</dict>
</plist>
`
    const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
    if (!existsSync(launchAgentsDir)) mkdirSync(launchAgentsDir, { recursive: true })
    writeFileSync(PLIST, plistContent)
    console.log(`Installed ${PLIST}`)
    console.log(`  Node: ${nodePath}`)
    console.log(`  Server: ${serverScript}`)
    console.log(`  Port: ${port}`)
    console.log(`  Log: ${LOGFILE}`)
    console.log('\nThe server will auto-restart on crash and start on login.')
    printLaunchdLoadInstructions(serverLaunchdLabel(), PLIST, { log: console.log })
    return
  }

  if (sub === 'uninstall') {
    if (hasLaunchd) {
      console.error(red(`Refusing to uninstall ${serverLaunchdLabel()} from this shell.`))
      console.error(dim('  Uninstall is an explicit owner operation. From the owner login session:'))
      console.error(`      launchctl bootout ${daemonLaunchdTarget(serverLaunchdLabel())}`)
      console.error(`      rm ${JSON.stringify(PLIST)}`)
      process.exit(1)
    } else {
      console.log('No launchd service installed.')
    }
    return
  }

  if (sub === 'stop' || sub === 'restart') {
    // Diagnostic: record who's stopping the server. The server flaps because
    // something keeps issuing graceful stops; this kill-log names the caller
    // (parent command + argv) so we can trace it instead of guessing.
    try {
      const killLog = join(homedir(), '.config', 'tlda', 'server-kills.log')
      let parent = ''
      try { parent = execSync(`ps -o command= -p ${process.ppid}`, { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim() } catch {}
      appendFileSync(killLog, JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ppid: process.ppid, parent, argv: process.argv.slice(1) }) + '\n')
    } catch {}

    if (hasLaunchd && sub === 'stop') {
      printSupervisedJobRefusal('server stop', { label: serverLaunchdLabel(), restartCommand: 'tlda server restart' })
      process.exit(1)
    }
    if (hasLaunchd && !isLaunchdJobLoaded(serverLaunchdLabel())) {
      console.error(red(`Server launchd job is not loaded: ${serverLaunchdLabel()}`))
      printLaunchdLoadInstructions(serverLaunchdLabel(), PLIST)
      process.exit(1)
    }

    // Get the server's actual PID from /health so we only kill the server,
    // not watchers or other processes connected to the same port
    let serverPid = null
    try {
      const res = await fetch(`${getServer()}/health`, { signal: AbortSignal.timeout(3000) })
      const data = await res.json()
      serverPid = data.pid
    } catch {}

    if (serverPid) {
      try { process.kill(serverPid, 'SIGTERM') } catch {}
    }
    // Also kill a zombie MAIN server that isn't bound to the port (e.g. an old
    // instance still running its daemon-supervisor loop). Match the THIS-checkout
    // absolute server path only — NOT the bare "server/unified-server.mjs", which
    // is a substring of every worktree's `.../.worktrees/X/server/unified-server.mjs`
    // and so swept every `tlda-dev serve` preview on every stop/deploy. That
    // cross-worktree sweep is exactly what killed Skip's preview tabs when an
    // unrelated agent restarted the main server. Worktree dev servers are managed
    // by `tlda-dev serve stop`, never by the main `server stop`.
    try { execSync(`pkill -f ${JSON.stringify(serverScript)}`, { stdio: 'pipe' }) } catch {}
    // No other fallback — if /health doesn't respond, the server is already dead.

    // Wait for the old process to stop, but do not let deploy/doctor hang if it
    // ignores SIGTERM or health keeps answering through a stuck shutdown.
    const stopTimeoutMs = parseInt(process.env.TLDA_SERVER_STOP_TIMEOUT_MS, 10) || DEFAULT_SUPERVISED_START_TIMEOUT_MS
    const stopDeadline = Date.now() + stopTimeoutMs
    let stopAttempt = 0
    let lastStopFailure = 'health endpoint still responds'
    let stopped = false
    while (Date.now() < stopDeadline) {
      stopAttempt++
      await new Promise(r => setTimeout(r, 250))
      try {
        const response = await fetch(`${getServer()}/health`, { signal: AbortSignal.timeout(1000) })
        lastStopFailure = `health endpoint returned ${response.status}`
      } catch (error) {
        if (error?.cause?.code === 'ECONNREFUSED') {
          stopped = true
          break
        }
        if (!['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name)) throw error
        lastStopFailure = error?.message || String(error)
      }
      if (stopAttempt % 20 === 0) console.error(yellow('Server is still stopping; continuing to wait.'))
    }
    if (!stopped) {
      console.error(red(`Server did not stop within ${Math.ceil(stopTimeoutMs / 1000)}s.`))
      console.error(dim(`  Last shutdown failure: ${lastStopFailure}`))
      process.exit(1)
    }

    if (sub === 'restart') {
      if (!hasLaunchd) {
        const brokerEnv = await ensureMachineBroker()
        const { spawnDetachedServer } = await import('./lib/server-start.mjs')
        spawnDetachedServer({ serverScript, port, logFile: LOGFILE, reclaimPort: true, env: brokerEnv, extraCaPath: hasTls ? TLS_CA_PATH : null })
      }
      const timeoutMs = parseInt(process.env.TLDA_SERVER_RESTART_TIMEOUT_MS, 10) || DEFAULT_SUPERVISED_START_TIMEOUT_MS
      const deadline = Date.now() + timeoutMs
      let lastFailure = 'health endpoint did not become ready'
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 250))
        try {
          const res = await fetch(`${getServer()}/health`, { signal: AbortSignal.timeout(2000) })
          if (res.ok) {
            const data = await res.json()
            console.log(green(`Server restarted at ${getServer()}`) + dim(` (pid ${data.pid})`))
            return
          }
          lastFailure = `health endpoint returned ${res.status}`
        } catch (error) {
          if (!['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name)) throw error
          lastFailure = error?.message || String(error)
        }
      }
      console.error(red(`Server did not become ready within ${Math.ceil(timeoutMs / 1000)}s.`))
      console.error(dim(`  Last readiness failure: ${lastFailure}`))
      console.error(dim(`  The launchd job remains loaded; KeepAlive will keep retrying. Log: ${LOGFILE}`))
      process.exit(1)
    }
    console.log(green('Server stopped.'))
    return
  }

  if (sub === 'status') {
    const status = await resolveServerStatus({ serverUrl: getServer(), port })
    console.log(formatServerStatus(status))
    return
  }

  if (sub === 'log' || sub === 'logs') {
    if (existsSync(LOGFILE)) {
      const { execSync } = await import('child_process')
      execSync(`tail -50 "${LOGFILE}"`, { stdio: 'inherit' })
    } else {
      console.log('No server log.')
    }
    return
  }

  if (sub === 'start') {
    // The server child loads both configs at import, so on a fresh install it
    // dies before it can ever answer /health — and every read below is inside a
    // catch, so the real reason would surface 90 seconds later as "Server failed
    // to start, check the log". Read the same authorities here, in the parent,
    // so a missing config fails immediately with the error that names
    // `tlda config init`. This is the loader itself, not a copy of its rules.
    resolveConfig()
    loadServerConfig()

    if (hasLaunchd) {
      printSupervisedJobRefusal('server start', { label: serverLaunchdLabel(), restartCommand: 'tlda server restart' })
      if (!isLaunchdJobLoaded(serverLaunchdLabel())) printLaunchdLoadInstructions(serverLaunchdLabel(), PLIST)
      process.exit(1)
    }

    // Check if already running
    try {
      const res = await fetch(`${getServer()}/health`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) {
        console.log('Server already running.')
        return
      }
    } catch {
      // Health check failed — fall through to (re)start below.
    }

    if (!existsSync(serverScript)) {
      console.error(`Server script not found: ${serverScript}`)
      process.exit(1)
    }

    // Ensure log directory exists
    if (!existsSync(dirname(LOGFILE))) mkdirSync(dirname(LOGFILE), { recursive: true })

    const brokerEnv = await ensureMachineBroker()
    const { spawnDetachedServer } = await import('./lib/server-start.mjs')
    spawnDetachedServer({
      serverScript, port, logFile: LOGFILE, reclaimPort: true, env: brokerEnv,
      extraCaPath: hasTls ? TLS_CA_PATH : null,
    })

    // The command remains attached until /health confirms that startup finished.
    // launchd may restart the process while this loop is running; that is partial
    // progress, not a reason for the caller to receive a false completion.
    const startTimeoutMs = parseInt(process.env.TLDA_SERVER_START_TIMEOUT_MS, 10) || DEFAULT_SUPERVISED_START_TIMEOUT_MS
    const startDeadline = Date.now() + startTimeoutMs
    let startAttempt = 0
    let lastStartFailure = 'health endpoint did not become ready'
    while (Date.now() < startDeadline) {
      startAttempt++
      await new Promise(r => setTimeout(r, 250))
      try {
        const res = await fetch(`${getServer()}/health`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) {
          const data = await res.json()
          console.log(green(`Server running at ${getServer()}`) + dim(` (pid ${data.pid})`))
          console.log(dim(`  Log: ${LOGFILE}`))
          return
        }
        lastStartFailure = `health endpoint returned ${res.status}`
      } catch (error) {
        if (!['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name)) throw error
        lastStartFailure = error?.message || String(error)
      }
      if (startAttempt % 40 === 0) {
        console.error(yellow(`Server is not healthy yet; continuing to wait. Log: ${LOGFILE}`))
      }
    }
    console.error(red(`Server did not become ready within ${Math.ceil(startTimeoutMs / 1000)}s.`))
    console.error(dim(`  Last readiness failure: ${lastStartFailure}`))
    console.error(dim(`  Log: ${LOGFILE}`))
    process.exit(1)
  }

  console.error(`Unknown subcommand: tlda server ${sub}`)
  console.error('Usage: tlda server [start|restart|stop|status|log|install|uninstall]')
  process.exit(1)
}

async function cmdSystem() {
  const sub = getPositional(0) || 'status'
  if (sub !== 'status') {
    console.error('Usage: tlda system status')
    process.exit(1)
  }
  const data = await api('GET', '/api/runtime-status')
  process.stdout.write(formatSystemStatus(data))
}

async function inferProjectName() {
  const dir = resolve(getFlag('dir') || '.')
  const matches = []

  try {
    const bindingsFile = join(CONFIG_DIR, `source-bindings${DAEMON_WORLD_SUFFIX}.json`)
    const bindings = JSON.parse(readFileSync(bindingsFile, 'utf8'))
    for (const [project, value] of Object.entries(bindings || {})) {
      // A binding's value is an object — {sourceDir, bindingId, documentRoots}
      // — and was a bare path string in an older format. Read both, the same
      // way and for the same reason `records()` in daemon/git-sync-manager.mjs
      // does; that is the other reader of this file and the two must not
      // disagree about what a binding is.
      //
      // Reading the object as a string is what this line used to do, and it
      // could not fail loudly: `String({...})` is '[object Object]', which
      // resolves to a path that matches nothing, so the loop fell through to
      // the basename fallback below on EVERY checkout. Measured on this
      // machine at the time of the fix: 117 bindings, none in string form, so
      // the loop matched nothing at all. 50 checkouts happened to be named
      // after their project and worked by luck; 61 refused with "project
      // checkout is not bound on this daemon" while plainly bound; and 7
      // resolved to a DIFFERENT real project, so an inferred command operated
      // on somebody else's project without saying so.
      const sourceDir = typeof value === 'string' ? value : value?.sourceDir
      if (sourceDir && resolve(String(sourceDir)) === dir) matches.push(project)
    }
    // ONE checkout can host SEVERAL projects — that is a supported arrangement,
    // not a mistake — so a directory does not always name a single project.
    //
    // Returning the first match is picking one arbitrarily, which is the same
    // fault as the basename guess this replaced, wearing a lookup's clothes.
    // Measured on a real workspace: `~/work/example-paper` was bound to TWO
    // projects, and iteration order handed back the one the caller did not mean,
    // so `tlda project status` there answered "Project not found" about a project
    // that exists and is syncing. The old basename guess got it right by luck,
    // because the folder happens to be named after one of them — which is
    // exactly how a guess hides an ambiguity instead of reporting it.
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      console.error(`This directory is linked to ${matches.length} projects, so the one you mean cannot be inferred:`)
      for (const project of matches.sort()) console.error(`  ${project}`)
      // The first argument, not `--project`. Most of these commands take the
      // name positionally — `getPositional(0) || inferProjectName()` — and only
      // `remote` reads the flag, where it is consulted first and this branch is
      // never reached. Telling someone to pass a flag the command ignores is a
      // worse error message than none.
      console.error('\n  Name it as the command\'s first argument, e.g. `tlda project status <name>`.')
      process.exit(1)
    }
  } catch {}

  // Not bound: say so, rather than guessing this project's name from the
  // directory's.
  //
  // Never guess state that the app did not explicitly record; silent fallbacks
  // mask broken bindings instead of failing clearly.
  //
  // This is the worked example. The lookup above read a binding as a string
  // when a binding is an object, so it matched nothing and every caller
  // silently took `basename(dir)` instead. Nobody noticed, because a guess that
  // is right about half the time looks like a feature — 50 of 117 checkouts on
  // this machine happen to be named after their project. What the guess bought
  // was 61 checkouts refusing with a misleading "not bound on this daemon", and
  // 7 resolving to somebody else's real project.
  //
  // Every caller already handled null and printed a usage error; the fallback
  // is what made those branches unreachable. `project link` does not call this
  // at all — it takes the new project's name as an argument — so there is no
  // naming use here to preserve.
  return null
}

/**
 * Exit saying that this directory is not linked, for a command that needed to
 * know which project it is standing in.
 *
 * These call sites used to print a bare usage line, which was accurate and
 * useless: it says how to type the command, not what went wrong. It was also
 * unreachable, because inferProjectName always returned a guess, so the wrong
 * project got acted on instead of anything being reported. Now that it can
 * answer "I do not know", the answer is worth saying properly.
 */
function exitNotLinkedHere(usage) {
  console.error('This directory is not linked to a project.')
  console.error(`  Name one:              ${usage}`)
  console.error('  Or link this checkout: tlda project link <name> <document-root>')
  process.exit(1)
}

// --- Ensure server is running ---

export function isLocalServerUrl(serverUrl) {
  try {
    const host = new URL(serverUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

export async function resolveServerStatus({
  serverUrl,
  port = getPort(),
  fetchImpl = fetch,
  execSyncImpl = null,
  timeoutMs = 3000,
} = {}) {
  const local = isLocalServerUrl(serverUrl)
  try {
    const res = await fetchImpl(`${serverUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (res.ok) {
      const data = await res.json()
      return {
        status: 'running',
        serverUrl,
        local,
        uptime: Number.isFinite(data.uptime) ? Math.floor(data.uptime) : null,
        pid: data.pid || null,
      }
    }
  } catch {
    // Probe miss: classify below according to the resolved URL's scope.
  }

  if (!local) {
    return { status: 'not-responding', serverUrl, local }
  }

  // /health didn't answer. For a local server URL only, a held local port means
  // the process is still alive but slow or wedged; do not restart-stampede it.
  let held = ''
  try {
    const exec = execSyncImpl || (await import('child_process')).execSync
    held = exec(`lsof -ti:${port} -sTCP:LISTEN`, { stdio: 'pipe' }).toString().trim()
  } catch {
    held = ''
  }
  const pid = held ? held.split('\n')[0] : null
  return pid
    ? { status: 'local-listener-not-responding', serverUrl, local, pid }
    : { status: 'not-running', serverUrl, local }
}

export function formatServerStatus(status) {
  if (status.status === 'running') {
    const details = []
    if (status.uptime !== null) details.push(`uptime: ${status.uptime}s`)
    if (status.pid) details.push(status.local ? `pid ${status.pid}` : `remote/container pid ${status.pid}`)
    const suffix = details.length ? dim(` (${details.join(', ')})`) : ''
    return green(`Server running at ${status.serverUrl}`) + suffix
  }
  if (status.status === 'local-listener-not-responding') {
    return yellow(`Server running at ${status.serverUrl}`) + dim(` but not responding (event loop busy, pid ${status.pid})`)
  }
  if (status.status === 'not-responding') {
    return red(`Server not responding at ${status.serverUrl}.`)
  }
  return red(`Server not running at ${status.serverUrl}.`)
}

// --- Fleet dev setup ---

async function cmdFleetDev() {
  const snapshotPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'projects', 'fleet-dev', 'sync-snapshot.json')
  const projectPath = join(dirname(snapshotPath), 'project.json')

  if (!existsSync(projectPath)) {
    console.error('fleet-dev project not found. Run from the tlda repo root.')
    process.exit(1)
  }

  // Reset sync snapshot to known-good test state
  const snapshot = {
    tombstoneHistoryStartsAtClock: 0,
    documentClock: 100,
    documents: [
      // Blank page (800x1035, standard SVG page size)
      rec('shape:fleet-dev-page-0', 'svg-page', 0, 0, { w: 800, h: 1035, pageIndex: 0 }, 'a1', true),
      // Agents panel — right of page
      rec('shape:fleet-dev-agents', 'fleet-agents', 860, 0, { w: 340, h: 400 }, 'a2'),
      // Chat with multi-clause filter: (to:alice AND from:bob) OR (to:carol)
      rec('shape:fleet-dev-chat-filtered', 'fleet-chat', 860, 420, {
        w: 400, h: 600,
        filter: [[['to', 'fleet:alice'], ['from', 'fleet:bob']], [['to', 'fleet:carol']]],
      }, 'a3'),
      // Chat with no filter
      rec('shape:fleet-dev-chat-empty', 'fleet-chat', 1280, 420, { w: 400, h: 600, filter: [] }, 'a4'),
      // Search
      rec('shape:fleet-dev-search', 'fleet-search', 1280, 0, { w: 380, h: 400 }, 'a5'),
    ],
  }
  writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2))
  console.log(green('Reset fleet-dev sync snapshot.'))

  // Restart server so it loads the fresh snapshot
  console.log(dim('  Restarting server...'))
  try {
    await api('POST', '/api/admin/restart', {})
  } catch {
    // Server may not have this endpoint — manual restart
  }
  console.log(dim('  If shapes look stale: tlda server restart'))

  const server = getServer()
  console.log(`\n  ${server}/?project=fleet-dev\n`)
  console.log(dim('  Click the page in TOC to zoom to the fleet shapes area.'))

  function rec(id, type, x, y, props, index, locked = false) {
    return {
      state: { id, type, typeName: 'shape', x, y, rotation: 0, isLocked: locked, opacity: 1, meta: {}, props, parentId: 'page:page', index },
      lastChangedClock: parseInt(id.replace(/\D/g, '').slice(-1)) || 1,
    }
  }
}

// `tlda-dev serve` is the worktree-relative reachable preview — it lives in
// cli/lib/dev-worktree.mjs and is intercepted by the tlda-dev front-end, so there
// is no `serve` case in the switch below.

async function cmdDevUrl() {
  // Prefer the .dev-url that `tlda-dev serve` wrote (correct scheme + token).
  const devUrlPath = join(process.cwd(), '.dev-url')
  if (existsSync(devUrlPath)) { console.log(readFileSync(devUrlPath, 'utf8').trim()); return }
  const portArg = getFlag('port')
  const port = portArg ? parseInt(portArg) : 5180
  const token = getToken()
  const scheme = 'http'
  const selected = selectDevShareBase({ scheme, port, tailscaleIp: findTailscaleIPv4(), lanIp: findLanIPv4() })
  if (!selected.shareable) {
    console.error(`dev URL unavailable: ${selected.reason}.`)
    console.error('Not printing localhost; it is broken for users on another machine.')
    process.exit(1)
  }
  const base = `${selected.base}/`
  console.log(token ? `${base}?token=${token}` : base)
}

/**
 * `tlda project merge` — land the version history tlda accumulated for a
 * project on a real branch of the author's own repository.
 *
 * This is the ONE way work gets back out of the app. Three ways in (a linked
 * checkout, the browser source editor, a linked Git remote), one way out.
 *
 * Skip, 2026-09-02 02:26:20 EDT, on why the tlda commands exist at all: *"we
 * want to like filter onto tlda branches but retain history and then map
 * back"*. This is the map-back, and the history is retained by replaying one
 * commit per change rather than collapsing them.
 *
 * THE SPELLING IS NESTED. Skip, 02:27:01 EDT: *"also it should be tlda project
 * merge probably yes?"* The earlier unmerged candidate spelled it as a
 * top-level `tlda merge`; `PROJECT_SUBS` now carries `merge`, so that spelling
 * is refused with a pointer at this one, the same as every other moved command.
 *
 * The operation itself is server/lib/merge-replay.mjs, which the server calls
 * too. Everything here is acquiring the two repositories and printing.
 */
async function cmdProjectReline() {
  const name = getPositional(0)
  const onto = getFlag('onto')
  if (!name || !onto) { console.error('Usage: tlda project reline <project> --onto <commit> [--apply]'); process.exit(1) }
  const apply = hasFlag('apply')
  if (apply) await cliQuietWindowPrecheck('reline', 'tlda project reline')
  const result = await callLocalDaemonLifecycle('project-source-reline', { project: name, onto, apply })
  const short = commit => String(commit || '').slice(0, 12)
  if (result?.from && result?.onto) {
    console.log(`tlda/${name}: ${short(result.from)} -> ${short(result.onto)}`)
    console.log(`  ${result.leaving} commit(s) leave the branch, ${result.arriving} arrive`)
    const show = (label, files) => {
      if (!files?.length) return
      console.log(`  ${files.length} ${label}:`)
      for (const file of files.slice(0, 20)) console.log(`    ${file}`)
      if (files.length > 20) console.log(`    … and ${files.length - 20} more`)
    }
    show('tracked file(s) with edits no settle has taken', result.pending)
    show('file(s) on disk that the commit would overwrite', result.collisions)
  }
  if (result?.ok === false) throw new Error(result.reason || `reline refused: ${result.status}`)
  if (result?.status === 'unchanged') { console.log(`tlda/${name} is already at ${short(result.onto)}; nothing to do.`); return }
  if (result?.status === 'dry-run') {
    console.log(result.pending.length || result.collisions.length
      ? red('Not applicable as it stands: --apply would refuse until the files above are dealt with.')
      : `Run again with --apply to move the branch.`)
    return
  }
  console.log(`Relined. ${result.revision ? `Settled as revision ${short(result.revision)} (${result.settle}).` : `The settle answered ${result.settle || 'nothing'}.`}`)
}

async function cmdProjectMerge() {
  const targetRepo = resolve(getFlag('repo') || getFlag('dir') || '.')
  if (!existsSync(join(targetRepo, '.git'))) {
    console.error(`${targetRepo} is not a Git checkout. Run this in your repository, or pass --repo <path>.`)
    process.exit(1)
  }

  if (hasFlag('status')) {
    const state = await mergeStatus({ targetRepo })
    if (state.status === 'idle') { console.log('No merge in progress.'); return }
    console.log(`A merge onto ${cyan(state.branch)} is stopped.`)
    console.log(`  ${state.remaining} patch(es) still to apply`)
    if (state.failedCommit) console.log(`  stopped on: ${state.failedCommit.subject} — ${state.failedCommit.author}`)
    console.log(`  working tree: ${state.worktree}`)
    if (state.amOpen) console.log(dim(`  the conflicted patch is still open there — git -C ${state.worktree} am --continue`))
    return
  }

  if (hasFlag('abort')) {
    const result = await mergeAbort({ targetRepo })
    console.log(`Dropped the stopped merge onto ${result.branch}. The branch was never moved.`)
    return
  }

  if (hasFlag('continue')) {
    const result = await mergeContinue({ targetRepo, onProgress: printMergeProgress })
    if (result.status === 'conflict') { printMergeConflict(result); process.exit(1) }
    console.log(green(`Landed on ${result.branch} (${result.how}).`))
    console.log(dim(`  ${result.newTip.slice(0, 7)}`))
    return
  }

  const ffOnly = hasFlag('ff-only')
  const name = getPositional(0) || await inferProjectName()
  if (!name) { console.error('Usage: tlda project merge [project] [--into <branch>] [--ff-only]'); process.exit(1) }

  // WHERE THE HISTORY COMES FROM. The spec leaves open whether the operation
  // reads `refs/tlda/shadow/HEAD` in the local checkout or fetches from the
  // server. `--from` takes a repository that is already on this box; with no
  // `--from` it fetches, because that ref is written only by a daemon path
  // nothing currently triggers, so a checkout that has never been mirrored
  // does not have it.
  let sourceRepo = getFlag('from') ? resolve(getFlag('from')) : null
  let temp = null
  if (!sourceRepo) {
    console.log(`Fetching the version history for ${cyan(name)}…`)
    const { head, bundleBase64 } = await api('GET', `/api/projects/${encodeURIComponent(name)}/shadow/bundle`, null, { timeoutMs: 120000 })
    temp = join(tmpdir(), `tlda-merge-${name}-${randomUUID().slice(0, 8)}`)
    mkdirSync(temp, { recursive: true })
    const bundlePath = join(temp, 'history.bundle')
    writeFileSync(bundlePath, Buffer.from(bundleBase64, 'base64'))
    sourceRepo = join(temp, 'history')
    execFileSync('git', ['clone', '-q', bundlePath, sourceRepo], { stdio: ['ignore', 'ignore', 'pipe'] })
    console.log(dim(`  history at ${head.slice(0, 7)}`))
  }

  try {
    const result = await mergeReplay({
      sourceRepo,
      targetRepo,
      targetBranch: getFlag('into'),
      ffOnly,
      onProgress: printMergeProgress,
    })

    if (result.status === 'up-to-date') {
      console.log(`${cyan(result.branch)} already has everything the app holds.`)
      return
    }
    if (result.status === 'merged') {
      console.log(green(`Landed ${result.commits} commit(s) on ${result.branch} (${result.how}).`))
      console.log(dim(`  ${result.oldTip.slice(0, 7)} → ${result.newTip.slice(0, 7)}`))
      return
    }
    if (result.status === 'refused') {
      // --ff-only. The branch did not move. Say which patch stopped it and what
      // the next action is; do not attempt anything else.
      console.error(red(`Cannot fast-forward ${result.branch}. Nothing was applied.`))
      console.error(`  stopped on patch ${result.failedAt.position}/${result.failedAt.of}: ${result.failedAt.subject}`)
      console.error(`  ${dim(result.failedAt.author)} ${dim(result.failedAt.date)}`)
      console.error(`\n  Run without --ff-only to replay it here and resolve the conflict.`)
      process.exit(1)
    }
    printMergeConflict(result)
    process.exit(1)
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true })
  }
}

function printMergeProgress(event) {
  if (event.kind === 'selected') {
    const owed = event.selected.length
    console.log(`${owed} commit(s) to replay${event.alreadyPresent ? dim(`, ${event.alreadyPresent} already present`) : ''}.`)
    if (event.emptyCommits.length) {
      console.log(dim(`  ${event.emptyCommits.length} commit(s) have an empty diff and cannot be replayed.`))
    }
    // Said separately from the empty ones, because the reason is different and
    // it is the reason somebody would otherwise go looking for a missing
    // commit: these carry only the server's own `.gitignore`/`CLAUDE.md`, which
    // are not part of anyone's paper.
    if (event.bookkeepingCommits?.length) {
      console.log(dim(`  ${event.bookkeepingCommits.length} commit(s) touch only root .gitignore / CLAUDE.md, which are not replayed.`))
    }
    return
  }
  if (event.kind === 'applied') {
    process.stdout.write(dim(`\r  applied ${event.index + 1}/${event.total}`))
    if (event.index + 1 === event.total) process.stdout.write('\n')
  }
}

function printMergeConflict(result) {
  console.error(red(`\nStopped at a conflict. ${result.branch} has not moved.`))
  if (result.failedAt) {
    console.error(`  patch ${result.failedAt.position}/${result.failedAt.of}: ${result.failedAt.subject}`)
    console.error(`  ${dim(result.failedAt.author)} ${dim(result.failedAt.date)}`)
  }
  console.error(`\n  Resolve it in ${cyan(result.worktree)}:`)
  console.error(`    git -C ${result.worktree} am --continue     ${dim('(or --skip to drop that patch)')}`)
  console.error(`  Then finish the sequence — ${result.remaining} patch(es) left:`)
  console.error(`    tlda project merge --continue`)
  console.error(`  Or drop the whole thing:  tlda project merge --abort`)
}

// --- Main ---

async function main() {
  try {
    // Developer commands live on the `tlda-dev` binary (the developer app), not
    // on plain `tlda` (the user app). When reached directly as `tlda <devcmd>`,
    // point the user at tlda-dev instead of silently running it. tlda-dev sets
    // TLDA_DEV_CLI=1 when it forwards, so it still works through that path.
    if (DEV_COMMANDS.includes(command) && !process.env.TLDA_DEV_CLI) {
      console.error(`'${command}' is a developer command — run: tlda-dev ${command}`)
      process.exit(1)
    }
    switch (command) {
      case 'server': await cmdServer(); break
      case 'system': await cmdSystem(); break
      case 'build':
        if (hasFlag('accepted-revision')) await cmdBuild()
        else await finishCliOperation('build', cmdBuild)
        break
      case 'classroom': await cmdClassroom(); break
      case 'outline': {
        const { runOutlineCli } = await import('./lib/tex-outline.mjs')
        await runOutlineCli(args.slice(1), api)
        break
      }
      case 'deck-outline': {
        const { runDeckOutlineCli } = await import('../bin/tlda-deck-outline.mjs')
        const code = await runDeckOutlineCli(args.slice(1))
        if (code !== 0) process.exit(code)
        break
      }
      case 'scratch': await finishCliOperation('project scratch', cmdScratch); break
      case 'book':
        if (args[1] === 'path') await cmdBookPath()
        else if (args[1] === 'complete') await cmdBookComplete()
        else if (args[1] === 'edit') await cmdBookEdit()
        else await finishCliOperation('book link', cmdBookLinkManifest)
        break
      case 'push':   await finishCliOperation('project push', cmdPush); break
      case 'promote': await finishCliOperation('project promote', cmdPromote); break
      // NOT retried: publishing commits and pushes the class site, and a retry
      // of a partially applied push is a second opinion about what the class
      // is looking at.
      case 'publish': await cmdPublish(); break
      case 'link':   await finishCliOperation('project link', cmdLink); break
      case 'unlink': await finishCliOperation('project unlink', cmdUnlink); break
      // NOT wrapped in finishCliOperation, and that is deliberate for both.
      //
      // `finishCliOperation` retries anything 5xx or connection-shaped, forever,
      // with a 30s ceiling. That is right for a push, where the daemon flaking is
      // ordinary and the operation is a plain resubmission. It is wrong here:
      // a merge is a git-mutating sequence over the person's own repository, and
      // `add` writes the working tree before it talks to anything. Measured while
      // building this: a 500 from the bundle route turned one honest error into an
      // unbounded loop that printed `Fetching the version history…` eleven times and
      // never stopped. The retry that helps a push hides the failure here.
      case 'add':    await cmdProjectAdd(); break
      case 'merge':  await cmdProjectMerge(); break
      case 'merge-main': await cmdProjectMergeMain(); break
      case 'reline': await cmdProjectReline(); break
      case 'remote': await finishCliOperation('project remote', cmdRemote); break
      case 'daemon': await cmdDaemon(); break
      case 'bot': await cmdBot(); break
      case 'env': printEnvironments(); break
      case 'open':   await cmdOpen(); break
      case 'share':  await cmdShare(); break
      case 'list':   await cmdList(); break
      case 'ls':     await cmdList(); break
      case 'status': await cmdStatus(); break
      case 'errors': await cmdErrors(); break
      case 'clear-cache': await cmdClearCache(); break
      case 'reconcile-lifecycle': await cmdReconcileLifecycle(); break
      case 'delete':  await finishCliOperation('project delete', cmdDelete); break
      case 'rm':      await finishCliOperation('project delete', cmdDelete); break
      case 'move':    await finishCliOperation('project move', cmdMoveProject); break
      case 'rename':  await cmdRenameProject(); break
      case 'auth': await cmdAuth(); break
      case 'mcp-setup': await cmdMcpSetup(); break
      case 'mcp': cmdMcp(); break
      case 'config': await cmdConfig(); break
      case 'setup': await cmdSetup(); break
      case 'agent': await cmdAgent(); break
      case 'restart-mcp': await restartMcpAgents(process.argv.slice(3)); break // dev-only; surfaced via `tlda-dev restart-mcp`
      case 'dev-url': await cmdDevUrl(); break
      case 'doctor':
      case 'dr': await cmdDoctor(); break
      case 'completions': cmdCompletions(); break
      case 'init-shadow': await cmdInitShadow(); break
      case 'repo-doctor': await cmdRepoDoctor(); break
      case 'project':
        console.log(`tlda project — work on a project

${formatCommandRows(PROJECT_COMMANDS)}`)
        break
      default:
        console.log(`tlda — collaborative LaTeX paper review

${formatCommandRows(TOP_LEVEL_COMMANDS.map(([name, description]) => [`tlda ${name}${name === 'daemon' ? ' [start|stop]' : name === 'doctor' ? ' [--fix]' : name === 'project' || name === 'deck-outline' || name === 'server' || name === 'agent' || name === 'config' || name === 'bot' ? ' <cmd>' : ''}`, description]))}

Run \`tlda <noun>\` (e.g. \`tlda project\`) to list that group's commands.
Developer commands (hacking on tlda itself): \`tlda-dev --help\`

Options: --env <name> · --server <url> · --dir <path> · --title "…" · --main file.tex`)
    }
  } catch (e) {
    console.error(red(`Error: ${e.message}`))
    process.exit(1)
  }
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false
  const thisFile = fileURLToPath(import.meta.url)
  try {
    return realpathSync(thisFile) === realpathSync(resolve(process.argv[1]))
  } catch {
    return thisFile === resolve(process.argv[1])
  }
}

if (isCliEntrypoint()) {
  main()
}
