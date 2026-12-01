export class HttpError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Vary': 'Origin',
}

export function optionsResponse() {
  return new Response('ok', { headers: CORS_HEADERS })
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function errorResponse(error: unknown) {
  if (error instanceof HttpError) {
    return jsonResponse({ error: error.code, message: error.message }, error.status)
  }
  return jsonResponse(
    { error: 'internal_error', message: 'The operation could not be completed.' },
    500,
  )
}

export async function readJson(request: Request, maximumBytes: number): Promise<Record<string, unknown>> {
  const declaredLength = Number(request.headers.get('content-length') || 0)
  if (declaredLength > maximumBytes) throw new HttpError(413, 'request_too_large', 'The request exceeds the supported size.')

  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > maximumBytes) {
    throw new HttpError(413, 'request_too_large', 'The request exceeds the supported size.')
  }

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'invalid_json', 'The request body must be valid JSON.')
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_body', 'The request body must be a JSON object.')
  }
  return body as Record<string, unknown>
}

export function requireMethod(request: Request, method: string) {
  if (request.method !== method) throw new HttpError(405, 'method_not_allowed', 'Use the supported HTTP method.')
}
