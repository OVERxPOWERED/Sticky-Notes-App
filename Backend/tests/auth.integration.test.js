const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const Redis = require('ioredis-mock');
const app = require('../src/app');
const User = require('../src/models/User');
const TokenBlacklist = require('../src/models/TokenBlacklist');
const { generateTokens, verifyAccessToken, verifyRefreshToken } = require('../src/utils/jwt');
const { hashPassword, comparePassword } = require('../src/utils/password');

jest.mock('ioredis', () => require('ioredis-mock'));
jest.mock('../src/config/redis', () => ({
  redisClient: new Redis(),
  isRedisConnected: true,
}));

let mongoServer;
let redisClient;
let testUser;
let accessToken;
let refreshToken;

const TEST_USER = {
  email: 'test@example.com',
  password: 'SecurePass123!',
  name: 'Test User',
};

const INVALID_CREDENTIALS = {
  email: 'test@example.com',
  password: 'WrongPassword123!',
};

const DUPLICATE_USER = {
  email: 'test@example.com',
  password: 'AnotherPass123!',
  name: 'Duplicate User',
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const mongoUri = mongoServer.getUri();
  await mongoose.connect(mongoUri);

  redisClient = new Redis();
  jest.spyOn(require('../src/config/redis'), 'redisClient', 'get').mockReturnValue(redisClient);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  await redisClient.quit();
});

beforeEach(async () => {
  await User.deleteMany({});
  await TokenBlacklist.deleteMany({});
  await redisClient.flushall();

  testUser = await User.create({
    email: TEST_USER.email,
    password: await hashPassword(TEST_USER.password),
    name: TEST_USER.name,
    isEmailVerified: true,
  });

  const tokens = generateTokens(testUser._id, testUser.email);
  accessToken = tokens.accessToken;
  refreshToken = tokens.refreshToken;
});

describe('Authentication Integration Tests', () => {
  describe('POST /api/auth/register', () => {
    it('should register a new user and return 201 with tokens', async () => {
      const newUser = {
        email: 'newuser@example.com',
        password: 'NewUserPass123!',
        name: 'New User',
      };

      const response = await request(app)
        .post('/api/auth/register')
        .send(newUser)
        .expect(201);

      expect(response.body).toHaveProperty('accessToken');
      expect(response.body).toHaveProperty('refreshToken');
      expect(response.body.user).toHaveProperty('email', newUser.email);
      expect(response.body.user).toHaveProperty('name', newUser.name);
      expect(response.body.user).not.toHaveProperty('password');

      const userInDb = await User.findOne({ email: newUser.email });
      expect(userInDb).toBeTruthy();
      expect(await comparePassword(newUser.password, userInDb.password)).toBe(true);
    });

    it('should return 409 for duplicate email', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send(DUPLICATE_USER)
        .expect(409);

      expect(response.body).toHaveProperty('error', 'Email already registered');
    });

    it('should return 400 for missing required fields', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'incomplete@example.com' })
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });

    it('should return 400 for invalid email format', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'invalid-email', password: 'Pass123!', name: 'Test' })
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });

    it('should return 400 for weak password', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'weak@example.com', password: '123', name: 'Test' })
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });
  });

  describe('POST /api/auth/login', () => {
    it('should login successfully and return 200 with tokens', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: TEST_USER.email, password: TEST_USER.password })
        .expect(200);

      expect(response.body).toHaveProperty('accessToken');
      expect(response.body).toHaveProperty('refreshToken');
      expect(response.body.user).toHaveProperty('email', TEST_USER.email);

      const decoded = verifyAccessToken(response.body.accessToken);
      expect(decoded.userId).toBe(testUser._id.toString());
    });

    it('should return 401 for invalid password', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send(INVALID_CREDENTIALS)
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid credentials');
    });

    it('should return 401 for non-existent user', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nonexistent@example.com', password: 'Pass123!' })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid credentials');
    });

    it('should return 400 for missing credentials', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: TEST_USER.email })
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });

    it('should increment failed login attempts and lock after 5 failures', async () => {
      for (let i = 0; i < 5; i++) {
        await request(app)
          .post('/api/auth/login')
          .send({ email: TEST_USER.email, password: 'WrongPass123!' })
          .expect(401);
      }

      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: TEST_USER.email, password: 'WrongPass123!' })
        .expect(429);

      expect(response.body).toHaveProperty('error', 'Too many login attempts. Please try again later.');
    });

    it('should reset failed attempts on successful login', async () => {
      for (let i = 0; i < 3; i++) {
        await request(app)
          .post('/api/auth/login')
          .send({ email: TEST_USER.email, password: 'WrongPass123!' })
          .expect(401);
      }

      await request(app)
        .post('/api/auth/login')
        .send({ email: TEST_USER.email, password: TEST_USER.password })
        .expect(200);

      const user = await User.findById(testUser._id);
      expect(user.failedLoginAttempts).toBe(0);
    });
  });

  describe('POST /api/auth/refresh', () => {
    it('should refresh tokens and rotate refresh token', async () => {
      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken })
        .expect(200);

      expect(response.body).toHaveProperty('accessToken');
      expect(response.body).toHaveProperty('refreshToken');
      expect(response.body.refreshToken).not.toBe(refreshToken);

      const oldTokenBlacklisted = await TokenBlacklist.findOne({ token: refreshToken });
      expect(oldTokenBlacklisted).toBeTruthy();

      const newDecoded = verifyRefreshToken(response.body.refreshToken);
      expect(newDecoded.userId).toBe(testUser._id.toString());
    });

    it('should return 401 for invalid refresh token', async () => {
      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: 'invalid.token.here' })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid refresh token');
    });

    it('should return 401 for expired refresh token', async () => {
      const expiredToken = jwt.sign(
        { userId: testUser._id, email: testUser.email, type: 'refresh' },
        process.env.JWT_REFRESH_SECRET || 'test-refresh-secret',
        { expiresIn: '-1h' }
      );

      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: expiredToken })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid refresh token');
    });

    it('should return 401 for blacklisted refresh token', async () => {
      await TokenBlacklist.create({ token: refreshToken, expiresAt: new Date(Date.now() + 86400000) });

      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid refresh token');
    });

    it('should return 401 for reused refresh token (token rotation)', async () => {
      const firstRefresh = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken })
        .expect(200);

      const newRefreshToken = firstRefresh.body.refreshToken;

      await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: newRefreshToken })
        .expect(200);

      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: newRefreshToken })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid refresh token');
    });

    it('should return 400 for missing refresh token', async () => {
      const response = await request(app)
        .post('/api/auth/refresh')
        .send({})
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });
  });

  describe('POST /api/auth/logout', () => {
    it('should logout successfully and blacklist refresh token', async () => {
      const response = await request(app)
        .post('/api/auth/logout')
        .send({ refreshToken })
        .expect(200);

      expect(response.body).toHaveProperty('message', 'Logged out successfully');

      const blacklisted = await TokenBlacklist.findOne({ token: refreshToken });
      expect(blacklisted).toBeTruthy();

      const redisBlacklisted = await redisClient.get(`blacklist:${refreshToken}`);
      expect(redisBlacklisted).toBe('true');
    });

    it('should return 400 for missing refresh token', async () => {
      const response = await request(app)
        .post('/api/auth/logout')
        .send({})
        .expect(400);

      expect(response.body).toHaveProperty('error');
    });

    it('should invalidate refresh token after logout', async () => {
      await request(app)
        .post('/api/auth/logout')
        .send({ refreshToken })
        .expect(200);

      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken })
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid refresh token');
    });
  });

  describe('Protected Route Access - GET /api/notes', () => {
    it('should access protected route with valid access token', async () => {
      const response = await request(app)
        .get('/api/notes')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(Array.isArray(response.body)).toBe(true);
    });

    it('should return 401 without authorization header', async () => {
      const response = await request(app)
        .get('/api/notes')
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Authentication required');
    });

    it('should return 401 with invalid token format', async () => {
      const response = await request(app)
        .get('/api/notes')
        .set('Authorization', 'InvalidToken')
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Authentication required');
    });

    it('should return 401 with expired access token', async () => {
      const expiredToken = jwt.sign(
        { userId: testUser._id, email: testUser.email, type: 'access' },
        process.env.JWT_ACCESS_SECRET || 'test-access-secret',
        { expiresIn: '-1h' }
      );

      const response = await request(app)
        .get('/api/notes')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Token expired');
    });

    it('should return 401 with malformed token', async () => {
      const response = await request(app)
        .get('/api/notes')
        .set('Authorization', 'Bearer malformed.token.here')
        .expect(401);

      expect(response.body).toHaveProperty('error', 'Invalid token');
    });

    it('should return 401 for token from deleted user', async () => {
      await User.findByIdAndDelete(testUser._id);

      const response = await request(app)
        .get('/api/notes')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(401);

      expect(response.body).toHaveProperty('error', 'User not found');
    });

    it('should return 403 for insufficient permissions (if applicable)', async () => {
      const response = await request(app)
        .get('/api/admin/users')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(403);

      expect(response.body).toHaveProperty('error', 'Insufficient permissions');
    });
  });

  describe('Rate Limiting', () => {
    it('should trigger 429 after 5 failed auth attempts on login', async () => {
      for (let i = 0; i < 5; i++) {
        await request(app)
          .post('/api/auth/login')
          .send({ email: TEST_USER.email, password: 'WrongPass123!' })
          .expect(401);
      }

      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: TEST_USER.email, password: 'WrongPass123!' })
        .expect(429);

      expect(response.body).toHaveProperty('error', 'Too many login attempts. Please try again later.');
      expect(response.headers).toHaveProperty('retry-after');
    });

    it('should trigger 429 after 5 failed auth attempts on register', async () => {
      for (let i = 0; i < 5; i++) {
        await request(app)
          .post('/api/auth/register')
          .send({ email: `rate${i}@example.com`, password: 'Pass123!', name: 'Test' })
          .expect(201);
      }

      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'rate5@example.com', password: 'Pass123!', name: 'Test' })
        .expect(429);

      expect(response.body).toHaveProperty('error', 'Too many registration attempts. Please try again later.');
    });

    it('should trigger 429 after 5 failed auth attempts on refresh', async () => {
      const invalidToken = 'invalid.refresh.token';

      for (let i = 0; i < 5; i++) {
        await request(app)
          .post('/api/auth/refresh')
          .send({ refreshToken: invalidToken })
          .expect(401);
      }

      const response = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: invalidToken })
        .expect(429);

      expect(response.body).toHaveProperty('error', 'Too many token refresh attempts. Please try again later.');
    });

    it('should reset rate limit after window expires', async () => {
      jest.useFakeTimers();

      for (let i = 0; i < 5; i++) {
        await request(app)
          .post('/api/auth/login')
          .send({ email: TEST_USER.email, password: 'WrongPass123!' })
          .expect(401);
      }

      await request(app)
        .post('/api/auth/login')
        .