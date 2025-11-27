import 'SHIMS';
import { manifest } from 'MANIFEST';
import { Server } from 'SERVER';
import { getRequest, createReadableStream } from '@sveltejs/kit/node';
import process from 'node:process';

const server = new Server(manifest);

await server.init({
  env: /** @type {Record<string, string>} */ (process.env),
  read: createReadableStream,
});

/**
 * Handle incoming HTTP request
 * @param {import('node:http').IncomingMessage} req - Incoming HTTP request
 * @returns {Promise<Response>} HTTP response
 */
export async function handler(req) {
  const request = await getRequest({
    base: getOrigin(req),
    request: req,
    bodySizeLimit: Infinity,
  });

  return server.respond(request, {
    platform: { req },
    getClientAddress: () => {
      return /** @type {string} */ (req.headers['eo-connecting-ip']) || '';
    },
  });
}

/**
 * @param { import('node:http').IncomingMessage } req
 */
function getOrigin(req) {
  const host = /** @type {string} */ (req.headers['eo-pages-host']);
  if (host) {
    const protocol = /** @type {string} */ (req.headers['x-forwarded-proto']) || 'https';
    return `${protocol}://${host}`;
  }

  return 'http://localhost:9000';
}
