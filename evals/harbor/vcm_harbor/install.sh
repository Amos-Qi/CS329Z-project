#!/usr/bin/env bash
set -euo pipefail
mkdir -p /opt/vcm-agent /opt/vcm-node /logs/agent
# Use a private Node installation; leave the benchmark's language/tool environment intact.
python3 - <<'PY'
import hashlib, platform, urllib.request
arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine())
if not arch:
    raise RuntimeError("VCM requires Linux x86_64 or arm64")
name = f"node-v22.19.0-linux-{arch}.tar.gz"
base = "https://nodejs.org/dist/v22.19.0/"
urllib.request.urlretrieve(base + name, "/tmp/vcm-node.tar.gz")
sums = urllib.request.urlopen(base + "SHASUMS256.txt").read().decode()
expected = next(line.split()[0] for line in sums.splitlines() if line.split()[-1] == name)
with open("/tmp/vcm-node.tar.gz", "rb") as archive:
    actual = hashlib.file_digest(archive, "sha256").hexdigest() if hasattr(hashlib, "file_digest") else hashlib.sha256(archive.read()).hexdigest()
if actual != expected:
    raise RuntimeError("Node archive checksum mismatch")
PY
tar -xzf /tmp/vcm-node.tar.gz -C /opt/vcm-node --strip-components=1
tar -xzf /tmp/vcm-source.tar.gz -C /opt/vcm-agent
export PATH="/opt/vcm-node/bin:$PATH"
cd /opt/vcm-agent
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node --version
