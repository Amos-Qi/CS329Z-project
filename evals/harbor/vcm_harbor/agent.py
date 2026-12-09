"""Run this checkout's VCM agent inside Harbor's prepared SWE-bench environment."""

from __future__ import annotations

import hashlib
import json
import os
import shlex
import tarfile
import tempfile
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

ROOT = Path(__file__).resolve().parents[3]
CREDENTIALS = {
    "openrouter": "OPENROUTER_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "google": "GEMINI_API_KEY",
}


def bundle_source(root: Path, destination: Path) -> str:
    """Allowlist source files: never send .env, local runs, tests, or verifier material."""
    files = [
        root / name
        for name in ("package.json", "package-lock.json", "tsconfig.base.json")
    ]
    for package in ("protocol", "extension", "server", "web"):
        base = root / "packages" / package
        files.append(base / "package.json")
        if package != "web":
            files.extend(sorted((base / "src").rglob("*.ts")))
    with tarfile.open(destination, "w:gz") as archive:
        for path in files:
            if (
                path.is_symlink()
                or not path.is_file()
                or not path.resolve().is_relative_to(root.resolve())
            ):
                raise ValueError(f"Missing or unsafe source path: {path}")
            archive.add(path, arcname=str(path.relative_to(root)), recursive=False)
    return hashlib.sha256(destination.read_bytes()).hexdigest()


class VCMAgent(BaseAgent):
    DEFAULT_SETUP_TIMEOUT_SEC = 900.0
    runtime_mode = "vcm"

    def __init__(
        self,
        *args,
        source_dir: str | None = None,
        workspace: str = "/testbed",
        timeout_seconds: int = 1800,
        thinking: str = "medium",
        **kwargs,
    ):
        # pi owns model routing; do not reinterpret provider/model-id through LiteLLM.
        kwargs["skip_model_parsing"] = True
        super().__init__(*args, **kwargs)
        self.source_dir = Path(source_dir).resolve() if source_dir else ROOT
        self.workspace = workspace
        self.timeout_seconds = int(timeout_seconds)
        if thinking not in {"off", "minimal", "low", "medium", "high"}:
            raise ValueError("Invalid thinking level.")
        self.thinking = thinking
        if self.timeout_seconds <= 0 or not workspace.startswith("/"):
            raise ValueError(
                "Use a positive timeout and an absolute container workspace."
            )
        if not self.model_name or "/" not in self.model_name:
            raise ValueError(
                "Use --model provider/model-id (e.g. openrouter/<model-id>)."
            )
        self.provider, self.model_id = self.model_name.split("/", 1)
        if self.provider not in CREDENTIALS or not self.model_id:
            raise ValueError(f"Supported providers: {', '.join(CREDENTIALS)}")

    @staticmethod
    def name() -> str:
        return "vcm-modules"

    def version(self) -> str:
        return "0.1.0"

    async def setup(self, environment: BaseEnvironment) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="vcm-bundle-") as temp:
            bundle = Path(temp) / "source.tar.gz"
            digest = bundle_source(self.source_dir, bundle)
            (self.logs_dir / "source.json").write_text(
                json.dumps({"sha256": digest, "node": "22.19.0"}) + "\n"
            )
            await environment.upload_file(bundle, "/tmp/vcm-source.tar.gz")
        await environment.upload_file(
            Path(__file__).with_name("install.sh"), "/tmp/vcm-install.sh"
        )
        result = await environment.exec(
            "bash /tmp/vcm-install.sh > /logs/agent/vcm-setup.log 2>&1",
            timeout_sec=600,
        )
        if result.return_code:
            raise RuntimeError("VCM installation failed; see agent/vcm-setup.log.")

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        key_name = CREDENTIALS[self.provider]
        credential = self.extra_env.get(key_name) or os.environ.get(key_name)
        if not credential:
            raise ValueError(f"Export {key_name} before running Harbor.")
        remote_logs = str(self.environment_logs_dir / "vcm")
        remote_instruction = "/tmp/vcm-instruction.md"
        with tempfile.TemporaryDirectory(prefix="vcm-prompt-") as temp:
            prompt = Path(temp) / "instruction.md"
            prompt.write_text(instruction, encoding="utf-8")
            await environment.upload_file(prompt, remote_instruction)
        command = shlex.join(
            [
                "/opt/vcm-node/bin/node",
                "/opt/vcm-agent/packages/server/src/benchmark-cli.ts",
                "--agent",
                self.runtime_mode,
                "--thinking",
                self.thinking,
                "--workspace",
                self.workspace,
                "--instruction",
                remote_instruction,
                "--output",
                remote_logs,
                "--provider",
                self.provider,
                "--model",
                self.model_id,
                "--timeout-seconds",
                str(self.timeout_seconds),
            ]
        )
        # SWE-bench images install the repository's dependencies in this conda environment.
        shell = (
            'export PATH="/opt/vcm-node/bin:$PATH"; '
            "if [ -f /opt/miniconda3/etc/profile.d/conda.sh ]; then "
            ". /opt/miniconda3/etc/profile.d/conda.sh; conda activate testbed || exit 1; fi; "
            f"exec {command} > {shlex.quote(str(self.environment_logs_dir / 'vcm-console.log'))} 2>&1"
        )
        result = await environment.exec(
            shell,
            cwd=self.workspace,
            env={key_name: credential},
            timeout_sec=self.timeout_seconds + 60,
        )
        # Harbor also synchronizes /logs/agent after a timeout. Download now to populate trial metadata.
        summary_file = self.logs_dir / "vcm-summary.json"
        try:
            await environment.download_file(f"{remote_logs}/summary.json", summary_file)
        except Exception as error:
            raise RuntimeError(
                "VCM produced no summary; see agent/vcm-console.log."
            ) from error
        summary = json.loads(summary_file.read_text())
        context.metadata = {self.runtime_mode: summary}
        if result.return_code:
            raise RuntimeError(
                f"VCM process exited with code {result.return_code}; see agent logs."
            )
        # Do not raise on a protocol error: Harbor must grade even a partial implementation.


class PiBaselineAgent(VCMAgent):
    """Same container, model and verifier; Pi runs without the VCM extension."""

    runtime_mode = "baseline"

    @staticmethod
    def name() -> str:
        return "pi-baseline"
