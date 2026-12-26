import { AutoScalingClient, DescribeAutoScalingGroupsCommand, ExecutePolicyCommand } from '@aws-sdk/client-auto-scaling';
import { DescribeTargetHealthCommand, ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { requiredEnv } from './env.js';
import { errorName } from './translation-usage.js';

/**
 * - ready: a host has room for Remarp
 * - starting: a host is on its way
 * - asleep: no host runs
 * - busy: every host is full or already has a Remarp user
 * - unavailable: TTOBAK holds the group at zero, for example during a rollout, or it is at its maximum with no
 *   host that works
 */
export type PoolState = 'ready' | 'starting' | 'asleep' | 'busy' | 'unavailable';
export type Pool = { group: string; policy: string; url: string };

/** TTOBAK's GPU hosts, or undefined while this deployment does not offer them (lib/live-whisper.ts). */
export const whisperPool = (): Pool | undefined =>
  process.env.WHISPER_GROUP
    ? { group: process.env.WHISPER_GROUP, policy: requiredEnv('WHISPER_POLICY'), url: requiredEnv('WHISPER_URL') }
    : undefined;

let scaling: AutoScalingClient | undefined;
let balancing: ElasticLoadBalancingV2Client | undefined;

/**
 * A host that is up answers its health check with 200 while it has room and with 503 when it is full. A host that
 * fails it any other way has no room and is not on its way, so another one is started beside it. Each host takes one
 * Remarp user, and nothing tells which hosts have one. So the caller's turn comes when more hosts have room than
 * users asked `ahead`: that can start a host too many, but never sends the caller again and again to a host that
 * refuses. The host itself enforces the limits.
 *
 * With `start`, one more host is started when no host has room and none is on its way.
 */
export async function poolState({ group: name, policy }: Pool, ahead: number, start: boolean): Promise<PoolState> {
  scaling ??= new AutoScalingClient({ maxAttempts: 2 });
  balancing ??= new ElasticLoadBalancingV2Client({ maxAttempts: 2 });
  const limit = { abortSignal: AbortSignal.timeout(5000) };
  const { AutoScalingGroups: [group] = [] } = await scaling.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [name] }), limit);
  const targets = group?.TargetGroupARNs ?? [];
  if (!group || targets.length !== 1) throw new Error('unexpected Whisper pool');
  const desired = group.DesiredCapacity ?? 0;
  const max = group.MaxSize ?? 0;

  let room = 0;
  let full = 0;
  let broken = 0;
  if (desired > 0) {
    const { TargetHealthDescriptions = [] } = await balancing.send(new DescribeTargetHealthCommand({ TargetGroupArn: targets[0] }), limit);
    for (const { TargetHealth: health } of TargetHealthDescriptions) {
      if (health?.State === 'healthy') room++;
      else if (health?.State === 'unhealthy') {
        // The load balancer gives the status code only in this text.
        if (health.Reason === 'Target.ResponseCodeMismatch' && health.Description?.includes('[503]')) full++;
        else broken++;
      }
    }
  }
  if (broken) console.error('whisper pool unhealthy hosts', { broken, desired });
  if (ahead < room) return 'ready';
  // Fewer or more targets than asked for, or some still in registration or draining.
  if (room + full + broken !== desired) return 'starting';
  if (max === 0) return 'unavailable';
  if (desired >= max) return room + full ? 'busy' : 'unavailable';
  if (!start) return desired > 0 ? 'busy' : 'asleep';
  try {
    // A fixed +1 step that respects the group's cooldown and maximum: requests at the same time start one host.
    await scaling.send(new ExecutePolicyCommand({ AutoScalingGroupName: name, PolicyName: policy, HonorCooldown: true }), limit);
  } catch (e) {
    if (errorName(e) !== 'ScalingActivityInProgressFault') throw e;
  }
  return 'starting';
}
