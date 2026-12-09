import { type CSSProperties, isValidElement, type ReactNode } from "react";
import type { Components } from "react-markdown";
import type { CodeLine, LineKind } from "../src/model/format.ts";
import { type CodeBlockProps, CodePresentation } from "../src/ui/primitives.tsx";
import "./numbered-code.css";

type Row = { kind: LineKind; text: string; oldLine?: number; line?: number };

function physicalLines(value: string) {
	return value.replace(/(?:\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/);
}

function numberRows(lines: readonly CodeLine[], diff: boolean): Row[] {
	const rows: Row[] = [];
	let oldLine = 0;
	let line = 0;
	let oldEnd = 0;
	let end = 0;
	for (const [kind, value] of lines) {
		// The panel sometimes stores a multiline shell command as one output tuple.
		for (const text of physicalLines(value)) {
			const row: Row = { kind, text };
			if (!diff) {
				row.line = rows.length + 1;
			} else {
				const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
				if (hunk) {
					oldLine = Number(hunk[1]);
					line = Number(hunk[3]);
					oldEnd = oldLine + Number(hunk[2] ?? 1);
					end = line + Number(hunk[4] ?? 1);
				} else {
					if ((kind === "d" || kind === "c") && oldLine < oldEnd) row.oldLine = oldLine++;
					if ((kind === "a" || kind === "c") && line < end) row.line = line++;
				}
			}
			rows.push(row);
		}
	}
	return rows;
}

function NumberedBlock({ lines, label = "Code", diff = false }: CodeBlockProps) {
	const rows = numberRows(lines, diff);
	const largest = rows.reduce((max, row) => Math.max(max, row.line ?? 0, row.oldLine ?? 0), 0);
	return (
		<section
			className="code numbered-code"
			aria-label={label}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: allows keyboard access to overflowing code.
			tabIndex={0}
			data-diff={diff || undefined}
			style={{ "--gutter-digits": `${String(largest).length}ch` } as CSSProperties}
		>
			{rows.map(({ kind, text, oldLine, line }, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: displayed lines are immutable within this block.
				<div key={index} className={kind}>
					{diff && (
						<span
							className="line-gutter"
							data-number={oldLine}
							title={oldLine === undefined ? undefined : `Original line ${oldLine}`}
						/>
					)}
					<span
						className="line-gutter"
						data-number={line}
						title={line === undefined ? undefined : `${diff ? "Updated line" : "Line"} ${line}`}
					/>
					<span className="line-text">{text}</span>
				</div>
			))}
		</section>
	);
}

/** A plain source snippet, command or output; a final newline ends the last physical line. */
export function NumberedCode({ text, label = "Code" }: { text: string; label?: string }) {
	const lines: CodeLine[] = text ? [["c", text]] : [];
	return <NumberedBlock lines={lines} label={label} />;
}

export const surveyMarkdownComponents: Components = {
	pre({ children }) {
		if (
			isValidElement<{ children?: ReactNode }>(children) &&
			children.type === "code" &&
			typeof children.props.children === "string"
		) {
			return <NumberedCode text={children.props.children} />;
		}
		return <pre>{children}</pre>;
	},
};

const surveyCode = { Block: NumberedBlock, markdown: surveyMarkdownComponents };
export function SurveyCodeProvider({ children }: { children: ReactNode }) {
	return <CodePresentation.Provider value={surveyCode}>{children}</CodePresentation.Provider>;
}
