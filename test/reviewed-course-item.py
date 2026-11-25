import hashlib, json, os, shutil, subprocess, sys, tempfile, threading
from queue import Queue, Empty
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

APP = Path(__file__).resolve().parents[1]
COURSE_LIB = Path(sys.argv[1]).resolve() / "bin"
sys.path.insert(0, str(APP / "test/fixtures"))
from reviewed_writer_checks import race_writers, lost_claim_reply, lost_finish_reply

with tempfile.TemporaryDirectory(prefix="oneshot-entry-") as tmp:
    root = Path(tmp)
    course = root / "course"
    site = root / "work" / "site"
    bare = root / "remote.git"
    config = root / "config"
    bindir = root / "bin"
    env = dict(
        PATH=f"{bindir}:{Path(shutil.which('node')).parent}:/usr/local/bin:/usr/bin:/bin",
        HOME=tmp,
        TLDA_CONFIG_DIR=str(config),
        TLDA_ENV="testing",
        TLDA_TOKEN_READ="synthetic",
        TLDA_TOKEN="synthetic",
        GIT_CONFIG_NOSYSTEM="1",
        GIT_TERMINAL_PROMPT="0",
        GIT_ALLOW_PROTOCOL="file",
        TMPDIR=tmp,
    )

    def git(cwd, *args):
        return subprocess.check_output(
            ["git", "-C", str(cwd), *args], env=env, text=True, stderr=subprocess.STDOUT
        ).strip()

    def initialize(path):
        path.mkdir(parents=True)
        git(path, "init", "-q", "-b", "main")
        git(path, "config", "user.name", "Synthetic")
        git(path, "config", "user.email", "test@example.invalid")

    def put(path, s):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(s)

    initialize(site)
    initialize(course)
    bare.mkdir()
    git(bare, "init", "-q", "--bare", "-b", "main")
    for name in [
        "publish-item.sh",
        "resolve-publish-destination.py",
        "strip-discussion.py",
    ]:
        put(course / "bin" / name, (COURSE_LIB / name).read_text())
    put(course / "index.qmd", "Synthetic index\n")
    put(course / "sample.qmd", "Synthetic sample\n")
    git(course, "add", ".")
    git(course, "commit", "-qm", "Synthetic course")
    index = course / "_projects" / "index"
    git(course, "worktree", "add", "-qb", "tlda/index", str(index))
    put(site / "check-published-tree.py", "# synthetic site marker\n")
    put(site / "static/book/index.html", "<title>Index</title>")
    put(site / "retired.txt", "previously posted\n")
    git(site, "add", ".")
    git(site, "commit", "-qm", "Synthetic site")
    git(site, "remote", "add", "review", str(bare))
    git(bare, "fetch", str(site), "refs/heads/main:refs/heads/main")
    git(site, "config", "branch.main.remote", "review")
    git(site, "config", "branch.main.merge", "refs/heads/main")
    git(site, "fetch", "review")
    remote_head = git(bare, "rev-parse", "main")
    put(site / "intermediate.txt", "Synthetic intermediate content\n")
    git(site, "add", "intermediate.txt")
    git(site, "commit", "-qm", "Post served intermediate file")
    git(site, "rm", "-q", "intermediate.txt")
    git(site, "commit", "-qm", "Post served remove intermediate file")
    git(site, "rm", "-q", "retired.txt")
    git(site, "commit", "-qm", "Post served synthetic pending change")
    local_head = git(site, "rev-parse", "HEAD")
    config.mkdir()
    bindir.mkdir()
    (bindir / "tlda").symlink_to(APP / "cli/tlda.mjs")
    page = b"<!DOCTYPE html><html><head><title>Sample</title></head><body><p>Synthetic item</p></body></html>"
    report_revision = True

    class Server(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            if path in ("/api/projects/index", "/api/projects/sample"):
                name = path.split("/")[-1]
                payload = json.dumps({"name": name, "mainFile": name + ".qmd"}).encode()
            elif path == "/api/projects/sample/published-tree":
                payload = json.dumps(
                    {
                        "sourceRevision": hashlib.sha256(page).hexdigest()
                        if report_revision
                        else None,
                        "files": [
                            {
                                "path": "sample.html",
                                "sha256": hashlib.sha256(page).hexdigest(),
                                "size": len(page),
                            }
                        ],
                        "homeworkInputs": [],
                    }
                ).encode()
            elif path == "/docs/sample/sample.html":
                payload = page
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    operator = subprocess.Popen(
        ["node", str(APP / "test/fixtures/review-operator.mjs")],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    events = Queue()

    def read_events():
        for line in operator.stdout:
            if line.startswith("REVIEW "):
                events.put(json.loads(line[7:]))

    threading.Thread(target=read_events, daemon=True).start()
    fleet = "http://127.0.0.1:" + str(events.get(timeout=10)["port"])
    put(
        config / "daemon.yaml",
        json.dumps(
            {
                "machineId": "synthetic",
                "environments": {
                    "default": "testing",
                    "values": {
                        "testing": {"database": fleet, "store": url, "licenseKey": ""}
                    },
                },
            }
        ),
    )
    put(
        config / "source-bindings.testing.json",
        json.dumps(
            {
                "index": {"sourceDir": str(index), "documentRoots": ["index.qmd"]},
                "sample": {"sourceDir": str(course), "documentRoots": ["sample.qmd"]},
            }
        ),
    )

    cmd = ["sh", str(APP / "bin/class-publish"), "review", "--refresh", "sample"]
    agent = {**env, "FLEET_ID": "fleet:fixture-writer"}

    def run(decision, expected, on_review=lambda m: None):
        process = subprocess.Popen(
            cmd,
            cwd=root,
            env=agent,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            event = events.get(timeout=15)["requested"]
            manifest = event["metadata"]["reviewedAction"]["manifest"]
            assert (
                manifest["destination"]["url"] == str(bare)
                and manifest["destination"]["ref"] == "refs/heads/main"
            )
            on_review(manifest)
            operator.stdin.write(
                json.dumps({"eventId": event["id"], "decision": decision}) + "\n"
            )
            operator.stdin.flush()
            stdout, stderr = process.communicate(timeout=25)
            updates = []
            while True:
                try:
                    updates.append(events.get(timeout=0.15)["updated"])
                except Empty:
                    break
            assert updates[-1]["state"] == expected, (
                stdout,
                stderr,
                [r["state"] for r in updates],
            )
            assert (process.returncode == 0) == (expected == "pushed"), (stdout, stderr)
            return manifest, updates, event["id"]
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    try:

        def before(m):
            assert (
                git(bare, "rev-parse", "main") == remote_head
                and git(site, "rev-parse", "HEAD") == local_head
            )
            assert len(m["pendingCommits"]) == 3 and any(
                x["path"] == "intermediate.txt"
                for x in m["pendingCommits"][0]["changes"]
            )
            assert (
                not (site / ".git/worktrees").exists()
                and git(site, "status", "--porcelain") == ""
            )

        run("decline", "declined", before)

        def change_page(m):
            global page
            before(m)
            page = page.replace(b"Synthetic item", b"Revised synthetic item")

        run("allow", "stale", change_page)

        def change_ref(m):
            before(m)
            git(site, "config", "branch.main.merge", "refs/heads/other")

        run("allow", "stale", change_ref)
        git(site, "config", "branch.main.merge", "refs/heads/main")
        commit_hook = site / ".git/hooks/pre-commit"
        put(commit_hook, "#!/bin/sh\necho checked > .git/review-commit-hook-observed\n")
        commit_hook.chmod(0o755)

        def change_prior(m):
            before(m)
            git(
                site,
                "commit",
                "--allow-empty",
                "-qm",
                "Post served concurrently reviewed item",
            )

        run("allow", "stale", change_prior)
        concurrent = git(site, "rev-parse", "HEAD")
        git(site, "update-ref", "refs/heads/main", local_head, concurrent)
        m, states, event_id = run("allow", "pushed", before)
        assert (
            site / ".git/review-commit-hook-observed"
        ).read_text().strip() == "checked"
        assert [s["state"] for s in states] == [
            "allowed",
            "running",
            "running",
            "pushed",
        ]
        assert states[2]["pushHead"]["head"] == states[3]["result"]["observedHead"]
        assert (
            git(bare, "rev-parse", "main")
            == states[-1]["result"]["observedHead"]
            == git(site, "rev-parse", "HEAD")
        )
        assert git(bare, "rev-parse", "main^{tree}") == m["tree"]
        put(site / "prior.txt", "synthetic prior")
        git(site, "add", "prior.txt")
        git(site, "commit", "-qm", "Post served synthetic pending")
        report_revision = False
        m, states, event_id = run("allow", "pushed")
        assert m["source"]["revision"] is None
        assert (
            m["commit"]["existing"] == m["prior"]["head"]
            and git(bare, "rev-parse", "main") == m["commit"]["existing"]
        )
        page = page.replace(b"Revised", b"Unknown")
        hook = bare / "hooks/pre-receive"
        put(hook, "#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        old_remote = git(bare, "rev-parse", "main")
        m, states, event_id = run("allow", "partial")
        partial_head = git(site, "rev-parse", "HEAD")
        assert (
            states[-1]["result"]["effects"][-1]["localHead"] == partial_head
            and git(bare, "rev-parse", "main") == old_remote
        )
        assert states[-1]["result"]["stage"] == "conditional push"
        snapshot = git(site, "rev-parse", "HEAD"), git(bare, "rev-parse", "main")
        observed = subprocess.run(
            [*cmd, "--reconcile-review", str(event_id)],
            env=agent,
            cwd=root,
            check=True,
            capture_output=True,
            text=True,
        )
        assert "reconciled" in observed.stdout
        assert (
            events.get(timeout=5)["updated"]["reconciliation"]["previousState"]
            == "partial"
        )
        assert snapshot == (
            git(site, "rev-parse", "HEAD"),
            git(bare, "rev-parse", "main"),
        )
        hook.unlink()
        # Same normal command from outside the fleet context, synthetic file remote only.
        subprocess.run(
            cmd,
            env=env,
            cwd=root,
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert git(bare, "rev-parse", "main") == partial_head
        page = page.replace(b"Unknown", b"Synthetic final readback")

        def lose_finish(manifest):
            operator.stdin.write(json.dumps({"fault": "loseFinish"}) + "\n")
            operator.stdin.flush()
            assert events.get(timeout=5)["ready"]

        m, states, event_id = run("allow", "running", lose_finish)
        remote_before = git(bare, "rev-parse", "main")
        assert git(bare, "rev-parse", "main^{tree}") == m["tree"]
        subprocess.run(
            [*cmd, "--reconcile-review", str(event_id)],
            env=agent,
            cwd=root,
            check=True,
            capture_output=True,
            text=True,
        )
        observation = events.get(timeout=5)["updated"]
        assert (
            observation["state"] == "pushed"
            and observation["reconciliation"]["previousState"] == "running"
        )
        assert remote_before == git(bare, "rev-parse", "main")
        page = page.replace(b"Synthetic final readback", b"Two concurrent publishers")
        starting_head = git(bare, "rev-parse", "main")
        commits = site / ".git/review-commit-hook-observed"
        put(commit_hook, "#!/bin/sh\necho commit >> .git/review-commit-hook-observed\n")
        count_before = len(commits.read_text().splitlines())
        # The hook runs from the bare repository; keep its counter local.
        pushes = bare / "push-count"
        put(bare / "hooks/post-receive", "#!/bin/sh\necho push >> push-count\n")
        (bare / "hooks/post-receive").chmod(0o755)
        raced = race_writers(cmd, agent, root, operator, events, "pushed")
        assert git(bare, "rev-parse", "main^") == starting_head
        assert git(bare, "rev-parse", "main") == raced["result"]["observedHead"]
        assert git(bare, "rev-parse", "main^{tree}") == raced["manifest"]["tree"]
        assert pushes.read_text().splitlines() == ["push"]
        assert len(commits.read_text().splitlines()) == count_before + 1

        page = page.replace(b"Two concurrent publishers", b"Lost claim")

        def destination_state():
            return (
                git(site, "rev-parse", "HEAD"),
                git(bare, "rev-parse", "main"),
                git(site, "status", "--porcelain"),
                commits.read_bytes(),
                pushes.read_bytes(),
            )

        def readback(event_id):
            return [*cmd, "--reconcile-review", str(event_id)]

        lost_claim_reply(
            cmd, readback, agent, root, operator, events, destination_state
        )
        lost_finish_reply(
            cmd, readback, agent, root, operator, events, destination_state, "pushed"
        )
        assert pushes.read_text().splitlines() == ["push", "push"]
        assert len(commits.read_text().splitlines()) == count_before + 2
        print(
            "PASS: two publisher processes, one approval/claim/commit/file-remote push; "
            "concurrent stale amendment persisted; reopened card consumed; lost claim reply caused zero writes; lost finish reply reopened Pushed without replay."
        )
        print(
            "PASS: lost finish, read-only partial and pushed reconciliation, decline, source/ref drift, exact pending history and final tree, new and pending-only local bare pushes, partial outcome, direct command."
        )
    finally:
        operator.stdin.close()
        operator.wait(timeout=10)
        server.shutdown()
