import { fileURLToPath } from 'node:url';
import { Duration, IgnoreMode, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The account's demo VPC (owner policy: no new VPC). Looked up by Name tag at synth time; a
 * lookup that finds nothing fails synthesis. Its subnets are grouped by their Name tag so the
 * selection below is exactly these two private subnets, never the untagged subnets that share
 * the NAT route table or the isolated ones.
 */
export const RELAY_VPC_NAME = 'fsi-demo-vpc';
export const RELAY_SUBNET_NAMES = [
  'FsiDemoNetworkStack/FsiDemoVpc/PrivateSubnet1',
  'FsiDemoNetworkStack/FsiDemoVpc/PrivateSubnet2',
] as const;
/** Created by CloudFront in a VPC with a VPC origin. The ALB admits only this group. */
export const VPC_ORIGIN_SERVICE_SG = 'CloudFront-VPCOrigins-Service-SG';
export const RELAY_CONTAINER_PORT = 8080;
/** The internal listener. CloudFront reaches it only through the VPC origin. */
export const RELAY_LISTENER_PORT = 80;

export type RelayServiceProps = {
  table: ITable;
  edgeSecret: ISecret;
  /** The public socket URL, pinned in the page CSP (REMOTE_WS). */
  socketUrl: string;
  /** Browser origins allowed to open a socket (REMOTE_ORIGINS). */
  allowedOrigins: string;
  /** SNS topic for ALARM and OK. Unset (the temporary test stack): the alarms only show their state. */
  alarmTopicArn?: string;
  /** DESTROY for the temporary test stack. */
  removalPolicy?: RemovalPolicy;
};

/**
 * CloudFront → VPC origin → internal ALB → one Fargate task (ARM64) in fsi-demo-vpc's private
 * subnets. Room and socket state stays in the RemoteSessions table, so a restarted task only
 * drops open sockets, which both clients reopen.
 *
 * One task: a socket lives in one process, and relaying between two tasks would need
 * task-to-task ingress (the task group admits only the ALB) or a pub/sub hop. A replacement
 * starts and becomes healthy before the old task stops, so for a moment there are two. New
 * sockets may then land on the new task while a peer is still on the old one; the old task
 * closes its sockets within seconds, and both peers meet on the new one (README).
 */
export class RelayService extends Construct {
  readonly vpc: ec2.IVpc;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly listener: elbv2.ApplicationListener;
  readonly targetGroup: elbv2.ApplicationTargetGroup;
  readonly service: ecs.FargateService;
  readonly vpcOrigin: cloudfront.VpcOrigin;
  readonly albSecurityGroup: ec2.SecurityGroup;
  readonly taskSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: RelayServiceProps) {
    super(scope, id);
    const removalPolicy = props.removalPolicy ?? RemovalPolicy.RETAIN;
    const vpc = this.vpc = ec2.Vpc.fromLookup(this, 'Vpc', { vpcName: RELAY_VPC_NAME, subnetGroupNameTag: 'Name' });
    // The CLI's first pass gets CDK's placeholder VPC (vpc-12345) and resolves the lookup before
    // the real synthesis. Never deployable: the CLI refuses to deploy with missing context.
    const pending = vpc.vpcId === 'vpc-12345';
    const subnets = pending ? vpc.privateSubnets
      // CDK stores looked-up group names with '/' replaced by '--'. An unknown name throws.
      : RELAY_SUBNET_NAMES.flatMap(name => vpc.selectSubnets({ subnetGroupName: name.replaceAll('/', '--') }).subnets);
    const zones = new Set(subnets.map(s => s.availabilityZone));
    if (!pending && (subnets.length !== 2 || zones.size !== 2)) {
      throw new Error(`${RELAY_VPC_NAME}: expected one subnet per AZ for ${RELAY_SUBNET_NAMES.join(', ')}`);
    }
    const vpcSubnets = { subnets };

    // The service-managed group exists once the VPC has a VPC origin (it does: other demos).
    const edge = ec2.SecurityGroup.fromLookupByName(this, 'VpcOriginGroup', VPC_ORIGIN_SERVICE_SG, vpc);
    const albSg = this.albSecurityGroup = new ec2.SecurityGroup(this, 'AlbGroup', {
      vpc, allowAllOutbound: false,
      description: 'Remarp relay ALB: CloudFront VPC origin only',
    });
    albSg.addIngressRule(ec2.Peer.securityGroupId(edge.securityGroupId), ec2.Port.tcp(RELAY_LISTENER_PORT),
      'CloudFront VPC origin (service-managed group)');
    const taskSg = this.taskSecurityGroup = new ec2.SecurityGroup(this, 'TaskGroup', {
      vpc, allowAllOutbound: false,
      description: 'Remarp relay task: the relay ALB only',
    });
    albSg.connections.allowTo(taskSg, ec2.Port.tcp(RELAY_CONTAINER_PORT), 'Relay ALB to task');
    // DynamoDB (gateway endpoint), Secrets Manager, ECR, Logs (interface endpoints), NAT otherwise.
    taskSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'AWS APIs over HTTPS');

    const alb = this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc, vpcSubnets, internetFacing: false, securityGroup: albSg,
      // Above the 45-second client pings and the server's 30-second WebSocket pings.
      idleTimeout: Duration.seconds(300),
      dropInvalidHeaderFields: true,
    });
    const listener = this.listener = alb.addListener('Http', {
      port: RELAY_LISTENER_PORT, protocol: elbv2.ApplicationProtocol.HTTP, open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(404),
    });

    const logGroup = new logs.LogGroup(this, 'Logs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy });
    const task = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: 256, memoryLimitMiB: 512,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    task.addContainer('Relay', {
      image: ecs.ContainerImage.fromAsset(file('..'), {
        file: 'relay/Dockerfile', platform: Platform.LINUX_ARM64, ignoreMode: IgnoreMode.DOCKER,
      }),
      portMappings: [{ containerPort: RELAY_CONTAINER_PORT, protocol: ecs.Protocol.TCP }],
      readonlyRootFilesystem: true,
      stopTimeout: Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'relay', logGroup }),
      environment: {
        AWS_REGION: Stack.of(this).region,
        REMOTE_STACK: Stack.of(this).stackName,
        PORT: String(RELAY_CONTAINER_PORT),
        REMOTE_TABLE: props.table.tableName,
        REMOTE_WS: props.socketUrl,
        REMOTE_EDGE_SECRET: props.edgeSecret.secretArn,
        REMOTE_EDGE_ENFORCE: 'true',
        REMOTE_ORIGINS: props.allowedOrigins,
      },
    });
    props.table.grantReadWriteData(task.taskRole);
    props.edgeSecret.grantRead(task.taskRole);

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const service = this.service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: task, vpcSubnets, securityGroups: [taskSg],
      assignPublicIp: false,
      desiredCount: 1, minHealthyPercent: 100, maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: Duration.seconds(30),
    });
    this.targetGroup = listener.addTargets('Relay', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/relay/', '/relay/ws'])],
      port: RELAY_CONTAINER_PORT, protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      // Open sockets outlive any drain; a short one only brings the reconnect forward.
      deregistrationDelay: Duration.seconds(5),
      healthCheck: {
        path: '/healthz', interval: Duration.seconds(5), timeout: Duration.seconds(3),
        healthyThresholdCount: 2, unhealthyThresholdCount: 3, healthyHttpCodes: '200',
      },
    });

    this.addAlarms(props.alarmTopicArn);

    // Created with the ALB, before any behavior uses it: the slow provisioning happens in the
    // `parallel` stage, and the switch only changes distribution behaviors.
    this.vpcOrigin = new cloudfront.VpcOrigin(this, 'VpcOrigin', {
      endpoint: cloudfront.VpcOriginEndpoint.applicationLoadBalancer(alb),
      httpPort: RELAY_LISTENER_PORT,
      // The ALB's own DNS name cannot carry an ACM certificate. The hop stays inside AWS.
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
    });
  }

  /** Every way the relay can be down or refuse sockets. No action without a topic. */
  private addAlarms(topicArn: string | undefined) {
    const minute = Duration.minutes(1);
    const { TreatMissingData, ComparisonOperator } = cloudwatch;
    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, evaluationPeriods: number, description: string, below = false) => {
      const made = new cloudwatch.Alarm(this, id, {
        metric, threshold, evaluationPeriods, alarmDescription: `Remarp relay: ${description}`,
        comparisonOperator: below ? ComparisonOperator.LESS_THAN_THRESHOLD : ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        // No data means no task or no target for the "below" alarms, and no failures for the others.
        treatMissingData: below ? TreatMissingData.BREACHING : TreatMissingData.NOT_BREACHING,
      });
      if (topicArn) {
        const action = new SnsAction(Topic.fromTopicArn(this, id + 'Topic', topicArn));
        made.addAlarmAction(action);
        made.addOkAction(action);
      }
    };
    const { targetGroup, service, loadBalancer } = this;
    alarm('NoHealthyTarget', targetGroup.metrics.healthyHostCount({ statistic: 'Minimum', period: minute }), 1, 2,
      'no healthy target for 2 minutes', true);
    alarm('UnhealthyTarget', targetGroup.metrics.unhealthyHostCount({ statistic: 'Maximum', period: minute }), 1, 3,
      'an unhealthy target for 3 minutes');
    // ECS sends one CPU sample a minute per running task: the count, without Container Insights.
    alarm('NoRunningTask', service.metricCpuUtilization({ statistic: 'SampleCount', period: minute }), 1, 3,
      'no running task for 3 minutes', true);
    const five = { statistic: 'Sum', period: Duration.minutes(5) };
    alarm('Target5xx', targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, five), 5, 1, '5 or more 5xx answers from the task in 5 minutes');
    alarm('Alb5xx', loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, five), 5, 1, '5 or more 5xx answers from the ALB (no target) in 5 minutes');
    const own = (metricName: string) => new cloudwatch.Metric({
      namespace: 'Remarp/Relay', metricName, dimensionsMap: { Stack: Stack.of(this).stackName }, ...five,
    });
    alarm('ConnectFailures', own('ConnectFailed'), 5, 1, '5 or more sockets refused in 5 minutes (secret unreadable or task full)');
    alarm('Faults', own('Fault'), 5, 1, '5 or more failed AWS calls in 5 minutes (table or secret); see Where and Name in the task log');
    alarm('Memory', service.metricMemoryUtilization({ statistic: 'Maximum', period: minute }), 80, 5, 'memory above 80% for 5 minutes');
  }

  /** The distribution origin for /relay/ and /relay/ws. Every request carries the edge header. */
  origin(edgeHeader: Record<string, string>): cloudfront.IOrigin {
    return origins.VpcOrigin.withVpcOrigin(this.vpcOrigin, {
      customHeaders: edgeHeader,
      // The upgrade response arrives at once; an open socket is not bound by these.
      readTimeout: Duration.seconds(60),
      keepaliveTimeout: Duration.seconds(60),
    });
  }
}
