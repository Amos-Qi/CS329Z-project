// Paired baseline/VCM comparison under a spending cap (vcm_harbor/compare.py). npm loads .env into this process.
import { spawnSync } from "node:child_process";

const result = spawnSync(
	"uv",
	["run", "--project", "evals/harbor", "--frozen", "python", "-m", "vcm_harbor.compare", ...process.argv.slice(2)],
	{ stdio: "inherit" },
);
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
