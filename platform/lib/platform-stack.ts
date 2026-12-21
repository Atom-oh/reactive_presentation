import { addMacInstaller } from './mac-installer.js';
import { addRemote, type RelayStage } from './remote.js';
import { DEFAULT_PASSWORD_VIEW_DENY, parseDenyList } from '../api/src/password-view.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Annotations, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps, Token } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const file = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

const DEFAULT_BASE_URL = 'https://presentation.atomai.click';
const KVS_PLACEHOLDER = '__KVS_ID__';

export class PlatformStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Checked before any construct so a missing value fails fast, without bundling.
    const userPoolId = this.requiredContext('userPoolId', 'the ID of the existing Cognito user pool to import');
    const authPrefix = this.requiredContext('authDomain', "the user pool's managed login domain prefix");
    const baseUrl = this.optionalContext('baseUrl') ?? DEFAULT_BASE_URL;
    const publisherGroup = this.optionalContext('publisherGroup');
    // Accounts that must never read customer passwords: emails and/or Cognito subs, or `none`.
    const passwordViewDeny = this.optionalContext('passwordViewDeny') ?? DEFAULT_PASSWORD_VIEW_DENY;
    const deny = parseDenyList(passwordViewDeny);
    if (deny.emails.size && !deny.subs.size) {
      Annotations.of(this).addWarning(
        'passwordViewDeny lists emails but no Cognito sub: a user who changes their own email attribute leaves the list');
    }
    const certificateArn = this.optionalContext('productionCertificateArn');
    if (certificateArn && baseUrl !== DEFAULT_BASE_URL) {
      throw new Error(`productionCertificateArn requires baseUrl ${DEFAULT_BASE_URL}`);
    }
    if (certificateArn && !/^arn:aws:acm:us-east-1:\d{12}:certificate\/[a-f0-9-]+$/.test(certificateArn)) {
      throw new Error('productionCertificateArn must be a us-east-1 ACM certificate ARN');
    }
    const authDomain = `${authPrefix}.auth.${this.region}.amazoncognito.com`;

    const bucket = new s3.Bucket(this, 'Content', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const tableProps = {
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    };
    const decks = new dynamodb.Table(this, 'Decks', {
      ...tableProps,
      partitionKey: { name: 'slug', type: dynamodb.AttributeType.STRING },
    });
    const versions = new dynamodb.Table(this, 'Versions', {
      ...tableProps,
      partitionKey: { name: 'slug', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'rev', type: dynamodb.AttributeType.NUMBER },
    });

    const pool = cognito.UserPool.fromUserPoolId(this, 'Pool', userPoolId);
    const client = pool.addClient('RemarpApp', {
      userPoolClientName: 'remarp-app',
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: ['remarp://auth/callback'],
        logoutUrls: ['remarp://auth/signout'],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      readAttributes: new cognito.ClientAttributes().withStandardAttributes({ fullname: true, email: true }),
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({ fullname: true, email: true }),
    });
    // The pool's domain uses managed login v2, which needs a branding record per client.
    new cognito.CfnManagedLoginBranding(this, 'RemarpAppBranding', {
      userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    // Only immutable dashboard assets live on this origin. The content API has no write grant here.
    const webBucket = new s3.Bucket(this, 'WebAssets', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
    });
    const web = new cloudfront.Distribution(this, 'Web', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(this, 'WebSecurity', {
          securityHeadersBehavior: {
            contentTypeOptions: { override: true },
            referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
            contentSecurityPolicy: {
              contentSecurityPolicy: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; media-src data:; " +
                `frame-src 'self'; frame-ancestors ${baseUrl}; base-uri 'none'; form-action 'none'; ` +
                `connect-src 'self' ${baseUrl} https://${authDomain}`,
              override: true,
            },
          },
          customHeadersBehavior: { customHeaders: [
            { header: 'Cross-Origin-Opener-Policy', value: 'same-origin', override: true },
            { header: 'Cross-Origin-Embedder-Policy', value: 'require-corp', override: true },
            { header: 'Cross-Origin-Resource-Policy', value: 'cross-origin', override: true },
            { header: 'Cache-Control', value: 'no-store', override: true },
          ] },
        }),
      },
    });
    const webOrigin = `https://${web.distributionDomainName}`;
    const webClient = pool.addClient('WebApp', {
      userPoolClientName: 'remarp-web',
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        // Keep the previous web client URLs during the transition for already-open tabs.
        callbackUrls: [`${baseUrl}/hub/auth/`, `${webOrigin}/index.html`],
        logoutUrls: [`${baseUrl}/`, `${webOrigin}/signed-out.html`],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      readAttributes: new cognito.ClientAttributes().withStandardAttributes({ fullname: true, email: true }),
    });
    new cognito.CfnManagedLoginBranding(this, 'WebBranding', {
      userPoolId, clientId: webClient.userPoolClientId, useCognitoProvidedValues: true,
    });
    new s3deploy.BucketDeployment(this, 'WebFiles', {
      destinationBucket: webBucket,
      sources: [
        s3deploy.Source.asset(file('./dashboard')),
        s3deploy.Source.jsonData('web.json', {
          baseUrl, authDomain, clientId: webClient.userPoolClientId,
          issuer: `https://cognito-idp.${this.region}.amazonaws.com/${userPoolId}`,
        }),
      ],
    });
    new CfnOutput(this, 'DashboardUrl', { value: `${baseUrl}/hub/mine/` });
    const drafts = new dynamodb.Table(this, 'Drafts', {
      ...tableProps,
      partitionKey: { name: 'ownerSub', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'slug', type: dynamodb.AttributeType.STRING },
    });

    // Customer viewer passwords, readable by signed-in users; the KVS keeps only the gate hash.
    const customerKey = new kms.Key(this, 'CustomerPasswordKey', {
      description: 'Remarp customer viewer passwords (encryption context purpose=remarp-customer-password)',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const customerSecrets = new dynamodb.Table(this, 'CustomerSecrets', {
      ...tableProps,
      partitionKey: { name: 'customer', type: dynamodb.AttributeType.STRING },
    });

    // Seeds only at creation: CFN marks ImportSource "Updates are not supported", so editing kvs-seed.json later fails the update (no reseed, no replacement).
    const kvs = new cloudfront.KeyValueStore(this, 'Routes', {
      source: cloudfront.ImportSource.fromAsset(file('./edge/kvs-seed.json')),
    });

    const api = new NodejsFunction(this, 'Api', {
      entry: file('../api/src/handler.ts'),
      handler: 'handler',
      projectRoot: file('..'),
      depsLockFilePath: file('../package-lock.json'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.seconds(55),
      // The pure-JS SigV4A signer must ship in the bundle; the runtime's SDK lacks it.
      bundling: { bundleAwsSDK: true, logLevel: LogLevel.WARNING },
      environment: {
        USER_POOL_ID: userPoolId,
        CLIENT_ID: client.userPoolClientId,
        WEB_CLIENT_ID: webClient.userPoolClientId,
        TABLE_DRAFTS: drafts.tableName,
        TABLE_DECKS: decks.tableName,
        TABLE_VERSIONS: versions.tableName,
        TABLE_CUSTOMER_SECRETS: customerSecrets.tableName,
        CUSTOMER_KEY_ID: customerKey.keyArn,
        PASSWORD_VIEW_DENY: passwordViewDeny,
        BUCKET: bucket.bucketName,
        KVS_ARN: kvs.keyValueStoreArn,
        // Not the distribution domain: that would be a dependency cycle.
        BASE_URL: baseUrl,
        ...(publisherGroup ? { PUBLISHER_GROUP: publisherGroup } : {}),
      },
    });
    const relayStage = () => this.requiredContext('remoteRelayStage', 'the relay rollout step, committed in cdk.json') as RelayStage;
    const attachRelay = this.relayEnabled(certificateArn)
      ? addRemote(this, api, {
        baseUrl,
        stage: relayStage(),
        edgeSecretVersion: this.optionalContext('remoteRelayEdgeSecretVersion'),
        originDomain: this.relayOriginDomain(certificateArn, relayStage()),
      })
      : undefined;
    bucket.grantRead(api);
    bucket.grantPut(api);
    drafts.grantReadWriteData(api);
    decks.grantReadWriteData(api);
    versions.grantReadWriteData(api);
    // Only what customer-secrets.ts sends: no batch, update, query or stream access to the password copies.
    customerSecrets.grant(api, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:Scan');
    api.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['kms:Encrypt', 'kms:Decrypt'],
        resources: [customerKey.keyArn],
        conditions: { StringEquals: { 'kms:EncryptionContext:purpose': 'remarp-customer-password' } },
      }),
    );
    api.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cloudfront-keyvaluestore:DescribeKeyValueStore',
          'cloudfront-keyvaluestore:GetKey',
          'cloudfront-keyvaluestore:ListKeys',
          'cloudfront-keyvaluestore:PutKey',
          'cloudfront-keyvaluestore:DeleteKey',
        ],
        resources: [kvs.keyValueStoreArn],
      }),
    );
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:ListUsers'], resources: [pool.userPoolArn] }));
    const apiUrl = api.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    const routerSource = readFileSync(file('./edge/router.js'), 'utf8');
    if (routerSource.split(KVS_PLACEHOLDER).length !== 2) {
      throw new Error(`router.js must contain ${KVS_PLACEHOLDER} exactly once`);
    }
    const router = new cloudfront.Function(this, 'Router', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(routerSource.replace(KVS_PLACEHOLDER, kvs.keyValueStoreId)),
      keyValueStore: kvs,
    });

    // READ+LIST so a missing key is 404 (not 403) and hits the error page.
    const contentOrigin = origins.S3BucketOrigin.withOriginAccessControl(bucket, {
      originAccessLevels: [cloudfront.AccessLevel.READ, cloudfront.AccessLevel.LIST],
    });
    const apiOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(apiUrl, { readTimeout: Duration.seconds(60) });
    const apiRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'ApiRequestPolicy', {
      comment: 'Remarp API: querystrings and the API headers only',
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
      // Never authorization or host: OAC signs the origin request itself.
      // CloudFront signs with the viewer's x-amz-content-sha256; the header can't be in an origin request policy.
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList('x-remarp-token', 'content-type'),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    });

    // Only these exact HTML paths get a separate browsing context group. Decks
    // never receive these headers. The account frame requires crossOriginIsolated.
    const portalPages = ['mine', 'customers', 'auth', 'signin'];
    const portalHeaders = new cloudfront.ResponseHeadersPolicy(this, 'PortalSecurity', {
      customHeadersBehavior: { customHeaders: [
        { header: 'Cross-Origin-Opener-Policy', value: 'same-origin', override: true },
        { header: 'Cross-Origin-Embedder-Policy', value: 'require-corp', override: true },
        { header: 'Cache-Control', value: 'no-store', override: true },
      ] },
      securityHeadersBehavior: {
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
            `frame-src ${webOrigin}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
          override: true,
        },
      },
    });
    // Never apply the isolation headers to a deck, even when CloudFront normalizes the path.
    const portalRoute = new cloudfront.Function(this, 'PortalRoute', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`
        function handler(event) {
          const request = event.request;
          if (request.headers && request.headers['service-worker']) return { statusCode: 403 };
          request.uri = '/hub/portal.html';
          return event.request;
        }
      `),
    });
    const portalBehavior: cloudfront.BehaviorOptions = {
      origin: contentOrigin,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      responseHeadersPolicy: portalHeaders,
      functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: portalRoute }],
    };

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      domainNames: certificateArn ? [new URL(DEFAULT_BASE_URL).hostname] : undefined,
      certificate: certificateArn ? acm.Certificate.fromCertificateArn(this, 'ProductionCertificate', certificateArn) : undefined,
      comment: 'Remarp presentation platform',
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      // LIST access must never answer `/` with a bucket listing; the router maps it to /hub/index.html anyway.
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: contentOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: router }],
      },
      additionalBehaviors: {
        ...Object.fromEntries(portalPages.map(page => [`/hub/${page}/`, portalBehavior])),
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: apiRequestPolicy,
          responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(this, 'WebApiCors', {
            corsBehavior: {
              accessControlAllowCredentials: false,
              accessControlAllowOrigins: [webOrigin],
              accessControlAllowMethods: ['ALL'],
              accessControlAllowHeaders: ['Content-Type', 'X-Remarp-Token', 'X-Amz-Content-Sha256'],
              originOverride: true,
            },
          }),
        },
        // The error page is fetched without the router, so it is never rewritten (R18).
        '/hub/404.html': {
          origin: contentOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
      // TTL 0: this also covers /api/*, where a cached 404 would hide a deck or rev that exists by now (R30).
      errorResponses: [
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: '/hub/404.html', ttl: Duration.seconds(0) },
      ],
    });

    addMacInstaller(this, distribution, this.optionalContext('macInstallerCommit'), this.optionalContext('macInstallerSha256'));
    // After the installer: CDK numbers origins in order, so existing origin IDs stay put.
    attachRelay?.(distribution);

    Annotations.of(distribution).acknowledgeWarning(
      '@aws-cdk/aws-cloudfront-origins:listBucketSecurityRisk',
      'defaultRootObject is set and the router rewrites every URI to an object key',
    );

    new s3deploy.BucketDeployment(this, 'BootstrapConfig', {
      destinationBucket: bucket,
      destinationKeyPrefix: 'meta',
      // The API owns the other meta/ files; pruning would delete them.
      prune: false,
      sources: [
        s3deploy.Source.jsonData('config.json', {
          region: this.region,
          userPoolId,
          clientId: client.userPoolClientId,
          authDomain,
          // Legacy clients append /#customers to the existing Web origin.
          dashboardUrl: webOrigin,
          accountOrigin: webOrigin,
          apiVersion: 1,
        }),
      ],
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=300')],
      contentType: 'application/json',
    });

    // Served at customer URLs, so a cached copy would outlive a cookie change. No prune: hub/ holds the imported hub.
    new s3deploy.BucketDeployment(this, 'CustomerPages', {
      destinationBucket: bucket,
      destinationKeyPrefix: 'hub',
      prune: false,
      sources: [
        s3deploy.Source.asset(file('./customer-pages')),
        s3deploy.Source.data('index.html', readFileSync(file('../../index.html'), 'utf8')),
        s3deploy.Source.data('portal.html', readFileSync(file('./portal.html'), 'utf8')),
        s3deploy.Source.data('login/index.html', '<meta http-equiv="refresh" content="0; url=/hub/mine/"><script>location.replace("/hub/mine/" + location.hash)</script>'),
      ],
      cacheControl: [s3deploy.CacheControl.fromString('no-store')],
      contentType: 'text/html; charset=utf-8',
    });

    const param = (id: string, parameterName: string, stringValue: string) =>
      new ssm.StringParameter(this, id, { parameterName, stringValue });
    param('ApiBaseUrlParam', '/remarp/api/base-url', `https://${distribution.distributionDomainName}`);
    param('UserPoolIdParam', '/remarp/auth/user-pool-id', userPoolId);
    param('ClientIdParam', '/remarp/auth/client-id', client.userPoolClientId);
    param('AuthDomainParam', '/remarp/auth/domain', authDomain);

    new CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', { value: distribution.distributionDomainName });
  }

  private relayEnabled(productionCertificateArn: string | undefined): boolean {
    for (const key of ['remoteRelayEdgeUrls', 'remoteRelayEnforceEdge']) {
      if (this.optionalContext(key) !== undefined) throw new Error(`CDK context "${key}" was replaced by remoteRelayStage in cdk.json`);
    }
    const relay = this.optionalContext('remoteRelay');
    if (relay !== undefined && relay !== 'true' && relay !== 'false') throw new Error('CDK context "remoteRelay" must be true or false');
    // Omitting it on the production alias would plan the deletion of every relay resource.
    if (productionCertificateArn && relay === undefined) {
      throw new Error('The production alias requires an explicit remoteRelay=true (or false to remove the relay)');
    }
    return relay === 'true';
  }

  /**
   * The relay origin domain, committed in cdk.json with its certificate ID and hosted zone ID, so
   * the existing production commands need no extra flags. Only the production alias uses it:
   * another stack in the account would collide with the production domain name and record, so it
   * stays on execute-api and at most `urls`.
   */
  private relayOriginDomain(productionCertificateArn: string | undefined, stage: RelayStage) {
    const name = this.optionalContext('remoteRelayOriginDomain');
    if (!name) return undefined;
    if (!productionCertificateArn) {
      if (stage === 'enforce' || stage === 'closed') {
        throw new Error(`remoteRelayStage "${stage}" needs the origin domain, which only the production alias uses. Pass -c remoteRelayStage=urls for this stack`);
      }
      return undefined;
    }
    const committed = (key: string, what: string) => {
      const v = this.optionalContext(key);
      if (!v) throw new Error(`remoteRelayOriginDomain ${name} needs "${key}" (${what}) next to it in cdk.json`);
      return v;
    };
    const certificateId = committed('remoteRelayOriginCertificateId', `the ID of the existing ACM certificate in ${this.region} covering ${name}`);
    // A script that already passes the first draft's ARN keeps working only if it names the same certificate.
    const legacyArn = this.optionalContext('remoteRelayOriginCertificateArn');
    const m = legacyArn === undefined ? undefined : /^arn:aws[\w-]*:acm:([a-z0-9-]+):(\d{12}):certificate\/(.+)$/.exec(legacyArn);
    if (legacyArn !== undefined && !(m && m[1] === this.region && m[3] === certificateId && (Token.isUnresolved(this.account) || m[2] === this.account))) {
      throw new Error(`CDK context "remoteRelayOriginCertificateArn" conflicts with remoteRelayOriginCertificateId in cdk.json; drop the flag`);
    }
    return { name, certificateId, zoneId: committed('remoteRelayOriginZoneId', `the public hosted zone that holds ${name}`) };
  }

  private optionalContext(key: string): string | undefined {
    const v: unknown = this.node.tryGetContext(key);
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') throw new Error(`CDK context "${key}" must be a string`);
    return v;
  }

  private requiredContext(key: string, what: string): string {
    const v = this.optionalContext(key);
    if (!v) throw new Error(`Missing CDK context "${key}" (${what}). Pass it with: cdk synth -c ${key}=<value>`);
    return v;
  }
}
