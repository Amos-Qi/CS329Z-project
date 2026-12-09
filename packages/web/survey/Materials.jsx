import { useState } from "react";
import Markdown from "react-markdown";
import { NumberedCode, surveyMarkdownComponents } from "./NumberedCode.tsx";
import "./materials.css";

function ProjectNotes({ text }) {
	return (
		<article className="project-notes">
			<Markdown skipHtml components={surveyMarkdownComponents}>
				{text}
			</Markdown>
		</article>
	);
}

function Table({ title, columns, rows }) {
	return (
		<table className="data-table">
			<caption>{title}</caption>
			<thead>
				<tr>
					{columns.map((c) => (
						<th scope="col" key={c}>
							{c}
						</th>
					))}
				</tr>
			</thead>
			<tbody>
				{rows.map((row, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: these rows are from immutable study fixtures.
					<tr key={i}>
						{row.map((cell, j) => (
							<td key={columns[j]}>{cell}</td>
						))}
					</tr>
				))}
			</tbody>
		</table>
	);
}
const dollars = (cents) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

function DataFile({ name, text }) {
	if (!name.endsWith(".json")) return <ProjectNotes text={text} />;
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return <NumberedCode text={text} label={name} />;
	}
	let body;
	if (Array.isArray(data?.settlements))
		body = (
			<>
				<Table
					title="Payments requested by the app"
					columns={["From", "To", "Amount"]}
					rows={data.settlements.map((x) => [x.from, x.to, dollars(x.amount_cents)])}
				/>
				{data.balances_cents && (
					<Table
						title="Balances"
						columns={["Person", "Net balance"]}
						rows={Object.entries(data.balances_cents).map(([person, amount]) => [person, dollars(amount)])}
					/>
				)}
			</>
		);
	if (!body) return <NumberedCode text={text} label={name} />;
	return (
		<>
			{body}
			<details className="raw-output">
				<summary>View original JSON</summary>
				<NumberedCode text={text} label={name} />
			</details>
		</>
	);
}

function RunResult({ result, task }) {
	if (result.action === "test") {
		const summary = result.output.trim().split("\n").at(-1);
		return (
			<>
				<h3>Test results</h3>
				<p>{summary}</p>
				<details className="raw-output">
					<summary>Command output</summary>
					<NumberedCode text={result.output} label="Command output" />
				</details>
			</>
		);
	}
	if (task === "trip-expenses") {
		const start = result.output.indexOf("\n");
		return (
			<>
				<DataFile name="result.json" text={result.output.slice(start + 1)} />
				<details className="raw-output">
					<summary>Command</summary>
					<NumberedCode text={result.output.slice(0, start)} label="Command" />
				</details>
			</>
		);
	}
	const sections = result.output.match(
		/^([^\n]+)\n\nFirst run\n([\s\S]*?)\nEdited source before second run\n([\s\S]*?)\nSecond run\n([\s\S]*)$/,
	);
	if (!sections) return <NumberedCode text={result.output} label="Command output" />;
	return (
		<>
			<div className="run-stages">
				{["First wiki", "Edited source note", "Regenerated wiki"].map((title, i) => (
					<section key={title}>
						<h3>{title}</h3>
						<ProjectNotes text={sections[i + 2]} />
					</section>
				))}
			</div>
			<details className="raw-output">
				<summary>Command</summary>
				<NumberedCode text={sections[1]} label="Command" />
			</details>
		</>
	);
}

export function RunChecks({ task, run, notify }) {
	const [result, setResult] = useState(null),
		[working, setWorking] = useState("");
	async function execute(action) {
		setWorking(action);
		try {
			const value = await run(action);
			setResult({ action, output: value.output });
		} catch (e) {
			notify(e.message);
		} finally {
			setWorking("");
		}
	}
	return (
		<div className="run-checks">
			<div className="actions">
				<button type="button" className="secondary" disabled={!!working} onClick={() => execute("reproduce")}>
					Run the reported example
				</button>
				<button type="button" className="secondary" disabled={!!working} onClick={() => execute("test")}>
					Run the project tests
				</button>
			</div>
			<p role="status">{working ? "Running…" : result ? "Run complete." : ""}</p>
			{result && <RunResult result={result} task={task} />}
		</div>
	);
}
