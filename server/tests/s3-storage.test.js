import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isS3Configured,
  sanitizeFolderPath,
  buildS3Key,
  buildPublicUrl,
  parseImageDimensions,
  uploadImageToS3,
  destroyImageFromS3,
} from '../lib/s3.js';
import {
  getActiveProvider,
  isConfigured,
  isCloudinaryUrl,
  uploadImage,
  destroyImage,
} from '../lib/storage.js';

// Minimal valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TINY_PNG_DATA_URI = `data:image/png;base64,${TINY_PNG_BASE64}`;

const MOCK_S3_ENV = {
  IMAGE_STORAGE_PROVIDER: 's3',
  AWS_REGION: 'ap-south-1',
  AWS_S3_BUCKET: 'saint-roman-media-test',
  AWS_ACCESS_KEY_ID: 'AKIA_TEST_KEY',
  AWS_SECRET_ACCESS_KEY: 'TEST_SECRET_VALUE',
};

test('isS3Configured requires region, bucket, accessKeyId, and secretAccessKey', () => {
  assert.equal(isS3Configured({}), false);
  assert.equal(isS3Configured({ AWS_REGION: 'ap-south-1', AWS_S3_BUCKET: 'b' }), false);
  assert.equal(isS3Configured(MOCK_S3_ENV), true);
});

test('sanitizeFolderPath blocks traversal and normalizes slashes', () => {
  assert.equal(sanitizeFolderPath('saint-roman/products/../SR-BRA-08-1'), 'saint-roman/products/SR-BRA-08-1');
  assert.equal(sanitizeFolderPath('///saint-roman\\products\\Warm Nude///'), 'saint-roman/products/Warm-Nude');
  assert.equal(sanitizeFolderPath(''), 'saint-roman');
});

test('buildS3Key generates collision-safe keys and preserves filenames when requested', () => {
  const randomKey = buildS3Key({
    folder: 'saint-roman/products',
    filename: 'Hero Shot.png',
    mimeType: 'image/png',
  });
  assert.match(randomKey, /^saint-roman\/products\/\d{8}-[0-9a-f]{8}-Hero_Shot\.png$/);

  const preservedKey = buildS3Key({
    folder: 'saint-roman/products/SR-BRA-08-1/Rouge',
    filename: 'Front_Straight-On_Hero_maintain_same_d17366c3.png',
    mimeType: 'image/png',
    preserveFilename: true,
  });
  assert.equal(
    preservedKey,
    'saint-roman/products/SR-BRA-08-1/Rouge/Front_Straight-On_Hero_maintain_same_d17366c3.png'
  );
});

test('buildPublicUrl builds direct S3 URL and CloudFront URL with proper encoding', () => {
  const direct = buildPublicUrl({
    key: 'saint-roman/products/SR-BRA-08-1/Warm Nude/hero.png',
    bucket: 'saint-roman-media-test',
    region: 'ap-south-1',
    publicBaseUrl: '',
  });
  assert.equal(
    direct,
    'https://saint-roman-media-test.s3.ap-south-1.amazonaws.com/saint-roman/products/SR-BRA-08-1/Warm%20Nude/hero.png'
  );

  const cdn = buildPublicUrl({
    key: 'saint-roman/products/SR-BRA-08-1/Rouge/hero.png',
    bucket: 'saint-roman-media-test',
    region: 'ap-south-1',
    publicBaseUrl: 'https://cdn.saintroman.com/',
  });
  assert.equal(cdn, 'https://cdn.saintroman.com/saint-roman/products/SR-BRA-08-1/Rouge/hero.png');
});

test('parseImageDimensions reads width and height from PNG buffer', () => {
  const buf = Buffer.from(TINY_PNG_BASE64, 'base64');
  assert.deepEqual(parseImageDimensions(buf, 'image/png'), { width: 1, height: 1 });
});

test('uploadImageToS3 validates data URI, sends PutObjectCommand without ACL, and returns metadata', async () => {
  const sentCommands = [];
  const mockClient = {
    async send(cmd) {
      sentCommands.push(cmd);
      return {};
    },
  };

  const result = await uploadImageToS3(TINY_PNG_DATA_URI, 'saint-roman/products', {
    env: MOCK_S3_ENV,
    client: mockClient,
    filename: 'Front_Hero.png',
    preserveFilename: true,
  });

  assert.equal(sentCommands.length, 1);
  const input = sentCommands[0].input;
  assert.equal(input.Bucket, 'saint-roman-media-test');
  assert.equal(input.Key, 'saint-roman/products/Front_Hero.png');
  assert.equal(input.ContentType, 'image/png');
  assert.equal(input.CacheControl, 'public, max-age=31536000, immutable');
  assert.equal(input.ACL, undefined);
  assert.equal(Buffer.isBuffer(input.Body), true);

  assert.equal(result.provider, 's3');
  assert.equal(result.public_id, 'saint-roman/products/Front_Hero.png');
  assert.equal(
    result.url,
    'https://saint-roman-media-test.s3.ap-south-1.amazonaws.com/saint-roman/products/Front_Hero.png'
  );
  assert.equal(result.format, 'png');
  assert.equal(result.width, 1);
  assert.equal(result.height, 1);
  assert.equal(result.bytes, Buffer.from(TINY_PNG_BASE64, 'base64').length);
});

test('uploadImageToS3 rejects remote URLs (SSRF protection) and invalid MIME types', async () => {
  const mockClient = { async send() { throw new Error('Should not be called'); } };

  await assert.rejects(
    () => uploadImageToS3('https://example.com/evil.png', 'saint-roman', { env: MOCK_S3_ENV, client: mockClient }),
    /Remote image URLs are not permitted/
  );

  await assert.rejects(
    () => uploadImageToS3('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'saint-roman', { env: MOCK_S3_ENV, client: mockClient }),
    /Unsupported image format/
  );
});

test('destroyImageFromS3 sends DeleteObjectCommand with exact Bucket and Key', async () => {
  const sentCommands = [];
  const mockClient = {
    async send(cmd) {
      sentCommands.push(cmd);
      return {};
    },
  };

  await destroyImageFromS3('saint-roman/products/Front_Hero.png', {
    env: MOCK_S3_ENV,
    client: mockClient,
  });

  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].input.Bucket, 'saint-roman-media-test');
  assert.equal(sentCommands[0].input.Key, 'saint-roman/products/Front_Hero.png');
});

test('storage facade routes S3 uploads/deletes and preserves legacy Cloudinary detection', async () => {
  assert.equal(getActiveProvider(MOCK_S3_ENV), 's3');
  assert.equal(isConfigured(MOCK_S3_ENV), true);
  assert.equal(isCloudinaryUrl('https://res.cloudinary.com/txaut34f/image/upload/v1/a.png'), true);
  assert.equal(isCloudinaryUrl('https://saint-roman-media-test.s3.ap-south-1.amazonaws.com/a.png'), false);

  const sentCommands = [];
  const mockClient = {
    async send(cmd) {
      sentCommands.push(cmd);
      return {};
    },
  };

  const uploaded = await uploadImage(TINY_PNG_DATA_URI, 'saint-roman', {
    env: MOCK_S3_ENV,
    client: mockClient,
    filename: 'facade-test.png',
    preserveFilename: true,
  });
  assert.equal(uploaded.provider, 's3');

  // Legacy Cloudinary URL should NOT trigger S3 DeleteObject
  await destroyImage('ellora/products/legacy', 'https://res.cloudinary.com/txaut34f/image/upload/v1/a.jpg', {
    env: MOCK_S3_ENV,
    client: mockClient,
  });
  assert.equal(sentCommands.length, 1);

  // S3 URL should trigger S3 DeleteObject
  await destroyImage(uploaded.public_id, uploaded.url, {
    env: MOCK_S3_ENV,
    client: mockClient,
  });
  assert.equal(sentCommands.length, 2);
  assert.equal(sentCommands[1].input.Key, 'saint-roman/facade-test.png');
});
