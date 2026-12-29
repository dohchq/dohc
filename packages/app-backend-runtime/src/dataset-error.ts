export class JournalError extends Error {
  constructor(
    readonly code: "conflict" | "invalid" | "inactive" | "corrupt",
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
  }
}

export class DatasetHostError extends Error {
  constructor(
    readonly code: "not_authorized" | "conflict" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "DatasetHostError";
  }
}

/** The Collection's records, rules, or host changed while dohc served a call, so dohc refused it. */
export class DatasetChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatasetChangedError";
  }
}

/** A host stopped serving a Collection. Only an approved read can follow it to another host. */
export class DatasetInactiveError extends DatasetChangedError {
  constructor(readonly readOnly = false) {
    super(
      "This host stopped accepting changes to this Collection. Its owner can publish its app again to finish moving it, or finish restoring it from its recovery file.",
    );
  }
}

export class DatasetNotArchivedError extends DatasetHostError {
  constructor() {
    super(
      "conflict",
      "This Collection isn't archived. Archive it before you delete it permanently.",
    );
    this.name = "DatasetNotArchivedError";
  }
}

export class DatasetBindingPendingAttemptError extends DatasetHostError {
  constructor() {
    super(
      "conflict",
      "A response is pending in another app. Confirm it there before publishing this app.",
    );
    this.name = "DatasetBindingPendingAttemptError";
  }
}
