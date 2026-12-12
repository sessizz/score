const fs = require('fs');
const path = require('path');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command
} = require('@aws-sdk/client-s3');

const BUCKET = process.env.NEON_STORAGE_BUCKET || 'logos';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const LOCAL_LOGOS_DIR = path.join(DATA_DIR, 'logos');

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif'
};

let s3Client = null;

function isObjectStorageEnabled() {
  return Boolean(
    process.env.AWS_ENDPOINT_URL_S3 &&
    process.env.AWS_ACCESS_KEY_ID &&
    process.env.AWS_SECRET_ACCESS_KEY
  );
}

function getS3Client() {
  if (s3Client) return s3Client;
  // Neon Object Storage uses S3 API with path-style addressing (forcePathStyle: true is required)
  s3Client = new S3Client({
    region: process.env.AWS_REGION || 'eu-central-1',
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
  });
  return s3Client;
}

function guessContentType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

function sanitizeKey(filename) {
  return path.basename(String(filename || ''));
}

function ensureLocalDir() {
  if (!fs.existsSync(LOCAL_LOGOS_DIR)) {
    fs.mkdirSync(LOCAL_LOGOS_DIR, { recursive: true });
  }
}

async function uploadLogo(filename, buffer, contentType) {
  const key = sanitizeKey(filename);
  if (!key) throw new Error('Geçersiz dosya adı.');

  if (isObjectStorageEnabled()) {
    await getS3Client().send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: contentType || guessContentType(key),
      CacheControl: 'public, max-age=86400'
    }));
    return;
  }

  ensureLocalDir();
  fs.writeFileSync(path.join(LOCAL_LOGOS_DIR, key), buffer);
}

async function getLogo(filename) {
  const key = sanitizeKey(filename);
  if (!key) return null;

  if (isObjectStorageEnabled()) {
    try {
      const res = await getS3Client().send(new GetObjectCommand({
        Bucket: BUCKET,
        Key: key
      }));
      const bytes = await res.Body.transformToByteArray();
      return {
        name: key,
        buffer: Buffer.from(bytes),
        contentType: res.ContentType || guessContentType(key)
      };
    } catch (err) {
      if (err && (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404)) {
        return null;
      }
      throw err;
    }
  }

  const filePath = path.join(LOCAL_LOGOS_DIR, key);
  if (!fs.existsSync(filePath)) return null;
  return {
    name: key,
    buffer: fs.readFileSync(filePath),
    contentType: guessContentType(key)
  };
}

async function deleteLogo(filename) {
  const key = sanitizeKey(filename);
  if (!key) return;

  if (isObjectStorageEnabled()) {
    try {
      await getS3Client().send(new DeleteObjectCommand({
        Bucket: BUCKET,
        Key: key
      }));
    } catch (err) {
      console.error('Logo silinirken S3 hatası:', err.message);
    }
    return;
  }

  const filePath = path.join(LOCAL_LOGOS_DIR, key);
  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch (e) {}
  }
}

async function copyLogo(srcFilename, destFilename) {
  const srcKey = sanitizeKey(srcFilename);
  const destKey = sanitizeKey(destFilename);
  if (!srcKey || !destKey) return false;

  if (isObjectStorageEnabled()) {
    try {
      await getS3Client().send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: `${BUCKET}/${encodeURIComponent(srcKey)}`,
        Key: destKey
      }));
      return true;
    } catch (err) {
      if (err && (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404)) {
        return false;
      }
      // Fallback: download & re-upload if CopyObject is unavailable
      const item = await getLogo(srcKey);
      if (!item) return false;
      await uploadLogo(destKey, item.buffer, item.contentType);
      return true;
    }
  }

  ensureLocalDir();
  const srcPath = path.join(LOCAL_LOGOS_DIR, srcKey);
  if (!fs.existsSync(srcPath)) return false;
  fs.copyFileSync(srcPath, path.join(LOCAL_LOGOS_DIR, destKey));
  return true;
}

async function listLogos() {
  if (isObjectStorageEnabled()) {
    const names = [];
    let continuationToken;
    do {
      const res = await getS3Client().send(new ListObjectsV2Command({
        Bucket: BUCKET,
        ContinuationToken: continuationToken
      }));
      for (const obj of res.Contents || []) {
        if (obj.Key) names.push(obj.Key);
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
    return names;
  }

  try {
    return fs.existsSync(LOCAL_LOGOS_DIR) ? fs.readdirSync(LOCAL_LOGOS_DIR) : [];
  } catch (e) {
    return [];
  }
}

module.exports = {
  BUCKET,
  LOCAL_LOGOS_DIR,
  isObjectStorageEnabled,
  uploadLogo,
  getLogo,
  deleteLogo,
  copyLogo,
  listLogos
};
