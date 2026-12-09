import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import wikiCase from "../../../tasks/memory-wiki-updates/study/participant.json";
import expensesCase from "../../../tasks/trip-expenses/study/participant.json";
import { surveyEvidenceTabs } from "../src/ui/evidence-tabs.ts";
import mapPicture from "./examples/module-map.jpg";
import summaryPicture from "./examples/run-summary.jpg";
import treePicture from "./examples/workflow-tree.jpg";
import { RunChecks } from "./Materials.jsx";
import { NumberedCode } from "./NumberedCode.tsx";
import "./survey.css";

const tasks = {
	"trip-expenses": {
		title: "Trip expenses",
		prompt: expensesCase.prompt,
		input: "Ada, Ben, and Chen are on the trip. Only Ada and Ben attended dinner. Ada paid the $90 bill.",
		output: "Ben owes Ada $30.\nChen owes Ada $30.",
		problem: "Only Ada and Ben should split the bill. Ben should owe Ada $45, and Chen should owe nothing.",
		question: "What code causes Chen to be charged $30?",
	},
	"memory-wiki-updates": {
		title: "Memory wiki",
		prompt: wikiCase.prompt,
		input:
			"In career.txt, the user changed the year from 2020 to 2021 and ran the app again.\n“2021: I started working at Northstar Labs.”",
		output: "The regenerated wiki.md still says\n“2020: I started working at Northstar Labs. [source: career.txt]”",
		problem: "The wiki should use the corrected year, 2021. It still shows 2020.",
		question: "What code causes the wiki to keep showing 2020?",
	},
};
const commands = "Commands and tests";
const controlTabs = ["Diff", commands];
const frameViews = { Diff: "diff", "Run summary": "summary", "Module map": "map", "3D workflow tree": "tree" };
const visual = ["Run summary", "Module map", "3D workflow tree"];
const visualTabs = [...visual, commands];
const visualMaterials = [...visual, ...surveyEvidenceTabs.map((tab) => tab.lbl), commands];
const initialView = (hasWorkflow) => (hasWorkflow ? "3D workflow tree" : "Diff");
const frequency = ["Never", "Less than monthly", "Monthly", "Weekly", "Daily or almost daily"];
const scale = ["1", "2", "3", "4", "5"];
const caption = (v) => (v ? "VCM workspace" : "Diff and commands");

async function request(path, payload) {
	const options = payload
		? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
		: {};
	const r = await fetch(path, { ...options, cache: "no-store" });
	if (!r.ok) {
		const info = await r.json().catch(() => ({}));
		throw Error(info.error || "Connection lost. Try again.");
	}
	return r.json();
}

function Button({ children, secondary = false, ...props }) {
	return (
		<button type="button" className={secondary ? "secondary" : "primary"} {...props}>
			{children}
		</button>
	);
}
function Pick({ label, name, options, required = true }) {
	return (
		<label className="field">
			{label}
			<select name={name} required={required} defaultValue="">
				<option value="" disabled>
					Choose one
				</option>
				{options.map((o) => {
					const [value, label] = Array.isArray(o) ? o : [o, o];
					return (
						<option key={value} value={value}>
							{label}
						</option>
					);
				})}
			</select>
		</label>
	);
}
function CheckList({ label, options, selected, setSelected, exclusive = [], labelFor = (x) => x }) {
	return (
		<fieldset>
			<legend>{label}</legend>
			{options.map((o) => (
				<label className="check" key={o}>
					<input
						type="checkbox"
						checked={selected.includes(o)}
						onChange={(e) =>
							setSelected(
								e.target.checked
									? exclusive.includes(o)
										? [o]
										: [...selected.filter((x) => !exclusive.includes(x)), o]
									: selected.filter((x) => x !== o),
							)
						}
					/>
					{labelFor(o)}
				</label>
			))}
		</fieldset>
	);
}
function collect(e) {
	e.preventDefault();
	return Object.fromEntries(new FormData(e.currentTarget));
}
function Welcome({ send, decline, busy }) {
	return (
		<>
			<h1>Debug a coding agent’s work</h1>
			<p className="intro">
				We built a coding agent that breaks a user’s request into modules, plans each module, and writes the code.
			</p>
			<p>
				In each of two study scenarios, a user gives the agent a prompt. The resulting Python app behaves unexpectedly.
				Find the code responsible and explain what went wrong.
			</p>
			<p>
				In both tasks, you can inspect the code changes, rerun the example, and run tests. In one task you can also
				explore the agent’s plan with VCM, our visualization tool. At the end, tell us how the two experiences compare.
			</p>
			<div className="facts">
				<span>15–18 minutes</span>
				<span>2 tasks</span>
				<span>Laptop or desktop</span>
			</div>
			<h2>Taking part</h2>
			<p>
				Work on your own. Keep AI assistants off. You can inspect the work and rerun the example. You do not need to fix
				the code.
			</p>
			<p>
				We save your answers, drafts, times, and views opened under a random ID. Please leave out your name. Only the
				study team reviews your answers. You can leave at any time. Answers already saved are kept for study analysis.
			</p>
			<p>Questions? Contact the person who shared this link.</p>
			<div className="actions">
				<Button disabled={busy} onClick={() => send("consent", { version: 7 })}>
					I agree · Start study
				</Button>
				<Button secondary onClick={decline}>
					Decline
				</Button>
			</div>
		</>
	);
}
function Background({ send, busy }) {
	return (
		<>
			<h1>Before you begin</h1>
			<form onSubmit={(e) => send("background", collect(e))}>
				<Pick
					label="How comfortable are you reading Python?"
					name="python"
					options={scale.map((v, i) => [v, ["1 · Not at all comfortable", "2", "3", "4", "5 · Very comfortable"][i]])}
				/>
				<Pick label="How often do you debug code?" name="debug" options={frequency.map((x, i) => [String(i + 1), x])} />
				<Pick
					label="How often do you use AI coding tools?"
					name="ai"
					options={frequency.map((x, i) => [String(i + 1), x])}
				/>
				<button type="submit" className="primary" disabled={busy}>
					Continue to practice
				</button>
			</form>
		</>
	);
}
const illustrations = [
	{
		name: "Run summary",
		image: summaryPicture,
		caption: "See which modules finished and which had passing tests.",
		alt: "Photo timeline run summary listing completed modules, test status, and changed files.",
	},
	{
		name: "Module map",
		image: mapPicture,
		caption: "Follow the arrows to see how the modules connect.",
		alt: "Module map with arrows from finding photos to grouping them and rendering a timeline.",
	},
	{
		name: "3D workflow tree",
		image: treePicture,
		caption: "See how goals break into smaller tasks. Select a node to open its details.",
		alt: "Three levels of goals with the capture-time module selected under its parent goal.",
	},
];

function WorkflowExamples({ ratings = false }) {
	const [shown, setShown] = useState(illustrations[0]);
	const dialog = useRef(null);
	return (
		<section className="workflow-examples">
			<h2>{ratings ? "How helpful was each workflow view?" : "Workflow example"}</h2>
			{ratings ? (
				<>
					<p>These pictures are from practice. Select one to enlarge it.</p>
					<p>
						Rate the views you used in the tasks. 1 = not helpful · 5 = very helpful. You can also choose “Did not use”.
					</p>
				</>
			) : (
				<p>
					VCM is our tool for exploring how the agent planned and built a program. These three views show the same photo
					timeline app. Select a picture to enlarge it.
				</p>
			)}
			<div className="gallery">
				{illustrations.map((item) => (
					<figure key={item.name}>
						<button
							type="button"
							className="example-picture"
							aria-label={`Enlarge ${item.name}`}
							aria-haspopup="dialog"
							onClick={() => {
								setShown(item);
								dialog.current.showModal();
							}}
						>
							<img src={item.image} alt={item.alt} />
						</button>
						<figcaption>
							{ratings ? (
								<Pick name={item.name} label={item.name} options={[...scale, "Did not use"]} />
							) : (
								<>
									<strong>{item.name}</strong>
									{item.caption}
								</>
							)}
						</figcaption>
					</figure>
				))}
			</div>
			<dialog className="picture-dialog" ref={dialog} aria-labelledby="example-title">
				<div className="answer-heading">
					<h2 id="example-title">{shown.name}</h2>
					<Button secondary onClick={() => dialog.current.close()}>
						Close
					</Button>
				</div>
				<img src={shown.image} alt={shown.alt} />
				{!ratings && <p>{shown.caption}</p>}
			</dialog>
		</section>
	);
}
function Practice({ send, busy }) {
	const [tab, setTab] = useState("File"),
		[draft, setDraft] = useState(""),
		[saved, setSaved] = useState("");
	return (
		<>
			<h1>Try a practice diagnosis</h1>
			<p>A dashboard calls status 204 an error. All codes from 200 to 299 should count as success.</p>
			<div className="tabs">
				{["File", "Example diagnosis"].map((x) => (
					<button type="button" key={x} aria-pressed={tab === x} onClick={() => setTab(x)}>
						{x}
					</button>
				))}
			</div>
			{tab === "File" ? (
				<figure className="practice-file">
					<figcaption>dashboard.py</figcaption>
					<NumberedCode
						label="dashboard.py"
						text={'def status_label(code):\n    return "Success" if code == 200 else "Error"'}
					/>
				</figure>
			) : (
				<p className="sample">
					<strong>dashboard.py · status_label · line 2</strong>
					<br />
					The check accepts only 200. With 204 it returns “Error”.
				</p>
			)}
			<label className="field">
				Try saving a note (optional)
				<input
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					placeholder="File, function, and what it does"
				/>
			</label>
			<Button secondary disabled={!draft.trim()} onClick={() => setSaved(draft)}>
				Save practice note
			</Button>
			{saved && <p role="status">Practice note saved on this page.</p>}
			<p>
				You have five minutes to explore each task. You can save notes or submit a diagnosis early. When time is up, the
				workspace closes and you can finish writing your diagnosis without a timer.
			</p>
			<WorkflowExamples />
			<Button disabled={busy} onClick={() => send("practice")}>
				Continue to first task
			</Button>
		</>
	);
}
function VcmGuide() {
	return (
		<div className="vcm-guide">
			<p>
				VCM is our visualization tool. Use it to explore how the agent built this app and to help you find the cause of
				the bug.
			</p>
			<ul>
				<li>
					<strong>3D workflow tree</strong> · Drag to rotate. Select a node to open its details. Use the back button to
					return to the tree.
				</li>
				<li>
					<strong>Module map</strong> · Follow the arrows to see how modules connect. Select a module to inspect it.
				</li>
				<li>
					<strong>Run summary</strong> · Check which modules had passing tests. Select a module to open its evidence.
				</li>
			</ul>
		</div>
	);
}

function TaskStory({ task }) {
	return (
		<dl className="task-story">
			<div>
				<dt>User prompt</dt>
				<dd>“{task.prompt}”</dd>
			</div>
			<div>
				<dt>Example input</dt>
				<dd>{task.input}</dd>
			</div>
			<div>
				<dt>Actual output</dt>
				<dd>{task.output}</dd>
			</div>
			<div>
				<dt>Unexpected behavior</dt>
				<dd>{task.problem}</dd>
			</div>
		</dl>
	);
}

function Brief({ s, send, busy }) {
	const t = tasks[s.task];
	return (
		<>
			<p className="overline">Task {s.index + 1} of 2</p>
			<h1>{t.title}</h1>
			<TaskStory task={t} />
			<p>
				Find the file and the function, line, or section that caused this result. You have five minutes to investigate.
				When the workspace closes, you can finish your explanation at your own pace.
			</p>
			{s.visual && (
				<section aria-label="VCM guide">
					<details className="vcm-help">
						<summary>How to use VCM</summary>
						<VcmGuide />
					</details>
					<p>
						VCM (Visible and Controllable Modules) is our visualization tool. You can use it to explore the agent’s work
						while you debug this task.
					</p>
				</section>
			)}
			<Button disabled={busy} onClick={() => send("open", { index: s.index })}>
				Start investigation · 5 minutes
			</Button>
		</>
	);
}

function Explorer({ s, onView, notify, frame, reload }) {
	const [tab, setTab] = useState(initialView(s.visual));
	const tabs = s.visual ? visualTabs : controlTabs;
	return (
		<section className="explorer">
			<h2>Workspace</h2>
			<div className="tabs">
				{tabs.map((x) => (
					<button
						type="button"
						key={x}
						aria-pressed={x === tab}
						aria-disabled={s.stage === "loading"}
						onClick={() => {
							if (s.stage === "active" && tab !== x) {
								setTab(x);
								onView(x);
							}
						}}
					>
						{x}
					</button>
				))}
			</div>
			{s.visual && (
				<details className="vcm-help">
					<summary>How to use VCM · our visualization tool</summary>
					<VcmGuide />
				</details>
			)}
			<div hidden={tab !== commands}>
				<RunChecks
					task={s.task}
					run={(action) => request("/api/command", { action, index: s.index })}
					notify={notify}
				/>
			</div>
			{frameViews[tab] && <iframe key={reload} ref={frame} title={tab} src={`/views.html?view=${frameViews[tab]}`} />}
		</section>
	);
}

function timedDraftKey(s) {
	return `debug-study-draft-${s.task}-${s.started ?? s.readyBy}`;
}

function readDraft(key) {
	try {
		return JSON.parse(sessionStorage.getItem(key));
	} catch {
		return null;
	}
}

function storeDraft(key, draft) {
	try {
		if (draft === null) sessionStorage.removeItem(key);
		else sessionStorage.setItem(key, JSON.stringify(draft));
	} catch {
		// The in-memory answer is still available when browser storage is disabled.
	}
}

function DiagnosisFields({ visual, draft, edit, required = false, disabled = false }) {
	return [
		["location", "File and function, line, or section"],
		["explanation", "How does it cause the result?"],
		...(visual ? [["module", "Module, if known (optional)"]] : []),
	].map(([key, label]) => (
		<label className="field" key={key}>
			{label}
			<textarea
				required={required && key !== "module"}
				disabled={disabled}
				maxLength={2500}
				rows={key === "explanation" ? 2 : 1}
				value={draft[key] || ""}
				onChange={(e) => edit(key, e.target.value)}
			/>
		</label>
	));
}

function Investigation({ s, send, notify, onExpire, busy }) {
	const [loaded, setLoaded] = useState(false),
		[loadError, setLoadError] = useState(""),
		[reload, setReload] = useState(0),
		[problem, setProblem] = useState(false),
		[issue, setIssue] = useState("");
	const [draft, setDraft] = useState(s.draft || {}),
		[message, setMessage] = useState(""),
		[left, setLeft] = useState(300);
	const latest = useRef(draft),
		changed = useRef(false),
		expired = useRef(false),
		endTime = useRef(Infinity),
		frame = useRef(null),
		initialized = useRef(false),
		answerDialog = useRef(null);
	const pendingKey = timedDraftKey(s);
	const payload = useCallback((answer = latest.current) => ({ ...answer, index: s.index }), [s.index]);
	useEffect(() => {
		const receive = async (event) => {
			if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
			if (event.data === "study-view-error") {
				setLoadError("Could not load this view.");
				return;
			}
			if (event.data !== "study-view-ready") return;
			setLoadError("");
			setLoaded(true);
			if (initialized.current) return;
			initialized.current = true;
			if (s.stage === "loading" && !(await send("ready", { index: s.index }))) {
				initialized.current = false;
				setLoadError("Could not start the task.");
				return;
			}
			await send("view", { index: s.index, view: initialView(s.visual) }, true);
		};
		window.addEventListener("message", receive);
		return () => window.removeEventListener("message", receive);
	}, [s.index, s.visual, s.stage, send]);
	useEffect(() => {
		if (s.stage !== "active") return;
		const local = readDraft(pendingKey);
		if (local) {
			latest.current = local;
			setDraft(local);
			changed.current = true;
		}
		const flush = () => {
			if (!changed.current) return;
			changed.current = false;
			const snapshot = latest.current;
			send("draft", payload(snapshot), true).then((ok) => {
				if (!ok) changed.current = true;
				else if (ok.stage === "active" && latest.current === snapshot) storeDraft(pendingKey, null);
			});
		};
		const interval = setInterval(flush, 650);
		const onHide = () => {
			if (document.visibilityState === "hidden") flush();
		};
		document.addEventListener("visibilitychange", onHide);
		return () => {
			clearInterval(interval);
			document.removeEventListener("visibilitychange", onHide);
		};
	}, [s.stage, pendingKey, send, payload]);
	useEffect(() => {
		// A loading task also has a server deadline if its ready acknowledgment never arrives.
		const deadline = s.deadline ?? s.readyBy + 300_000;
		endTime.current = Math.min(endTime.current, Date.now() + Math.max(0, deadline - s.now));
		const tick = () => {
			const n = Math.max(0, Math.ceil((endTime.current - Date.now()) / 1000));
			setLeft(n);
			if (n === 0 && !expired.current) {
				expired.current = true;
				onExpire(s.index, latest.current);
			}
		};
		tick();
		const interval = setInterval(tick, 180);
		document.addEventListener("visibilitychange", tick);
		window.addEventListener("pageshow", tick);
		return () => {
			clearInterval(interval);
			document.removeEventListener("visibilitychange", tick);
			window.removeEventListener("pageshow", tick);
		};
	}, [s.deadline, s.readyBy, s.index, s.now, onExpire]);
	function edit(key, value) {
		const next = { ...latest.current, [key]: value };
		latest.current = next;
		setDraft(next);
		changed.current = true;
		setMessage("");
		storeDraft(pendingKey, next);
	}
	async function finish(action) {
		changed.current = false;
		const snapshot = latest.current;
		const ok = await send(action, { ...payload(snapshot), issue });
		if (ok) {
			if (ok.stage !== "diagnosis" && latest.current === snapshot) storeDraft(pendingKey, null);
			if (action === "save") {
				answerDialog.current?.close();
				setMessage("Diagnosis saved.");
			}
		} else {
			changed.current = true;
			setMessage("Could not save. Please try again.");
		}
	}
	const t = tasks[s.task];
	const time = s.stage === "active" ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "Loading…";
	const hasAnswer = Object.values(draft).some((value) => value.trim());
	return (
		<>
			<header className="task-heading">
				<div>
					<p className="overline">Task {s.index + 1} of 2</p>
					<h1>{t.title}</h1>
				</div>
				<div className="task-tools">
					<strong role="timer" className={`clock ${left < 45 ? "low" : ""}`} aria-label="Time remaining">
						{time}
					</strong>
					{loaded && s.stage === "active" && (
						<Button aria-haspopup="dialog" onClick={() => answerDialog.current?.showModal()}>
							{hasAnswer ? "Edit diagnosis" : "Write a diagnosis"}
						</Button>
					)}
				</div>
			</header>
			<TaskStory task={t} />
			{loadError ? (
				<p role="alert">
					{loadError}{" "}
					<Button
						secondary
						onClick={() => {
							setLoadError("");
							setReload(reload + 1);
						}}
					>
						Retry materials
					</Button>
				</p>
			) : !loaded ? (
				<p>Loading materials…</p>
			) : null}
			<Explorer
				s={s}
				notify={notify}
				frame={frame}
				reload={reload}
				onView={(view) => {
					setLoadError("");
					send("view", { index: s.index, view }, true);
				}}
			/>
			{loaded && s.stage === "active" && (
				<>
					<p className="save-status" role="status">
						{message}
					</p>

					<dialog ref={answerDialog} className="answer" aria-labelledby="diagnosis-title">
						<div className="answer-heading">
							<h2 id="diagnosis-title">Your diagnosis</h2>
							<button type="button" className="link" onClick={() => answerDialog.current.close()}>
								Close
							</button>
						</div>
						<p>{t.question}</p>
						<DiagnosisFields visual={s.visual} draft={draft} edit={edit} />
						<div className="answer-actions">
							<Button disabled={busy || !left || !hasAnswer} onClick={() => finish("save")}>
								Save and keep looking
							</Button>
							<Button secondary disabled={busy || !left || !hasAnswer} onClick={() => finish("finish")}>
								Submit and finish task
							</Button>
						</div>
						<div className="answer-footer">
							<button type="button" className="link" disabled={busy || !left} onClick={() => finish("unresolved")}>
								Finish without a diagnosis
							</button>
							<span role="timer" aria-label="Time remaining">
								{time} left
							</span>
						</div>
						<p className="save-status" role="status">
							{message}
						</p>
					</dialog>
				</>
			)}
			<button type="button" className="link" onClick={() => setProblem(!problem)}>
				Report a technical problem
			</button>
			{problem && (
				<div className="sample">
					<label className="field">
						What went wrong?
						<textarea maxLength={2500} value={issue} onChange={(e) => setIssue(e.target.value)} />
					</label>
					<Button secondary disabled={!issue.trim() || busy} onClick={() => finish("issue")}>
						End task due to technical problem
					</Button>
				</div>
			)}
		</>
	);
}

function TimeoutDiagnosis({ s, timedDraft, send, refresh, busy }) {
	const timedKey = timedDraftKey(s);
	const postKey = `${timedKey}-after-timeout`;
	const [draft, setDraft] = useState(() => ({
		unresolved: false,
		...(readDraft(postKey) ?? s.postDraft ?? readDraft(timedKey) ?? timedDraft ?? s.draft),
	}));
	const [dirty, setDirty] = useState(() => !!readDraft(postKey) || (!s.postDraft && !!readDraft(timedKey)));
	const latest = useRef(draft);
	const submitting = useRef(false);
	const heading = useRef(null);
	const confirmed = s.stage === "diagnosis";
	useEffect(() => {
		heading.current?.focus();
	}, []);
	useEffect(() => {
		if (confirmed) return;
		let stopped = false;
		let timer;
		const sync = async () => {
			const next = await refresh();
			if (!stopped && (!next || next.stage === "active" || next.stage === "loading")) timer = setTimeout(sync, 2500);
		};
		void sync();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [confirmed, refresh]);
	useEffect(() => {
		if (!confirmed || !dirty) return;
		let pending = false;
		let stopped = false;
		let timer;
		const save = async () => {
			if (pending || stopped) return;
			clearTimeout(timer);
			if (submitting.current) {
				timer = setTimeout(save, 1000);
				return;
			}
			pending = true;
			const next = await send("post_draft", { ...draft, index: s.index }, true);
			pending = false;
			if (stopped || latest.current !== draft) return;
			if (next?.stage === "diagnosis") {
				setDirty(false);
				storeDraft(postKey, null);
				storeDraft(timedKey, null);
			} else if (!next) timer = setTimeout(save, 5000);
		};
		timer = setTimeout(save, 650);
		window.addEventListener("online", save);
		return () => {
			stopped = true;
			clearTimeout(timer);
			window.removeEventListener("online", save);
		};
	}, [confirmed, dirty, draft, postKey, s.index, send, timedKey]);
	function edit(key, value) {
		const next = { ...latest.current, [key]: value };
		latest.current = next;
		storeDraft(postKey, next);
		setDraft(next);
		setDirty(true);
	}
	async function submit(event) {
		event.preventDefault();
		if (submitting.current) return;
		submitting.current = true;
		const next = await send("post_diagnosis", { ...latest.current, index: s.index });
		submitting.current = false;
		if (next?.stage === "followup") {
			storeDraft(postKey, null);
			storeDraft(timedKey, null);
		}
	}
	const t = tasks[s.task];
	const complete = draft.unresolved || (draft.location?.trim() && draft.explanation?.trim());
	return (
		<>
			<p className="overline">
				Task {s.index + 1} of 2 · {t.title}
			</p>
			<h1 ref={heading} tabIndex={-1}>
				Your diagnosis
			</h1>
			<p>Your five minutes are up. Take as long as you need to write your diagnosis.</p>
			<form onSubmit={submit}>
				<p>
					<strong>{t.question}</strong>
				</p>
				<DiagnosisFields visual={s.visual} draft={draft} edit={edit} required={!draft.unresolved} disabled={busy} />
				<label className="check">
					<input
						type="checkbox"
						checked={draft.unresolved}
						disabled={busy}
						onChange={(e) => edit("unresolved", e.target.checked)}
					/>
					I couldn’t identify the cause.
				</label>
				<div className="actions">
					<button type="submit" className="primary" disabled={busy || !confirmed || !complete}>
						Submit and continue
					</button>
				</div>
				{!confirmed && <p role="status">You can write while the study reconnects.</p>}
			</form>
		</>
	);
}

function Followup({ s, send, busy }) {
	const [used, setUsed] = useState([]),
		[lead, setLead] = useState("");
	return (
		<>
			<p className="overline">Task {s.index + 1} of 2 · Untimed</p>
			<h1>{tasks[s.task].title} feedback</h1>
			<p>{s.outcome === "issue" ? "Your technical problem was recorded." : "Your task response is saved."}</p>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					send("followup", { index: s.index, used, lead });
				}}
			>
				<CheckList
					label="Which materials did you use?"
					options={[...(s.visual ? visualMaterials : controlTabs), "None"]}
					exclusive={["None"]}
					selected={used}
					setSelected={(v) => {
						setUsed(v);
						if (!v.includes(lead)) setLead("");
					}}
				/>
				<label className="field">
					What first pointed you to the suspected code?
					<select value={lead} required onChange={(e) => setLead(e.target.value)}>
						<option value="">Choose one</option>
						{[...used.filter((v) => v !== "None"), "No single material", "No likely location"].map((x) => (
							<option key={x} value={x}>
								{x}
							</option>
						))}
					</select>
				</label>
				<button type="submit" className="primary" disabled={busy || !used.length}>
					{s.index === 0 ? "Continue to second task" : "Continue to final feedback"}
				</button>
			</form>
		</>
	);
}
function Feedback({ s, send, busy }) {
	const [best, setBest] = useState([]);
	return (
		<>
			<h1>Final feedback</h1>
			<p>Think about the two tasks you just completed.</p>
			<form onSubmit={(e) => send("feedback", { ...collect(e), best })}>
				<h2>How easy was it to find the cause?</h2>
				<p>1 = very difficult · 5 = very easy</p>
				{s.order.map((x, i) => (
					<Pick
						key={x.title}
						name={`ease${i}`}
						label={`${x.title} · ${caption(x.visual)}`}
						options={[...scale, "Unable to judge"]}
					/>
				))}
				<WorkflowExamples ratings />
				<CheckList
					label="Which view helped most? Ties are fine."
					options={[...visual, "None helped", "Did not use any"]}
					exclusive={["None helped", "Did not use any"]}
					selected={best}
					setSelected={setBest}
				/>
				<label className="field">
					Why? (optional)
					<textarea name="why" maxLength={2500} rows={2} />
				</label>
				<label className="field">
					How could we improve VCM to help you understand the agent’s work? (optional)
					<textarea name="comment" maxLength={2500} rows={3} />
				</label>
				<label className="field">
					What other tasks would you use VCM for? (optional)
					<textarea name="applications" maxLength={2500} rows={2} />
				</label>
				<button type="submit" className="primary" disabled={busy || !best.length}>
					Submit feedback and finish
				</button>
			</form>
		</>
	);
}
function App() {
	const [s, setState] = useState(null),
		[error, notify] = useState(""),
		[busy, setBusy] = useState(false),
		[declined, setDeclined] = useState(false);
	const [expiredTask, setExpiredTask] = useState(null);
	const onExpire = useCallback((index, draft) => setExpiredTask({ index, draft }), []);
	const queue = useRef(Promise.resolve()),
		alive = useRef(true);
	const refresh = useCallback(() => {
		const run = async () => {
			try {
				const next = await request("/api/state");
				if (alive.current) {
					setState(next);
					notify("");
				}
				return next;
			} catch (e) {
				notify(e.message);
				return null;
			}
		};
		const work = queue.current.then(run, run);
		queue.current = work;
		return work;
	}, []);
	useEffect(() => {
		alive.current = true;
		refresh();
		return () => {
			alive.current = false;
		};
	}, [refresh]);
	const send = useCallback((action, data = {}, quiet = false) => {
		const payload = { ...data, action, requestId: crypto.randomUUID() };
		if (!quiet) {
			setBusy(true);
			notify("");
		}
		const run = async () => {
			try {
				let next;
				try {
					next = await request("/api/answer", payload);
				} catch (e) {
					if (!(e instanceof TypeError)) throw e;
					next = await request("/api/answer", payload);
				}
				if (alive.current) setState(next);
				return next;
			} catch (e) {
				notify(e.message);
				return false;
			} finally {
				if (!quiet) setBusy(false);
			}
		};
		const work = queue.current.then(run, run);
		queue.current = work;
		return work;
	}, []);
	const localTimeout = s && expiredTask?.index === s.index && ["active", "loading"].includes(s.stage);
	const stage = declined ? "left" : localTimeout ? "diagnosis" : s?.stage;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new page starts at its heading.
	useEffect(() => {
		window.scrollTo(0, 0);
	}, [stage, s?.index]);
	const active = stage === "active" || stage === "loading";
	const leave = () => {
		if (window.confirm("Leave the study? Answers already saved will be kept.")) send("leave");
	};
	return (
		<>
			<header className="mast">
				<strong>
					<span className="mark" aria-hidden="true">
						⌘
					</span>{" "}
					Debugging study
				</strong>
				{s && !["welcome", "done", "left"].includes(stage) && (
					<button type="button" className="link" disabled={busy} onClick={leave}>
						Leave study
					</button>
				)}
			</header>
			<main className={active ? "page wide" : "page"}>
				{s?.preview && <p className="overline">Practice server · Test responses only</p>}
				{error && (
					<div className="error" role="alert">
						{error}{" "}
						<button
							type="button"
							className="link"
							onClick={() => {
								notify("");
								refresh();
							}}
						>
							Reconnect
						</button>
					</div>
				)}
				{!stage && <p>Loading study…</p>}
				{stage === "welcome" && <Welcome send={send} busy={busy} decline={() => setDeclined(true)} />}
				{stage === "background" && <Background send={send} busy={busy} />}
				{stage === "practice" && <Practice send={send} busy={busy} />}
				{stage === "brief" && <Brief s={s} send={send} busy={busy} />}
				{active && <Investigation key={s.index} s={s} send={send} notify={notify} onExpire={onExpire} busy={busy} />}
				{stage === "diagnosis" && (
					<TimeoutDiagnosis
						key={s.index}
						s={s}
						timedDraft={expiredTask?.index === s.index ? expiredTask.draft : null}
						send={send}
						refresh={refresh}
						busy={busy}
					/>
				)}
				{stage === "followup" && <Followup key={s.index} s={s} send={send} busy={busy} />}
				{stage === "feedback" && <Feedback s={s} send={send} busy={busy} />}
				{stage === "done" && (
					<>
						<h1>Thank you.</h1>
						<p className="intro">Your responses have been submitted.</p>
						<p>
							Both examples contained a design mistake prepared for this study. Your feedback helps us understand how
							people find the cause of software errors.
						</p>
						<p>You can close this window.</p>
					</>
				)}
				{stage === "left" && (
					<>
						<h1>You’ve left the study.</h1>
						<p>You can close this window.</p>
					</>
				)}
			</main>
		</>
	);
}
createRoot(document.getElementById("root")).render(<App />);
