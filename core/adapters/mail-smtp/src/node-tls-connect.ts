// SPDX-License-Identifier: AGPL-3.0-only
import { connect as tlsConnect } from 'node:tls';
import { Readable, Writable } from 'node:stream';
import type { Socket } from 'cloudflare:sockets';
import type { Connect } from './smtp';

/**
 * node:tls 连接工厂：把 Node 的 TLS socket 适配成 cloudflare:sockets 的 Socket 面，
 * 让 sendMail 与 SMTP 连接探测在纯 Node 运行体（生产发信与真实投递测试共用本模块）也能走 465 隐式 TLS。
 * 子路径导出供 Node 组合根注入；Worker 入口不引用本文件，避免产物带入 node:tls/node:stream。
 */
export const nodeTlsConnect: Connect = (address, options) => {
  if (options?.secureTransport !== 'on') {
    throw new Error('Node 运行体的 SMTP 连接要求在 options 中显式启用隐式 TLS');
  }
  if (typeof address === 'string') {
    throw new Error('Node 运行体的 SMTP 连接要求 hostname/port 地址');
  }
  const socket = tlsConnect({ host: address.hostname, port: address.port, servername: address.hostname });
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('secureConnect', () => {
      socket.removeListener('error', reject);
      resolve();
    });
    socket.once('error', reject);
  });
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const adapter: Socket = {
    readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
    opened,
    closed,
    close: async () => {
      socket.destroy();
    },
    startTls: () => {
      throw new Error('465 隐式 TLS 不用 startTls');
    },
  };
  return adapter;
};
