export interface JobRunner {
  map<P, R>(
    parts: readonly P[], job: (part: P, index: number) => Promise<R>, stop?: AbortSignal, priority?: number,
  ): Promise<R[]>;
}
