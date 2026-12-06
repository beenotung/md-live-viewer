import http from 'node:http'

/**
 * A request the client got wrong — bad percent-encoding, or a `Host` that is
 * not a valid authority — as opposed to a failure on our side. The request
 * wrapper turns it into `400` instead of `500`.
 */
export class BadRequestError extends Error {}

/**
 * Build the URL for a request. `new URL` throws a bare `TypeError` on a bad
 * `Host`, which would otherwise be indistinguishable from a server bug, so it
 * is re-thrown as {@link BadRequestError}.
 */
export function parseRequestUrl(request: http.IncomingMessage): URL {
  try {
    return new URL(
      request.url ?? '/',
      `http://${request.headers.host ?? 'localhost'}`,
    )
  } catch {
    throw new BadRequestError('Malformed request URL')
  }
}

/**
 * Answer a throw that escaped the request handler. A malformed request is the
 * client's fault (`400`); anything else is ours (`500`). Once the headers are
 * out the status cannot change, so drop the socket rather than throw again
 * from inside the catch. The client only sees a terse body — the message goes
 * to stderr.
 */
export function answerRequestError(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  error: unknown,
): void {
  let statusCode =
    error instanceof BadRequestError || error instanceof URIError ? 400 : 500
  let message = error instanceof Error ? error.message : String(error)
  let path = (request.url ?? '/').split('?')[0]
  process.stderr.write(
    `${request.method ?? 'GET'} ${path} ${statusCode}: ${message.replace(/\s+/g, ' ').trim()}\n`,
  )
  if (response.headersSent) {
    response.destroy()
    return
  }
  response.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
  })
  response.end(statusCode === 400 ? 'Bad request' : 'Internal server error')
}
