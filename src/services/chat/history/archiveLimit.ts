export class ArchiveLimitError extends Error {
  constructor() {
    super('History archive exceeds size limits')
    this.name = 'ArchiveLimitError'
  }
}
