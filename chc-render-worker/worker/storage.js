// Object storage for the original masters.
//
// The original rendered MP4 is the exhibition copy: it is what gets downloaded and
// played offline at full quality. Mux streams an adaptive version of the same file, but
// a streaming rendition is never the archive.
//
// Credentials live only here, on the server. The app never holds them, so a leaked app
// secret cannot reach the bucket, and a download link is minted only when a signed-in
// team member asks for one.

import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createReadStream } from 'node:fs';

const ENDPOINT = process.env.R2_ENDPOINT || '';
const BUCKET = process.env.R2_BUCKET || '';
const ACCESS_KEY = process.env.R2_ACCESS_KEY_ID || '';
const SECRET_KEY = process.env.R2_SECRET_ACCESS_KEY || '';

let client = null;

function s3() {
  if (client) return client;
  if (!ENDPOINT || !BUCKET || !ACCESS_KEY || !SECRET_KEY) {
    throw new Error('Object storage is not configured. Set R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY on the server.');
  }
  client = new S3Client({
    region: 'auto',
    endpoint: ENDPOINT,
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    forcePathStyle: true,
  });
  return client;
}

export function storageConfigured() {
  return !!(ENDPOINT && BUCKET && ACCESS_KEY && SECRET_KEY);
}

// Streamed in parts, so a 20 GB master never has to fit in memory.
export async function putMaster(key, filePath, onProgress) {
  const upload = new Upload({
    client: s3(),
    params: {
      Bucket: BUCKET,
      Key: key,
      Body: createReadStream(filePath),
      ContentType: 'video/mp4',
    },
    partSize: 16 * 1024 * 1024,
    queueSize: 2,
    leavePartsOnError: false,
  });
  upload.on('httpUploadProgress', (progress) => {
    if (onProgress) onProgress(progress.loaded || 0);
  });
  await upload.done();
}

export async function masterLink(key, expiresIn = 3600) {
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${String(key).split('/').pop()}"`,
  });
  return getSignedUrl(s3(), command, { expiresIn });
}

export async function deleteMaster(key) {
  await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}