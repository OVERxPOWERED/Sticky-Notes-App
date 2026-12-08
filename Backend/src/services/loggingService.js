const pino = require('pino');
const config = require('../config/env');

class LoggingService {
  constructor(serviceName = 'backend', options = {}) {
    this.serviceName = serviceName;
    this.logLevel = options.logLevel || config.LOG_LEVEL || 'info';
    
    this.logger = pino({
      name: serviceName,
      level: this.logLevel,
      formatters: {
        level: (label) => {
          return { level: label.toUpperCase() };
        },
        bindings: (bindings) => {
          return {
            service: serviceName,
            pid: bindings.pid,
            hostname: bindings.hostname
          };
        }
      },
      timestamp: pino.stdTimeFunctions.isoTime,
      base: {
        service: serviceName
      }
    });
  }

  child(bindings) {
    const childLogger = this.logger.child(bindings);
    return {
      info: (msg, meta) => childLogger.info(meta, msg),
      warn: (msg, meta) => childLogger.warn(meta, msg),
      error: (msg, meta) => childLogger.error(meta, msg),
      debug: (msg, meta) => childLogger.debug(meta, msg),
      fatal: (msg, meta) => childLogger.fatal(meta, msg),
      trace: (msg, meta) => childLogger.trace(meta, msg),
      child: (childBindings) => this.child({ ...bindings, ...childBindings })
    };
  }

  info(message, meta = {}) {
    this.logger.info(meta, message);
  }

  warn(message, meta = {}) {
    this.logger.warn(meta, message);
  }

  error(message, meta = {}) {
    this.logger.error(meta, message);
  }

  debug(message, meta = {}) {
    this.logger.debug(meta, message);
  }

  fatal(message, meta = {}) {
    this.logger.fatal(meta, message);
  }

  trace(message, meta = {}) {
    this.logger.trace(meta, message);
  }

  getLogger() {
    return this.logger;
  }

  setLevel(level) {
    this.logLevel = level;
    this.logger.level = level;
  }
}

function createRequestLogger(loggingService) {
  return function requestLogger(req, res, next) {
    const startTime = process.hrtime.bigint();
    
    const correlationId = req.headers['x-correlation-id'] || 
                          req.headers['x-request-id'] || 
                          `req-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    
    req.correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);
    
    const requestLogger = loggingService.child({
      correlationId,
      method: req.method,
      url: req.originalUrl || req.url,
      ip: req.ip || req.connection?.remoteAddress,
      userAgent: req.headers['user-agent']
    });

    req.log = requestLogger;
    
    requestLogger.info('Request started', {
      method: req.method,
      url: req.originalUrl || req.url,
      query: req.query,
      params: req.params
    });

    const originalSend = res.send;
    res.send = function(body) {
      const endTime = process.hrtime.bigint();
      const durationMs = Number(endTime - startTime) / 1_000_000;
      
      const logMeta = {
        statusCode: res.statusCode,
        durationMs: Math.round(durationMs * 100) / 100,
        contentLength: res.getHeader('content-length') || (body ? Buffer.byteLength(body) : 0)
      };

      if (res.statusCode >= 500) {
        requestLogger.error('Request completed with server error', logMeta);
      } else if (res.statusCode >= 400) {
        requestLogger.warn('Request completed with client error', logMeta);
      } else {
        requestLogger.info('Request completed', logMeta);
      }

      return originalSend.call(this, body);
    };

    res.on('finish', () => {
      const endTime = process.hrtime.bigint();
      const durationMs = Number(endTime - startTime) / 1_000_000;
      
      if (!res.headersSent) {
        const logMeta = {
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100
        };
        
        if (res.statusCode >= 500) {
          requestLogger.error('Request finished with server error', logMeta);
        } else if (res.statusCode >= 400) {
          requestLogger.warn('Request finished with client error', logMeta);
        } else {
          requestLogger.info('Request finished', logMeta);
        }
      }
    });

    next();
  };
}

const loggingService = new LoggingService('backend', {
  logLevel: config.LOG_LEVEL
});

module.exports = {
  LoggingService,
  loggingService,
  createRequestLogger
};