import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Annotations, AssetHashType, Stage } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { DISABLE_ASSET_STAGING_CONTEXT } from 'aws-cdk-lib/cx-api';
import type { Construct } from 'constructs';

const route = '/mac/install.sh';

export function fetchMacInstaller(commit?: string, sha256?: string) {
  if (!commit || !/^[a-f0-9]{40}$/.test(commit) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Supply both macInstallerCommit (40 lowercase hex) and macInstallerSha256 (64 lowercase hex)');
  }

  const url = `https://raw.githubusercontent.com/Atom-oh/oh-my-cloud-skills/${commit}/tools/remarp-mac/scripts/install-personal.sh`;
  const bytes = childProcess.execFileSync('curl', ['-q', '-fsS', '--max-time', '30', url]);
  if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('Empty Mac installer or SHA256 mismatch');
  }

  return { bytes, sha256 };
}

export function addMacInstaller(scope: Construct, cdn: cloudfront.Distribution, commit?: string, hash?: string) {
  if (!commit && !hash) return;
  const { bytes, sha256 } = fetchMacInstaller(commit, hash);

  // The publishing API can write anywhere in Content. Keep executable bytes on a separate origin.
  const bucket = new s3.Bucket(scope, 'MacInstallers', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
  });
  const dir = mkdtempSync(join(Stage.of(scope)!.outdir, 'remarp-mac-'));
  try {
    writeFileSync(join(dir, 'install.sh'), bytes);
    const upload = new s3deploy.BucketDeployment(scope, 'MacInstallerUpload', {
      destinationBucket: bucket,
      destinationKeyPrefix: sha256,
      sources: [s3deploy.Source.asset(dir, { assetHashType: AssetHashType.CUSTOM, assetHash: sha256 })],
      contentType: 'text/plain; charset=utf-8',
      cacheControl: [s3deploy.CacheControl.noStore()],
      prune: false,
      retainOnDelete: true,
    });
    cdn.node.addDependency(upload);
  } finally {
    // Without staging the assembly references this directory directly.
    if (!scope.node.tryGetContext(DISABLE_ASSET_STAGING_CONTEXT)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // CloudFront selects behaviors by normalized path but forwards the raw URI.
  const guard = new cloudfront.Function(scope, 'MacInstallerRoute', {
    runtime: cloudfront.FunctionRuntime.JS_2_0,
    code: cloudfront.FunctionCode.fromInline(`function handler(event) {
      if (event.request.uri !== '${route}') return { statusCode: 404 };
      event.request.uri = '/install.sh';
      return event.request;
    }`),
  });
  cdn.addBehavior(route, origins.S3BucketOrigin.withOriginAccessControl(bucket, {
    originPath: `/${sha256}`,
    originAccessLevels: [cloudfront.AccessLevel.READ, cloudfront.AccessLevel.LIST],
  }), {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    compress: false,
    responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(scope, 'MacInstallerHeaders', {
      securityHeadersBehavior: { contentTypeOptions: { override: true } },
    }),
    functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: guard }],
  });
  Annotations.of(cdn).acknowledgeWarning('@aws-cdk/aws-cloudfront-origins:listBucketSecurityRisk',
    'The installer behavior only allows an exact path rewritten to a fixed object key.');
}
