'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SIGNING_ALGORITHMS = {
  Ed25519: 'ED25519_SHA_512',
  'RSA-SHA256': 'RSASSA_PKCS1_V1_5_SHA_256',
  'ECDSA-P256-SHA256': 'ECDSA_SHA_256',
};

module.exports = {
  apiVersion: 1,
  name: 'aws',
  title: 'AWS KMS',
  key: 'a key id, a key ARN or alias/NAME',
  options: {
    region: { type: 'string', help: 'the AWS region, when your profile sets none' },
    profile: { type: 'string', help: 'the AWS CLI profile to use' },
  },
  create(host) {
    // No "://": the AWS CLI reads a value such as file://NAME as "the contents of that file".
    const common = ['--key-id', host.option('key', /^(?!.*:\/\/)[A-Za-z0-9:/_-]{1,2048}$/, 'alias/plugin-signing')];
    common.push('--output', 'json');
    if (host.options.region) common.push('--region', host.option('region', /^[a-z0-9-]+$/, 'us-east-1'));
    if (host.options.profile) common.push('--profile', host.option('profile', /^[^\p{Cc}]+$/u, 'work'));
    const tool = { install: 'the AWS CLI', env: { AWS_PAGER: '' } };
    return {
      publicKey() {
        const answer = host.runJson('aws', ['kms', 'get-public-key', ...common], tool);
        return Buffer.from(String(answer.PublicKey ?? ''), 'base64');
      },
      sign(payload, publicKey) {
        fs.writeFileSync(path.join(host.cwd, 'payload.bin'), payload);
        // RAW: KMS hashes the text itself. ED25519_SHA_512 accepts nothing else.
        const signing = ['--message', 'fileb://payload.bin', '--message-type', 'RAW'];
        signing.push('--signing-algorithm', SIGNING_ALGORITHMS[publicKey.algorithm]);
        return String(host.runJson('aws', ['kms', 'sign', ...common, ...signing], tool).Signature ?? '');
      },
    };
  },
};
