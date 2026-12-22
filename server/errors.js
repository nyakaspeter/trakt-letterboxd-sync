/** An expected failure with a message fit to show the user. */
export class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
