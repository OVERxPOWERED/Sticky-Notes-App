const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { LoggingService } = require('../services/LoggingService');
const { rateLimiter } = require('./rateLimiter');

const logger = new LoggingService('AuthMiddleware');

const authenticate = async (req, res, next) => {
  const startTime = Date.now();
  const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
  
  try {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      logger.warn('Missing or invalid Authorization header', { 
        ip: clientIp, 
        path: req.path,
        method: req.method 
      });
      
      await rateLimiter.recordFailedAttempt(clientIp, 'auth');
      
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Authorization header with Bearer token is required',
        code: 'MISSING_TOKEN'
      });
    }

    const token = authHeader.substring(7);
    
    if (!token || token.trim() === '') {
      logger.warn('Empty token provided', { ip: clientIp, path: req.path });
      await rateLimiter.recordFailedAttempt(clientIp, 'auth');
      
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Token is required',
        code: 'EMPTY_TOKEN'
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, config.JWT_ACCESS_SECRET, {
        algorithms: ['HS256'],
        clockTolerance: 30
      });
    } catch (jwtError) {
      logger.warn('JWT verification failed', { 
        ip: clientIp, 
        path: req.path,
        error: jwtError.name,
        message: jwtError.message 
      });
      
      await rateLimiter.recordFailedAttempt(clientIp, 'auth');
      
      if (jwtError.name === 'TokenExpiredError') {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Access token has expired',
          code: 'TOKEN_EXPIRED'
        });
      }
      
      if (jwtError.name === 'JsonWebTokenError') {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Invalid access token',
          code: 'INVALID_TOKEN'
        });
      }
      
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Token verification failed',
        code: 'TOKEN_VERIFICATION_FAILED'
      });
    }

    if (!decoded.id || !decoded.email) {
      logger.warn('Token missing required claims', { ip: clientIp, decoded });
      await rateLimiter.recordFailedAttempt(clientIp, 'auth');
      
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Token is missing required claims',
        code: 'INVALID_CLAIMS'
      });
    }

    req.user = {
      id: decoded.id,
      email: decoded.email,
      name: decoded.name || decoded.email.split('@')[0]
    };

    req.token = token;
    req.tokenExp = decoded.exp;

    logger.debug('Authentication successful', { 
      userId: req.user.id, 
      email: req.user.email,
      ip: clientIp,
      duration: Date.now() - startTime
    });

    next();
  } catch (error) {
    logger.error('Authentication middleware error', { 
      error: error.message, 
      stack: error.stack,
      ip: clientIp,
      path: req.path 
    });
    
    await rateLimiter.recordFailedAttempt(clientIp, 'auth');
    
    return res.status(500).json({
      error: 'Internal Server Error',
      message: 'Authentication service temporarily unavailable',
      code: 'AUTH_SERVICE_ERROR'
    });
  }
};

const optionalAuth = async (req, res, next) => {
  const startTime = Date.now();
  const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
  
  try {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      logger.debug('No auth header provided, continuing without auth', { 
        ip: clientIp, 
        path: req.path 
      });
      return next();
    }

    const token = authHeader.substring(7);
    
    if (!token || token.trim() === '') {
      logger.debug('Empty token provided, continuing without auth', { ip: clientIp });
      return next();
    }

    try {
      const decoded = jwt.verify(token, config.JWT_ACCESS_SECRET, {
        algorithms: ['HS256'],
        clockTolerance: 30
      });

      if (decoded.id && decoded.email) {
        req.user = {
          id: decoded.id,
          email: decoded.email,
          name: decoded.name || decoded.email.split('@')[0]
        };
        req.token = token;
        req.tokenExp = decoded.exp;
        
        logger.debug('Optional authentication successful', { 
          userId: req.user.id,
          ip: clientIp,
          duration: Date.now() - startTime
        });
      }
    } catch (jwtError) {
      logger.debug('Optional auth token invalid, continuing without auth', { 
        ip: clientIp, 
        error: jwtError.name 
      });
    }

    next();
  } catch (error) {
    logger.error('Optional authentication middleware error', { 
      error: error.message, 
      stack: error.stack,
      ip: clientIp 
    });
    next();
  }
};

const requireAuth = authenticate;

module.exports = {
  authenticate,
  optionalAuth,
  requireAuth
};