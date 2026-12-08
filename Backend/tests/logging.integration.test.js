const request = require('supertest');
const express = require('express');
const pino = require('pino');
const { v4: uuidv4 } = require('uuid');

const loggingMiddleware = require('../../src/middleware/logging');
const { createLogger } = require('../../src/utils/logger');

describe('Structured Logging Middleware Integration Tests', () => {
  let app;
  let logStream;
  let capturedLogs;

  beforeEach(() => {
    capturedLogs = [];
    logStream = {
      write: (log) => {
        try {
          const parsed = JSON.parse(log);
          capturedLogs.push(parsed);
        } catch (e) {
          // Ignore non-JSON output
        }
      },
    };

    const testLogger = pino({ level: 'debug' }, logStream);
    
    app = express();
    app.use(express.json());
    app.use(loggingMiddleware({ logger: testLogger }));

    app.get('/health', (req, res) => {
      res.json({ status: 'ok' });
    });

    app.get('/test-correlation', (req, res) => {
      req.log.info({ customField: 'test-value' }, 'Custom log from route handler');
      res.json({ correlationId: req.correlationId });
    });

    app.post('/echo', (req, res) => {
      res.json({ received: req.body });
    });

    app.get('/error', (req, res, next) => {
      const error = new Error('Test error for logging');
      error.statusCode = 500;
      next(error);
    });

    app.use((err, req, res, next) => {
      req.log.error({ err }, 'Unhandled error');
      res.status(err.statusCode || 500).json({ error: err.message });
    });
  });

  describe('Correlation ID Generation', () => {
    test('generates new correlation ID when header is missing', async () => {
      const response = await request(app)
        .get('/health')
        .expect(200);

      expect(response.headers['x-correlation-id']).toBeDefined();
      expect(uuidv4.validate(response.headers['x-correlation-id'])).toBe(true);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog).toBeDefined();
      expect(requestLog.correlationId).toBe(response.headers['x-correlation-id']);
    });

    test('propagates correlation ID when header is provided', async () => {
      const existingCorrelationId = 'existing-correlation-123';
      
      const response = await request(app)
        .get('/health')
        .set('x-correlation-id', existingCorrelationId)
        .expect(200);

      expect(response.headers['x-correlation-id']).toBe(existingCorrelationId);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.correlationId).toBe(existingCorrelationId);
    });

    test('uses same correlation ID across request and response logs', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      const responseLog = capturedLogs.find(log => log.type === 'response');

      expect(requestLog.correlationId).toBe(responseLog.correlationId);
    });
  });

  describe('JSON Log Structure', () => {
    test('request log includes all required fields', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      
      expect(requestLog).toMatchObject({
        timestamp: expect.any(String),
        level: 30,
        service: 'backend',
        correlationId: expect.any(String),
        type: 'request',
        method: 'GET',
        path: '/health',
        query: {},
        ip: expect.any(String),
        userAgent: expect.any(String),
      });
      expect(new Date(requestLog.timestamp).toISOString()).toBe(requestLog.timestamp);
    });

    test('response log includes all required fields with statusCode and durationMs', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const responseLog = capturedLogs.find(log => log.type === 'response');
      
      expect(responseLog).toMatchObject({
        timestamp: expect.any(String),
        level: 30,
        service: 'backend',
        correlationId: expect.any(String),
        type: 'response',
        method: 'GET',
        path: '/health',
        statusCode: 200,
        durationMs: expect.any(Number),
        responseSize: expect.any(Number),
      });
      expect(responseLog.durationMs).toBeGreaterThanOrEqual(0);
      expect(new Date(responseLog.timestamp).toISOString()).toBe(responseLog.timestamp);
    });

    test('logs include service name from configuration', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.service).toBe('backend');
    });

    test('POST request logs include request body', async () => {
      const testBody = { key: 'value', number: 42 };
      
      await request(app)
        .post('/echo')
        .send(testBody)
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.body).toEqual(testBody);
    });

    test('request log captures query parameters', async () => {
      await request(app)
        .get('/health?param1=value1&param2=value2')
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.query).toEqual({ param1: 'value1', param2: 'value2' });
    });
  });

  describe('Error Logging', () => {
    test('error log captures stack trace', async () => {
      await request(app)
        .get('/error')
        .expect(500);

      const errorLog = capturedLogs.find(log => log.level === 50 && log.type === 'error');
      
      expect(errorLog).toBeDefined();
      expect(errorLog.err).toBeDefined();
      expect(errorLog.err.message).toBe('Test error for logging');
      expect(errorLog.err.stack).toBeDefined();
      expect(errorLog.err.stack).toContain('Error: Test error for logging');
    });

    test('error log includes correlation ID', async () => {
      const correlationId = 'error-test-correlation';
      
      await request(app)
        .get('/error')
        .set('x-correlation-id', correlationId)
        .expect(500);

      const errorLog = capturedLogs.find(log => log.level === 50 && log.type === 'error');
      expect(errorLog.correlationId).toBe(correlationId);
    });

    test('error response log includes status code 500', async () => {
      await request(app)
        .get('/error')
        .expect(500);

      const responseLog = capturedLogs.find(log => log.type === 'response');
      expect(responseLog.statusCode).toBe(500);
    });
  });

  describe('Child Logger (req.log) Availability', () => {
    test('req.log is available in route handlers', async () => {
      await request(app)
        .get('/test-correlation')
        .expect(200);

      const customLog = capturedLogs.find(log => log.customField === 'test-value');
      expect(customLog).toBeDefined();
      expect(customLog.msg).toBe('Custom log from route handler');
      expect(customLog.level).toBe(30);
    });

    test('req.log includes correlation ID in child logger output', async () => {
      await request(app)
        .get('/test-correlation')
        .set('x-correlation-id', 'child-logger-test')
        .expect(200);

      const customLog = capturedLogs.find(log => log.customField === 'test-value');
      expect(customLog.correlationId).toBe('child-logger-test');
    });

    test('req.log supports different log levels', async () => {
      const testApp = express();
      testApp.use(express.json());
      testApp.use(loggingMiddleware({ logger: pino({ level: 'debug' }, logStream) }));

      testApp.get('/log-levels', (req, res) => {
        req.log.debug('Debug message');
        req.log.info('Info message');
        req.log.warn('Warning message');
        req.log.error('Error message');
        res.json({ success: true });
      });

      await request(testApp)
        .get('/log-levels')
        .expect(200);

      const debugLog = capturedLogs.find(log => log.level === 20 && log.msg === 'Debug message');
      const infoLog = capturedLogs.find(log => log.level === 30 && log.msg === 'Info message');
      const warnLog = capturedLogs.find(log => log.level === 40 && log.msg === 'Warning message');
      const errorLog = capturedLogs.find(log => log.level === 50 && log.msg === 'Error message');

      expect(debugLog).toBeDefined();
      expect(infoLog).toBeDefined();
      expect(warnLog).toBeDefined();
      expect(errorLog).toBeDefined();
    });
  });

  describe('Log Level Configuration', () => {
    test('respects log level configuration', async () => {
      const debugStream = { write: (log) => capturedLogs.push(JSON.parse(log)) };
      const debugLogger = pino({ level: 'debug' }, debugStream);
      
      const debugApp = express();
      debugApp.use(express.json());
      debugApp.use(loggingMiddleware({ logger: debugLogger }));
      debugApp.get('/debug-test', (req, res) => {
        req.log.debug('Debug only message');
        res.json({ ok: true });
      });

      await request(debugApp)
        .get('/debug-test')
        .expect(200);

      const debugLog = capturedLogs.find(log => log.msg === 'Debug only message');
      expect(debugLog).toBeDefined();
      expect(debugLog.level).toBe(20);
    });

    test('does not log debug messages when level is info', async () => {
      const infoStream = { write: (log) => capturedLogs.push(JSON.parse(log)) };
      const infoLogger = pino({ level: 'info' }, infoStream);
      
      const infoApp = express();
      infoApp.use(express.json());
      infoApp.use(loggingMiddleware({ logger: infoLogger }));
      infoApp.get('/info-test', (req, res) => {
        req.log.debug('Should not appear');
        req.log.info('Should appear');
        res.json({ ok: true });
      });

      await request(infoApp)
        .get('/info-test')
        .expect(200);

      const debugLog = capturedLogs.find(log => log.msg === 'Should not appear');
      const infoLog = capturedLogs.find(log => log.msg === 'Should appear');
      
      expect(debugLog).toBeUndefined();
      expect(infoLog).toBeDefined();
    });
  });

  describe('Response Logging', () => {
    test('logs response with correct content length', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const responseLog = capturedLogs.find(log => log.type === 'response');
      expect(responseLog.responseSize).toBeGreaterThan(0);
    });

    test('logs 404 for unknown routes', async () => {
      await request(app)
        .get('/unknown-route')
        .expect(404);

      const responseLog = capturedLogs.find(log => log.type === 'response');
      expect(responseLog.statusCode).toBe(404);
    });

    test('durationMs is a positive number', async () => {
      await request(app)
        .get('/health')
        .expect(200);

      const responseLog = capturedLogs.find(log => log.type === 'response');
      expect(typeof responseLog.durationMs).toBe('number');
      expect(responseLog.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('Request ID Header Variations', () => {
    test('accepts x-request-id as alternative header', async () => {
      const requestId = 'request-id-header-test';
      
      const response = await request(app)
        .get('/health')
        .set('x-request-id', requestId)
        .expect(200);

      expect(response.headers['x-correlation-id']).toBe(requestId);
    });

    test('prioritizes x-correlation-id over x-request-id', async () => {
      const correlationId = 'priority-correlation';
      const requestId = 'should-be-ignored';
      
      const response = await request(app)
        .get('/health')
        .set('x-correlation-id', correlationId)
        .set('x-request-id', requestId)
        .expect(200);

      expect(response.headers['x-correlation-id']).toBe(correlationId);
    });
  });

  describe('Middleware Options', () => {
    test('allows custom service name', async () => {
      const customStream = { write: (log) => capturedLogs.push(JSON.parse(log)) };
      const customLogger = pino({ level: 'info' }, customStream);
      
      const customApp = express();
      customApp.use(express.json());
      customApp.use(loggingMiddleware({ 
        logger: customLogger,
        serviceName: 'custom-service'
      }));
      customApp.get('/custom', (req, res) => res.json({ ok: true }));

      await request(customApp)
        .get('/custom')
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.service).toBe('custom-service');
    });

    test('allows disabling request body logging', async () => {
      const noBodyStream = { write: (log) => capturedLogs.push(JSON.parse(log)) };
      const noBodyLogger = pino({ level: 'info' }, noBodyStream);
      
      const noBodyApp = express();
      noBodyApp.use(express.json());
      noBodyApp.use(loggingMiddleware({ 
        logger: noBodyLogger,
        logRequestBody: false
      }));
      noBodyApp.post('/no-body', (req, res) => res.json({ ok: true }));

      await request(noBodyApp)
        .post('/no-body')
        .send({ sensitive: 'data' })
        .expect(200);

      const requestLog = capturedLogs.find(log => log.type === 'request');
      expect(requestLog.body).toBeUndefined();
    });
  });
});