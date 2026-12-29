const rateLimit = require('express-rate-limit');
const Redis = require('ioredis');
const { loggingService } = require('../services/loggingService');

class MemoryStore {
  constructor() {
    this.hits = new Map();
    this.resetTimes = new Map();
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000);
    this.cleanupInterval.unref();
  }

  increment(key, windowMs) {
    const now = Date.now();
    const resetTime = now + windowMs;
    
    let hit = this.hits.get(key);
    if (!hit || hit.resetTime <= now) {
      hit = { total: 0, resetTime };
      this.hits.set(key, hit);
      this.resetTimes.set(key, resetTime);
    }
    
    hit.total++;
    return {
      totalHits: hit.total,
      resetTime: hit.resetTime,
      isFirstHit: hit.total === 1
    };
  }

  decrement(key) {
    const hit = this.hits.get(key);
    if (hit && hit.total > 0) {
      hit.total--;
    }
  }

  resetKey(key) {
    this.hits.delete(key);
    this.resetTimes.delete(key);
  }

  cleanup() {
    const now = Date.now();
    for (const [key, resetTime] of this.resetTimes.entries()) {
      if (resetTime <= now) {
        this.hits.delete(key);
        this.resetTimes.delete(key);
      }
    }
  }

  close() {
    clearInterval(this.cleanupInterval);
    this.hits.clear();
    this.resetTimes.clear();
  }
}

let redisClient = null;
let redisStore = null;
let memoryStore = new MemoryStore();
let useRedis = false;

async function initializeRedis(redisOptions = {}) {
  try {
    redisClient = new Redis({
      host: redisOptions.host || 'localhost',
      port: redisOptions.port || 6379,
      password: redisOptions.password,
      db: redisOptions.db || 0,
      retryStrategy: (times) => {
        if (times > 3) return null;
        return Math.min(times * 200, 2000);
      },
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true
    });

    redisClient.on('error', (err) => {
      loggingService.warn('Redis rate limiter connection error', { error: err.message });
      useRedis = false;
    });

    redisClient.on('connect', () => {
      loggingService.info('Redis rate limiter connected');
      useRedis = true;
    });

    redisClient.on('close', () => {
      useRedis = false;
    });

    await redisClient.connect();
    
    const { RateLimitRedisStore } = require('rate-limit-redis');
    redisStore = new RateLimitRedisStore({
      sendCommand: (...args) => redisClient.call(...args),
      prefix: 'rl:'
    });
    
    useRedis = true;
    return true;
  } catch (error) {
    loggingService.warn('Failed to initialize Redis for rate limiting, using memory store', { error: error.message });
    useRedis = false;
    return false;
  }
}

function getStore() {
  return useRedis && redisStore ? redisStore : memoryStore;
}

function createRateLimiter(options = {}) {
  const {
    windowMs = 15 * 60 * 1000,
    maxRequests = 100,
    keyGenerator = (req) => {
      const ip = req.ip || req.connection?.remoteAddress || 'unknown';
      const correlationId = req.correlationId || req.headers['x-correlation-id'] || 'no-correlation-id';
      return `${ip}:${correlationId}`;
    },
    skipSuccessfulRequests = false,
    skipFailedRequests = false,
    message = 'Too many requests, please try again later.',
    statusCode = 429,
    standardHeaders = true,
    legacyHeaders = false,
    handler = (req, res, next, options) => {
      const correlationId = req.correlationId || req.headers['x-correlation-id'] || 'unknown';
      loggingService.warn('Rate limit exceeded', {
        correlationId,
        ip: req.ip,
        path: req.path,
        method: req.method,
        limit: options.max,
        windowMs: options.windowMs
      });
      res.status(options.statusCode).json({
        error: 'Rate limit exceeded',
        message: options.message,
        retryAfter: Math.ceil(options.windowMs / 1000)
      });
    },
    skip = () => false
  } = options;

  const store = getStore();

  const limiter = rateLimit({
    windowMs,
    max: maxRequests,
    keyGenerator,
    skipSuccessfulRequests,
    skipFailedRequests,
    message,
    statusCode,
    standardHeaders,
    legacyHeaders,
    handler,
    skip,
    store,
    validate: false
  });

  return limiter;
}

const defaultLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 100,
  message: 'Too many requests from this IP, please try again after 15 minutes.'
});

const strictLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Too many authentication attempts, please try again after 15 minutes.',
  keyGenerator: (req) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const correlationId = req.correlationId || req.headers['x-correlation-id'] || 'no-correlation-id';
    return `auth:${ip}:${correlationId}`;
  }
});

const apiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
  message: 'API rate limit exceeded, please slow down.'
});

async function shutdown() {
  if (redisClient) {
    await redisClient.quit();
    redisClient = null;
    redisStore = null;
    useRedis = false;
  }
  memoryStore.close();
}

module.exports = {
  createRateLimiter,
  initializeRedis,
  shutdown,
  defaultLimiter,
  strictLimiter,
  apiLimiter,
  MemoryStore
};