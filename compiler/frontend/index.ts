import ts from "typescript";
import fs from "fs";
import { IRBuilder, Stmt } from "../ir";
import path from "path";
import { Assembler } from "../backend/assembler";
import { CompileContext } from "./compile/compileContext";
import { registerPhase } from "./registerphase";
import { bindPhase } from "./bindPhase";
import { $info } from "../logger";
import { ClassCompiler } from "./compile/classCompiler";
import { ExprCompiler } from "./compile/exprCompiler";
import { FunctionCompiler } from "./compile/functionCompiler";
import { ModuleCompiler } from "./compile/moduleCompiler";
import { StmtCompiler } from "./compile/stmtCompiler";

export const MAIN_LABEL = "__TOPLEVELCODE__";

const outputDir = "./output";

export class Codegen {
	private irBuilder = new IRBuilder();
	private ctx!: CompileContext;
	constructor(private readonly program: ts.Program) {}

	public compile() {
		const sources = this.program.getSourceFiles().filter((f) => !f.isDeclarationFile);

		// register
		const register = new registerPhase(this.irBuilder);
		for (const src of sources) {
			$info(`Registering ${src.fileName}`);
			register.register(src.statements);
		}

		// bind
		const bind = new bindPhase(register.namespaceRegistry);
		bind.bind();

		this.ctx = new CompileContext(this.program, register.namespaceRegistry, this.irBuilder);
		this.ctx.exprCompiler = new ExprCompiler(this.ctx);
		this.ctx.stmtCompiler = new StmtCompiler(this.ctx);
		this.ctx.funcCompiler = new FunctionCompiler(this.ctx);
		this.ctx.classCompiler = new ClassCompiler(this.ctx);
		this.ctx.moduleCompiler = new ModuleCompiler(this.ctx);

		// compile
		for (const src of sources) {
			this.compileSourceFile(src);
		}

		// initalize output
		if (fs.existsSync(outputDir)) {
			fs.rmSync(outputDir, { recursive: true, force: false });
		}
		fs.mkdirSync(outputDir, { recursive: true });

		const asm = this.irBuilder.lower();
		const asmFile = path.resolve(`${outputDir}/pgrm.swasm`);
		fs.writeFileSync(asmFile, asm);

		const bytecode = new Assembler().assemble(asm);

		const binFile = path.resolve(`${outputDir}/pgrm.bin`);
		const binary = this.toBinary(bytecode);
		fs.writeFileSync(binFile, binary);

		$info(`Generated Binary with the size of ${bytecode.length} bytes`);
	}

	private toBinary(bytecode: number[]): Buffer {
		const MAGIC = 0xaa55; // tribute to BIOS magic
		const VERSION = 1;

		const header = Buffer.alloc(6);
		header.writeUint16LE(MAGIC, 0);
		header.writeUint32LE(VERSION, 2);

		const body = Buffer.alloc(bytecode.length * 4);
		bytecode.forEach((val, i) => {
			body.writeFloatLE(val, i * 4);
		});

		return Buffer.concat([header, body]);
	}

	private compileSourceFile(src: ts.SourceFile) {
		$info(`Compiling ${src.fileName}`);

		for (const stmt of src.statements) {
			if (ts.isFunctionDeclaration(stmt)) this.ctx.funcCompiler.compile(stmt);
			else if (ts.isClassDeclaration(stmt)) this.ctx.classCompiler.compile(stmt);
			else if (ts.isModuleDeclaration(stmt)) this.ctx.moduleCompiler.compile(stmt);
		}

		this.compileToplevel(src.statements);
	}

	private compileToplevel(statements: ts.NodeArray<ts.Statement>) {
		const topLevel = [...statements].filter(
			(stmt) =>
				!ts.isFunctionDeclaration(stmt) &&
				!ts.isClassDeclaration(stmt) &&
				!ts.isModuleDeclaration(stmt) &&
				!ts.isImportDeclaration(stmt) &&
				!ts.isExportDeclaration(stmt) &&
				!ts.isTypeAliasDeclaration(stmt) &&
				!ts.isInterfaceDeclaration(stmt) &&
				!ts.isExportAssignment(stmt),
		);

		if (topLevel.length === 0) return;
		let func = this.irBuilder.functions.find((f) => f.label === MAIN_LABEL);
		if (!func) {
			func = {
				name: MAIN_LABEL,
				label: MAIN_LABEL,
				params: [],
				returns: [],
				body: [],
				returnedType: false,
			};
			this.irBuilder.addFunction(func);
		}

		this.ctx.currFunc = func;
		this.ctx.resetLocals();
		this.ctx.beginScope();

		for (const stmt of topLevel) {
			if (ts.isVariableStatement(stmt)) {
				func.body.push(this.handleToplevelVariable(stmt));
				continue;
			}
			func.body.push(...this.ctx.stmtCompiler.compile(stmt));
		}

		this.ctx.endScope();
		this.ctx.currFunc = null;
	}

	private handleToplevelVariable(stmt: ts.VariableStatement): Stmt {
		for (const decl of stmt.declarationList.declarations) {
			const name = (decl.name as ts.Identifier).text;
			const global = this.ctx.getCurrentNS().globals.get(name);
			if (global && decl.initializer) {
				return {
					type: "global_assign",
					ref: global,
					value: this.ctx.exprCompiler.compile(decl.initializer),
				};
			}
			throw Error(`Toplevel variable '${name}' doesn't have an initializer!`);
		}
		throw Error(`Variable statement has no declarations`);
	}
}
