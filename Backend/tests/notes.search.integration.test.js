const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { Redis } = require('ioredis-mock');
const jwt = require('jsonwebtoken');

const app = require('../../src/app');
const Note = require('../../src/models/Note');
const User = require('../../src/models/User');
const { generateSearchCacheKey, invalidateSearchCache } = require('../../src/services/cacheService');

let mongoServer;
let redisClient;
let authToken;
let testUser;
let testNotes = [];

const TEST_JWT_SECRET = 'test-secret-key-for-integration-tests';

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const mongoUri = mongoServer.getUri();
  await mongoose.connect(mongoUri);

  redisClient = new Redis();
  jest.spyOn(require('../../src/services/cacheService'), 'getRedisClient').mockReturnValue(redisClient);

  testUser = await User.create({
    email: 'search-test@example.com',
    passwordHash: '$2b$10$hashedpassword',
    name: 'Search Test User'
  });

  authToken = jwt.sign({ userId: testUser._id.toString() }, TEST_JWT_SECRET, { expiresIn: '1h' });

  const categories = ['work', 'personal', 'study', 'health', 'finance', 'travel'];
  const allTags = [
    'urgent', 'meeting', 'project', 'idea', 'reference',
    'todo', 'completed', 'archive', 'important', 'review',
    'frontend', 'backend', 'database', 'api', 'testing',
    'design', 'research', 'learning', 'certification', 'meeting-notes'
  ];

  const baseDate = new Date('2024-01-01T00:00:00.000Z');

  for (let i = 0; i < 60; i++) {
    const category = categories[i % categories.length];
    const tagCount = (i % 5) + 1;
    const tags = allTags.slice(i % allTags.length, (i % allTags.length) + tagCount);
    const daysOffset = Math.floor(i / 2) * 3;
    const createdAt = new Date(baseDate.getTime() + daysOffset * 24 * 60 * 60 * 1000);

    const note = await Note.create({
      userId: testUser._id,
      title: `Note ${i + 1}: ${category} ${tags.join(' ')}`,
      content: `This is the content of note ${i + 1}. It belongs to category ${category} and has tags: ${tags.join(', ')}. Search for keywords like project, meeting, or urgent to find this note.`,
      category,
      tags,
      createdAt,
      updatedAt: createdAt
    });
    testNotes.push(note);
  }

  await Note.create({
    userId: testUser._id,
    title: 'Special Characters Test: Café & Résumé',
    content: 'Testing special chars: café, naïve, résumé, 中文, 日本語, 🎉🚀',
    category: 'personal',
    tags: ['special', 'unicode', 'émojis'],
    createdAt: new Date('2024-06-15T10:00:00.000Z'),
    updatedAt: new Date('2024-06-15T10:00:00.000Z')
  });

  await Note.create({
    userId: testUser._id,
    title: 'Case Sensitivity Test',
    content: 'UPPERCASE lowercase MiXeD CaSe',
    category: 'study',
    tags: ['CASE', 'test'],
    createdAt: new Date('2024-07-01T12:00:00.000Z'),
    updatedAt: new Date('2024-07-01T12:00:00.000Z')
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  await redisClient.quit();
});

beforeEach(async () => {
  await redisClient.flushall();
});

describe('GET /api/v1/notes/search - Integration Tests', () => {
  const searchEndpoint = '/api/v1/notes/search';

  describe('Full-text Search', () => {
    it('should match notes by title keyword', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'project' })
        .expect(200);

      expect(response.body.data).toBeInstanceOf(Array);
      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        const searchableText = `${note.title} ${note.content} ${note.tags.join(' ')}`.toLowerCase();
        expect(searchableText).toContain('project');
      });
    });

    it('should match notes by content keyword', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'meeting' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        const searchableText = `${note.title} ${note.content} ${note.tags.join(' ')}`.toLowerCase();
        expect(searchableText).toContain('meeting');
      });
    });

    it('should match notes by tag keyword', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'urgent' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        const hasTag = note.tags.some(tag => tag.toLowerCase().includes('urgent'));
        const inTitle = note.title.toLowerCase().includes('urgent');
        const inContent = note.content.toLowerCase().includes('urgent');
        expect(hasTag || inTitle || inContent).toBe(true);
      });
    });

    it('should return empty array for non-matching query', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'nonexistentkeywordxyz123' })
        .expect(200);

      expect(response.body.data).toEqual([]);
      expect(response.body.pagination.hasMore).toBe(false);
    });

    it('should be case insensitive', async () => {
      const [lowerRes, upperRes, mixedRes] = await Promise.all([
        request(app).get(searchEndpoint).set('Authorization', `Bearer ${authToken}`).query({ q: 'uppercase' }),
        request(app).get(searchEndpoint).set('Authorization', `Bearer ${authToken}`).query({ q: 'UPPERCASE' }),
        request(app).get(searchEndpoint).set('Authorization', `Bearer ${authToken}`).query({ q: 'UpPeRcAsE' })
      ]);

      expect(lowerRes.status).toBe(200);
      expect(upperRes.status).toBe(200);
      expect(mixedRes.status).toBe(200);

      expect(lowerRes.body.data.length).toBeGreaterThan(0);
      expect(lowerRes.body.data.length).toBe(upperRes.body.data.length);
      expect(lowerRes.body.data.length).toBe(mixedRes.body.data.length);
    });

    it('should handle special characters in query', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'café naïve résumé' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      const found = response.body.data.some(note =>
        note.content.includes('café') && note.content.includes('naïve') && note.content.includes('résumé')
      );
      expect(found).toBe(true);
    });

    it('should handle unicode and emoji in query', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: '中文 日本語 🎉' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      const found = response.body.data.some(note =>
        note.content.includes('中文') && note.content.includes('日本語') && note.content.includes('🎉')
      );
      expect(found).toBe(true);
    });
  });

  describe('Category Filter', () => {
    it('should filter by category alone', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ category: 'work' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        expect(note.category).toBe('work');
      });
    });

    it('should return empty for non-existent category', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ category: 'nonexistent' })
        .expect(200);

      expect(response.body.data).toEqual([]);
    });

    it('should be case sensitive for category filter', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ category: 'WORK' })
        .expect(200);

      expect(response.body.data).toEqual([]);
    });
  });

  describe('Tags Filter', () => {
    it('should filter by single tag (any match)', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ tags: 'urgent', tagMatch: 'any' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        expect(note.tags).toContain('urgent');
      });
    });

    it('should filter by multiple tags with any match', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ tags: 'urgent,meeting', tagMatch: 'any' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        const hasAnyTag = note.tags.some(tag => ['urgent', 'meeting'].includes(tag));
        expect(hasAnyTag).toBe(true);
      });
    });

    it('should filter by multiple tags with all match', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ tags: 'urgent,meeting', tagMatch: 'all' })
        .expect(200);

      response.body.data.forEach(note => {
        const hasAllTags = ['urgent', 'meeting'].every(tag => note.tags.includes(tag));
        expect(hasAllTags).toBe(true);
      });
    });

    it('should return empty for non-existent tag with all match', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ tags: 'nonexistent1,nonexistent2', tagMatch: 'all' })
        .expect(200);

      expect(response.body.data).toEqual([]);
    });

    it('should default to any match when tagMatch not specified', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ tags: 'urgent,meeting' })
        .expect(200);

      expect(response.body.data.length).toBeGreaterThan(0);
      response.body.data.forEach(note => {
        const hasAnyTag = note.tags.some(tag => ['urgent', 'meeting'].includes(tag));
        expect(hasAnyTag).toBe(true);
      });
    });
  });

  describe('Date Range Filter', () => {
    it('should filter by startDate only', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ startDate: '2024-06-01' })
        .expect(200);

      response.body.data.forEach(note => {
        expect(new Date(note.createdAt) >= new Date('2024-06-01')).toBe(true);
      });
    });

    it('should filter by endDate only', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ endDate: '2024-03-01' })
        .expect(200);

      response.body.data.forEach(note => {
        expect(new Date(note.createdAt) <= new Date('2024-03-01T23:59:59.999Z')).toBe(true);
      });
    });

    it('should filter by both startDate and endDate', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ startDate: '2024-03-01', endDate: '2024-06-01' })
        .expect(200);

      response.body.data.forEach(note => {
        const created = new Date(note.createdAt);
        expect(created >= new Date('2024-03-01')).toBe(true);
        expect(created <= new Date('2024-06-01T23:59:59.999Z')).toBe(true);
      });
    });

    it('should accept ISO 8601 datetime strings', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ startDate: '2024-01-15T10:30:00.000Z', endDate: '2024-01-20T15:45:00.000Z' })
        .expect(200);

      expect(response.body.data).toBeInstanceOf(Array);
    });
  });

  describe('Combined Filters', () => {
    it('should combine category + tags + date range', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({
          category: 'work',
          tags: 'project,meeting',
          tagMatch: 'any',
          startDate: '2024-02-01',
          endDate: '2024-08-01'
        })
        .expect(200);

      response.body.data.forEach(note => {
        expect(note.category).toBe('work');
        const hasTag = note.tags.some(tag => ['project', 'meeting'].includes(tag));
        expect(hasTag).toBe(true);
        const created = new Date(note.createdAt);
        expect(created >= new Date('2024-02-01')).toBe(true);
        expect(created <= new Date('2024-08-01T23:59:59.999Z')).toBe(true);
      });
    });

    it('should combine full-text search with category filter', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'project', category: 'work' })
        .expect(200);

      response.body.data.forEach(note => {
        expect(note.category).toBe('work');
        const searchableText = `${note.title} ${note.content} ${note.tags.join(' ')}`.toLowerCase();
        expect(searchableText).toContain('project');
      });
    });

    it('should combine full-text search with tags filter', async () => {
      const response = await request(app)
        .get(searchEndpoint)
        .set('Authorization', `Bearer ${authToken}`)
        .query({ q: 'urgent', tags: 'meeting', tagMatch: 'any' })
        .expect(200);

      response