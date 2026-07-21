let input = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  consume();
});

function consume() {
  while (true) {
    const headerEnd = input.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = input.subarray(0, headerEnd).toString("ascii");
    const match = /Content-Length:\s*(\d+)/iu.exec(header);
    if (!match) throw new Error("Missing Content-Length");
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (input.length < bodyStart + length) return;
    const body = input.subarray(bodyStart, bodyStart + length).toString("utf8");
    input = input.subarray(bodyStart + length);
    handle(JSON.parse(body));
  }
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(message) {
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0", id: message.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
        },
        serverInfo: { name: "ATEVA test LSP", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "textDocument/didOpen") {
    const uri = message.params.textDocument.uri;
    send({
      jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          severity: 2,
          source: "ateva-test",
          message: "test diagnostic",
        }],
      },
    });
    return;
  }
  if (message.method === "textDocument/didChange") {
    const uri = message.params.textDocument.uri;
    send({
      jsonrpc: "2.0", method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
          severity: 2,
          source: "ateva-test",
          message: "updated diagnostic",
        }],
      },
    });
    return;
  }  if (message.method === "textDocument/definition") {
    send({
      jsonrpc: "2.0", id: message.id,
      result: {
        uri: message.params.textDocument.uri,
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
      },
    });
    return;
  }
  if (message.method === "textDocument/references") {
    send({ jsonrpc: "2.0", id: message.id, result: [] });
    return;
  }
  if (message.method === "textDocument/hover") {
    send({ jsonrpc: "2.0", id: message.id, result: { contents: { kind: "plaintext", value: "fake type" } } });
    return;
  }
  if (message.method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }
  if (message.method === "exit") {
    process.exit(0);
  }
  if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}