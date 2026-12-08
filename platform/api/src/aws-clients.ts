import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// Created on first use so the region comes from the environment at call time.
let ddb: DynamoDBDocumentClient | undefined;
let s3Client: S3Client | undefined;
let cognitoClient: CognitoIdentityProviderClient | undefined;

export const dynamo = (): DynamoDBDocumentClient =>
  (ddb ??= DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  }));

export const s3 = (): S3Client => (s3Client ??= new S3Client({}));

export const cognito = (): CognitoIdentityProviderClient => (cognitoClient ??= new CognitoIdentityProviderClient({}));
