const { v4: uuidv4 } = require('uuid');
const loggingService = require('../services/loggingService');

function requestLoggingMiddleware(req, res, next) {
  const startTime = process.hrtime.bigint();
  const correlationId = req.headers['x-correlation-id'] || uuidv4();
  
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);

  const requestLogger = loggingService.createChildLogger({
    correlationId,
    method: req.method,
    path: req.path,
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.get('user-agent'),
  });

  req.log = requestLogger;

  requestLogger.info('Request started', {
    query: req.query,
    params: req.params,
    body: sanitizeBody(req.body),
  });

  let responseSize = 0;
  const originalWrite = res.write;
  const originalEnd = res.end;

  res.write = function(chunk, encoding, callback) {
    if (chunk) {
      responseSize += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
    }
    return originalWrite.call(this, chunk, encoding, callback);
  };

  res.end = function(chunk, encoding, callback) {
    if (chunk) {
      responseSize += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
    }
    return originalEnd.call(this, chunk, encoding, callback);
  };

  res.on('finish', () => {
    const durationNs = process.hrtime.bigint() - startTime;
    const durationMs = Number(durationNs) / 1_000_000;

    const logData = {
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      responseSize,
    };

    if (res.statusCode >= 500) {
      requestLogger.error('Request completed with server error', logData);
    } else if (res.statusCode >= 400) {
      requestLogger.warn('Request completed with client error', logData);
    } else {
      requestLogger.info('Request completed', logData);
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      const durationNs = process.hrtime.bigint() - startTime;
      const durationMs = Number(durationNs) / 1_000_000;
      requestLogger.warn('Request closed before response finished', {
        durationMs: Math.round(durationMs * 100) / 100,
      });
    }
  });

  next();
}

function sanitizeBody(body) {
  if (!body || typeof body !== 'object') return body;
  
  const sensitiveFields = new Set([
    'password', 'token', 'secret', 'authorization', 'apiKey', 'creditCard', 'ssn',
    'accessToken', 'refreshToken', 'apiSecret', 'privateKey'
  ]);

  const sanitize = (obj) => {
    if (Array.isArray(obj)) {
      return obj.map(sanitize);
    }
    if (obj !== null && typeof obj === 'object') {
      const sanitized = {};
      for (const [key, value] of Object.entries(obj)) {
        if (sensitiveFields.has(key.toLowerCase())) {
          sanitized[key] = '[REDACTED]';
        } else {
          sanitized[key] = sanitize(value);
        }
      }
      return sanitized;
    }
    return obj;
  };

  return sanitize(body);
}

function errorLoggingMiddleware(err, req, res, next) {
  const logger = req.log || loggingService.logger;
  
  logger.error('Unhandled error', {
    message: err.message,
    stack: err.stack,
    statusCode: err.statusCode || 500,
    correlationId: req.correlationId,
  });

  if (!res.headersSent) {
    res.status(err.statusCode || 500).json({
      error: {
        message: err.statusCode < 500 ? err.message : 'Internal server error',
        correlationId: req.correlationId,
      },
    });
  }
}

module.exports = { requestLoggingMiddleware, errorLoggingMiddleware };