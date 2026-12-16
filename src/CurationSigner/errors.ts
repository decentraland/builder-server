/** The approval must not happen, and trying again would end the same. */
export class ApprovalRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApprovalRefusedError'
  }
}

/** The Builder has no such approval: there is nobody to report to. */
export class ApprovalGoneError extends Error {
  constructor() {
    super('The approval does not exist')
    this.name = 'ApprovalGoneError'
  }
}
