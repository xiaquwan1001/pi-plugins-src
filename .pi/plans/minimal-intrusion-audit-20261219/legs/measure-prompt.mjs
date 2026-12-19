// 预注入提示词面重算（只读）：从源码 TS AST 提取 pi.registerTool 的
// description / promptSnippet / promptGuidelines / 参数描述字符串长度，供 A1 对拍报告数字。
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import ts from "typescript";

const root = process.argv[2] || process.cwd();
process.chdir(root);

function str(n) {
	if (!n) return undefined;
	if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
	if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const a = str(n.left);
		const b = str(n.right);
		if (a !== undefined && b !== undefined) return a + b;
	}
	if (ts.isTemplateExpression(n)) {
		let s = n.head.text;
		for (const sp of n.templateSpans) s += "${}" + sp.literal.text;
		return s;
	}
	return undefined;
}

function collectStrings(n, out) {
	if (!n) return;
	if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
	ts.forEachChild(n, (c) => collectStrings(c, out));
}

const files = execSync(
	"find . -path ./node_modules -prune -o -path ./archive -prune -o -path '*/test' -prune -o -path ./.pi -prune -o -type f \\( -name '*.ts' -o -name '*.mjs' \\) -print",
	{ encoding: "utf8" },
)
	.trim()
	.split("\n")
	.filter(Boolean);

const constMap = new Map();
const parsed = [];
for (const f of files) {
	let s;
	try {
		s = fs.readFileSync(f, "utf8");
	} catch {
		continue;
	}
	const sf = ts.createSourceFile(f, s, ts.ScriptTarget.Latest, true);
	parsed.push([f, sf]);
	// 全局常量表（同名常量取第一个，当前仓库名唯一）
	for (const st of sf.statements) {
		if (!ts.isVariableStatement(st)) continue;
		for (const d of st.declarationList.declarations) {
			if (!ts.isIdentifier(d.name)) continue;
			const v = str(d.initializer);
			if (v !== undefined && !constMap.has(d.name.text)) constMap.set(d.name.text, v);
		}
	}
}

const resolveDesc = (init) => {
	if (!init) return "";
	const v = str(init);
	if (v !== undefined) return v;
	if (ts.isIdentifier(init) && constMap.has(init.text)) return constMap.get(init.text);
	return "";
};

const tools = [];
for (const [f, sf] of parsed) {
	const visit = (n) => {
		if (ts.isCallExpression(n) && n.expression.getText().endsWith("registerTool") && n.arguments.length) {
			const a = n.arguments[0];
			if (ts.isObjectLiteralExpression(a)) {
				const row = { file: f, name: "?", description: "", snippet: "", guidelines: [], exposure: "", paramStringChars: 0 };
				for (const p of a.properties) {
					if (!ts.isPropertyAssignment(p)) continue;
					const k = p.name.getText().replace(/^['"]|['"]$/g, "");
					if (k === "name") row.name = str(p.initializer) || "?";
					if (k === "description") row.description = resolveDesc(p.initializer);
					if (k === "promptSnippet") row.snippet = str(p.initializer) || "";
					if (k === "promptGuidelines" && ts.isArrayLiteralExpression(p.initializer)) {
						row.guidelines = p.initializer.elements.map((e) => str(e) || "");
					}
					if (k === "exposure") row.exposure = str(p.initializer) || "";
					if (k === "parameters") {
						const arr = [];
						collectStrings(p.initializer, arr);
						row.paramStringChars = arr.join("").length;
					}
				}
				tools.push(row);
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
}

const active = tools.filter((t) => t.exposure !== "deferred");
const totals = {
	activeTools: active.length,
	description: active.reduce((n, t) => n + t.description.length, 0),
	snippet: active.reduce((n, t) => n + t.snippet.length, 0),
	guidelines: active.reduce((n, t) => n + t.guidelines.join("\n").length, 0),
};
totals.promptFields = totals.description + totals.snippet + totals.guidelines;
totals.snippetPlusGuidelines = totals.snippet + totals.guidelines;

const out = {
	totals,
	tools: tools.map((t) => ({
		name: t.name,
		file: t.file,
		description: t.description.length,
		snippet: t.snippet.length,
		guidelines: t.guidelines.join("\n").length,
		guidelineCount: t.guidelines.length,
		exposure: t.exposure,
		paramStringChars: t.paramStringChars,
	})),
};
console.log(JSON.stringify(out, null, 2));
