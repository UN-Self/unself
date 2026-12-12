// SPDX-License-Identifier: AGPL-3.0-only

/** 21 位 URL-safe id（字符集与接口文档的 nanoid 口径一致）；id / 变更记录 / 分享令牌共用。 */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';

export function newId(length = 21): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/** 分享令牌：256 位随机数，URL 里直接可用。 */
export function newShareToken(): string {
  return newId(43);
}
