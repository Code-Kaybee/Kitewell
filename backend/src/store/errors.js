/** Store schema on disk is newer than this process knows how to run. */
export class StoreVersionError extends Error {
  constructor(found, expected) {
    super(
      `Store schema version ${found} is newer than this backend supports (${expected}). Refusing to start.`,
    );
    this.name = "StoreVersionError";
    this.found = found;
    this.expected = expected;
  }
}

/** Another process already holds the exclusive lock on this store file. */
export class StoreLockedError extends Error {
  constructor(path) {
    super(`Store file is already open by another process: ${path}`);
    this.name = "StoreLockedError";
    this.path = path;
  }
}

/** Data directory cannot be created or written. */
export class StoreIoError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "StoreIoError";
  }
}
