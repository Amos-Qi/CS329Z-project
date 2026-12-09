# Online debugging study

This self-guided English survey uses the seeded Trip expenses and Memory wiki recordings. Participants need only a browser. The questionnaire server serves its own compiled pages and approved materials. It does not expose the development server, answer keys, reference solutions, raw run directories, other sessions or a shell.

## Edit and preview locally

From a fresh checkout, use Node.js 22.19 or later, Git, and uv with Python 3.11 or later. Run these commands from the project root. The two recordings use the scripted agent and need no API key.

```sh
npm ci
uv sync --project tasks --frozen
node tasks/study-tools/record.ts --task trip-expenses
node tasks/study-tools/record.ts --task memory-wiki-updates
npm run survey:build
npm run survey -- --preview --port 8919
```

Open `http://127.0.0.1:8919/` on your computer. Edit participant wording and questions in `packages/web/survey/main.jsx`, layout in `packages/web/survey/survey.css`, and recorded workflow navigation in `packages/web/survey/views.tsx`. After a frontend edit, run `npm run survey:build` in a second terminal and refresh. If you add or rename a saved answer, also update `study/online/store.py` and restart your preview server.

## Host the study

Run `npm run survey` to serve the enrollment database.
The participant entry is at `http://127.0.0.1:8917/`. To share a temporary link, point a Cloudflare Quick Tunnel at **this port only**. Keep the server, tunnel and computer online. Restarting a quick tunnel generates a new URL.

```sh
cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:8917
```

For an isolated rehearsal, run `python3 study/online/server.py --preview --port 8919`. It uses a fresh temporary database with a visible test banner. The latest seeded recording for each task is loaded at server startup. Keep those recordings consistent across enrollment. Use the same browser and URL to resume.

## Assignment and data

At consent a SQLite transaction picks uniformly among the least assigned groups. Groups balance enrollment, including people who later leave. A1 is expenses/code then wiki/workflow. A2 reverses A1. B1 is wiki/code then expenses/workflow. B2 reverses B1.

Version 2 uses the app’s Steps, Diff, Test output and Instruction versions panels for the comparison condition. The VCM condition opens the 3D tree and offers Run summary, Module map and the 3D tree first. Selecting a module opens its evidence. Both conditions offer the same example and test commands. The untimed practice page illustrates all three views using a separate photo timeline recording.

Version 3 shows the example input and the observed output alongside the user prompt and unexpected behavior, both before and during each timed task.

In version 4, the comparison task opens on the full source diff, organized by file. Its other tab, Commands and tests, runs the reported example and the project tests. Both study recordings were produced by the modular agent script. Only the VCM condition exposes that task’s planning records and module-level steps. The comparison task’s feedback lists the same two tabs participants could use.

Version 5 adds line numbers to the practice file, source diffs, and code and command output shown during the tasks. Unified diffs display the original and updated file positions. The VCM guide describes the three workflow views. From a map or tree node, participants can return directly to the view they opened. Run summary is available in the workspace navigation. The module evidence tabs are Steps, Diff, and Test output.

Version 6 asks how VCM could help participants understand the agent’s work in the optional improvement question.

In version 7, the five-minute limit applies to investigating the task. At the deadline the workspace closes and an untimed form opens with the participant’s draft. Participants submit their diagnosis or indicate that they could not identify the cause before moving to the task feedback. The final feedback form shows the same three example views used in practice next to the corresponding ratings.

The consent event records the questionnaire version. Before an in-place upgrade, keep the outgoing `index.html` and `views.html` under `dist/legacy-v<version>/` and retain their hashed assets. Formal participants continue with the version they started. Preview sessions always show the current interface. The final feedback export stores improvement suggestions under `comment` and other possible uses under `applications`.

The start acknowledgment sets a 300-second server deadline. If a client opens the materials and disconnects before acknowledging, the clock starts after ten seconds. Reloads and retries preserve that deadline. The study stores autosaved drafts, explicit saves, final submissions, timeouts, technical failures, views opened, both post-task questionnaires and final feedback. For work recorded during investigation, use `save`, `finish` and the draft captured at `timeout`. In version 7, `post_draft` and `post_diagnosis` record writing after the workspace closes. The latter contains the participant’s submitted answer and whether they selected the unresolved option. Its timestamp includes writing time. Delayed requests from the timed workspace are recorded separately as `late_*` events.

Responses persist in `runs/survey-service/responses.sqlite3` on the host. The team controls retention. The study stores no names or email addresses and asks participants to contact the person who invited them. Keep the database and any exports private. To export events with UTC timestamps, assignments and elapsed time:

```sh
python3 study/online/export.py > runs/survey-service/responses.jsonl
python3 -m unittest discover -s study/online -p 'test*.py'
```
