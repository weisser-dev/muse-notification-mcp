export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
