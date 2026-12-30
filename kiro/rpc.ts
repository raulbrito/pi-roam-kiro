// JSON-RPC 2.0 over a program's stdin and stdout, one JSON object per line: how ACP talks. Knows nothing of Kiro or of
// Pi Roam.

/** A running program, as its starter gives it. */
export type Program = {
	write(text: string): void;
	/** Kills it and what it started. */
	close(): void;
	/** Settles once it ended, however it did. */
	readonly ended: Promise<unknown>;
};

/** Starts the program, its output going to the two callbacks as raw bytes. */
export type StartProgram = (output: {
	readonly onStdout: (bytes: Uint8Array) => void;
	readonly onStderr: (bytes: Uint8Array) => void;
}) => Promise<Program>;

export type Json = Record<string, unknown>;

/** What the program asks and tells: a request's answer is what `request` returns, an error what it throws. */
export type Incoming = {
	notified(method: string, params: Json): void;
	request(method: string, params: Json): Promise<unknown>;
};

/** The program answered a request with an error. */
export class RpcError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

/** The program ended, or was closed, before it answered. */
export class Gone extends Error {}

const METHOD_NOT_FOUND = -32601;
const STDERR_KEPT = 4_000;

export function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class Rpc {
	readonly #program: Program;
	readonly #waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	readonly #incoming: Incoming;
	#next = 0;
	#gone = false;
	#stderr = "";

	private constructor(program: Program, incoming: Incoming) {
		this.#program = program;
		this.#incoming = incoming;
	}

	static async start(start: StartProgram, incoming: Incoming): Promise<Rpc> {
		// Output may come before `start` answers: kept until there is an Rpc to read it.
		let made: Rpc | undefined;
		let early = "";
		let earlyErr = "";
		let rest = "";
		const out = new TextDecoder();
		const err = new TextDecoder();
		const read = (text: string) => {
			const lines = (rest + text).split("\n");
			rest = lines.pop() ?? "";
			if (made !== undefined) for (const line of lines) made.#line(line);
		};
		const program = await start({
			onStdout: (bytes) => {
				const text = out.decode(bytes, { stream: true });
				if (made === undefined) early += text;
				else read(text);
			},
			onStderr: (bytes) => {
				const text = err.decode(bytes, { stream: true });
				if (made === undefined) earlyErr += text;
				else made.#stderr = (made.#stderr + text).slice(-STDERR_KEPT);
			},
		});
		const rpc = new Rpc(program, incoming);
		made = rpc;
		rpc.#stderr = earlyErr.slice(-STDERR_KEPT);
		read(early);
		const ended = () => rpc.#end();
		program.ended.then(ended, ended);
		return rpc;
	}

	get gone(): boolean {
		return this.#gone;
	}

	/** The end of what the program wrote to stderr. */
	get stderr(): string {
		return this.#stderr;
	}

	call(method: string, params: Json): Promise<unknown> {
		if (this.#gone) return Promise.reject(new Gone("The program ended."));
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			this.#waiting.set(id, { resolve, reject });
			this.#write({ id, method, params });
		});
	}

	notify(method: string, params: Json): void {
		if (!this.#gone) this.#write({ method, params });
	}

	close(): void {
		this.#program.close();
		this.#end();
	}

	#write(message: Json): void {
		this.#program.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	#end(): void {
		if (this.#gone) return;
		this.#gone = true;
		for (const { reject } of this.#waiting.values()) reject(new Gone("The program ended."));
		this.#waiting.clear();
	}

	#line(line: string): void {
		if (this.#gone || line.trim() === "") return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return; // Not a message: a stray print.
		}
		if (!isObject(message)) return;
		const { id, method } = message;
		if (typeof method === "string") {
			const params = isObject(message.params) ? message.params : {};
			if (id === undefined) this.#incoming.notified(method, params);
			else void this.#answer(id, method, params);
			return;
		}
		const waiting = typeof id === "number" ? this.#waiting.get(id) : undefined;
		if (waiting === undefined) return;
		this.#waiting.delete(id as number);
		if (isObject(message.error)) {
			const { code, message: words } = message.error;
			waiting.reject(new RpcError(typeof code === "number" ? code : 0, String(words ?? "Unknown error")));
		} else waiting.resolve(message.result);
	}

	/** Every request gets an answer: one left without would leave the program waiting for good. */
	async #answer(id: unknown, method: string, params: Json): Promise<void> {
		try {
			const result = await this.#incoming.request(method, params);
			if (!this.#gone) this.#write({ id, result });
		} catch (error) {
			const code = error instanceof RpcError ? error.code : -32603;
			const message = error instanceof Error ? error.message : String(error);
			if (!this.#gone) this.#write({ id, error: { code, message } });
		}
	}
}

export function notSupported(method: string): RpcError {
	return new RpcError(METHOD_NOT_FOUND, `Not supported: ${method}`);
}
