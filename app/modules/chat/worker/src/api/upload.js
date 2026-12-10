// SPDX-License-Identifier: GPL-3.0-only
// Source: aozorae/Edgechat@29978c221ee3ae641ce0b9b97851656c00714a5d worker/src/api/upload.js（GPL-3.0-only，裁剪版）
import {
  canAccessFile,
  getUploadedFileByClientId,
  getUploadedFileMetadata,
  recordUploadedFile
} from '../data/uploaded-files.js';
import { decryptAttachment, encryptAttachment } from '../encryption.js';
import { normalizeContentType, sanitizeFilename } from '../attachment-metadata.js';
import { isUniqueViolation } from '../sql-compat.js';
// #217 认证适配：/files/:key 的 token 校验从本地会话换成模块 JWT 验签 + JIT（对外行为不变：
// 无效/缺 token 按未认证走 canAccessFile 公开件判定；有效 token 解出内部 userId 后同规）。
import { verifyAccessToken } from '../core-auth.js';
import { jitEnsureUser } from '../jit-users.js';
import { errorResponse, requestBodyTooLarge } from '../utils.js';

const FILE_RESPONSE_CACHE_CONTROL = 'private, no-store';
const UPLOAD_BODY_OVERHEAD_BYTES = 1024 * 1024;
const BLOCKED_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'text/xml',
  'application/xml'
]);

function isInlineContentType(contentType) {
  if (!contentType) {
    return false;
  }
  if (contentType === 'application/pdf') {
    return true;
  }
  if (contentType.startsWith('image/')) {
    return contentType !== 'image/svg+xml';
  }
	if (contentType.startsWith('video/')) {
		return true;
	}
	if (contentType.startsWith('audio/')) {
		return true;
	}
	return false;
}

function contentDispositionValue(kind, filename) {
  const safeUtf8 = sanitizeFilename(filename);
  const safeAscii = safeUtf8
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/"/g, '')
    .trim()
    .slice(0, 150) || 'file';
  return `${kind}; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(safeUtf8)}`;
}

function validateUpload(env, file) {
  const maxFileSize = Number(env.MAX_FILE_SIZE || 20971520);
  if (file.size > maxFileSize) {
    throw new Error(`文件大小不能超过 ${Math.round(maxFileSize / 1024 / 1024)}MB`);
  }

  const contentType = normalizeContentType(file.type);
  if (BLOCKED_MIME_TYPES.has(contentType)) {
    throw new Error('该文件类型不允许上传');
  }

  const allowed = String(env.ALLOWED_FILE_TYPES || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (allowed.length && !allowed.some((prefix) => contentType.startsWith(prefix))) {
    throw new Error('该文件类型不允许上传');
  }
}

export function registerUploadRoutes(app) {
  app.post('/api/upload', async (c) => {
    if (!c.env.FILES) {
      return errorResponse('当前部署没有绑定 R2，无法上传附件', 503);
    }

    const session = c.get('session');
    const maxFileSize = Number(c.env.MAX_FILE_SIZE || 20971520);
    if (requestBodyTooLarge(c.req.raw, maxFileSize + UPLOAD_BODY_OVERHEAD_BYTES)) {
      return errorResponse(`文件大小不能超过 ${Math.round(maxFileSize / 1024 / 1024)}MB`, 413);
    }
    const formData = await c.req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return errorResponse('请选择文件');
    }

    try {
      const result = await saveUploadedFile(c.env, session, file);
      return c.json({ file: result.file });
    } catch (error) {
      const message = String(error?.message || '');
      if (message.startsWith('文件大小不能超过') || message === '该文件类型不允许上传') {
        return errorResponse(message);
      }
      throw error;
    }
  });

  app.get('/files/:key{.+}', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    const authorization = c.req.header('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : new URL(c.req.url).searchParams.get('token') || '';
    const auth = token ? await verifyAccessToken(c.env, token) : null;
    let viewerUserId = null;
    if (auth?.ok) {
      const ensured = await jitEnsureUser(c.env.DB, auth.claims);
      if (ensured.ok) {
        viewerUserId = ensured.user.id;
      }
    }
    const canRead = await canAccessFile(c.env.DB, key, viewerUserId);
    if (!canRead) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!c.env.FILES) {
      return errorResponse('当前部署没有绑定 R2，无法读取附件', 503);
    }

    const [object, fileMetadata] = await Promise.all([
      c.env.FILES.get(key),
      getUploadedFileMetadata(c.env.DB, key)
    ]);
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }

    let decrypted;
    try {
      decrypted = await decryptAttachment(c.env, await object.arrayBuffer(), key);
    } catch (error) {
      console.error('Failed to decrypt attachment', { key, error });
      throw error;
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('cache-control', FILE_RESPONSE_CACHE_CONTROL);
    if (object.uploaded) {
      headers.set('last-modified', object.uploaded.toUTCString());
    }

    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    headers.set(
      'content-security-policy',
      "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'"
    );

    const contentType =
      normalizeContentType(fileMetadata?.contentType) ||
      normalizeContentType(headers.get('content-type')) ||
      'application/octet-stream';
    headers.set('content-type', contentType);
    const inlineAllowed = isInlineContentType(contentType);
    const dispositionKind =
      inlineAllowed && !contentType.startsWith('text/') ? 'inline' : 'attachment';
    const filename =
      fileMetadata?.filename || object.customMetadata?.filename || key.split('/').pop() || 'file';
    headers.set('content-disposition', contentDispositionValue(dispositionKind, filename));

    return new Response(decrypted.bytes, { headers });
  });
}

export async function saveUploadedFile(env, session, file, { clientUploadId = null } = {}) {
  validateUpload(env, file);
  if (clientUploadId) {
    const existing = await getUploadedFileByClientId(env.DB, session.userId, clientUploadId);
    if (existing) return { file: existing, created: false };
  }

  const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '';
  const key = `${session.userId}/${Date.now()}-${crypto.randomUUID()}${extension}`;
  const filename = sanitizeFilename(file.name);
  const contentType = normalizeContentType(file.type) || 'application/octet-stream';
  const encryptedFile = await encryptAttachment(env, await file.arrayBuffer(), key);
  await env.FILES.put(key, encryptedFile, {
    httpMetadata: { contentType, cacheControl: FILE_RESPONSE_CACHE_CONTROL },
    customMetadata: { filename, edgechatEncryption: 'v1' }
  });

  try {
    await recordUploadedFile(env.DB, {
      key,
      ownerUserId: session.userId,
      filename,
      contentType,
      size: file.size,
      clientUploadId
    });
  } catch (error) {
    // 元数据失败或幂等键竞争时移除本次新对象，避免 R2 留下没有稳定引用的副本。
    try {
      await env.FILES.delete(key);
    } catch (deleteError) {
      console.warn('Failed to delete orphaned upload after metadata error', deleteError);
    }
    if (clientUploadId && isUniqueViolation(error)) {
      const existing = await getUploadedFileByClientId(env.DB, session.userId, clientUploadId);
      if (existing) return { file: existing, created: false };
    }
    throw error;
  }

  return {
    created: true,
    file: {
      key,
      name: filename,
      type: contentType,
      size: file.size,
      url: `/files/${encodeURIComponent(key)}`
    }
  };
}
