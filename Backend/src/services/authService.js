const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const loggingService = require('./loggingService');
const { getRedisClient } = require('../utils/redis');

class AuthError extends Error {
  constructor(message, code, statusCode = 400) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

class TokenError extends AuthError {
  constructor(message, code = 'TOKEN_INVALID') {
    super(message, code, 401);
    this.name = 'TokenError';
  }
}

class ValidationError extends AuthError {
  constructor(message, code = 'VALIDATION_ERROR') {
    super(message, code, 400);
    this.name = 'ValidationError';
  }
}

class AuthService {
  constructor() {
    this.accessTokenSecret = process.env.JWT_ACCESS_SECRET || 'access-secret-change-in-production';
    this.refreshTokenSecret = process.env.JWT_REFRESH_SECRET || 'refresh-secret-change-in-production';
    this.accessTokenExpiry = process.env.JWT_ACCESS_EXPIRY || '15m';
    this.refreshTokenExpiry = process.env.JWT_REFRESH_EXPIRY || '7d';
    this.refreshTokenExpiryDays = parseInt(process.env.JWT_REFRESH_EXPIRY_DAYS || '7', 10);
  }

  generateAccessToken(user) {
    return jwt.sign(
      { userId: user.id, email: user.email, role: user.role },
      this.accessTokenSecret,
      { expiresIn: this.accessTokenExpiry }
    );
  }

  generateRefreshToken(user) {
    const tokenId = crypto.randomBytes(32).toString('hex');
    const token = jwt.sign(
      { userId: user.id, tokenId },
      this.refreshTokenSecret,
      { expiresIn: this.refreshTokenExpiry }
    );
    return { token, tokenId };
  }

  async storeRefreshToken(userId, tokenId) {
    const redis = getRedisClient();
    const key = `refresh_token:${userId}:${tokenId}`;
    await redis.setEx(key, this.refreshTokenExpiryDays * 24 * 60 * 60, '1');
  }

  async revokeRefreshToken(userId, tokenId) {
    const redis = getRedisClient();
    const key = `refresh_token:${userId}:${tokenId}`;
    await redis.del(key);
  }

  async isRefreshTokenValid(userId, tokenId) {
    const redis = getRedisClient();
    const key = `refresh_token:${userId}:${tokenId}`;
    const exists = await redis.exists(key);
    return exists === 1;
  }

  async revokeAllUserTokens(userId) {
    const redis = getRedisClient();
    const pattern = `refresh_token:${userId}:*`;
    const keys = await redis.keys(pattern);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }

  async register({ email, password, name }) {
    const normalizedEmail = email.toLowerCase().trim();
    
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      throw new ValidationError('Email already registered', 'EMAIL_EXISTS');
    }

    const user = new User({
      email: normalizedEmail,
      password,
      name: name.trim(),
      role: 'user'
    });

    await user.save();

    const { token: refreshToken, tokenId } = this.generateRefreshToken(user);
    await this.storeRefreshToken(user.id, tokenId);
    const accessToken = this.generateAccessToken(user);

    loggingService.info('User registered', {
      userId: user.id,
      email: user.email,
      action: 'register'
    });

    return {
      user: user.toJSON(),
      accessToken,
      refreshToken
    };
  }

  async login(email, password) {
    const normalizedEmail = email.toLowerCase().trim();
    
    const user = await User.findByCredentials(normalizedEmail, password);
    if (!user) {
      loggingService.warn('Failed login attempt', {
        email: normalizedEmail,
        action: 'login_failed',
        reason: 'invalid_credentials'
      });
      throw new AuthError('Invalid email or password', 'INVALID_CREDENTIALS', 401);
    }

    if (!user.isActive) {
      loggingService.warn('Login attempt on deactivated account', {
        userId: user.id,
        email: user.email,
        action: 'login_failed',
        reason: 'account_deactivated'
      });
      throw new AuthError('Account is deactivated', 'ACCOUNT_DEACTIVATED', 403);
    }

    const { token: refreshToken, tokenId } = this.generateRefreshToken(user);
    await this.storeRefreshToken(user.id, tokenId);
    const accessToken = this.generateAccessToken(user);

    user.lastLoginAt = new Date();
    await user.save();

    loggingService.info('User logged in', {
      userId: user.id,
      email: user.email,
      action: 'login'
    });

    return {
      user: user.toJSON(),
      accessToken,
      refreshToken
    };
  }

  async refreshTokens(refreshToken) {
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, this.refreshTokenSecret);
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        throw new TokenError('Refresh token expired', 'TOKEN_EXPIRED');
      }
      throw new TokenError('Invalid refresh token', 'TOKEN_INVALID');
    }

    const { userId, tokenId } = decoded;

    const isValid = await this.isRefreshTokenValid(userId, tokenId);
    if (!isValid) {
      loggingService.warn('Refresh token reuse detected', {
        userId,
        tokenId,
        action: 'token_reuse_detected'
      });
      await this.revokeAllUserTokens(userId);
      throw new TokenError('Refresh token revoked', 'TOKEN_REVOKED');
    }

    const user = await User.findById(userId);
    if (!user || !user.isActive) {
      throw new TokenError('User not found or deactivated', 'USER_NOT_FOUND');
    }

    await this.revokeRefreshToken(userId, tokenId);

    const { token: newRefreshToken, tokenId: newTokenId } = this.generateRefreshToken(user);
    await this.storeRefreshToken(user.id, newTokenId);
    const newAccessToken = this.generateAccessToken(user);

    loggingService.info('Tokens refreshed', {
      userId: user.id,
      action: 'token_refresh'
    });

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken
    };
  }

  async logout(userId, refreshToken) {
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, this.refreshTokenSecret);
    } catch (error) {
      throw new TokenError('Invalid refresh token', 'TOKEN_INVALID');
    }

    const { tokenId } = decoded;
    await this.revokeRefreshToken(userId, tokenId);

    loggingService.info('User logged out', {
      userId,
      action: 'logout'
    });

    return { success: true };
  }

  async logoutAll(userId) {
    await this.revokeAllUserTokens(userId);

    loggingService.info('All user sessions revoked', {
      userId,
      action: 'logout_all'
    });

    return { success: true };
  }

  verifyAccessToken(token) {
    try {
      return jwt.verify(token, this.accessTokenSecret);
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        throw new TokenError('Access token expired', 'TOKEN_EXPIRED');
      }
      throw new TokenError('Invalid access token', 'TOKEN_INVALID');
    }
  }

  async changePassword(userId, currentPassword, newPassword) {
    const user = await User.findById(userId);
    if (!user) {
      throw new AuthError('User not found', 'USER_NOT_FOUND', 404);
    }

    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      throw new AuthError('Current password is incorrect', 'INVALID_PASSWORD', 401);
    }

    user.password = newPassword;
    await user.save();

    await this.revokeAllUserTokens(userId);

    loggingService.info('Password changed', {
      userId,
      action: 'password_change'
    });

    return { success: true };
  }
}

const authService = new AuthService();

module.exports = {
  AuthService,
  authService,
  AuthError,
  TokenError,
  ValidationError
};