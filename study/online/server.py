"""Serve only the participant study on a dedicated loopback port."""

import argparse
import gzip
import hashlib
import json
import mimetypes
import os
import re
import secrets
import tempfile
import threading
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from materials import ROOT, TASKS, read_case, run_example
from store import CURRENT_VERSION, Problem, Study, require

DIST = ROOT / "packages/web/survey/dist"
COOKIE = "debug_study"


class ParticipantHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Responses and visitor identifiers belong only in the study database.

    def reply(self, status, content, mime="application/json", cookie=None):
        if not isinstance(content, bytes):
            content = json.dumps(content).encode()
        compress = len(content) > 2000 and "gzip" in self.headers.get(
            "Accept-Encoding", ""
        )
        if compress:
            content = gzip.compress(content, compresslevel=4)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header(
            "Cache-Control",
            "no-store"
            if not self.path.startswith("/assets/")
            else "public, max-age=31536000, immutable",
        )
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'",
        )
        if compress:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        if cookie:
            secure = (
                self.server.secure or self.headers.get("X-Forwarded-Proto") == "https"
            )
            self.send_header(
                "Set-Cookie",
                f"{COOKIE}={cookie}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict"
                + ("; Secure" if secure else ""),
            )
        self.end_headers()
        self.wfile.write(content)

    def api(self, path, post):
        jar = SimpleCookie()
        jar.load(self.headers.get("Cookie", ""))
        raw = jar[COOKIE].value if COOKIE in jar else ""
        new = not re.fullmatch(r"[0-9a-f]{64}", raw)
        if new:
            require(not post, "Cookies are required. Reload to start.", 409)
            raw = secrets.token_hex(32)
        token = hashlib.sha256(raw.encode()).hexdigest()
        study = self.server.study
        if post:
            require(path in ("/api/answer", "/api/command"), "Page not found.", 404)
            require(
                self.headers.get_content_type() == "application/json",
                "JSON expected.",
                415,
            )
            origin = urlsplit(self.headers.get("Origin", ""))
            require(
                not origin.netloc
                or origin.netloc == self.headers.get("Host")
                or self.headers.get("Sec-Fetch-Site") == "same-origin",
                "Request origin mismatch.",
                403,
            )
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 25000, "Request too large.", 413)
            data = json.loads(self.rfile.read(size))
            require(isinstance(data, dict))
            action = data.pop("action", None)
            require(isinstance(action, str) and action != "state")
            if path == "/api/command":
                state = study.call(token)
                require(
                    state["stage"] == "active" and data.get("index") == state["index"],
                    "This task has closed.",
                    409,
                )
                require(action in ("test", "reproduce"))
                require(
                    self.server.command_slots.acquire(blocking=False),
                    "Checks are busy. Try again shortly.",
                    429,
                )
                try:
                    output = run_example(
                        self.server.cases[state["task"]], state["task"], action
                    )
                finally:
                    self.server.command_slots.release()
                self.reply(200, {"output": output})
                return
            state = study.call(token, action, data)
            self.reply(200, {**state, "preview": self.server.preview})
        elif path == "/api/state":
            self.reply(
                200,
                {**study.call(token), "preview": self.server.preview},
                cookie=raw if new else None,
            )
        elif path in ("/api/diff", "/api/materials", "/api/trace", "/api/evidence"):
            state = study.call(token)
            require(
                state["stage"] in ("loading", "active"),
                "Open the current task first.",
                403,
            )
            case = self.server.cases[state["task"]]
            require(
                path == "/api/diff" or state["visual"] or state["version"] < 4,
                "This view is unavailable for this task.",
                403,
            )
            if path == "/api/diff":
                result = {"diff": case["diff"]}
            elif path == "/api/materials":
                result = {k: case[k] for k in ("files", "examples", "diff")}
            elif path == "/api/evidence":
                result = case["evidence"]
            else:
                require(state["visual"], "This view is unavailable for this task.", 403)
                result = case["trace"]
            self.reply(200, result)
        else:
            raise Problem("Page not found.", 404)

    def handle_request(self, post=False):
        try:
            path = urlsplit(self.path).path
            if path.startswith("/api/"):
                self.api(path, post)
                return
            require(not post, "Page not found.", 404)
            if path in ("/", "/index.html", "/views.html"):
                name = path.strip("/") or "index.html"
                if not self.server.preview:
                    jar = SimpleCookie()
                    jar.load(self.headers.get("Cookie", ""))
                    raw = jar[COOKIE].value if COOKIE in jar else ""
                    if re.fullmatch(r"[0-9a-f]{64}", raw):
                        token = hashlib.sha256(raw.encode()).hexdigest()
                        version = self.server.study.interface_version(token)
                        if version is not None and version < CURRENT_VERSION:
                            archived = f"legacy-v{version}/{name}"
                            if (DIST / archived).is_file():
                                name = archived
            elif re.fullmatch(r"/assets/[\w.-]+", path):
                name = path[1:]
            else:
                raise Problem("Page not found.", 404)
            target = DIST / name
            require(target.is_file(), "Page not found.", 404)
            self.reply(
                200,
                target.read_bytes(),
                mimetypes.guess_type(name)[0] or "application/octet-stream",
            )
        except Problem as e:
            self.reply(e.status, {"error": str(e)})
        except (ValueError, TypeError, UnicodeError):
            self.reply(400, {"error": "Invalid request."})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            import traceback

            traceback.print_exc()
            self.reply(
                HTTPStatus.SERVICE_UNAVAILABLE,
                {"error": "Could not save. Please try again."},
            )

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request(True)


def serve(database, recordings, port, preview=False):
    if not (DIST / "index.html").is_file():
        raise SystemExit("Build the questionnaire first with npm run survey:build.")
    cases = {task: read_case(recordings, task) for task in TASKS}
    # Actually run both commands for each immutable seeded workspace before opening enrollment.
    for task, case in cases.items():
        for command in ("test", "reproduce"):
            run_example(case, task, command)
    server = ThreadingHTTPServer(("127.0.0.1", port), ParticipantHandler)
    server.study = Study(database, preview=preview)
    server.cases = cases
    server.preview = preview
    server.command_slots = threading.BoundedSemaphore(4)
    server.secure = False
    stop = threading.Event()

    def sweep():
        while not stop.wait(5):
            server.study.maintain()

    threading.Thread(target=sweep, daemon=True).start()
    print(f"Study ready at http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever()
    finally:
        stop.set()
        server.server_close()


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8917)
    parser.add_argument(
        "--database", type=Path, default=ROOT / "runs/survey-service/responses.sqlite3"
    )
    parser.add_argument("--recordings", type=Path, default=ROOT / "runs")
    parser.add_argument(
        "--preview",
        action="store_true",
        help="Use a separate throwaway database and display a test banner.",
    )
    parser.add_argument(
        "--preview-directory", type=Path,
        help="Resume a preview using its existing test.sqlite3.",
    )
    arguments = parser.parse_args()
    if arguments.preview_directory:
        preview_db = arguments.preview_directory / "test.sqlite3"
        if not arguments.preview or not preview_db.is_file():
            parser.error("--preview-directory requires --preview and an existing test.sqlite3")
        serve(preview_db, arguments.recordings, arguments.port, True)
    elif arguments.preview:
        with tempfile.TemporaryDirectory(prefix="vcm-survey-test-") as folder:
            serve(
                Path(folder) / "test.sqlite3",
                arguments.recordings,
                arguments.port,
                True,
            )
    else:
        serve(arguments.database, arguments.recordings, arguments.port)
