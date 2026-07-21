import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CancellationTokenSource,
  createProtocolConnection,
  DefinitionRequest,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  ExitNotification,
  HoverRequest,
  InitializedNotification,
  InitializeRequest,
  PublishDiagnosticsNotification,
  ReferencesRequest,
  ShutdownRequest,
  type Diagnostic,
  type Logger,
  type Position,
  type ProtocolConnection,
} from "vscode-languageserver-protocol/node";

import { BRAND } from "../brand.js";
import type { LspOperation, LspServerDefinition } from "./types.js";

const NOOP_LOGGER: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  log: () => undefined,
};

export interface LspClientOptions {
  cwd: string;
  definition: LspServerDefinition;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class LspClient {
  readonly #cwd: string;
  readonly #definition: LspServerDefinition;
  readonly #env: NodeJS.ProcessEnv;
  readonly #startupTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #diagnostics = new Map<string, readonly Diagnostic[]>();
  readonly #diagnosticWaiters = new Map<string, Set<(items: readonly Diagnostic[]) => void>>();
  readonly #openedDocuments = new Map<string, { version: number; text: string }>();
  #process: ChildProcessWithoutNullStreams | undefined;
  #connection: ProtocolConnection | undefined;
  #starting: Promise<void> | undefined;
  #stderr = "";
  #disposed = false;

  constructor(options: LspClientOptions) {
    this.#cwd = resolve(options.cwd);
    this.#definition = options.definition;
    this.#env = options.env ?? process.env;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
  }

  get id(): string {
    return this.#definition.id;
  }

  async query(
    operation: LspOperation,
    filePath: string,
    position: Position,
    includeDeclaration = true,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const document = await this.#openDocument(filePath, signal);
    if (operation === "diagnostics") {
      return await this.#waitForDiagnostics(document.uri, signal);
    }
    const connection = this.#requireConnection();
    if (operation === "definition") {
      return await this.#sendRequest(
        (token) => connection.sendRequest(DefinitionRequest.type, { textDocument: { uri: document.uri }, position }, token),
        signal,
      );
    }
    if (operation === "references") {
      return await this.#sendRequest(
        (token) => connection.sendRequest(
          ReferencesRequest.type,
          { textDocument: { uri: document.uri }, position, context: { includeDeclaration } },
          token,
        ),
        signal,
      );
    }
    return await this.#sendRequest(
      (token) => connection.sendRequest(HoverRequest.type, { textDocument: { uri: document.uri }, position }, token),
      signal,
    );
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const connection = this.#connection;
    const child = this.#process;
    if (!connection || !child) return;
    for (const uri of this.#openedDocuments.keys()) {
      await connection.sendNotification(DidCloseTextDocumentNotification.type, {
        textDocument: { uri },
      }).catch(() => undefined);
    }
    await withTimeout(connection.sendRequest(ShutdownRequest.type), 2_000, "LSP shutdown").catch(() => undefined);
    await connection.sendNotification(ExitNotification.type).catch(() => undefined);
    connection.dispose();
    try {
      await withTimeout(waitForProcessExit(child), 2_000, `LSP server '${this.id}' exit`);
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await withTimeout(waitForProcessExit(child), 2_000, `LSP server '${this.id}' forced exit`).catch(() => undefined);
    }
    this.#connection = undefined;
    this.#process = undefined;
  }

  async #start(): Promise<void> {
    if (this.#disposed) throw new Error(`ATEVA Agent LSP client '${this.id}' is disposed.`);
    if (this.#connection) return;
    if (this.#starting) return await this.#starting;
    this.#starting = this.#startOnce();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #startOnce(): Promise<void> {
    const child = spawn(this.#definition.command, [...this.#definition.args], {
      cwd: this.#cwd,
      env: this.#env,
      stdio: "pipe",
      windowsHide: true,
    });
    this.#process = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = `${this.#stderr}${chunk}`.slice(-16_384);
    });

    const connection = createProtocolConnection(child.stdout, child.stdin, NOOP_LOGGER);
    this.#connection = connection;
    connection.onNotification(PublishDiagnosticsNotification.type, (params) => {
      this.#diagnostics.set(params.uri, params.diagnostics);
      const waiters = this.#diagnosticWaiters.get(params.uri);
      if (!waiters) return;
      for (const resolveWaiter of waiters) resolveWaiter(params.diagnostics);
      waiters.clear();
    });
    connection.listen();

    const processFailure = new Promise<never>((_resolve, reject) => {
      child.once("error", (error) => reject(this.#startupError(error)));
      child.once("exit", (code, signal) => {
        reject(this.#startupError(new Error(`process exited (code ${String(code)}, signal ${String(signal)})`)));
      });
    });
    try {
      const initialize = connection.sendRequest(InitializeRequest.type, {
        processId: process.pid,
        clientInfo: { name: BRAND.productName, version: BRAND.version },
        rootUri: pathToFileURL(this.#cwd).href,
        workspaceFolders: [{ uri: pathToFileURL(this.#cwd).href, name: this.#cwd }],
        capabilities: {
          workspace: { workspaceFolders: true },
          textDocument: {
            synchronization: { dynamicRegistration: false },
            definition: { dynamicRegistration: false, linkSupport: true },
            references: { dynamicRegistration: false },
            hover: { dynamicRegistration: false, contentFormat: ["markdown", "plaintext"] },
            publishDiagnostics: { relatedInformation: true, versionSupport: true },
          },
        },
        ...(this.#definition.initializationOptions !== undefined
          ? { initializationOptions: this.#definition.initializationOptions }
          : {}),
      });
      await withTimeout(Promise.race([initialize, processFailure]), this.#startupTimeoutMs, `LSP server '${this.id}' initialization`);
      await connection.sendNotification(InitializedNotification.type, {});
    } catch (error) {
      connection.dispose();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      this.#connection = undefined;
      this.#process = undefined;
      throw this.#startupError(error);
    }
  }

  async #openDocument(filePath: string, signal?: AbortSignal): Promise<{ path: string; uri: string }> {
    throwIfAborted(signal);
    const absolute = resolve(this.#cwd, filePath);
    const [root, canonical] = await Promise.all([realpath(this.#cwd), realpath(absolute)]);
    const childPath = relative(root, canonical);
    if (childPath === ".." || childPath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(childPath)) {
      throw new Error(`ATEVA Agent LSP path is outside the workspace: ${filePath}`);
    }
    await this.#start();
    const uri = pathToFileURL(canonical).href;
    const text = await readFile(canonical, "utf8");
    const opened = this.#openedDocuments.get(uri);
    if (!opened) {
      this.#diagnostics.delete(uri);
      await this.#requireConnection().sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: {
          uri,
          languageId: languageIdForPath(this.#definition, canonical),
          version: 1,
          text,
        },
      });
      this.#openedDocuments.set(uri, { version: 1, text });
    } else if (opened.text !== text) {
      const version = opened.version + 1;
      this.#diagnostics.delete(uri);
      await this.#requireConnection().sendNotification(DidChangeTextDocumentNotification.type, {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      this.#openedDocuments.set(uri, { version, text });
    }
    return { path: canonical, uri };
  }

  async #sendRequest<T>(
    send: (token: CancellationTokenSource["token"]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfAborted(signal);
    const cancellation = new CancellationTokenSource();
    const onAbort = () => cancellation.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await withTimeout(send(cancellation.token), this.#requestTimeoutMs, `LSP server '${this.id}' request`);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      cancellation.dispose();
      throwIfAborted(signal);
    }
  }

  async #waitForDiagnostics(uri: string, signal?: AbortSignal): Promise<readonly Diagnostic[]> {
    const cached = this.#diagnostics.get(uri);
    if (cached) return cached;
    throwIfAborted(signal);
    let waiter: ((items: readonly Diagnostic[]) => void) | undefined;
    const published = new Promise<readonly Diagnostic[]>((resolvePublished) => {
      waiter = resolvePublished;
      const waiters = this.#diagnosticWaiters.get(uri) ?? new Set();
      waiters.add(resolvePublished);
      this.#diagnosticWaiters.set(uri, waiters);
    });
    try {
      return await withAbort(
        Promise.race([published, delay(1_500).then(() => this.#diagnostics.get(uri) ?? [])]),
        signal,
      );
    } finally {
      if (waiter) this.#diagnosticWaiters.get(uri)?.delete(waiter);
    }
  }

  #requireConnection(): ProtocolConnection {
    if (!this.#connection) throw new Error(`ATEVA Agent LSP server '${this.id}' is not running.`);
    return this.#connection;
  }

  #startupError(error: unknown): Error {
    const detail = error instanceof Error ? error.message : String(error);
    const stderr = this.#stderr.trim();
    return new Error(
      `ATEVA Agent could not start LSP server '${this.id}' (${this.#definition.command}): ${detail}` +
      (stderr ? `\n${stderr}` : "") +
      `\nInstall the language server or configure it in lsp.json.`,
    );
  }
}

function languageIdForPath(definition: LspServerDefinition, filePath: string): string {
  const normalized = filePath.toLowerCase();
  const mapping = Object.entries(definition.languageIds ?? {})
    .filter(([extension]) => normalized.endsWith(extension.toLowerCase()))
    .sort((left, right) => right[0].length - left[0].length)[0];
  return mapping?.[1] ?? definition.languageId;
}
function waitForProcessExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    const done = () => {
      child.removeListener("exit", done);
      child.removeListener("error", done);
      resolveExit();
    };
    child.once("exit", done);
    child.once("error", done);
  });
}
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms.`)), milliseconds);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  throwIfAborted(signal);
  let listener: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(signal.reason ?? new Error("ATEVA Agent LSP request was cancelled."));
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("ATEVA Agent LSP request was cancelled.");
}