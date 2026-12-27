// Keep the error type independent of the lazy-loaded GPU backend.
export class GpuFrameVerificationError extends Error {
  constructor() {
    super('GPU frame verification failed');
  }
}
