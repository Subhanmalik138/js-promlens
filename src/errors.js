export class PromQLError extends Error {
  constructor(message, pos = null) {
    super(pos === null ? message : `${message} at position ${pos}`);
    this.name = "PromQLError";
    this.pos = pos;
  }
}

export class IngestError extends Error {
  constructor(message, line = null) {
    super(line === null ? message : `line ${line}: ${message}`);
    this.name = "IngestError";
    this.line = line;
  }
}
