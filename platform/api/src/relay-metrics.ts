/**
 * One count in CloudWatch embedded metric format. Details are searchable log properties, not
 * dimensions. Pass error names only: never frames, headers, credentials or SDK messages.
 */
export function metric(name: 'Fault' | 'ConnectFailed' | 'SplitMoved', detail: Record<string, string> = {}) {
  const stack = process.env.REMOTE_STACK;
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{
      Namespace: 'Remarp/Relay', Dimensions: [stack ? ['Stack'] : []], Metrics: [{ Name: name, Unit: 'Count' }],
    }] },
    ...(stack ? { Stack: stack } : {}), ...detail, [name]: 1,
  }));
}

export const errorName = (error: unknown) => error instanceof Error ? error.name : 'unknown';
