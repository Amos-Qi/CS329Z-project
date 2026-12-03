// npm loads the existing .env into this process; pass credentials through the environment, never argv.
import { spawnSync } from "node:child_process";

const result = spawnSync(
	"uv",
	["run", "--project", "evals/harbor", "--frozen", "vcm-swebench", ...process.argv.slice(2)],
	{
		stdio: "inherit",
	},
);
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
